/**
 * The payer for the Sphinx daemon against a stand-in daemon whose POST /pay
 * behaves as stakwork/sphinx#428 built it: the pay token only, the LSP's fee
 * floor refused below it, a wait then `pending`, idempotent per payment hash
 * (only a failed one is paid again), `failed` with the LSP's words, and its
 * refusals before sending. The NWC payer is in nwc.test.ts, beside its
 * stand-in relay.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { decodeBolt11, encodeBolt11 } from "./bolt11.js";
import { LightningError } from "./lightning.js";
import { SphinxDaemonPayer, defaultMaxFeeMsat, lspFeeFloorMsat, payerFor } from "./payer.js";

const PAY = "pay-token-1";
const RECEIVE = "receive-token-1";

interface Pay {
  hash: string;
  msat: number;
  state: "pending" | "settled" | "failed";
  fee_msat: number;
  preimage?: string;
  error?: string;
  attempts: number;
}

/** POST /pay as the daemon answers it. Each attempt's outcome is queued. */
class StandIn {
  server!: Server;
  url = "";
  pays = new Map<string, Pay>();
  /** Outcomes for the next attempts that go out: settled, failed, or held pending. */
  outcomes: Array<"settled" | "failed" | "pending"> = [];
  requests: Array<{ auth: string | undefined; body: Record<string, unknown> }> = [];
  ownHashes = new Set<string>();
  /** What GET /balance answers; undefined: no such route. */
  balanceMsat: number | undefined = undefined;
  /** The account's own address GET /balance gives beside it; undefined: an older daemon, which gives none. */
  balanceAddress: string | undefined = undefined;
  /** How many times GET /balance was asked. */
  balanceReads = 0;

  async start() {
    this.server = createServer(async (req, res) => {
      const body = (await readBody(req)) as Record<string, unknown>;
      const send = (status: number, b: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(b));
      };
      if (req.method === "GET" && req.url === "/balance") {
        this.balanceReads++;
        if (this.balanceMsat === undefined) return send(404, { error: "no route GET /balance", code: "not_found" });
        return send(200, { msat: this.balanceMsat, ...(this.balanceAddress ? { address: this.balanceAddress } : {}) });
      }
      this.requests.push({ auth: req.headers.authorization, body });
      if (req.method !== "POST" || req.url !== "/pay") return send(404, { error: `no route ${req.method} ${req.url}`, code: "not_found" });
      if (req.headers.authorization === `Bearer ${RECEIVE}`) return send(403, { error: "the receive token may not pay", code: "forbidden" });
      if (req.headers.authorization !== `Bearer ${PAY}`) return send(401, { error: "unauthorized", code: "unauthorized" });
      let inv;
      try {
        inv = decodeBolt11(String(body["invoice"]));
      } catch {
        return send(400, { error: "invoice is not a BOLT11 invoice", code: "bad_request" });
      }
      if (!inv.msat) return send(400, { error: "the invoice names no amount: the daemon pays only an invoice with one", code: "bad_request" });
      const had = this.pays.get(inv.paymentHash);
      if (had && had.state !== "failed") return send(200, this.answer(had));
      if (this.ownHashes.has(inv.paymentHash)) return send(400, { error: "the invoice is the account's own", code: "own_invoice" });
      if (inv.expiresAt * 1000 <= Date.now()) return send(400, { error: `the invoice expired at ${inv.expiresAt}`, code: "expired" });
      const max = body["max_fee_msat"];
      if (typeof max === "number" && max < lspFeeFloorMsat(inv.msat)) {
        return send(400, { error: `max_fee_msat ${max} is below the LSP's own fee limit for ${inv.msat} msat, ${lspFeeFloorMsat(inv.msat)}`, code: "max_fee_too_low" });
      }
      const p: Pay = had ?? { hash: inv.paymentHash, msat: inv.msat, state: "pending", fee_msat: 0, attempts: 0 };
      p.attempts++;
      p.state = "pending";
      delete p.error;
      this.pays.set(p.hash, p);
      const outcome = this.outcomes.shift() ?? "settled";
      if (outcome === "settled") this.settle(p.hash);
      if (outcome === "failed") {
        p.state = "failed";
        p.error = "not enough balance";
      }
      send(200, this.answer(p));
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  settle(hash: string, preimage?: string) {
    const p = this.pays.get(hash)!;
    p.state = "settled";
    p.fee_msat = 1200;
    if (preimage) p.preimage = preimage;
  }

  answer(p: Pay) {
    return { payment_hash: p.hash, state: p.state, fee_msat: p.state === "settled" ? p.fee_msat : 0, ...(p.preimage ? { preimage: p.preimage } : {}), ...(p.error && p.state === "failed" ? { error: p.error } : {}) };
  }

  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      resolve(text ? JSON.parse(text) : {});
    });
  });
}

