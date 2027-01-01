/**
 * PAYOUTS (plans/human-steps.md §8.2, item 5b): the payer's THIRD door. A
 * worker withdraws what passed its hold: their page asks for an amount
 * (`<package>/withdraw { msat }`), and strut keysends it to the Sphinx address
 * their sign-in gave, with nobody's yes per payment, inside the switch, the
 * wallet's balance, the ledger's reserve, the minimum, the day's caps and one
 * payout on its way per worker. Each withdrawal is one payment.
 *
 * `pay` checks, in this order, before anything is reserved:
 *
 * 1. The address is the worker's own: one the session carries, whose pubkey
 *    is the actor's key (`secp:<x-only>`) — `no_address`. The page never
 *    names it; the door hands it from the session.
 * 2. The switch is on, and the wallet can keysend: a pay credential, a payer
 *    with the keysend route — `payouts_off`, `no_pay_credential`,
 *    `no_keysend`.
 * 3. The wallet's balance (waited on at most 5 s) covers this payout and its
 *    fee cap — `wallet_short`; a balance that cannot be read refuses
 *    (`wallet_unavailable`). What other workers are owed is not counted: a
 *    wallet short of the total still pays whoever it can.
 * 4. The ledger's reserve (`reservePayout`), one guarded transaction: the
 *    switch again, the minimum, one payout on its way, `msat + maxFeeMsat`
 *    in what is withdrawable now, the worker's and the server's day.
 *
 * Then the keysend goes through `withdrawals.keysend`, as an admin's send
 * goes through `withdraw`: kept on file, read, resolved, and booked through
 * the ledger's hooks. The worker pays the routing fee, at most its cap
 * (`defaultMaxFeeMsat`), so a payout leaves the wallet's cover as it was.
 * When their address is on the LSP the wallet's own account is on
 * (`Payer.lsp`, off the daemon's `GET /balance`), the keysend is paid inside
 * that LSP's mixer, which charges no routing fee: the cap is none
 * (`OWN_LSP_FEE_MSAT`), so they withdraw all of it, not all but 0.5%. A daemon that gives no address keeps the LSP's limit.
 *
 * TO AN INVOICE (plans/browser-workers.md, ruled 2026-12-03): a worker who
 * signed in with a browser's key has no Sphinx address. Their host page asks
 * them for an invoice and sends it, signed by that key, to `POST
 * /visitors/withdraw` — never through the page's `<package>/withdraw`, so a page
 * still chooses only an amount. `pay` then runs the same checks with these
 * differences: the amount is the invoice's; the wallet need only pay an
 * invoice (an NWC wallet can); the payout's key is the invoice's payment
 * hash, so one invoice is one payout; and the send is `withdrawals.payout`,
 * which has no cancel — a stale one waits for a person.
 *
 * Never on a services bag itself: createStrut holds it for the staff's
 * `/tasks/payouts` routes and `POST /visitors/withdraw`. What a bag carries
 * is ONE PERSON'S DOOR (`of(actor, address)`, a `PayoutsCapability`): their
 * balance and a withdrawal of an amount to the address their session
 * carries, bound to them, on the bag of a call they made themself
 * (`ctx.services.payouts`). It takes no actor and no invoice, so a step
 * that holds it names nobody else and sends nothing anywhere but their own
 * address; an invoice is paid only through `POST /visitors/withdraw`,
 * signed by the person's key.
 */

import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Bolt11Error, decodeBolt11 } from "./bolt11.js";
import { defaultMaxFeeMsat, OWN_LSP_FEE_MSAT } from "./fee.js";
import type { LightningCapability } from "./lightning.js";
import {
  DEFAULT_PAYOUT_SETTINGS,
  ZERO_BALANCE,
  payoutMaxMsat,
  type LedgerStore,
  type PayeeBalance,
  type Payout,
  type PayoutListQuery,
  type PayoutRefusal,
  type PayoutSettings,
  type PayoutSettingsInput,
} from "./ledger.js";
import { sphinxAddressLsp, type Payer, type WalletInvite } from "./payer.js";
import { levelOf, type Level } from "./levels.js";
import { KEYSEND_STALE_MS, TEST_PERSON_REFUSAL, WithdrawError, type WithdrawAnswer, type Withdrawals } from "./withdrawals.js";

/** The key a door hands a worker step the session's Sphinx address under,
 *  on that call's bag alone (createStrut's `workerServicesOf`), beside the
 *  caller's own payouts door. */
