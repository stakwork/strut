/**
 * The PAYER (plans/paid-runs.md §9, "The payer"): the one thing in strut that
 * moves sats out. Built from the wallet's PAY credential — the Sphinx
 * daemon's pay token, or an NWC connection that may pay — and nothing else
 * holds that credential.
 *
 * Never on the services bag, never handed to a step. createStrut holds ONE
 * (`strut.payments.payer()`), and exactly three doors call it:
 * `POST /earnings/withdraw` (§8, withdrawals.ts), an accepted
 * `remote/buy-credit` proposal (§10), and a worker's own `<package>/withdraw`
 * inside the payout settings (plans/human-steps.md §8.2, payouts.ts). With
 * no pay credential `payer()` is null and each says so: a server can sell
 * without paying.
 *
 * Two calls: `pay` an invoice, and `status` — where a payment that answered
 * `pending` stands now. Every answer is `{ state: settled | pending | failed }`
 * with the fee; a refusal before anything was sent (not an invoice, the
 * wallet's own, expired, a fee cap the wallet cannot keep, no balance)
 * throws a `LightningError` carrying the wallet's own code. And for a
 * worker's payout, `keysend` an amount to a Sphinx address and
 * `keysendStatus`, which only reads (the daemon's; NWC has no route hints).
 * And a Sphinx INVITE for a new worker (plans/human-steps.md §5.8): the
 * daemon pays the mixer for it, so it is the pay token's too — `invite`,
 * `invites` and `cancelInvite`, which only the staff's `/tasks/invites`
 * routes call (src/payments/invites.ts).
 */

import { createHash } from "node:crypto";
import { httpCapability, type HttpCapability, type HttpResponse } from "../capabilities.js";
import { decodeBolt11 } from "./bolt11.js";
import { lspFeeFloorMsat } from "./fee.js";
import { LightningError, checkPaymentHash } from "./lightning.js";
import { NwcClient, type NwcSocketFactory } from "./nwc.js";
import { parseNwcUrl } from "./nwc-url.js";
import type { WalletCredentials } from "./settings.js";
import { daemonUrl } from "./sphinx-daemon.js";

export type PaymentState = "settled" | "pending" | "failed";

export interface PayResult {
  /** hex, 64. */
  paymentHash: string;
  state: PaymentState;
  /** The fee the WALLET was charged beyond the invoice: what the books
   *  record. 0 unless settled. */
  feeMsat: number;
  /** The routing fee the wallet reported, when it is not what it was
   *  charged (the Sphinx mixer skips the fee when too little is left). */
  routingFeeMsat?: number;
  /** Proof of payment, once settled, when the wallet gave one that hashes
   *  to the payment hash. */
  preimage?: string;
  /** `failed`: the wallet's words. `pending`: why it is not known yet, when
   *  there is a reason. */
  error?: string;
  /** What the wallet held just before this payment was sent, when the
   *  payer read it: a later `status` hands it back, so the fee booked is
   *  the one taken. */
  balanceBeforeMsat?: number;
}

export interface PayRequest {
  /** BOLT11, with an amount. */
  invoice: string;
  /** The routing fee the payment may cost at most (see `capsFee`). */
  maxFeeMsat: number;
  /** `status` only: what the first `pay` answered as `balanceBeforeMsat`. */
  balanceBeforeMsat?: number;
}

/** A keysend to a Sphinx address (plans/human-steps.md §8.2). */
export interface KeysendRequest {
  /** The caller's key, 64 hex: the same id again never sends again. */
  id: string;
  /** `<pubkey>_<lsp_pubkey>_<scid>`. */
  address: string;
  /** What the address receives. */
  msat: number;
  /** The routing fee it may cost at most. */
  maxFeeMsat: number;
}

/** What a keysend's wallet says, as `pay` and `status` answer. */
export interface KeysendResult {
  id: string;
  state: PaymentState;
  /** The fee the wallet was charged: 0 unless settled. */
  feeMsat: number;
  /** Once the wallet knows it. */
  paymentHash?: string;
  /** Once settled, when it hashes to the payment hash. */
  preimage?: string;
  /** `failed`: the wallet's words. `pending`, on a read or a cancel: why it
   *  is not known yet, when the wallet says (the daemon's `reason`). */
  error?: string;
}