const code = (c: LightningError["code"], walletCode?: string) => (err: unknown) => err instanceof LightningError && err.code === c && (walletCode === undefined || err.walletCode === walletCode);

/** An invoice for `msat` with a preimage the test knows. */
function invoice(msat: number, opts: { expirySecs?: number; timestamp?: number } = {}) {
  const preimage = randomBytes(32).toString("hex");
  const hash = createHash("sha256").update(Buffer.from(preimage, "hex")).digest("hex");
  return { hash, preimage, invoice: encodeBolt11({ msat, paymentHash: hash, expirySecs: opts.expirySecs ?? 600, ...(opts.timestamp ? { timestamp: opts.timestamp } : {}) }) };
}

describe("the fee floor", () => {
  it("is the LSP's: 0.5% of the amount, or 5 sats when that is more", () => {
    assert.equal(lspFeeFloorMsat(1_000_000), 5000, "1 000 sats");
    assert.equal(lspFeeFloorMsat(10_000_000), 50_000, "10 000 sats");
    assert.equal(lspFeeFloorMsat(1_000_001), 5000);
    assert.equal(lspFeeFloorMsat(10_000_333), 50_001, "floored, as the daemon floors");
    assert.equal(defaultMaxFeeMsat(10_000_000), 50_000, "the default cap is the floor");
  });
});