export const WORKER_ADDRESS = "workerAddress";

/** How long a payout waits for the wallet's balance. */
export const PAYOUT_BALANCE_MS = 5_000;
/** A payout `out` in the ledger this long, on no pending list, was never
 *  sent: the process stopped between its reserve and its send. */
export const ORPHAN_AFTER_MS = 60_000;
/** Payout `address` prefix for Peel upgrade reserves in the `payouts` table. */
export const PEEL_INVITE_ADDRESS_PREFIX = "peel-invite:";
/** Placeholder code while `payer.invite()` is in flight before the daemon returns its code. */
export const PEEL_INVITE_PENDING = "pending";
/** How long an open `peel-invite:` reserve waits before being flagged stale (30 days, not 24h). */
export const PEEL_INVITE_STALE_MS = 30 * 24 * 60 * 60_000;

/** Extract the invite code from a `peel-invite:<code>` payout address, or undefined. */
export function peelInviteCodeOf(address: string): string | undefined {
  if (!address.startsWith(PEEL_INVITE_ADDRESS_PREFIX)) return undefined;
  const code = address.slice(PEEL_INVITE_ADDRESS_PREFIX.length);
  return code || undefined;
}

/** Why `<package>/withdraw` refused, as a code its page reads. */
export type PayoutErrorCode =
  | "bad_request"
  | "bad_invoice"
  | "no_address"
  | "no_pay_credential"
  | "no_keysend"
  | "wallet_short"
  | "wallet_unavailable"
  | "unknown_payout"
  | "not_here"
  | "test_person"
  | PayoutRefusal;

/** The payout on its way, as the worker and the staff see it. */
export interface PayoutOut {
  key: string;
  msat: number;
  maxFeeMsat: number;
  at: number;
  /** Still pending a day after it was sent: it waits for staff. */
  stale: boolean;
}

/** A refusal: `code: sentence`, as a step's error is read. `maxMsat` is the
 *  most the worker could ask now, where that helps; `out` the payout on its
 *  way (`payout_out`). */
export class PayoutError extends Error {
  constructor(
    readonly code: PayoutErrorCode,
    message: string,
    readonly detail: { maxMsat?: number; out?: PayoutOut } = {},
  ) {
    super(`${code}: ${message}`);
    this.name = "PayoutError";
  }
}

/** What `<package>/me` answers as `payout` (plans/human-steps.md §8.2). */
export interface PayoutView {
  /** Withdrawing is open here now — what strut knows without asking the
   *  wallet: the switch, a pay credential that can keysend, an address in
   *  the session. */
  on: boolean;
  why?: "off" | "no_wallet" | "no_keysend" | "no_address" | "not_here";
  /** `lightning`: this sign-in carries no Sphinx address, and its host page
   *  asks the worker for an invoice (plans/browser-workers.md). Absent: it
   *  goes to the session's Sphinx address. */
  to?: "lightning";
  minMsat: number;
  /** This worker's day cap left. */
  dayLeftMsat: number;
  /** The most one withdrawal may ask now; 0 when under `minMsat`, while a
   *  payout is out, or while withdrawing is not open. */
  maxMsat: number;
  out?: PayoutOut;
}

/** What `<package>/withdraw` answers: `settled`, `pending` (on its way: `<package>/me`
 *  shows it) or `failed` (its reserve back), with the fee the worker was
 *  charged (0 until settled) and its cap. */
export interface PayoutAnswer {
  state: "settled" | "pending" | "failed";
  key: string;
  msat: number;
  feeMsat: number;
  maxFeeMsat: number;
  error?: string;
}

/** One payout as the staff list it. */
export type PayoutListed = Payout & { stale: boolean };

export interface PayoutsList {
  settings: PayoutSettings;
  /** Today's (UTC) payouts against the server's cap. */
  today: { day: string; paidMsat: number; outMsat: number; count: number; serverLeftMsat: number };
  payouts: PayoutListed[];
}