export interface Payer {
  readonly provider: "sphinx" | "nwc";
  /** Which wallet this is — `sphinx:<daemon url>`, `nwc:<wallet pubkey>` —
   *  never a credential. A payment is read again only through the payer it
   *  went out through: another wallet does not know it. */
  readonly id: string;
  /** Whether the wallet keeps `maxFeeMsat`. The daemon does (and refuses one
   *  below its LSP's own limit, `minFeeMsat`); NWC's `pay_invoice` takes no
   *  cap, so the wallet's own limit applies and the fee is reported after. */
  readonly capsFee: boolean;
  /** The smallest cap the wallet takes for an invoice of `msat`. */
  minFeeMsat(msat: number): number;
  /** The LSP the wallet's own Sphinx account is on (its pubkey, hex), read
   *  off the address the daemon's `GET /balance` gives; undefined when it
   *  gives none (an older daemon), does not answer, or this is no daemon. A
   *  keysend to an address on it is paid inside the LSP's mixer, with no
   *  routing fee, and the daemon takes any cap (`OWN_LSP_FEE_MSAT`). */
  lsp?(): Promise<string | undefined>;
  /** Pay an invoice. `pending`: sent, no answer yet — read it with `status`. */
  pay(req: PayRequest): Promise<PayResult>;
  /** Where a payment stands now: one that answered `pending`, or one whose
   *  pay call never answered. With the daemon this POSTs the invoice again
   *  (its pay is idempotent per payment hash: a settled or pending one is
   *  read, only a FAILED one is paid again); with NWC it looks it up. */
  status(req: PayRequest & { paymentHash: string }): Promise<PayResult>;
  /** Send `msat` to a Sphinx address, once per `id`: the same id again
   *  answers that payment as it stands, a failed one included. Absent: this
   *  wallet cannot keysend to an address (NWC's `pay_keysend` takes no route
   *  hints, and a Sphinx account is reached only through its LSP's). A
   *  daemon without the route throws `wallet_refused` with walletCode
   *  `no_keysend`. */
  keysend?(req: KeysendRequest): Promise<KeysendResult>;
  /** Where a keysend stands, by its id, without ever sending. An id the
   *  wallet never took is `failed`: the daemon writes the id before it sends. */
  keysendStatus?(req: { id: string }): Promise<KeysendResult>;
  /** Ask the wallet to cancel a pending keysend it still holds, by its id;
   *  never sends. The answer is the keysend as it stands after: `failed`
   *  with `cancelled: …` (nothing was paid under it and nothing can be),
   *  `settled`, or still `pending` (`error` says why: the wallet had taken
   *  it for paying, or has not answered the cancel). The wallet keeps the
   *  cancel and asks it again by itself until the keysend ends, so once is
   *  enough. An id the wallet never took is `failed`. A daemon without the
   *  route throws `wallet_refused` with walletCode `no_keysend_cancel`; a
   *  keysend it cannot cancel, `not_cancellable`. */
  keysendCancel?(req: { id: string }): Promise<KeysendResult>;
  /** A Sphinx invite for a new worker, `sats` their starting balance (the
   *  mixer's price is paid on top). The daemon's alone; one without the
   *  route throws `wallet_refused` with walletCode `no_invites`. */
  invite?(req: { sats: number }): Promise<WalletInvite>;
  /** Every invite the daemon keeps. */
  invites?(): Promise<WalletInvite[]>;
  /** Cancel an invite: where it stands after. One the daemon does not know
   *  throws `wallet_refused` with walletCode `not_found`. */
  cancelInvite?(req: { code: string }): Promise<{ code: string; status: InviteStatus }>;
}

/** The walletCode a payer throws for a daemon with no invite routes. */
export const NO_INVITES = "no_invites";

/** A worker invite's state at the daemon (plans/human-steps.md §5.8):
 *  `sending` while it pays the mixer for it, `ready` to be used, `failed`
 *  when that payment failed, `used` once a new account took it,
 *  `cancelled` by staff. */
export const INVITE_STATUSES = ["sending", "ready", "failed", "used", "cancelled"] as const;
export type InviteStatus = (typeof INVITE_STATUSES)[number];

/** One invite, as the daemon keeps it. */
export interface WalletInvite {
  code: string;
  /** The Sphinx invite, `sphinx.chat://?action=i&d=…&c=…`, when the daemon
   *  gave one. */
  link?: string;
  /** The new account's starting balance; the mixer's price was on top. */
  sats: number;
  status: InviteStatus;
  /** ISO, when the daemon said. */
  createdAt?: string;
}

/** The walletCode a payer throws for a wallet with no keysend route. */
export const NO_KEYSEND = "no_keysend";
/** …and for a daemon that keysends but has no cancel route. */
export const NO_KEYSEND_CANCEL = "no_keysend_cancel";

// ── the fee (fee.ts) ──────────────────────────────────────────────────────

export { defaultMaxFeeMsat, lspFeeFloorMsat } from "./fee.js";

const SPHINX_ADDRESS = /^(0[23][0-9a-f]{64})_(0[23][0-9a-f]{64})_(\d+)$/;