describe("SphinxDaemonPayer", () => {
  const daemon = new StandIn();
  let payer: SphinxDaemonPayer;
  before(() => daemon.start());
  after(() => daemon.stop());
  beforeEach(() => {
    daemon.pays.clear();
    daemon.outcomes = [];
    daemon.requests = [];
    daemon.balanceMsat = undefined;
    daemon.balanceAddress = undefined;
    daemon.balanceReads = 0;
    payer = new SphinxDaemonPayer({ url: daemon.url, payToken: PAY });
  });

  it("reads its own LSP off the address GET /balance gives, and keeps it once known; an older daemon gives none", async () => {
    daemon.balanceMsat = 1_000_000;
    assert.equal(await payer.lsp(), undefined, "no address: no LSP");
    assert.equal(await payer.lsp(), undefined);
    assert.equal(daemon.balanceReads, 2, "not known is asked again");
    const lsp = `03${"b".repeat(64)}`;
    daemon.balanceAddress = `02${"a".repeat(64)}_${lsp}_1099511627776`;
    assert.equal(await payer.lsp(), lsp);
    daemon.balanceAddress = undefined;
    assert.equal(await payer.lsp(), lsp, "kept: the account never moves to another LSP");
    assert.equal(daemon.balanceReads, 3);
    // A daemon that does not answer the balance says no LSP.
    daemon.balanceMsat = undefined;
    assert.equal(await new SphinxDaemonPayer({ url: daemon.url, payToken: PAY }).lsp(), undefined);
  });

  it("names its wallet by the daemon's URL, never a credential", () => {
    assert.equal(payer.id, `sphinx:${daemon.url}`);
    assert.ok(!payer.id.includes(PAY));
  });

  it("the fee booked is the one taken: the mixer skips it when the balance less the amount does not cover it", async () => {
    // 2 000 sats held, 1 999 asked: 1 sat left, the 1.2-sat routing fee is not taken.
    daemon.balanceMsat = 2_000_000;
    const tight = invoice(1_999_000);
    const out = await payer.pay({ invoice: tight.invoice, maxFeeMsat: 10_000 });
    assert.deepEqual([out.state, out.feeMsat, out.routingFeeMsat, out.balanceBeforeMsat], ["settled", 0, 1200, 2_000_000]);
    // Room for it: booked as reported.
    const roomy = invoice(1_000_000);
    const ok = await payer.pay({ invoice: roomy.invoice, maxFeeMsat: 10_000 });
    assert.deepEqual([ok.feeMsat, ok.routingFeeMsat], [1200, undefined]);
    // A pending one read later is judged on the balance before it went, never a fresh read.
    daemon.outcomes.push("pending");
    const later = invoice(1_999_000);
    const first = await payer.pay({ invoice: later.invoice, maxFeeMsat: 10_000 });
    daemon.balanceMsat = 50_000_000;
    daemon.settle(later.hash);
    const read = await payer.status({ invoice: later.invoice, paymentHash: later.hash, maxFeeMsat: 10_000, balanceBeforeMsat: first.balanceBeforeMsat! });
    assert.deepEqual([read.feeMsat, read.routingFeeMsat], [0, 1200]);
    // No balance to read: the reported fee is booked.
    daemon.balanceMsat = undefined;
    const blind = invoice(1_999_000);
    assert.equal((await payer.pay({ invoice: blind.invoice, maxFeeMsat: 10_000 })).feeMsat, 1200);
  });

  it("pays with the pay token and the cap, and reads settled with its fee and a proven preimage", async () => {
    const inv = invoice(10_000_000);
    daemon.outcomes.push("pending");
    const first = await payer.pay({ invoice: inv.invoice, maxFeeMsat: 50_000 });
    assert.deepEqual(first, { paymentHash: inv.hash, state: "pending", feeMsat: 0 });
    assert.deepEqual(daemon.requests[0], { auth: `Bearer ${PAY}`, body: { invoice: inv.invoice, max_fee_msat: 50_000 } });
    daemon.settle(inv.hash, inv.preimage);
    const read = await payer.status({ invoice: inv.invoice, paymentHash: inv.hash, maxFeeMsat: 50_000 });
    assert.deepEqual(read, { paymentHash: inv.hash, state: "settled", feeMsat: 1200, preimage: inv.preimage });
    assert.equal(daemon.pays.get(inv.hash)!.attempts, 1, "reading a pending payment pays nothing again");
    // Settled answers as settled however often it is asked.
    assert.equal((await payer.pay({ invoice: inv.invoice, maxFeeMsat: 50_000 })).state, "settled");
    assert.equal(daemon.pays.get(inv.hash)!.attempts, 1);
  });

  it("failed carries the LSP's words; paying a failed one again tries again", async () => {
    const inv = invoice(2_000_000);
    daemon.outcomes.push("failed");
    assert.deepEqual(await payer.pay({ invoice: inv.invoice, maxFeeMsat: 10_000 }), { paymentHash: inv.hash, state: "failed", feeMsat: 0, error: "not enough balance" });
    const again = await payer.status({ invoice: inv.invoice, paymentHash: inv.hash, maxFeeMsat: 10_000 });
    assert.equal(again.state, "settled");
    assert.equal(daemon.pays.get(inv.hash)!.attempts, 2);
  });

  it("a preimage that does not hash to the payment is not kept", async () => {
    const inv = invoice(2_000_000);
    daemon.outcomes.push("pending");
    await payer.pay({ invoice: inv.invoice, maxFeeMsat: 10_000 });
    daemon.settle(inv.hash, "ab".repeat(32));
    const read = await payer.status({ invoice: inv.invoice, paymentHash: inv.hash, maxFeeMsat: 10_000 });
    assert.equal(read.state, "settled");
    assert.equal(read.preimage, undefined);
  });

  it("refusals before sending throw with the daemon's code: fee floor, own invoice, expired, not an invoice", async () => {
    const inv = invoice(10_000_000);
    await assert.rejects(payer.pay({ invoice: inv.invoice, maxFeeMsat: 5000 }), code("wallet_refused", "max_fee_too_low"));
    const own = invoice(10_000);
    daemon.ownHashes.add(own.hash);
    await assert.rejects(payer.pay({ invoice: own.invoice, maxFeeMsat: 5000 }), code("wallet_refused", "own_invoice"));
    const old = invoice(10_000, { timestamp: 1_700_000_000, expirySecs: 60 });
    await assert.rejects(payer.pay({ invoice: old.invoice, maxFeeMsat: 5000 }), code("wallet_refused", "expired"));
    await assert.rejects(payer.pay({ invoice: "lnbc1nope", maxFeeMsat: 5000 }), code("wallet_refused", "bad_request"));
    assert.equal(daemon.pays.size, 0, "nothing went out");
    await assert.rejects(payer.pay({ invoice: inv.invoice, maxFeeMsat: -1 }), code("bad_request"));
  });

  it("the receive token cannot pay; a daemon that is not there is wallet_unavailable", async () => {
    const withReceive = new SphinxDaemonPayer({ url: daemon.url, payToken: RECEIVE });
    await assert.rejects(withReceive.pay({ invoice: invoice(10_000).invoice, maxFeeMsat: 5000 }), code("wallet_unauthorized", "forbidden"));
    const gone = new SphinxDaemonPayer({ url: "http://127.0.0.1:1", payToken: PAY, timeoutMs: 1000 });
    await assert.rejects(gone.pay({ invoice: invoice(10_000).invoice, maxFeeMsat: 5000 }), (e: unknown) => code("wallet_unavailable")(e) && !(e as Error).message.includes(PAY));
  });

  it("payerFor: only a wallet with a pay credential makes one", () => {
    assert.equal(payerFor({ provider: "sphinx", url: daemon.url, token: RECEIVE }), null);
    assert.equal(payerFor({ provider: "sphinx", url: daemon.url, token: RECEIVE, payToken: PAY })?.provider, "sphinx");
    const nwc = `nostr+walletconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${"b".repeat(64)}`;
    assert.equal(payerFor({ provider: "nwc", url: nwc }), null);
    assert.equal(payerFor({ provider: "nwc", url: nwc, payUrl: nwc.replace("b".repeat(64), "c".repeat(64)) })?.provider, "nwc");
  });
});

