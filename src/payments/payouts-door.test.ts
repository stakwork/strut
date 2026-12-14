/**
 * A person's own payouts door (src/payments/payouts.ts `of`): their balance
 * and withdrawal come from the ledger, so someone a package paid reads what
 * they are owed and withdraws it through every door a person has: their
 * page's call of the package's worker steps on `POST /public/mcp` (the bag's
 * `payouts`, bound by the door to the viewer and their session's address),
 * and `POST /visitors/withdraw` for a browser key's sign-in.
 *
 * The earning is booked by a package that holds `requires.pay`, through its
 * step's `ctx.services.pay.book` (src/payments/package-pay.ts); the checks
 * behind each door are payouts.test.ts's.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { flow, step } from "../core.js";
import { createStrut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import type { HttpCapability } from "../capabilities.js";
import { encodeBolt11 } from "./bolt11.js";
import { FakePayer, FakeWallet } from "./fake-wallet.js";
import { lightningCapability } from "./lightning.js";
import { payoutMessage } from "./payouts.js";
import { WALLET_ENV } from "./settings.js";
import { kitForTests } from "../test-util/app-kit.js";
import { p256Key, p256Sign, publicAppToken, setEnv, sphinxSignIn, stepCall } from "../test-util/public-door.js";

const KEY = "payouts-door-key";
const json = { "content-type": "application/json" };
const keyed = { authorization: `Bearer ${KEY}`, ...json };
const HOUR = 3_600_000;
const METADATA = JSON.stringify([["text/plain", "Pay ben"]]);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("a person only a package paid withdraws through each door (src/payments/payouts.ts `of`)", () => {
  let root: string;
  let restoreEnv: () => void;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  let payer: FakePayer;
  let page: string;
  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://strut.test${path}`, init);
  /** The page's call on the visitor's door, as the signed-in viewer. */
  const call = (token: string, type: string, config: Record<string, unknown> = {}) => stepCall(req, "/public/mcp", type, config, { authorization: `Bearer ${token}` }, page);
  /** The package books what `to` earned, through its step's `ctx.services.pay`: withdrawable at once. */
  const booked = async (to: string, msat: number, ref: string) => {
    const r = await strut.run(flow("book", { input: z.object({}).passthrough(), steps: [step("s", "acme/earn/book", { to, msat, ref })] }), {}, { actor: "staff-1" });
    assert.equal(r.status, "success", r.error?.message);
    assert.equal((await (await strut.ledger()).payOf(`acme/earn:${ref}`))?.worker, to, "the package's own row");
  };
  const challenge = async () => ((await (await req("/visitors/challenge")).json()) as { challenge: string }).challenge;
  /** A Lightning address's server (LUD-06): a pay request, then an invoice for the amount asked. */
  const http: HttpCapability = async (url) => {
    const u = new URL(url);
    const body = u.pathname.startsWith("/.well-known/lnurlp/")
      ? { tag: "payRequest", callback: "https://wallet.example/cb?u=ben", minSendable: 1_000, maxSendable: 100_000_000_000, metadata: METADATA }
      : { pr: encodeBolt11({ msat: Number(u.searchParams.get("amount")), paymentHash: sha256(randomBytes(32).toString("hex")), descriptionHash: sha256(METADATA), expirySecs: 600 }), routes: [] };
    return { status: 200, ok: true, headers: {}, body };
  };

  before(async () => {
    restoreEnv = setEnv({ ...Object.fromEntries([...WALLET_ENV, "STRUT_RATE_URL", "STRUT_PEER_KEY", "STRUT_SECRET_KEY"].map((k) => [k, undefined])), STRUT_API_KEY: KEY });
    root = await mkdtemp(join(tmpdir(), "strut-payouts-door-"));
    const wallet = new FakeWallet({ startMsat: 100_000_000 });
    payer = new FakePayer();
    payer.wallet = wallet;
    strut = await createStrut({
      workspace: new WorkspaceManager(join(root, "ws")),
      kit: await kitForTests(),
      scheduler: false, serveUi: false, autoResume: false,
      services: { lightning: lightningCapability(wallet) } as never,
      payments: { rate: async () => ({ usdPerBtc: 100_000, at: new Date().toISOString(), source: "test" }), payer, http },
      views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
    await (await strut.ledger()).deposit({ msat: 100_000_000, paymentHash: "seed", at: Date.now() - HOUR });
    // A package granted the pay door: one step books what its config says, and
    // its two worker steps are a person's own read and withdrawal.
    const pkg = join(root, "pkg");
    for (const [rel, text] of Object.entries({
      "strut.yaml": "package: acme/earn\nversion: 0.1.0\nrequires:\n  pay: true\nprovides:\n  worker: [me, withdraw]\n",
      "steps/me.ts": `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/earn/me",
  worker: true,
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx) {
    return ctx.services.payouts.view();
  },
});
`,
      "steps/withdraw.ts": `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/earn/withdraw",
  worker: true,
  input: z.object({ msat: z.number() }),
  output: z.any(),
  async run(cfg, ctx) {
    return ctx.services.payouts.withdraw({ msat: cfg.msat });
  },
});
`,
      "steps/book.ts": `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/earn/book",
  input: z.object({ to: z.string(), msat: z.number(), ref: z.string() }),
  output: z.any(),
  async run(cfg, ctx) {
    return ctx.services.pay.book(cfg);
  },
});
`,
    })) {
      await mkdir(dirname(join(pkg, rel)), { recursive: true });
      await writeFile(join(pkg, rel), text);
    }
    const installed = await req("/packages/install", { method: "POST", headers: keyed, body: JSON.stringify({ ref: `file:${pkg}` }) });
    assert.equal(installed.status, 201, await installed.clone().text());
    const dir = join(root, "apps", "earn");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "app.yaml"), "title: earn\nworker: acme/earn\ngrants:\n  steps: [acme/earn/me, acme/earn/withdraw]\n");
    await writeFile(join(dir, "src", "App.tsx"), "export default function App() { return <p>earn</p>; }\n");
    const r = await strut.apps.publish(dir, "earn", { surface: "person" });
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    for (const [path, body] of [
      ["/public-view", { apps: [{ name: "earn" }], visitors: { signIn: ["key", "sphinx"] } }],
      ["/tasks/payouts/settings", { on: true, minSats: 1_000, workerDaySats: 1_000_000, serverDaySats: 10_000_000 }],
    ] as const) {
      const res = await req(path, { method: "PUT", headers: keyed, body: JSON.stringify(body) });
      assert.equal(res.status, 200, await res.clone().text());
    }
    page = await publicAppToken(req, "earn");
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    restoreEnv?.();
    await rm(root, { recursive: true, force: true });
  });

  it("a person's own door also says their level and the rate: what a package's worker page shows", async () => {
    const cy = await sphinxSignIn(req);
    await booked(cy.actor, 2_500_000, "answer-xp");
    const seen = await strut.payouts.of(cy.actor).view();
    assert.deepEqual(seen.xp, { sats: 2_500, level: 3, fromSats: 2_500, toSats: 5_000 });
    assert.deepEqual([seen.rate?.perBtc["USD"], seen.rate?.source], [100_000, "test"]);
    const me = (await call(cy.token, "acme/earn/me")).result as { xp: unknown; rate: { perBtc: Record<string, number> } };
    assert.deepEqual([me.xp, me.rate.perBtc["USD"]], [seen.xp, seen.rate?.perBtc["USD"]]);
  });

  it("a Sphinx sign-in: the package's withdraw step keysends to the session's address, and its me step reads what is left", async () => {
    const ana = await sphinxSignIn(req);
    await booked(ana.actor, 10_000_000, "answer-1");
    const paid = await call(ana.token, "acme/earn/withdraw", { msat: 4_000_000 });
    assert.deepEqual([paid.result?.["state"], paid.result?.["msat"], paid.result?.["feeMsat"]], ["settled", 4_000_000, 4_000], paid.error);
    assert.deepEqual(payer.keysends().map((k) => [k.address, k.msat]), [[ana.address, 4_000_000]]);
    const me = (await call(ana.token, "acme/earn/me")).result as { balance: Record<string, number>; payout: Record<string, unknown> };
    assert.deepEqual(me.balance, { totalMsat: 10_000_000 - 4_004_000, heldMsat: 0, withdrawableMsat: 10_000_000 - 4_004_000 });
    assert.deepEqual([me.payout["on"], me.payout["dayLeftMsat"]], [true, 996_000_000]);
  });

  it("a browser key's sign-in: POST /visitors/withdraw pays a Lightning address, and the package's me step reads what is left", async () => {
    const key = await p256Key();
    const c = await challenge();
    const signed = await req("/visitors/session", { method: "POST", headers: json, body: JSON.stringify({ challenge: c, method: "key", ...(await p256Sign(key, c)) }) });
    assert.equal(signed.status, 200, await signed.clone().text());
    const ben = (await signed.json()) as { actor: string; token: string };
    await booked(ben.actor, 10_000_000, "answer-2");
    // The bag's door pays only the session's address, never an invoice a step names.
    await assert.rejects(strut.payouts.of(ben.actor).withdraw({ msat: 2_000_000, invoice: "lnbc1" } as never), /^PayoutError: no_address: /);
    const asked = await call(ben.token, "acme/earn/withdraw", { msat: 2_000_000 });
    assert.match(asked.error ?? "", /no_address: .*host asks you for a Lightning invoice/);
    // The host page's: an address and an amount, signed by the key that signed them in.
    const wc = await challenge();
    const to = { address: "ben@wallet.example", msat: 2_000_000 };
    const res = await req("/visitors/withdraw", {
      method: "POST",
      headers: { ...json, authorization: `Bearer ${ben.token}` },
      body: JSON.stringify({ challenge: wc, ...(await p256Sign(key, payoutMessage(wc, to))), ...to }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.deepEqual([body["state"], body["msat"]], ["settled", 2_000_000]);
    const me = (await call(ben.token, "acme/earn/me")).result as { balance: Record<string, number>; payout: Record<string, unknown> };
    assert.equal(me.balance["totalMsat"], 10_000_000 - 2_000_000 - (body["feeMsat"] as number));
    assert.deepEqual([me.payout["on"], me.payout["to"]], [true, "lightning"]);
  });
});