export interface PayoutsDeps {
  /** The ledger, made when it is not there (a reserve, a save). */
  ledger(): Promise<LedgerStore>;
  /** The ledger only where one is: a read makes no file. */
  ledgerIfAny(): Promise<LedgerStore | null>;
  withdrawals: Pick<Withdrawals, "keysend" | "payout" | "read" | "resolve" | "pending">;
  /** The payer now, or null with no pay credential. */
  payer(): Promise<Payer | null>;
  /** The wallet's receive side: its balance, which a payout must fit in. */
  lightning(): LightningCapability | null;
  /** The clock earnings are held by. */
  now?(): number;
  balanceMs?: number;
  /** A payout's key: 32 random bytes in hex (a test's: its own). */
  key?(): string;
  /** The exchange rate this server trusts (src/payments/rate.ts), for `view`'s
   *  `rate`; absent on a server that reads none. */
  rate?(): Promise<{ perBtc?: Record<string, number>; usdPerBtc: number; at: string; source: string }>;
  /** A load test's person (src/tests.ts): never paid, refused before anything
   *  is reserved or the payer asked. */
  testPerson?(actor: string): boolean;
  /** Whether `sphinx:<pubkey>` is linked to `actor` in `people.db`, so an
   *  upgraded browser worker (`p256:…`) signed in from Peel gets one-tap
   *  keysend payouts to their linked Sphinx address. */
  addressLinked?(actor: string, pubkey: string): Promise<boolean>;
}

/** How long `view` waits on a rate the server has not read yet: as `<package>/me`. */
const RATE_WAIT_MS = 1_500;

/** Their XP (plans/worker-progress.md): everything they ever earned here in
 *  whole sats, a withdrawal never lowering it, and the level it reaches. */
export type PayeeXp = { sats: number } & Level;

/** The exchange rate, to show fiat beside sats: units of each currency per
 *  bitcoin by ISO 4217 code, when and where it was read. */
export interface PayeeRate {
  perBtc: Record<string, number>;
  at: string;
  source: string;
}

/** Where a withdrawal goes. `address`: the Sphinx address the session
 *  carries, and `msat` the amount (a keysend). `invoice`: one the worker gave
 *  their host page, whose amount is the withdrawal's; `to` is the Lightning
 *  address it came from, when there was one, which the payout's row then
 *  shows in place of the invoice. */
export type PayoutTo = { address?: string; msat: number } | { invoice: string; to?: string };

/** One person's own door (`Payouts.of`), bound to them and the address
 *  their session carries: `ctx.services.payouts` on a call they made. */
export interface PayoutsCapability {
  /** What they are owed here, held and withdrawable, and whether they may
   *  withdraw now and how much; their XP and level, with a ledger; and the
   *  exchange rate, when one can be read: a worker's page (`<package>/me`, or a
   *  package's own worker steps) shows what strut's worker screen shows. */
  view(): Promise<{ balance: PayeeBalance; payout: PayoutView; xp?: PayeeXp; rate?: PayeeRate }>;
  /** They withdraw `msat`, what they receive, to the Sphinx address their
   *  session carries (`pay`). Throws a `PayoutError` for a refusal. */
  withdraw(o: { msat: number }): Promise<PayoutAnswer>;
}

export interface Payouts {
  /** `actor`'s own door, with the Sphinx address their session carries. */
  of(actor: string, address?: string): PayoutsCapability;
  /** A worker's withdrawal: the checks, the reserve, the send. Throws a
   *  `PayoutError` for a refusal. */
  pay(actor: string, o: PayoutTo): Promise<PayoutAnswer>;
  /** Whether `actor` may withdraw now, from the balance already read. */
  view(actor: string, o: { address?: string; balance: PayeeBalance }): Promise<PayoutView>;
  settings(): Promise<PayoutSettings>;
  saveSettings(input: Omit<PayoutSettingsInput, "by" | "at">, by?: string): Promise<PayoutSettings>;
  /** `GET /tasks/payouts`: the settings, today's use, the payouts newest
   *  first (`stale`: the payouts still out a day after they were sent). */
  list(q?: Omit<PayoutListQuery, "state"> & { state?: PayoutListQuery["state"] | "stale" }): Promise<PayoutsList>;
  /** A payout read now through the payer (`withdrawals.read`), and the row after. */
  read(key: string): Promise<{ payout: PayoutListed; answer: WithdrawAnswer }>;
  /** A stale payout resolved by a person (`withdrawals.resolve`): `paid`
   *  settles it with the fee they give (else 0), `drop` fails it and gives
   *  its reserve back. */
  resolve(key: string, o: { action: "paid" | "drop"; feeMsat?: number }, by?: string): Promise<{ payout: PayoutListed; action: "paid" | "drop" }>;
  /** Fails every payout `out` in the ledger for `ORPHAN_AFTER_MS` that is on
   *  no pending list: reserved, never sent. The minute's check runs it. */
  sweep(): Promise<number>;
}