// ── keysend, for a worker's payout (plans/human-steps.md §8.2) ──────────────

interface Keysend {
  id: string;
  address: string;
  msat: number;
  state: "pending" | "settled" | "failed";
  fee_msat: number;
  payment_hash?: string;
  preimage?: string;
  error?: string;
  /** Pending only: what the daemon knows of why. */
  reason?: string;
  sent: number;
}

const ADDRESS_RE = /^(0[23][0-9a-f]{64})_(0[23][0-9a-f]{64})_(\d+)$/;

/** `POST /keysend` and `GET /keysend/:id` as §8.2 writes them down for the
 *  treasury daemon (specs/LIGHTNING.md): the pay token only; idempotent on
 *  the caller's id — the same id again answers that payment as it stands
 *  and never sends again, a failed one included; the id written before it
 *  sends, so a GET of one it never took is `404 not_found`; refusals before
 *  sending (`bad_request`, `own_address`, `max_fee_too_low`) are 400s. */
class KeysendDaemon {
  server!: Server;
  url = "";
  sends = new Map<string, Keysend>();
  outcomes: Array<"settled" | "failed" | "pending"> = [];
  requests: Array<{ method: string; path: string; auth: string | undefined; body: Record<string, unknown> }> = [];
  /** The account's own address. */
  own = `02${"9".repeat(64)}_03${"8".repeat(64)}_7`;
  /** False: a daemon from before these routes. */
  routes = true;
  /** What GET answers next, once, in place of the truth. */
  next: { status: number; body: unknown } | null = null;
  /** False: a daemon that keysends but predates `POST /keysend/:id/cancel`. */
  cancelRoute = true;
  /** Pending keysends the LSP still holds: a cancel of one fails it for good. */
  held = new Set<string>();
  /** Pending keysends the daemon did not send async: it cannot cancel them. */
  notAsync = new Set<string>();