/** A Sphinx address's LSP pubkey (33 bytes, hex), the middle of
 *  `<pubkey>_<lsp_pubkey>_<scid>`, or undefined when it is not one. */
export function sphinxAddressLsp(address: string): string | undefined {
  return SPHINX_ADDRESS.exec(address.trim().toLowerCase())?.[2];
}

const sha256hex = (hexIn: string) => createHash("sha256").update(Buffer.from(hexIn, "hex")).digest("hex");

/** A preimage the wallet gave, kept only when it hashes to the payment. */
function provenPreimage(v: unknown, paymentHash: string): string | undefined {
  if (typeof v !== "string") return undefined;
  const p = v.toLowerCase();
  return /^[0-9a-f]{64}$/.test(p) && sha256hex(p) === paymentHash ? p : undefined;
}

function wholeMsatOrUndefined(v: unknown): number | undefined {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function wholeMsat(v: unknown): number {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function checkPayRequest(req: PayRequest): void {
  if (!req || typeof req.invoice !== "string" || !req.invoice.trim()) throw new LightningError("bad_request", "pay takes { invoice, maxFeeMsat }");
  if (!Number.isSafeInteger(req.maxFeeMsat) || req.maxFeeMsat < 0) throw new LightningError("bad_request", "maxFeeMsat must be a whole number of msat, 0 or more");
}

// ── the Sphinx daemon ─────────────────────────────────────────────────────

/** The daemon waits up to 60 s for the LSP before answering `pending`
 *  (sphinx `PAY_WAIT_MS`): the call must outlast it. */
export const DAEMON_PAY_TIMEOUT_MS = 75_000;

export interface SphinxDaemonPayerOptions {
  url: string;
  /** The daemon's PAY token. */
  payToken: string;
  http?: HttpCapability;
  timeoutMs?: number;
}

/**
 * `POST /pay { invoice, max_fee_msat }` with the pay token
 * (specs/LIGHTNING.md, stakwork/sphinx#428): `{ payment_hash, state, fee_msat,
 * preimage?, error? }`, after waiting up to 60 s for the LSP. Idempotent per
 * payment hash, so `status` POSTs the same invoice again; there is no GET.
 * A 400 is a refusal before anything was sent, its `code` the daemon's
 * (`bad_request`, `own_invoice`, `expired`, `max_fee_too_low`).
 *
 * THE FEE BOOKED. The Sphinx mixer takes the amount first and the routing
 * fee after it, and when too little is left for the fee it takes none
 * (mixer/src/send.rs `openpay`), while the daemon still reports the
 * routing fee as `fee_msat`. So a fresh `pay` reads the balance first
 * (`GET /balance`, which the pay token opens) and a settled payment books
 * the fee only when the balance less the amount covered it; the reported
 * fee rides along as `routingFeeMsat`. Without a balance read, the
 * reported fee is booked.
 */
export class SphinxDaemonPayer implements Payer {
  readonly provider = "sphinx" as const;
  readonly capsFee = true;
  readonly #url: string;
  readonly #token: string;
  readonly #http: HttpCapability;
  readonly #timeoutMs: number;

  constructor(opts: SphinxDaemonPayerOptions) {
    this.#url = daemonUrl(opts.url);
    if (typeof opts.payToken !== "string" || !opts.payToken.trim()) throw new Error("the daemon's pay token is empty");
    this.#token = opts.payToken.trim();
    this.#http = opts.http ?? httpCapability();
    this.#timeoutMs = opts.timeoutMs ?? DAEMON_PAY_TIMEOUT_MS;
  }

  get id(): string {
    return `sphinx:${this.#url}`;
  }

  minFeeMsat(msat: number): number {
    return lspFeeFloorMsat(msat);
  }

  /** `GET /balance`: the balance now and the account's own address, each
   *  undefined when the daemon does not say (in time). */
  async #balanceRead(): Promise<{ msat?: number; address?: string }> {
    try {
      const res = await this.#http(`${this.#url}/balance`, { method: "GET", headers: { authorization: `Bearer ${this.#token}`, accept: "application/json" }, timeout: 10_000 });
      if (!res.ok || !res.body || typeof res.body !== "object") return {};
      const b = res.body as Record<string, unknown>;
      const msat = wholeMsatOrUndefined(b["msat"]);
      const address = typeof b["address"] === "string" ? b["address"] : undefined;
      return { ...(msat !== undefined ? { msat } : {}), ...(address ? { address } : {}) };
    } catch {
      return {};
    }
  }

  /** The balance now, or undefined when the daemon does not say in time. */
  async #balance(): Promise<number | undefined> {
    return (await this.#balanceRead()).msat;
  }

  #lsp?: string;

  /** The account's LSP, off its address; kept once known, since a daemon's
   *  account never moves to another. */
  async lsp(): Promise<string | undefined> {
    if (this.#lsp) return this.#lsp;
    const { address } = await this.#balanceRead();
    const lsp = address ? sphinxAddressLsp(address) : undefined;
    if (lsp) this.#lsp = lsp;
    return lsp;
  }

  async pay(req: PayRequest): Promise<PayResult> {
    checkPayRequest(req);
    let amount: number | undefined;
    try {
      amount = decodeBolt11(req.invoice).msat;
    } catch {
      amount = undefined; // the daemon says what is wrong with it
    }
    const balanceBeforeMsat = req.balanceBeforeMsat ?? (await this.#balance());
    return this.#post(req, amount, balanceBeforeMsat);
  }

  async #post(req: PayRequest, amount: number | undefined, balanceBeforeMsat: number | undefined): Promise<PayResult> {
    let res: HttpResponse;
    try {
      res = await this.#http(`${this.#url}/pay`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.#token}`, accept: "application/json" },
        body: { invoice: req.invoice.trim(), max_fee_msat: req.maxFeeMsat },
        timeout: this.#timeoutMs,
      });
    } catch (err) {
      const why = err instanceof Error ? (err.name === "TimeoutError" ? `no answer in ${this.#timeoutMs / 1000} s` : err.message) : String(err);
      throw new LightningError("wallet_unavailable", `the Sphinx daemon at ${this.#url} did not answer POST /pay: ${why}`);
    }
    const said = res.body && typeof res.body === "object" && !Array.isArray(res.body) ? (res.body as Record<string, unknown>) : {};
    if (!res.ok) {
      const message = typeof said["error"] === "string" ? said["error"] : typeof res.body === "string" && res.body ? res.body.slice(0, 200) : `HTTP ${res.status}`;
      const walletCode = typeof said["code"] === "string" ? said["code"] : undefined;
      if (res.status === 401 || res.status === 403) throw new LightningError("wallet_unauthorized", `the Sphinx daemon refused the pay token on POST /pay: ${message}`, walletCode);
      if (res.status >= 500) throw new LightningError("wallet_unavailable", `the Sphinx daemon failed POST /pay: ${message}`, walletCode);
      if (res.status === 404 && walletCode === "not_found" && /^no route /.test(message)) {
        throw new LightningError("wallet_refused", `the Sphinx daemon at ${this.#url} has no POST /pay: it predates the API strut pays through (specs/LIGHTNING.md)`, walletCode);
      }
      throw new LightningError("wallet_refused", `the Sphinx daemon refused POST /pay: ${message}`, walletCode);
    }
    const state = said["state"];
    if (state !== "settled" && state !== "pending" && state !== "failed") {
      throw new LightningError("wallet_bad_answer", `the daemon's payment state ${JSON.stringify(state)} is not settled, pending or failed`);
    }
    let paymentHash: string;
    try {
      paymentHash = checkPaymentHash(said["payment_hash"]);
    } catch {
      throw new LightningError("wallet_bad_answer", "the daemon's POST /pay answered no payment_hash");
    }
    const preimage = state === "settled" ? provenPreimage(said["preimage"], paymentHash) : undefined;
    const routing = state === "settled" ? wholeMsat(said["fee_msat"]) : 0;
    // The mixer takes the fee only from what is left after the amount.
    const taken = routing > 0 && balanceBeforeMsat !== undefined && amount !== undefined && balanceBeforeMsat - amount < routing ? 0 : routing;
    return {
      paymentHash,
      state,
      feeMsat: taken,
      ...(taken !== routing ? { routingFeeMsat: routing } : {}),
      ...(preimage ? { preimage } : {}),
      ...(state === "failed" ? { error: typeof said["error"] === "string" && said["error"] ? said["error"] : "the payment failed" } : {}),
      ...(balanceBeforeMsat !== undefined ? { balanceBeforeMsat } : {}),
    };
  }

  async status(req: PayRequest & { paymentHash: string }): Promise<PayResult> {
    checkPayRequest(req);
    let amount: number | undefined;
    try {
      amount = decodeBolt11(req.invoice).msat;
    } catch {
      amount = undefined;
    }
    // Never a fresh balance read: by now the amount may have left.
    const out = await this.#post(req, amount, req.balanceBeforeMsat);
    if (out.paymentHash !== checkPaymentHash(req.paymentHash)) throw new LightningError("wallet_bad_answer", "the daemon answered for another payment");
    return out;
  }

  /** `POST /keysend` (plans/human-steps.md §8.2): idempotent on `id`. */
  async keysend(req: KeysendRequest): Promise<KeysendResult> {
    checkKeysendRequest(req);
    return daemonKeysend(this.#daemon(), "POST", req.id, { id: req.id, address: req.address.trim(), msat: req.msat, max_fee_msat: req.maxFeeMsat });
  }

  /** `GET /keysend/:id`: reads, never sends. */
  async keysendStatus(req: { id: string }): Promise<KeysendResult> {
    if (!req || typeof req.id !== "string" || !/^[0-9a-f]{64}$/.test(req.id)) throw new LightningError("bad_request", "keysend's id is 64 lowercase hex characters");
    return daemonKeysend(this.#daemon(), "GET", req.id);
  }

  /** `POST /keysend/:id/cancel`: asks the LSP to cancel it, never sends. */
  async keysendCancel(req: { id: string }): Promise<KeysendResult> {
    if (!req || typeof req.id !== "string" || !/^[0-9a-f]{64}$/.test(req.id)) throw new LightningError("bad_request", "keysend's id is 64 lowercase hex characters");
    return daemonKeysend(this.#daemon(), "CANCEL", req.id);
  }

  /** `POST /invite { sats }` (plans/human-steps.md §5.8). */
  async invite(req: { sats: number }): Promise<WalletInvite> {
    if (!req || !Number.isSafeInteger(req.sats) || req.sats <= 0) throw new LightningError("bad_request", "an invite's sats is a whole number above 0");
    return inviteOf(await daemonInviteCall(this.#daemon(), "POST", "/invite", { sats: req.sats }), "POST /invite");
  }

  /** `GET /invites`. */
  async invites(): Promise<WalletInvite[]> {
    const b = await daemonInviteCall(this.#daemon(), "GET", "/invites");
    if (!Array.isArray(b["invites"])) throw new LightningError("wallet_bad_answer", "the daemon's GET /invites has no invites list");
    return (b["invites"] as unknown[]).map((v, i) => inviteOf(v, `GET /invites' invite ${i}`));
  }

  /** `POST /invite/:code/cancel`. */
  async cancelInvite(req: { code: string }): Promise<{ code: string; status: InviteStatus }> {
    if (!req || typeof req.code !== "string" || !INVITE_CODE.test(req.code)) throw new LightningError("bad_request", "an invite's code is 1 to 128 letters, digits, - or _");
    const b = await daemonInviteCall(this.#daemon(), "POST", `/invite/${req.code}/cancel`);
    return { code: req.code, status: statusOf(b["status"], "POST /invite/:code/cancel") };
  }

  #daemon() {
    return { url: this.#url, token: this.#token, http: this.#http, timeoutMs: this.#timeoutMs };
  }
}

// ── invites, for a new worker (plans/human-steps.md §5.8) ─────────────────

/** An invite's code as it may ride in a path: the daemon's (hex today). */
export const INVITE_CODE = /^[A-Za-z0-9_-]{1,128}$/;

function statusOf(v: unknown, what: string): InviteStatus {
  if (typeof v !== "string" || !(INVITE_STATUSES as readonly string[]).includes(v)) {
    throw new LightningError("wallet_bad_answer", `the daemon's ${what} status ${JSON.stringify(v)} is not one of ${INVITE_STATUSES.join(", ")}`);
  }
  return v as InviteStatus;
}

/** A time the daemon wrote — unix seconds, ms, or ISO — as ISO; else none. */
function isoOrNone(v: unknown): string | undefined {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  if (typeof v === "string" && v && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  return undefined;
}

function inviteOf(v: unknown, what: string): WalletInvite {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new LightningError("wallet_bad_answer", `the daemon's ${what} is not an object`);
  const r = v as Record<string, unknown>;
  if (typeof r["code"] !== "string" || !INVITE_CODE.test(r["code"])) throw new LightningError("wallet_bad_answer", `the daemon's ${what} has no code`);
  const sats = typeof r["sats"] === "string" && /^\d+$/.test(r["sats"]) ? Number(r["sats"]) : r["sats"];
  if (typeof sats !== "number" || !Number.isSafeInteger(sats) || sats < 0) throw new LightningError("wallet_bad_answer", `the daemon's ${what} sats is not a whole number`);
  const createdAt = isoOrNone(r["createdAt"] ?? r["created_at"]);
  return {
    code: r["code"],
    ...(typeof r["link"] === "string" && r["link"] ? { link: r["link"] } : {}),
    sats,
    status: statusOf(r["status"], what),
    ...(createdAt ? { createdAt } : {}),
  };
}

/** One call to the daemon's invite routes with the pay token: its JSON
 *  object, or a `LightningError` — `no_invites` for a daemon that predates
 *  them, `not_found` for a code it does not know, its own `code` else. */
async function daemonInviteCall(o: { url: string; token: string; http: HttpCapability }, method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const route = `${method} ${path.replace(/^\/invite\/[^/]+\/cancel$/, "/invite/:code/cancel")}`;
  const timeout = 20_000;
  let res: HttpResponse;
  try {
    res = await o.http(`${o.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${o.token}`, accept: "application/json" },
      ...(body ? { body } : {}),
      timeout,
    });
  } catch (err) {
    const why = err instanceof Error ? (err.name === "TimeoutError" ? `no answer in ${timeout / 1000} s` : err.message) : String(err);
    throw new LightningError("wallet_unavailable", `the Sphinx daemon at ${o.url} did not answer ${route}: ${why}`);
  }
  const said = res.body && typeof res.body === "object" && !Array.isArray(res.body) ? (res.body as Record<string, unknown>) : {};
  if (!res.ok) {
    const message = typeof said["error"] === "string" ? said["error"] : typeof res.body === "string" && res.body ? res.body.slice(0, 200) : `HTTP ${res.status}`;
    const walletCode = typeof said["code"] === "string" ? said["code"] : undefined;
    if (res.status === 401 || res.status === 403) throw new LightningError("wallet_unauthorized", `the Sphinx daemon refused the pay token on ${route}: ${message}`, walletCode);
    if (res.status >= 500) throw new LightningError("wallet_unavailable", `the Sphinx daemon failed ${route}: ${message}`, walletCode);
    if (res.status === 404 && /^no route /.test(message)) {
      throw new LightningError("wallet_refused", `the Sphinx daemon at ${o.url} has no ${route}: it predates worker invites (specs/LIGHTNING.md)`, NO_INVITES);
    }
    throw new LightningError("wallet_refused", `the Sphinx daemon refused ${route}: ${message}`, walletCode ?? (res.status === 404 ? "not_found" : undefined));
  }
  if (!res.body || typeof res.body !== "object" || Array.isArray(res.body)) throw new LightningError("wallet_bad_answer", `the daemon answered ${route} with no JSON object`);
  return said;
}

// ── keysend, for a worker's payout (plans/human-steps.md §8.2) ─────────────

function checkKeysendRequest(req: KeysendRequest): void {
  if (!req || typeof req.id !== "string" || !/^[0-9a-f]{64}$/.test(req.id)) throw new LightningError("bad_request", "keysend's id is 64 lowercase hex characters");
  if (typeof req.address !== "string" || !req.address.trim()) throw new LightningError("bad_request", "keysend takes a Sphinx address");
  if (!Number.isSafeInteger(req.msat) || req.msat <= 0) throw new LightningError("bad_request", "msat must be a whole number of msat above 0");
  if (!Number.isSafeInteger(req.maxFeeMsat) || req.maxFeeMsat < 0) throw new LightningError("bad_request", "maxFeeMsat must be a whole number of msat, 0 or more");
}

/**
 * The daemon's keysend (specs/LIGHTNING.md, plans/human-steps.md §8.2):
 * `POST /keysend { id, address, msat, max_fee_msat }` waits up to 60 s and
 * answers `{ id, state, payment_hash?, fee_msat, preimage?, error? }`;
 * `GET /keysend/:id` answers the same and never sends, `404 not_found` for
 * an id it never took (read as `failed`: it writes the id before it sends).
 * A `404 no route …` is a daemon without these routes (`no_keysend`). The
 * fee booked is what it reports, as the LSP charged it; within one mixer
 * that is none.
 *
 * `POST /keysend/:id/cancel` (`CANCEL`, no body) asks the LSP to cancel a
 * pending keysend it still holds and answers the keysend as it stands after,
 * waiting up to 10 s for the LSP: `failed` with `cancelled: …` is certain
 * (nothing was paid, nothing can be); `pending` carries a `reason`
 * (`cancel_too_late: …`, `cancel_unconfirmed: …`), read here as `error`. The
 * daemon keeps the cancel and asks it again every minute until the keysend
 * ends. A `404 no route …` there is a daemon that keysends but predates the
 * cancel (`no_keysend_cancel`); `409 not_cancellable`, a keysend it did not
 * send async.
 */
async function daemonKeysend(o: { url: string; token: string; http: HttpCapability; timeoutMs: number }, method: "POST" | "GET" | "CANCEL", id: string, body?: Record<string, unknown>): Promise<KeysendResult> {
  const route = method === "POST" ? "POST /keysend" : method === "GET" ? "GET /keysend/:id" : "POST /keysend/:id/cancel";
  const timeout = method === "POST" ? o.timeoutMs : method === "GET" ? 10_000 : 20_000;
  let res: HttpResponse;
  try {
    res = await o.http(method === "POST" ? `${o.url}/keysend` : method === "GET" ? `${o.url}/keysend/${id}` : `${o.url}/keysend/${id}/cancel`, {
      method: method === "GET" ? "GET" : "POST",
      headers: { authorization: `Bearer ${o.token}`, accept: "application/json" },
      ...(body ? { body } : {}),
      timeout,
    });
  } catch (err) {
    const why = err instanceof Error ? (err.name === "TimeoutError" ? `no answer in ${timeout / 1000} s` : err.message) : String(err);
    throw new LightningError("wallet_unavailable", `the Sphinx daemon at ${o.url} did not answer ${route}: ${why}`);
  }
  const said = res.body && typeof res.body === "object" && !Array.isArray(res.body) ? (res.body as Record<string, unknown>) : {};
  if (!res.ok) {
    const message = typeof said["error"] === "string" ? said["error"] : typeof res.body === "string" && res.body ? res.body.slice(0, 200) : `HTTP ${res.status}`;
    const walletCode = typeof said["code"] === "string" ? said["code"] : undefined;
    if (res.status === 401 || res.status === 403) throw new LightningError("wallet_unauthorized", `the Sphinx daemon refused the pay token on ${route}: ${message}`, walletCode);
    if (res.status >= 500) throw new LightningError("wallet_unavailable", `the Sphinx daemon failed ${route}: ${message}`, walletCode);
    if (res.status === 404 && /^no route /.test(message)) {
      if (method === "CANCEL") {
        throw new LightningError("wallet_refused", `the Sphinx daemon at ${o.url} has no ${route}: it predates the cancel of a keysend (specs/LIGHTNING.md)`, NO_KEYSEND_CANCEL);
      }
      throw new LightningError("wallet_refused", `the Sphinx daemon at ${o.url} has no ${route}: it predates the keysend strut pays workers through (specs/LIGHTNING.md)`, NO_KEYSEND);
    }
    if (res.status === 404 && method !== "POST") return { id, state: "failed", feeMsat: 0, error: "the daemon never took this payment" };
    throw new LightningError("wallet_refused", `the Sphinx daemon refused ${route}: ${message}`, walletCode);
  }
  const state = said["state"];
  if (state !== "settled" && state !== "pending" && state !== "failed") {
    throw new LightningError("wallet_bad_answer", `the daemon's keysend state ${JSON.stringify(state)} is not settled, pending or failed`);
  }
  if (said["id"] !== undefined && said["id"] !== id) throw new LightningError("wallet_bad_answer", "the daemon answered for another keysend");
  let paymentHash: string | undefined;
  if (said["payment_hash"] !== undefined && said["payment_hash"] !== null) {
    try {
      paymentHash = checkPaymentHash(said["payment_hash"]);
    } catch {
      throw new LightningError("wallet_bad_answer", "the daemon's keysend payment_hash is not 64 hex characters");
    }
  }
  const preimage = state === "settled" && paymentHash ? provenPreimage(said["preimage"], paymentHash) : undefined;
  return {
    id,
    state,
    feeMsat: state === "settled" ? wholeMsat(said["fee_msat"]) : 0,
    ...(paymentHash ? { paymentHash } : {}),
    ...(preimage ? { preimage } : {}),
    ...(state === "failed" ? { error: typeof said["error"] === "string" && said["error"] ? said["error"] : "the payment failed" } : {}),
    // Pending is unknown, never failed: a read and a cancel say what the
    // daemon knows of it. A send does not: its answer goes to the worker.
    ...(state === "pending" && method !== "POST" && typeof said["reason"] === "string" && said["reason"] ? { error: said["reason"] } : {}),
  };
}

// ── NWC ───────────────────────────────────────────────────────────────────

/** How long an NWC `pay_invoice` is waited on before it reads as pending. */
export const NWC_PAY_TIMEOUT_MS = 60_000;

export interface NwcPayerOptions {
  /** The connection that may pay. */
  payUrl: string;
  /** The receive connection: a lookup the pay connection does not allow is
   *  asked there. */
  url?: string;
  timeoutMs?: number;
  socket?: NwcSocketFactory;
}

/** NWC's codes for a payment that went out and did not arrive: a `failed`
 *  answer. Any other error is a refusal before sending. */
const NWC_FAILED = new Set(["PAYMENT_FAILED"]);

/**
 * `pay_invoice { invoice }` over the pay connection (NIP-47): `{ preimage,
 * fees_paid? }`. NIP-47 takes no fee cap: the wallet's own limit applies.
 * A call published to the relay that gets no answer in time is `pending`
 * (the wallet may be paying it); `status` reads it with `lookup_invoice`.
 * A `pay_invoice` that answered at all is never `failed` unless the wallet
 * said so: one without a preimage that proves it is `pending`, and a lookup
 * the wallet has no record of is `pending` too, never "nothing was paid".
 */
export class NwcPayer implements Payer {
  readonly provider = "nwc" as const;
  readonly capsFee = false;
  readonly id: string;
  readonly #pay: NwcClient;
  readonly #receive: NwcClient | null;
  readonly #timeoutMs: number;

  constructor(opts: NwcPayerOptions) {
    this.#timeoutMs = opts.timeoutMs ?? NWC_PAY_TIMEOUT_MS;
    this.id = `nwc:${parseNwcUrl(opts.payUrl).walletPubkey}`;
    this.#pay = new NwcClient({ url: opts.payUrl, timeoutMs: Math.min(this.#timeoutMs, 15_000), ...(opts.socket ? { socket: opts.socket } : {}) });
    this.#receive = opts.url ? new NwcClient({ url: opts.url, timeoutMs: Math.min(this.#timeoutMs, 15_000), ...(opts.socket ? { socket: opts.socket } : {}) }) : null;
  }

  minFeeMsat(): number {
    return 0;
  }

  async pay(req: PayRequest): Promise<PayResult> {
    checkPayRequest(req);
    let paymentHash: string;
    try {
      paymentHash = decodeBolt11(req.invoice).paymentHash;
    } catch (err) {
      throw new LightningError("bad_request", err instanceof Error ? err.message : String(err));
    }
    let published = false;
    let result: Record<string, unknown>;
    try {
      result = await this.#pay.request("pay_invoice", { invoice: req.invoice.trim() }, { timeoutMs: this.#timeoutMs, onPublished: () => (published = true) });
    } catch (err) {
      if (!(err instanceof LightningError)) throw err;
      if (err.walletCode && NWC_FAILED.has(err.walletCode)) {
        return { paymentHash, state: "failed", feeMsat: 0, error: err.message.replace(/^wallet_refused: /, "") };
      }
      // On the relay and no answer: the wallet may be paying it.
      if (published && err.code === "wallet_unavailable") return { paymentHash, state: "pending", feeMsat: 0 };
      throw err;
    }
    const preimage = provenPreimage(result["preimage"], paymentHash);
    // The wallet answered the pay: whatever else it did, it may have paid.
    // With no preimage that proves it, it is pending until a lookup says.
    if (!preimage) return { paymentHash, state: "pending", feeMsat: 0, error: "the wallet answered with no preimage that proves the payment: read it again" };
    return { paymentHash, state: "settled", feeMsat: wholeMsat(result["fees_paid"]), preimage };
  }

  async status(req: PayRequest & { paymentHash: string }): Promise<PayResult> {
    const paymentHash = checkPaymentHash(req.paymentHash);
    let r: Record<string, unknown>;
    try {
      r = await this.#pay.request("lookup_invoice", { payment_hash: paymentHash });
    } catch (err) {
      if (!(err instanceof LightningError)) throw err;
      if (err.code === "wallet_unauthorized" && this.#receive) r = await this.#lookupOnReceive(paymentHash);
      // No record is not "nothing was paid": a wallet may not list it yet.
      else if (err.code === "invoice_unknown") return { paymentHash, state: "pending", feeMsat: 0, error: "the wallet has no record of this payment" };
      else throw err;
    }
    const state = r["state"];
    const preimage = provenPreimage(r["preimage"], paymentHash);
    if (state === "settled" || (state === undefined && typeof r["settled_at"] === "number")) {
      return { paymentHash, state: "settled", feeMsat: wholeMsat(r["fees_paid"]), ...(preimage ? { preimage } : {}) };
    }
    if (state === "failed" || state === "expired") return { paymentHash, state: "failed", feeMsat: 0, error: `the wallet says the payment ${state}` };
    return { paymentHash, state: "pending", feeMsat: 0, ...(typeof r["error"] === "string" ? { error: r["error"] } : {}) };
  }

  async #lookupOnReceive(paymentHash: string): Promise<Record<string, unknown>> {
    try {
      return await this.#receive!.request("lookup_invoice", { payment_hash: paymentHash });
    } catch (err) {
      if (err instanceof LightningError && err.code === "invoice_unknown") return { error: "the wallet has no record of this payment" };
      throw err;
    }
  }
}

// ── which ─────────────────────────────────────────────────────────────────

/** The payer a wallet on file can make, or null when it has no pay
 *  credential. Server code's alone. */
export function payerFor(settings: WalletCredentials, deps: { http?: HttpCapability; socket?: NwcSocketFactory } = {}): Payer | null {
  if (settings.provider === "sphinx") {
    return settings.payToken ? new SphinxDaemonPayer({ url: settings.url, payToken: settings.payToken, ...(deps.http ? { http: deps.http } : {}) }) : null;
  }
  return settings.payUrl ? new NwcPayer({ payUrl: settings.payUrl, url: settings.url, ...(deps.socket ? { socket: deps.socket } : {}) }) : null;
}