const SPHINX_ADDRESS = /^(0[23][0-9a-f]{64})_(0[23][0-9a-f]{64})_(\d+)$/;

/** A Sphinx address's pubkey (33 bytes, hex), or undefined when it is not
 *  one: `<pubkey>_<lsp_pubkey>_<scid>`, as `parseSphinxAddress`
 *  (kit/src/wallet/protocol.ts) reads it. */
export function sphinxAddressPubkey(address: string): string | undefined {
  return SPHINX_ADDRESS.exec(address.trim().toLowerCase())?.[1];
}

/** Whether `address` is `actor`'s own: its pubkey is the key the actor
 *  signed in with (`secp:<x-only>`, the root key's). Only that key can claim
 *  a keysend to it; the route hint only says how to reach it. */
export function addressIsActors(actor: string, address: string | undefined): boolean {
  if (!address) return false;
  const pubkey = sphinxAddressPubkey(address);
  const m = /^secp:([0-9a-f]{64})$/.exec(actor);
  return !!pubkey && !!m && pubkey.slice(2) === m[1];
}

/** The public key of an actor who signed in with a browser's key (`key`:
 *  `p256:<compressed hex>`), else undefined. Such a sign-in carries no
 *  Sphinx address, and its key signs each withdrawal to an invoice. */
export function browserKeyOf(actor: string): string | undefined {
  return /^p256:(0[23][0-9a-f]{64})$/.exec(actor)?.[1];
}

/** What a withdrawal to an invoice is signed over, by the key that signed
 *  the worker in: a fresh visitor challenge and what they typed — the
 *  invoice, or the Lightning address and the amount. */
export function payoutMessage(challenge: string, to: { invoice: string } | { address: string; msat: number }): string {
  return "invoice" in to ? `strut-payout:${challenge}:${to.invoice}` : `strut-payout:${challenge}:${to.address}:${to.msat}`;
}

const sats = (msat: number) => `${(msat / 1000).toLocaleString("en-US", { maximumFractionDigits: 3 })} sats`;

/** Whether `address`, a Sphinx address, is on the LSP the wallet's own
 *  account is on (`Payer.lsp`), asked for at most `ms`: a keysend there is
 *  paid inside its mixer, with no routing fee. Not known in time is no. */
export async function inWalletsLsp(payer: Payer | null, address: string | undefined, ms: number): Promise<boolean> {
  const theirs = address ? sphinxAddressLsp(address) : undefined;
  if (!payer?.lsp || !theirs) return false;
  const ours = await Promise.race([payer.lsp().catch(() => undefined), sleep(ms, undefined, { ref: false })]);
  return ours === theirs;
}