  async start() {
    this.server = createServer(async (req, res) => {
      const body = (await readBody(req)) as Record<string, unknown>;
      const path = req.url ?? "/";
      this.requests.push({ method: req.method ?? "", path, auth: req.headers.authorization, body });
      const send = (status: number, b: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(b));
      };
      const isPost = req.method === "POST" && path === "/keysend";
      const get = req.method === "GET" ? /^\/keysend\/([0-9a-f]{64})$/.exec(path) : null;
      const cancel = req.method === "POST" && this.cancelRoute ? /^\/keysend\/([0-9a-f]{64})\/cancel$/.exec(path) : null;
      if (!this.routes || (!isPost && !get && !cancel)) return send(404, { error: `no route ${req.method} ${path}`, code: "not_found" });
      if (req.headers.authorization !== `Bearer ${PAY}`) return send(req.headers.authorization === `Bearer ${RECEIVE}` ? 403 : 401, { error: "the pay token alone keysends", code: "forbidden" });
      if (this.next) {
        const n = this.next;
        this.next = null;
        return send(n.status, n.body);
      }
      if (get) {
        const k = this.sends.get(get[1]!);
        return k ? send(200, this.answer(k)) : send(404, { error: `no keysend ${get[1]}`, code: "not_found" });
      }
      if (cancel) {
        const k = this.sends.get(cancel[1]!);
        if (!k) return send(404, { error: `no keysend ${cancel[1]}`, code: "not_found" });
        if (k.state === "pending") {
          if (this.notAsync.has(k.id)) return send(409, { error: "this keysend was not sent async: the LSP holds nothing to cancel", code: "not_cancellable" });
          if (this.held.has(k.id)) {
            k.state = "failed";
            k.error = "cancelled: the payer cancelled it before it was paid";
          } else k.reason = "cancel_too_late: the LSP had already taken the payment for paying";
        }
        return send(200, { ...this.answer(k), cancelled: k.state === "failed" && /^cancelled:/.test(k.error ?? "") });
      }
      const id = body["id"];
      const address = body["address"];
      const msat = body["msat"];
      const max = body["max_fee_msat"];
      if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) return send(400, { error: "id is 64 hex", code: "bad_request" });
      const had = this.sends.get(id);
      if (had) return send(200, this.answer(had));
      if (typeof address !== "string" || !ADDRESS_RE.test(address)) return send(400, { error: "address is not a Sphinx address", code: "bad_request" });
      if (typeof msat !== "number" || !Number.isSafeInteger(msat) || msat <= 0) return send(400, { error: "msat is a whole number above 0", code: "bad_request" });
      if (address === this.own) return send(400, { error: "the address is the account's own", code: "own_address" });
      if (typeof max !== "number" || max < lspFeeFloorMsat(msat)) return send(400, { error: `max_fee_msat is below the LSP's own limit for ${msat} msat`, code: "max_fee_too_low" });
      const k: Keysend = { id, address, msat, state: "pending", fee_msat: 0, sent: 1 };
      this.sends.set(id, k);
      const outcome = this.outcomes.shift() ?? "settled";
      if (outcome === "settled") this.settle(id);
      if (outcome === "failed") {
        k.state = "failed";
        k.error = "no route found";
      }
      send(200, this.answer(k));
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Settled within one mixer: no fee, a preimage that hashes to the payment. */
  settle(id: string, o: { fee?: number; preimage?: string } = {}) {
    const k = this.sends.get(id)!;
    const preimage = randomBytes(32).toString("hex");
    k.state = "settled";
    k.fee_msat = o.fee ?? 0;
    k.payment_hash = createHash("sha256").update(Buffer.from(preimage, "hex")).digest("hex");
    k.preimage = o.preimage ?? preimage;
  }

  answer(k: Keysend) {
    return {
      id: k.id,
      state: k.state,
      fee_msat: k.state === "settled" ? k.fee_msat : 0,
      ...(k.payment_hash ? { payment_hash: k.payment_hash } : {}),
      ...(k.preimage && k.state === "settled" ? { preimage: k.preimage } : {}),
      ...(k.error && k.state === "failed" ? { error: k.error } : {}),
      ...(k.reason && k.state === "pending" ? { reason: k.reason } : {}),
    };
  }

  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }
}

