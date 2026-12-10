/**
 * A worker with no Sphinx address withdraws on a real server
 * (plans/browser-workers.md): they signed in with their browser's own key,
 * and their host page posts where the money goes — an invoice, or a
 * Lightning address and an amount — to `POST /visitors/withdraw`, signed by
 * that key over a fresh challenge. The session says who; the signature says
 * the holder of their key asked for this destination. The page's own
 * `task/withdraw` still takes an amount and nothing else.
 *
 * The pay is written to the ledger directly, as payout-routes.test.ts does;
 * the checks behind the route are payouts.test.ts's.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createStrut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { RUN_STEP_FLOW } from "../run-step.js";
import type { HttpCapability } from "../capabilities.js";
import { encodeBolt11 } from "../payments/bolt11.js";
import { FakePayer, FakeWallet } from "../payments/fake-wallet.js";
import { lightningCapability } from "../payments/lightning.js";
import { payoutMessage } from "../payments/payouts.js";
import { WALLET_ENV } from "../payments/settings.js";
import { p256Key, p256Sign, setEnv, sphinxSignIn } from "../test-util/public-door.js";
import withdrawStep from "../steps/lib/task/withdraw.js";
import meStep from "../steps/lib/task/me.js";

const KEY = "browser-withdraw-key";
const json = { "content-type": "application/json" };
const keyed = { authorization: `Bearer ${KEY}`, ...json };
const CLEARED = [...WALLET_ENV, "STRUT_RATE_URL", "STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY"];
const RATE = { usdPerBtc: 100_000, at: new Date().toISOString(), source: "test" };
const T0 = Date.parse("2026-11-13T12:00:00Z");
const HOUR = 3_600_000;
const ON = { on: true, minSats: 1_000, workerDaySats: 1_000_000, serverDaySats: 10_000_000 };
const METADATA = JSON.stringify([["text/plain", "Pay ana"]]);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const newHash = () => sha256(randomBytes(32).toString("hex"));

describe("a browser key's withdrawal on a server (plans/browser-workers.md)", () => {
  let dir: string;
  let restoreEnv: () => void;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  let wallet: FakeWallet;
  let payer: FakePayer;
  let now: number;
  /** What the Lightning address's server was asked, and how it answers. */
  let asked: string[];
  let lnurl: (url: URL) => { status?: number; body: unknown };

  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://strut.test${path}`, init);
  const http: HttpCapability = async (url) => {
    asked.push(url);
    const { status = 200, body } = lnurl(new URL(url));
    return { status, ok: status < 400, headers: {}, body };
  };
  /** The address's server as LUD-06 has it: a pay request, then an invoice
   *  for the amount asked, carrying the metadata's hash. */
  const honest = (o: { msat?: (asked: number) => number; descriptionHash?: string } = {}) => (url: URL) =>
    url.pathname.startsWith("/.well-known/lnurlp/")
      ? { body: { tag: "payRequest", callback: "https://wallet.example/cb?u=ana", minSendable: 1_000, maxSendable: 100_000_000_000, metadata: METADATA } }
      : { body: { pr: encodeBolt11({ msat: (o.msat ?? ((m) => m))(Number(url.searchParams.get("amount"))), paymentHash: newHash(), descriptionHash: o.descriptionHash ?? sha256(METADATA), expirySecs: 600 }), routes: [] } };

  beforeEach(async () => {
    dir = join(tmpdir(), `strut-browser-withdraw-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    restoreEnv = setEnv({ ...Object.fromEntries(CLEARED.map((k) => [k, undefined])), STRUT_API_KEY: KEY });
    now = T0;
    asked = [];
    lnurl = honest();
    wallet = new FakeWallet({ startMsat: 100_000_000 });
    payer = new FakePayer();
    payer.wallet = wallet;
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      webDist: join(dir, "dist"),
      scheduler: false,
      autoResume: false,
      services: { lightning: lightningCapability(wallet) } as never,
      payments: { rate: async () => RATE, payer, http },
      tasks: { now: () => now },
    });
    await (await strut.ledger()).deposit({ msat: 100_000_000, paymentHash: "seed", at: T0 - HOUR });
    // Who may sign in: this browser's key, and a Sphinx account.
    const view = await req("/public-view", { method: "PUT", headers: keyed, body: JSON.stringify({ visitors: { signIn: ["key", "sphinx", "lnurl"] } }) });
    assert.equal(view.status, 200, await view.clone().text());
    const on = await req("/tasks/payouts/settings", { method: "PUT", headers: keyed, body: JSON.stringify(ON) });
    assert.equal(on.status, 200, await on.clone().text());
  });
  afterEach(async () => {
    await strut.close();
    restoreEnv();
    await rm(dir, { recursive: true, force: true });
  });

  const invoice = (msat: number, o: { timestamp?: number; expirySecs?: number } = {}) => {
    const hash = newHash();
    return { hash, invoice: encodeBolt11({ msat, paymentHash: hash, expirySecs: 3600, ...o }) };
  };
  const earned = async (msat: number, worker: string) => {
    const lease = randomUUID();
    await (await strut.ledger()).pay({ lease, task: `t-${lease}`, worker, type: "pet-match", msat, at: now - HOUR, releases: now });
  };
  const total = async (worker: string) => (await (await strut.ledger()).payeeBalance(worker, { now })).totalMsat;
  const challenge = async () => ((await (await req("/visitors/challenge")).json()) as { challenge: string }).challenge;
  /** A browser signs in with its key: who it is, the token, and the key. */
  const browser = async (msat = 10_000_000) => {
    const key = await p256Key();
    const c = await challenge();
    const res = await req("/visitors/session", { method: "POST", headers: json, body: JSON.stringify({ challenge: c, method: "key", ...(await p256Sign(key, c)) }) });
    assert.equal(res.status, 200, await res.clone().text());
    const { actor, token } = (await res.json()) as { actor: string; token: string };
    if (msat) await earned(msat, actor);
    return { key, actor, token };
  };
  type To = { invoice: string } | { address: string; msat: number };
  /** The host page's call: a fresh challenge, the key's signature over it
   *  and the destination, the session as a bearer. `o` bends one part. */
  const withdraw = async (who: { key: CryptoKeyPair; token?: string }, to: To, o: { challenge?: string; signs?: To; signer?: CryptoKeyPair } = {}) => {
    const c = o.challenge ?? (await challenge());
    const signed = await p256Sign(o.signer ?? who.key, payoutMessage(c, o.signs ?? to));
    const res = await req("/visitors/withdraw", {
      method: "POST",
      headers: { ...json, ...(who.token ? { authorization: `Bearer ${who.token}` } : {}) },
      body: JSON.stringify({ challenge: c, ...signed, ...to }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  /** A worker step's own call on the app door, as a page's is: the worker's calls and their own payouts door. */
  const workerCtx = (actor: string) => ({ app: { name: "workers", version: "v1" }, actor, workflow: RUN_STEP_FLOW, services: { tasks: strut.tasks.worker, payouts: strut.payouts.of(actor) } });

  it("an invoice, signed by the key that signed them in, is paid: the amount is the invoice's, and the fee the worker's", async () => {
    const w = await browser();
    const me = (await meStep.run({}, workerCtx(w.actor) as never)) as { payout: Record<string, unknown> };
    assert.deepEqual([me.payout["on"], me.payout["to"]], [true, "lightning"], "task/me says the host asks where it goes");
    const inv = invoice(2_000_000);
    const got = await withdraw(w, { invoice: inv.invoice });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.deepEqual(got.body, { state: "settled", key: inv.hash, msat: 2_000_000, feeMsat: 2_000, maxFeeMsat: 10_000 });
    assert.deepEqual(payer.calls.map((c) => [c.method, c.paymentHash]), [["pay", inv.hash]]);
    assert.equal(await total(w.actor), 10_000_000 - 2_002_000);
    const list = (await (await req("/tasks/payouts", { headers: keyed })).json()) as { payouts: Array<Record<string, unknown>> };
    assert.deepEqual(list.payouts.map((p) => [p["key"], p["worker"], p["address"], p["state"]]), [[inv.hash, w.actor, inv.invoice, "paid"]]);
    // The page's own step still names only an amount, and is told where to go.
    await assert.rejects(withdrawStep.run({ msat: 2_000_000 }, workerCtx(w.actor) as never), /no_address: .*host asks you for a Lightning invoice/);
  });

  it("the session alone moves nothing: no session, another key, another destination, a spent or foreign challenge, and a Sphinx sign-in are refused", async () => {
    const w = await browser();
    const inv = invoice(2_000_000);
    const other = await p256Key();
    const refused = async (r: Promise<{ status: number; body: Record<string, any> }>, status: number, why: RegExp) => {
      const got = await r;
      assert.equal(got.status, status, JSON.stringify(got.body));
      assert.match(String(got.body["error"]), why);
    };
    await refused(withdraw({ key: w.key }, { invoice: inv.invoice }), 401, /sign in first/);
    // A stolen token: whoever holds it cannot sign as the key.
    await refused(withdraw(w, { invoice: inv.invoice }, { signer: other }), 401, /not your sign-in key's/);
    // The signature is over the destination: an invoice swapped on the way is not what was signed.
    await refused(withdraw(w, { invoice: invoice(2_000_000).invoice }, { signs: { invoice: inv.invoice } }), 401, /not your sign-in key's/);
    await refused(withdraw(w, { address: "eve@wallet.example", msat: 2_000_000 }, { signs: { address: "ana@wallet.example", msat: 2_000_000 } }), 401, /not your sign-in key's/);
    await refused(withdraw(w, { address: "ana@wallet.example", msat: 9_000_000 }, { signs: { address: "ana@wallet.example", msat: 2_000_000 } }), 401, /not your sign-in key's/);
    await refused(withdraw(w, { invoice: inv.invoice }, { challenge: "strut-visitor.nope.nope" }), 401, /challenge has expired or is not this server's/);
    const c = await challenge();
    assert.equal((await withdraw(w, { invoice: inv.invoice }, { challenge: c })).status, 200);
    await refused(withdraw(w, { invoice: invoice(2_000_000).invoice }, { challenge: c }), 401, /already used/);
    await refused(req("/visitors/withdraw", { method: "POST", headers: { ...json, authorization: `Bearer ${w.token}` }, body: JSON.stringify({ challenge: c, key: "zz", sig: "zz", invoice: inv.invoice }) }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, any> })), 400, /key and sig are hex/);
    await refused(withdraw(w, {} as To), 400, /send an invoice, or a Lightning address/);
    // A Sphinx account withdraws to its own address, by the step: never here.
    const peel = await sphinxSignIn((path, init) => req(path, init));
    await earned(10_000_000, peel.actor);
    await refused(withdraw({ key: w.key, token: peel.token }, { invoice: invoice(2_000_000).invoice }), 409, /^no_address: /);
    assert.equal(payer.calls.filter((c) => c.method === "pay").length, 1, "one payment in all");
    assert.equal(await total(w.actor), 10_000_000 - 2_002_000);
  });

  it("the route's refusals carry the step's codes: a bad invoice, one already used, under the minimum, over the balance, and off", async () => {
    const w = await browser();
    const code = async (to: To) => {
      const got = await withdraw(w, to);
      return [got.status, got.body["code"]];
    };
    assert.deepEqual(await code({ invoice: "lnbc-not-one" }), [400, "bad_invoice"]);
    assert.deepEqual(await code({ invoice: encodeBolt11({ paymentHash: newHash() }) }), [400, "bad_invoice"]);
    assert.deepEqual(await code({ invoice: invoice(2_000_000, { timestamp: Math.floor(now / 1000) - 7200 }).invoice }), [400, "bad_invoice"]);
    assert.deepEqual(await code({ invoice: invoice(500_000).invoice }), [409, "below_minimum"]);
    const over = await withdraw(w, { invoice: invoice(9_999_000).invoice });
    assert.deepEqual([over.status, over.body["code"], typeof over.body["maxMsat"]], [409, "over_balance", "number"], "with the most they may ask now");
    const inv = invoice(2_000_000);
    assert.equal((await withdraw(w, { invoice: inv.invoice })).status, 200);
    assert.deepEqual(await code({ invoice: inv.invoice }), [400, "bad_invoice"]);
    await req("/tasks/payouts/settings", { method: "PUT", headers: keyed, body: JSON.stringify({ ...ON, on: false }) });
    assert.deepEqual(await code({ invoice: invoice(2_000_000).invoice }), [409, "payouts_off"]);
    assert.equal(payer.calls.filter((c) => c.method === "pay").length, 1);
  });

  it("two at once from one worker: one payout, the other is told one is on its way", async () => {
    const w = await browser();
    payer.outcomes.push("pending");
    const both = await Promise.all([withdraw(w, { invoice: invoice(3_000_000).invoice }), withdraw(w, { invoice: invoice(3_000_000).invoice })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    const refusedOne = both.find((r) => r.status === 409)!;
    assert.equal(refusedOne.body["code"], "payout_out");
    assert.equal(refusedOne.body["out"]["msat"], 3_000_000);
    assert.equal(payer.calls.filter((c) => c.method === "pay").length, 1);
    assert.equal(await total(w.actor), 10_000_000 - 3_015_000);
  });

  it("a Lightning address is asked for an invoice for the amount, which is checked and paid; the payout shows the address", async () => {
    const w = await browser();
    const got = await withdraw(w, { address: "Ana@Wallet.example", msat: 2_000_000 });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.deepEqual([got.body["state"], got.body["msat"], got.body["feeMsat"]], ["settled", 2_000_000, 2_000]);
    assert.deepEqual(asked, ["https://wallet.example/.well-known/lnurlp/ana", "https://wallet.example/cb?u=ana&amount=2000000"]);
    const p = (await (await strut.ledger()).payoutOf(got.body["key"]))!;
    assert.deepEqual([p.address, p.state, p.msat], ["ana@wallet.example", "paid", 2_000_000]);
    assert.equal(await total(w.actor), 10_000_000 - 2_002_000);
  });

  it("an address's server is a stranger's: an invoice for another amount, or not that address's, is never paid; nor is it asked for what the worker could not withdraw", async () => {
    const w = await browser();
    const bad = async (to: To) => {
      const got = await withdraw(w, to);
      return [got.status, got.body["code"], String(got.body["error"])] as const;
    };
    lnurl = honest({ msat: (m) => m + 1_000 });
    const more = await bad({ address: "ana@wallet.example", msat: 2_000_000 });
    assert.deepEqual([more[0], more[1]], [400, "bad_address"]);
    assert.match(more[2], /not the 2000000 msat asked/);
    lnurl = honest({ descriptionHash: sha256("another") });
    assert.match((await bad({ address: "ana@wallet.example", msat: 2_000_000 }))[2], /not this address's/);
    lnurl = () => ({ body: { status: "ERROR", reason: "no such user" } });
    assert.match((await bad({ address: "nobody@wallet.example", msat: 2_000_000 }))[2], /wallet\.example refused: no such user/);
    lnurl = () => ({ status: 404, body: "not found" });
    assert.match((await bad({ address: "ana@wallet.example", msat: 2_000_000 }))[2], /answered 404/);
    lnurl = (url) => (url.pathname.startsWith("/.well-known/") ? { body: { tag: "payRequest", callback: "http://wallet.example/cb", metadata: METADATA } } : { body: {} });
    assert.match((await bad({ address: "ana@wallet.example", msat: 2_000_000 }))[2], /not https/);
    assert.deepEqual([payer.calls.length, await total(w.actor)], [0, 10_000_000], "nothing was paid or reserved");
    // Before a stranger's server is asked at all: an amount they may ask, on a server that pays.
    asked = [];
    lnurl = honest();
    assert.deepEqual((await bad({ address: "ana@wallet.example", msat: 500_000 })).slice(0, 2), [409, "below_minimum"]);
    assert.deepEqual((await bad({ address: "ana@wallet.example", msat: 50_000_000 })).slice(0, 2), [409, "over_balance"]);
    assert.deepEqual((await bad({ address: "not an address", msat: 2_000_000 })).slice(0, 2), [400, "bad_address"]);
    assert.deepEqual((await bad({ address: "ana@wallet.example", msat: 1.5 } as To)).slice(0, 2), [400, "bad_request"]);
    await req("/tasks/payouts/settings", { method: "PUT", headers: keyed, body: JSON.stringify({ ...ON, on: false }) });
    assert.deepEqual((await bad({ address: "ana@wallet.example", msat: 2_000_000 })).slice(0, 2), [409, "payouts_off"]);
    assert.deepEqual(asked, [], "no request left this server");
  });
});