/** The wallet's balance in msat, or undefined when it cannot be read in time. */
export async function walletBalanceMsat(lightning: LightningCapability | null, ms: number): Promise<number | undefined> {
  if (!lightning) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const b = await Promise.race([
      lightning.balance(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no answer")), ms);
      }),
    ]);
    return Number.isSafeInteger(b?.msat) && b.msat >= 0 ? b.msat : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function createPayouts(deps: PayoutsDeps): Payouts {
  const now = deps.now ?? Date.now;
  const balanceMs = deps.balanceMs ?? PAYOUT_BALANCE_MS;
  const newKey = deps.key ?? (() => randomBytes(32).toString("hex"));
  /** The payouts the pending list calls stale: a keysend a day after it was
   *  sent, an invoice past its expiry and the margin. */
  const staleKeys = async (): Promise<ReadonlySet<string>> => {
    try {
      return new Set((await deps.withdrawals.pending()).filter((p) => p.stale).map((p) => p.paymentHash));
    } catch {
      return new Set();
    }
  };
  const stale = (p: Pick<Payout, "key" | "address" | "state" | "at">, s: ReadonlySet<string>) => {
    if (p.state !== "out") return false;
    if (s.has(p.key)) return true;
    const limit = peelInviteCodeOf(p.address) !== undefined ? PEEL_INVITE_STALE_MS : KEYSEND_STALE_MS;
    return now() - p.at > limit;
  };
  const listed = (p: Payout, s: ReadonlySet<string>): PayoutListed => ({ ...p, stale: stale(p, s) });
  const outOf = (p: Payout, s: ReadonlySet<string>): PayoutOut => ({ key: p.key, msat: p.msat, maxFeeMsat: p.maxFeeMsat, at: p.at, stale: stale(p, s) });
  /** A payout paid by keysend: its row holds a Sphinx address. */
  const keysent = (p: Pick<Payout, "address">) => !!sphinxAddressPubkey(p.address);
  const settings = async () => {
    const l = await deps.ledgerIfAny();
    return l ? l.payoutSettings() : { ...DEFAULT_PAYOUT_SETTINGS };
  };

  const refusal = (reason: PayoutRefusal, o: { msat: number; maxFeeMsat: number; maxMsat: number; settings: PayoutSettings; out?: Payout; stale: ReadonlySet<string> }): PayoutError => {
    const max = o.maxMsat > 0 ? ` You may ask for at most ${sats(o.maxMsat)} now (maxMsat ${o.maxMsat}).` : "";
    const out = o.out ? outOf(o.out, o.stale) : undefined;
    const isPeelInvite = !!o.out && peelInviteCodeOf(o.out.address) !== undefined;
    const staleSaid = !out?.stale
      ? ""
      : isPeelInvite
        ? "; its Peel invite has been waiting over 30 days, so cancel it or ask staff to look at it"
        : o.out && !keysent(o.out)
          ? "; its invoice has run out, so staff look at it"
          : "; it is over a day old, so it is being cancelled, and staff look at it if the wallet cannot say";
    const said: Record<PayoutRefusal, string> = {
      payouts_off: "withdrawing is turned off on this server",
      below_minimum: `the least one withdrawal may ask is ${sats(o.settings.minSats * 1000)}.${max}`,
      payout_out: isPeelInvite
        ? `your Move to Peel invite of ${sats(out?.msat ?? 0)} (payout ${out?.key ?? "?"}) is still open: finish moving to Peel or cancel it before starting another withdrawal${staleSaid}`
        : `your withdrawal of ${sats(out?.msat ?? 0)} (payout ${out?.key ?? "?"}) is still on its way: one at a time${staleSaid}`,
      over_balance: `${sats(o.msat)} and a fee of up to ${sats(o.maxFeeMsat)} is more than you may withdraw now.${max}`,
      over_worker_day: `that is over what one worker may withdraw in a day here.${max}`,
      over_server_day: `that is over what this server pays workers in a day.${max}`,
    };
    return new PayoutError(reason, said[reason], { ...(reason !== "payout_out" && reason !== "payouts_off" ? { maxMsat: o.maxMsat } : {}), ...(out ? { out } : {}) });
  };

  const answerOf = (a: WithdrawAnswer, o: { key: string; msat: number; maxFeeMsat: number }): PayoutAnswer => ({
    state: a.state,
    key: o.key,
    msat: o.msat,
    feeMsat: a.state === "settled" ? Math.min(a.feeMsat, o.maxFeeMsat) : 0,
    maxFeeMsat: o.maxFeeMsat,
    ...(a.error && a.state !== "settled" ? { error: a.error } : {}),
  });

  /** Whether `address` belongs to `actor`: either their own `secp:` key or
   *  a `sphinx:<pubkey>` linked to `actor` in `people.db`. */
  const isOwnAddress = async (actor: string, address: string | undefined): Promise<boolean> => {
    if (addressIsActors(actor, address)) return true;
    const pubkey = address ? sphinxAddressPubkey(address) : undefined;
    return !!pubkey && !!(await deps.addressLinked?.(actor, pubkey));
  };

  /** Check 1 for a keysend: the session's address, the actor's own (or linked). */
  const toAddress = async (actor: string, o: { address?: string; msat: number }) => {
    const msat = o?.msat;
    if (!Number.isSafeInteger(msat) || msat <= 0) throw new PayoutError("bad_request", "msat, what you receive, is a whole number of msat above 0");
    if (!(await isOwnAddress(actor, o.address))) {
      throw new PayoutError(
        "no_address",
        o.address
          ? "the Sphinx address your sign-in gave is not your sign-in key's: sign in again with your Sphinx account"
          : browserKeyOf(actor)
            ? "your sign-in gave no Sphinx address to pay: this page's host asks you for a Lightning invoice instead (POST /visitors/withdraw)"
            : "your sign-in gave no Sphinx address to pay: sign in with Peel (your Sphinx account) to withdraw",
      );
    }
    return { msat, address: o.address!.trim().toLowerCase(), key: newKey(), invoice: undefined };
  };
  /** Check 1 for an invoice (plans/browser-workers.md): a browser key's
   *  sign-in, and an invoice that names an amount and has time left. The
   *  amount is the withdrawal's, and its payment hash the payout's key. */
  const toInvoice = (actor: string, o: { invoice: string; to?: string }) => {
    if (!browserKeyOf(actor)) {
      throw new PayoutError("no_address", "only a sign-in with this browser's own key withdraws to an invoice: sign in with Peel (your Sphinx account) to withdraw");
    }
    let inv;
    try {
      inv = decodeBolt11(typeof o?.invoice === "string" ? o.invoice : "");
    } catch (err) {
      throw new PayoutError("bad_invoice", err instanceof Bolt11Error ? err.message : "not a Lightning invoice");
    }
    if (inv.msat === undefined) throw new PayoutError("bad_invoice", "the invoice names no amount: make one for what you want to withdraw");
    if (inv.expiresAt * 1000 <= now()) throw new PayoutError("bad_invoice", "the invoice has run out: make a new one");
    const to = typeof o.to === "string" && o.to.trim() ? o.to.trim() : inv.invoice;
    return { msat: inv.msat, address: to, key: inv.paymentHash, invoice: inv.invoice };
  };
  const used = () => new PayoutError("bad_invoice", "this invoice was already used here: make a new one");

  const api: Payouts = {
    of(actor, address) {
      const own = address ? { address } : {};
      return Object.freeze({
        view: async () => {
          const ledger = await deps.ledgerIfAny();
          const [balance, earned, rate] = await Promise.all([
            ledger ? ledger.payeeBalance(actor, { now: now() }) : { ...ZERO_BALANCE },
            ledger ? ledger.payeeEarned(actor) : undefined,
            // No rate (the source down, or slow) is no figure, never an error and never a wait: sats are the truth.
            deps.rate ? Promise.race([deps.rate().catch(() => undefined), sleep(RATE_WAIT_MS, undefined, { ref: false })]) : undefined,
          ]);
          const sats = earned === undefined ? undefined : Math.floor(earned / 1000);
          return {
            balance,
            payout: await api.view(actor, { balance, ...own }),
            ...(sats !== undefined ? { xp: { sats, ...levelOf(sats) } } : {}),
            ...(rate ? { rate: { perBtc: { ...rate.perBtc, USD: rate.usdPerBtc }, at: rate.at, source: rate.source } } : {}),
          };
        },
        // An amount, and the session's address: never an invoice or another
        // address a step names.
        withdraw: (o: { msat: number }) => api.pay(actor, { msat: o?.msat, ...own }),
      });
    },

    async pay(actor, o) {
      // 0. A load test's person is never paid (plans/scale-tests.md ruling 6).
      if (deps.testPerson?.(actor)) throw new PayoutError("test_person", TEST_PERSON_REFUSAL);
      // 1. Where it goes: the session's address, the actor's own (or linked) — or, for a
      // sign-in that carries none, the invoice their host page sent.
      const { msat, address, key, invoice } = o && "invoice" in o ? toInvoice(actor, o) : await toAddress(actor, o);
      // 2. The switch, and a wallet that can pay it.
      if (!(await settings()).on) throw new PayoutError("payouts_off", "withdrawing is turned off on this server");
      const payer = await deps.payer();
      if (!payer) throw new PayoutError("no_pay_credential", "this server's wallet has no pay credential: it cannot pay out");
      if (!invoice && !payer.keysend) throw new PayoutError("no_keysend", "this server's wallet cannot pay a Sphinx address (an NWC wallet takes no route hints)");
      // 3. The wallet holds this payout and its fee cap. A keysend inside the
      // wallet's own LSP holds back nothing for a fee. One over what they may
      // withdraw is left to the reserve, which says so: a worker never learns
      // what the wallet holds by asking for more than is theirs.
      const ledger = await deps.ledger();
      const at = now();
      const balance = await walletBalanceMsat(deps.lightning(), balanceMs);
      if (balance === undefined) throw new PayoutError("wallet_unavailable", "this server's wallet did not say what it holds: nothing is paid while that is not known");
      const flat = !invoice && (await inWalletsLsp(payer, address, balanceMs));
      const maxFeeMsat = flat ? OWN_LSP_FEE_MSAT : defaultMaxFeeMsat(msat);
      const cost = msat + maxFeeMsat;
      if (balance < cost && cost <= (await ledger.payeeBalance(actor, { now: at })).withdrawableMsat) {
        throw new PayoutError("wallet_short", "this server's wallet does not hold enough for this withdrawal: ask for less, or wait until it is topped up");
      }
      // An invoice is one payout: never one a payout, a withdrawal or a send
      // still out already named.
      if (invoice && ((await ledger.payoutOf(key)) || (await ledger.withdrawalOf(key)) || (await deps.withdrawals.pending()).some((p) => p.paymentHash === key))) throw used();
      // 4. The reserve: the switch again, the minimum, one on its way, the
      // balance, the day's caps — and the payout is out of the balance.
      let r;
      try {
        r = await ledger.reservePayout({ key, worker: actor, address, msat, maxFeeMsat, ...(flat ? { flatFee: true } : {}), at });
      } catch (err) {
        // Two workers sent one invoice at the same moment: the table's key.
        if (invoice && err instanceof Error && /UNIQUE constraint failed: payouts\.key/.test(err.message)) throw used();
        throw err;
      }
      if (!r.ok) throw refusal(r.reason, { msat, maxFeeMsat, maxMsat: r.maxMsat, settings: r.settings, ...(r.out ? { out: r.out } : {}), stale: r.out ? await staleKeys() : new Set() });
      try {
        const sent = invoice ? deps.withdrawals.payout({ invoice, msat, maxFeeMsat, actor }) : deps.withdrawals.keysend({ key, address, msat, maxFeeMsat, actor });
        return answerOf(await sent, { key, msat, maxFeeMsat });
      } catch (err) {
        if (!(err instanceof WithdrawError)) throw err;
        if (err.code === "no_keysend" || err.code === "no_pay_credential") throw new PayoutError(err.code, err.message.replace(/^[a-z_]+: /, ""));
        // Refused before it went: failed, its reserve back. Anything else may
        // have gone: on its way until the minute's check reads it.
        const p = await ledger.payoutOf(key);
        return { state: p?.state === "out" ? "pending" : "failed", key, msat, feeMsat: 0, maxFeeMsat, error: err.message };
      }
    },

    async view(actor, o) {
      const ledger = await deps.ledgerIfAny();
      const s = ledger ? await ledger.payoutSettings() : { ...DEFAULT_PAYOUT_SETTINGS };
      const at = now();
      const [open, today] = ledger
        ? await Promise.all([ledger.payouts({ worker: actor, state: "out", limit: 1 }), ledger.payoutsToday({ now: at, worker: actor })])
        : [[], { paidMsat: 0, outMsat: 0, workerMsat: 0 }];
      const out = open[0] ? outOf(open[0], await staleKeys()) : undefined;
      const minMsat = s.minSats * 1000;
      const dayLeftMsat = Math.max(0, s.workerDaySats * 1000 - (today.workerMsat ?? 0));
      const serverLeftMsat = Math.max(0, s.serverDaySats * 1000 - today.paidMsat - today.outMsat);
      const payer = await deps.payer().catch(() => null);
      // A browser key's sign-in carries no address: it withdraws to an
      // invoice its host page asks for, which any wallet that pays can pay.
      const own = await isOwnAddress(actor, o.address);
      const lightning = !own && !!browserKeyOf(actor);
      const why: PayoutView["why"] = !own && !lightning ? "no_address" : !s.on ? "off" : !payer ? "no_wallet" : own && !payer.keysend ? "no_keysend" : undefined;
      // To their own Sphinx address on the wallet's LSP: no fee to hold back.
      const flat = !why && !out && own && (await inWalletsLsp(payer, o.address, RATE_WAIT_MS));
      const maxMsat = !why && !out ? payoutMaxMsat({ withdrawableMsat: o.balance.withdrawableMsat, workerLeftMsat: dayLeftMsat, serverLeftMsat, minMsat, ...(flat ? { flatFeeMsat: OWN_LSP_FEE_MSAT } : {}) }) : 0;
      return { on: !why, ...(why ? { why } : {}), ...(lightning ? { to: "lightning" as const } : {}), minMsat, dayLeftMsat, maxMsat, ...(out ? { out } : {}) };
    },

    settings,

    async saveSettings(input, by) {
      return (await deps.ledger()).setPayoutSettings({
        on: input.on,
        minSats: input.minSats,
        workerDaySats: input.workerDaySats,
        serverDaySats: input.serverDaySats,
        ...(input.inviteSats !== undefined ? { inviteSats: input.inviteSats } : {}),
        ...(by ? { by } : {}),
        at: now(),
      });
    },

    async list(q = {}) {
      const ledger = await deps.ledgerIfAny();
      const s = ledger ? await ledger.payoutSettings() : { ...DEFAULT_PAYOUT_SETTINGS };
      const t = ledger ? await ledger.payoutsToday({ now: now() }) : { day: new Date(now()).toISOString().slice(0, 10), paidMsat: 0, outMsat: 0, count: 0 };
      const today = { day: t.day, paidMsat: t.paidMsat, outMsat: t.outMsat, count: t.count, serverLeftMsat: Math.max(0, s.serverDaySats * 1000 - t.paidMsat - t.outMsat) };
      if (!ledger) return { settings: s, today, payouts: [] };
      const { state, ...rest } = q;
      const staleNow = await staleKeys();
      let payouts: Payout[];
      if (state === "stale") {
        // Every stale one is out: the out list, a page at a time, filtered.
        payouts = (await ledger.payouts({ ...rest, state: "out", limit: 500 })).filter((p) => stale(p, staleNow)).slice(0, rest.limit ?? 50);
      } else {
        payouts = await ledger.payouts({ ...rest, ...(state ? { state } : {}) });
      }
      return { settings: s, today, payouts: payouts.map((p) => listed(p, staleNow)) };
    },

    async read(key) {
      const ledger = await deps.ledgerIfAny();
      const p = ledger ? await ledger.payoutOf(key) : undefined;
      if (!ledger || !p) throw new PayoutError("unknown_payout", `no payout ${key}`);
      const answer = await deps.withdrawals.read(key);
      return { payout: listed((await ledger.payoutOf(key))!, await staleKeys()), answer };
    },

    async resolve(key, o, by) {
      const ledger = await deps.ledgerIfAny();
      const p = ledger ? await ledger.payoutOf(key) : undefined;
      if (!ledger || !p) throw new PayoutError("unknown_payout", `no payout ${key}`);
      const r = await deps.withdrawals.resolve(key, { action: o.action, ...(o.feeMsat !== undefined ? { feeMsat: o.feeMsat } : {}), ...(by ? { actor: by } : {}) });
      return { payout: listed((await ledger.payoutOf(key))!, await staleKeys()), action: r.action };
    },

    async sweep() {
      const ledger = await deps.ledgerIfAny();
      if (!ledger) return 0;
      const out = await ledger.payouts({ state: "out", limit: 500 });
      if (!out.length) return 0;
      const pending = new Set((await deps.withdrawals.pending()).map((p) => p.paymentHash));
      let failed = 0;
      let invites: Map<string, WalletInvite> | null | undefined;
      const loadInvites = async (): Promise<Map<string, WalletInvite> | null> => {
        if (invites !== undefined) return invites;
        try {
          const payer = await deps.payer();
          if (!payer?.invites) return (invites = null);
          invites = new Map((await payer.invites()).map((i) => [i.code, i]));
        } catch {
          invites = null;
        }
        return invites;
      };
      for (const p of out) {
        const inviteCode = peelInviteCodeOf(p.address);
        if (inviteCode !== undefined) {
          if (inviteCode === PEEL_INVITE_PENDING) {
            if (now() - p.at >= ORPHAN_AFTER_MS) {
              await ledger.payoutFailed({ key: p.key, why: "never sent: the server stopped before the Peel invite was created", at: now() });
              failed++;
            }
            continue;
          }
          const byCode = await loadInvites();
          if (!byCode) continue;
          const inv = byCode.get(inviteCode);
          if (!inv) {
            if (now() - p.at >= ORPHAN_AFTER_MS) {
              await ledger.payoutFailed({ key: p.key, why: `Peel invite ${inviteCode} no longer exists at the wallet`, at: now() });
              failed++;
            }
            continue;
          }
          if (inv.status === "used") {
            await ledger.payoutSettled({ key: p.key, feeMsat: p.maxFeeMsat, at: now() });
          } else if (inv.status === "cancelled" || inv.status === "failed") {
            await ledger.payoutFailed({ key: p.key, why: `Peel invite ${inviteCode} ${inv.status}`, at: now() });
            failed++;
          }
          continue;
        }
        if (pending.has(p.key) || now() - p.at < ORPHAN_AFTER_MS) continue;
        await ledger.payoutFailed({ key: p.key, why: "never sent: the server stopped between the reserve and the send", at: now() });
        failed++;
      }
      return failed;
    },
  };
  return api;
}