describe("SphinxDaemonPayer: keysend to a worker's Sphinx address (plans/human-steps.md §8.2)", () => {
  const daemon = new KeysendDaemon();
  let payer: SphinxDaemonPayer;
  const id = (n: number) => n.toString(16).padStart(64, "0");
  const address = `02${"a".repeat(64)}_03${"b".repeat(64)}_1099511627776`;
  before(() => daemon.start());
  after(() => daemon.stop());
  beforeEach(() => {
    daemon.sends.clear();
    daemon.outcomes = [];
    daemon.requests = [];
    daemon.routes = true;
    daemon.next = null;
    daemon.cancelRoute = true;
    daemon.held.clear();
    daemon.notAsync.clear();
    payer = new SphinxDaemonPayer({ url: daemon.url, payToken: PAY });
  });

  it("sends the amount to the address once per id, with the pay token and the cap; the same id again only answers", async () => {
    const out = await payer.keysend({ id: id(1), address, msat: 2_000_000, maxFeeMsat: 10_000 });
    const k = daemon.sends.get(id(1))!;
    assert.deepEqual(out, { id: id(1), state: "settled", feeMsat: 0, paymentHash: k.payment_hash, preimage: k.preimage });
    assert.deepEqual(daemon.requests[0], { method: "POST", path: "/keysend", auth: `Bearer ${PAY}`, body: { id: id(1), address, msat: 2_000_000, max_fee_msat: 10_000 } });
    const again = await payer.keysend({ id: id(1), address, msat: 2_000_000, maxFeeMsat: 10_000 });
    assert.deepEqual(again, out);
    assert.equal(k.sent, 1, "one id is sent once");
    // A failed one stays failed under its id: a new try is a new id.
    daemon.outcomes.push("failed");
    assert.deepEqual(await payer.keysend({ id: id(2), address, msat: 2_000_000, maxFeeMsat: 10_000 }), { id: id(2), state: "failed", feeMsat: 0, error: "no route found" });
    assert.equal((await payer.keysend({ id: id(2), address, msat: 2_000_000, maxFeeMsat: 10_000 })).state, "failed");
    assert.equal(daemon.sends.get(id(2))!.sent, 1);
  });

  it("GET reads one without sending: pending, then settled with the fee the LSP charged and a preimage only when it proves the payment", async () => {
    daemon.outcomes.push("pending");
    assert.deepEqual(await payer.keysend({ id: id(3), address, msat: 1_000_000, maxFeeMsat: 5_000 }), { id: id(3), state: "pending", feeMsat: 0 });
    assert.deepEqual(await payer.keysendStatus({ id: id(3) }), { id: id(3), state: "pending", feeMsat: 0 });
    daemon.settle(id(3), { fee: 1_200, preimage: "ab".repeat(32) });
    const read = await payer.keysendStatus({ id: id(3) });
    assert.deepEqual(read, { id: id(3), state: "settled", feeMsat: 1_200, paymentHash: daemon.sends.get(id(3))!.payment_hash }, "a preimage that does not hash to it is not kept");
    assert.deepEqual(daemon.requests.map((r) => `${r.method} ${r.path}`), ["POST /keysend", `GET /keysend/${id(3)}`, `GET /keysend/${id(3)}`]);
    assert.equal(daemon.sends.get(id(3))!.sent, 1);
  });

  it("cancel: one the LSP still holds is failed for good; one it had taken stays pending with why, on the cancel and on the read after; never sends", async () => {
    daemon.outcomes.push("pending", "pending");
    await payer.keysend({ id: id(20), address, msat: 1_000_000, maxFeeMsat: 5_000 });
    await payer.keysend({ id: id(21), address, msat: 1_000_000, maxFeeMsat: 5_000 });
    daemon.held.add(id(20));
    assert.deepEqual(await payer.keysendCancel({ id: id(20) }), { id: id(20), state: "failed", feeMsat: 0, error: "cancelled: the payer cancelled it before it was paid" });
    assert.deepEqual(daemon.requests.at(-1), { method: "POST", path: `/keysend/${id(20)}/cancel`, auth: `Bearer ${PAY}`, body: {} });
    // asked again: it stands
    assert.equal((await payer.keysendCancel({ id: id(20) })).state, "failed");
    const late = await payer.keysendCancel({ id: id(21) });
    assert.deepEqual(late, { id: id(21), state: "pending", feeMsat: 0, error: "cancel_too_late: the LSP had already taken the payment for paying" });
    assert.deepEqual(await payer.keysendStatus({ id: id(21) }), late, "a read says why it is still pending");
    // a send's own answer never carries the daemon's reason: it goes to the worker
    assert.deepEqual(await payer.keysend({ id: id(21), address, msat: 1_000_000, maxFeeMsat: 5_000 }), { id: id(21), state: "pending", feeMsat: 0 });
    daemon.settle(id(21));
    assert.equal((await payer.keysendCancel({ id: id(21) })).state, "settled");
    assert.deepEqual([daemon.sends.get(id(20))!.sent, daemon.sends.get(id(21))!.sent], [1, 1]);
  });

  it("cancel: an id never taken is failed; a daemon that predates the cancel is no_keysend_cancel; one not sent async is not_cancellable", async () => {
    assert.deepEqual(await payer.keysendCancel({ id: id(22) }), { id: id(22), state: "failed", feeMsat: 0, error: "the daemon never took this payment" });
    daemon.outcomes.push("pending");
    await payer.keysend({ id: id(23), address, msat: 1_000_000, maxFeeMsat: 5_000 });
    daemon.notAsync.add(id(23));
    await assert.rejects(payer.keysendCancel({ id: id(23) }), code("wallet_refused", "not_cancellable"));
    daemon.cancelRoute = false;
    await assert.rejects(payer.keysendCancel({ id: id(23) }), code("wallet_refused", "no_keysend_cancel"));
    assert.equal((await payer.keysendStatus({ id: id(23) })).state, "pending", "the keysend routes still answer");
    await assert.rejects(payer.keysendCancel({ id: "nope" }), code("bad_request"));
  });

  it("an id the daemon never took reads as failed: it writes the id before it sends", async () => {
    assert.deepEqual(await payer.keysendStatus({ id: id(4) }), { id: id(4), state: "failed", feeMsat: 0, error: "the daemon never took this payment" });
  });

  it("refusals before sending throw with the daemon's code: a cap under the LSP's limit, the account's own address, a bad request", async () => {
    await assert.rejects(payer.keysend({ id: id(5), address, msat: 10_000_000, maxFeeMsat: 5_000 }), code("wallet_refused", "max_fee_too_low"));
    await assert.rejects(payer.keysend({ id: id(6), address: daemon.own, msat: 1_000_000, maxFeeMsat: 5_000 }), code("wallet_refused", "own_address"));
    await assert.rejects(payer.keysend({ id: id(7), address: "not-an-address", msat: 1_000_000, maxFeeMsat: 5_000 }), code("wallet_refused", "bad_request"));
    assert.equal(daemon.sends.size, 0, "nothing went out");
    // Checked before asking.
    const asked = daemon.requests.length;
    await assert.rejects(payer.keysend({ id: "nope", address, msat: 1_000_000, maxFeeMsat: 5_000 }), code("bad_request"));
    await assert.rejects(payer.keysend({ id: id(8), address, msat: 0, maxFeeMsat: 5_000 }), code("bad_request"));
    await assert.rejects(payer.keysendStatus({ id: "nope" }), code("bad_request"));
    assert.equal(daemon.requests.length, asked);
  });

  it("a daemon without the routes is no_keysend, on the send and on the read; the receive token cannot keysend", async () => {
    daemon.routes = false;
    await assert.rejects(payer.keysend({ id: id(9), address, msat: 1_000_000, maxFeeMsat: 5_000 }), code("wallet_refused", "no_keysend"));
    await assert.rejects(payer.keysendStatus({ id: id(9) }), code("wallet_refused", "no_keysend"));
    daemon.routes = true;
    const withReceive = new SphinxDaemonPayer({ url: daemon.url, payToken: RECEIVE });
    await assert.rejects(withReceive.keysend({ id: id(9), address, msat: 1_000_000, maxFeeMsat: 5_000 }), code("wallet_unauthorized"));
  });

  it("an answer for another id, or in a state it does not know, is not believed", async () => {
    daemon.next = { status: 200, body: { id: id(11), state: "settled", fee_msat: 0 } };
    await assert.rejects(payer.keysendStatus({ id: id(10) }), code("wallet_bad_answer"));
    daemon.next = { status: 200, body: { id: id(10), state: "maybe" } };
    await assert.rejects(payer.keysendStatus({ id: id(10) }), code("wallet_bad_answer"));
  });

  it("NWC cannot keysend to a Sphinx address: its payer has no keysend", () => {
    const nwc = `nostr+walletconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${"b".repeat(64)}`;
    const p = payerFor({ provider: "nwc", url: nwc, payUrl: nwc.replace("b".repeat(64), "c".repeat(64)) })!;
    assert.equal(p.keysend, undefined);
    assert.equal(p.keysendStatus, undefined);
    assert.equal(typeof payerFor({ provider: "sphinx", url: daemon.url, token: RECEIVE, payToken: PAY })!.keysend, "function");
  });
});
