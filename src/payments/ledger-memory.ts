/**
 * The ledger in memory: `ledger-sqlite.ts`'s twin for tests and in-memory
 * deployments, passing the same conformance suite (ledger.test.ts). Every
 * method checks before it changes anything and never awaits in between, so
 * each is one step, as a transaction is on the file.
 */
import {
  chargeFor,
  creditFor,
  dayOf,
  earningOf,
  adjustmentOf,
  type Adjustment,
  type AdjustmentTotal,
  int,
  LedgerError,
  msRange,
  pageLimit,
  positiveInt,
  payeeBalanceOf,
  rollUp,
  ENTRIES_PAGE,
  ENTRIES_PAGE_MAX,
  EXPIRED_SUBJECT,
  RECENT_DAYS,
  ZERO_BALANCE,
  ZERO_OWED,
  DEFAULT_PAYOUT_SETTINGS,
  payoutChargeMsat,
  payoutRefusal,
  payoutSettingsOf,
  reserveInputOf,
  type Payout,
  type PayoutFailedInput,
  type PayoutListQuery,
  type PayoutSettings,
  type PayoutSettingsInput,
  type PayoutSettledInput,
  type PayoutsToday,
  type ReservePayoutInput,
  type ReservePayoutResult,
  type ChargeInput,
  type ChargeResult,
  type DayRange,
  type Deposit,
  type DepositedRow,
  type DepositInput,
  type EarningsQuery,
  type Earning,
  type EarningsRow,
  type EntryKind,
  type EntryListQuery,
  type FirstUseInput,
  type FirstUseResult,
  type HoldInput,
  type HoldResult,
  type LedgerEntry,
  type LedgerStore,
  type Micros,
  type OpenHold,
  type Outstanding,
  type PayDailyRow,
  type PayeeBalance,
  type WorkersOwed,
  type PayInput,
  type PayResult,
  type ReceivedRow,
  type Recent,
  type SweepResult,
  type PayRestore,
  type RestoreInput,
  type RestoreResult,
  type TakeBackInput,
  type TakeBackResult,
  type TokenBalance,
  type WithdrawalInput,
  type WithdrawnRow,
} from "./ledger.js";
import {
  accountCreditOf,
  accountHoldOf,
  accountOf,
  chargeSplit,
  holdRefusal,
  ownerProblem,
  type Account,
  type AccountCharge,
  type AccountCreditInput,
  type AccountCreditResult,
  type AccountEntry,
  type AccountHold,
  type AccountHoldInput,
  type AccountHoldResult,
  type AccountReleaseInput,
  type OwnersOwed,
} from "./accounts.js";

type AccountRow = { owner: string; paid: number; spent: number; held: number; created: number; createdBy?: string };

const DAY_MS = 24 * 60 * 60 * 1000;
const CHAIN_MAX = 64;

type TokenRow = Omit<TokenBalance, "free">;
type DailyRow = EarningsRow & { day: string; subject: string };

const k = (...parts: Array<string | undefined>) => parts.map((p) => p ?? "").join("\0");

export class MemoryLedgerStore implements LedgerStore {
  private readonly tokens = new Map<string, TokenRow>();
  private readonly byHash = new Map<string, string>();
  private readonly log: LedgerEntry[] = [];
  private readonly byToken = new Map<string, LedgerEntry[]>();
  private readonly holdByKey = new Map<string, LedgerEntry>();
  private readonly holdByRun = new Map<string, LedgerEntry>();
  private readonly chargeByRun = new Map<string, LedgerEntry>();
  private readonly deposits = new Map<string, Deposit>();
  private readonly days = new Map<string, DailyRow>();
  /** Worker pay: by lease, by task + worker, by worker, by day + type. */
  private readonly pays = new Map<string, Earning>();
  private readonly payByTaskWorker = new Map<string, string>();
  private readonly payeeRows = new Map<string, { accepted: number; takenBack: number; withdrawn: number; out: number; answers: number; firstAt: number; lastAt: number }>();
  private readonly payDays = new Map<string, PayDailyRow>();
  private readonly adjustments = new Map<string, Adjustment>();
  private readonly restores: PayRestore[] = [];
  /** Payouts (plans/human-steps.md §8.2), in the order they were reserved. */
  private readonly payoutList: Payout[] = [];
  private readonly payoutByKey = new Map<string, Payout>();
  private settingsRow: PayoutSettings | undefined;
  /** Owner accounts (src/payments/accounts.ts): totals, entries in order,
   *  each task's hold, and per type what its tasks hold and were charged. */
  private readonly accountRows = new Map<string, AccountRow>();
  private readonly accountLog: AccountEntry[] = [];
  private readonly accountHoldRows = new Map<string, AccountHold>();
  private readonly accountTypeRows = new Map<string, { held: number; spent: number }>();

  // ── writes ────────────────────────────────────────────────────────────

  async firstUse(input: FirstUseInput): Promise<FirstUseResult> {
    const at = input.at ?? Date.now();
    need("id", input.id);
    need("paymentHash", input.paymentHash);
    int("expires", input.expires);
    if (!Number.isFinite(input.rate) || input.rate <= 0) throw new RangeError(`rate must be dollars per bitcoin > 0: ${input.rate}`);
    const credited = creditFor(input);
    const known = this.tokens.get(input.id);
    if (known) return { token: balance(known), created: false, credited: 0, carried: 0 };
    const other = this.byHash.get(input.paymentHash);
    if (other) throw new LedgerError("payment_reused", `payment ${input.paymentHash} already bought token ${other}`);
    const t: TokenRow = {
      id: input.id,
      paymentHash: input.paymentHash,
      paid: credited,
      spent: 0,
      held: 0,
      rate: input.rate,
      msat: input.settledMsat,
      created: at,
      expires: input.expires,
    };
    this.tokens.set(t.id, t);
    this.byHash.set(t.paymentHash, t.id);
    this.entry(at, "payment", { token: t.id, usd: credited, msat: input.settledMsat, ref: input.paymentHash });
    let carried = 0;
    if (input.carryFrom && input.carryFrom !== input.id) {
      const from = this.tokens.get(input.carryFrom);
      if (from && from.closed === undefined && from.successor === undefined && from.expires > at) {
        carried = this.move(at, from, t, freeOf(from));
      }
    }
    return { token: balance(t), created: true, credited, carried };
  }

  async hold(input: HoldInput): Promise<HoldResult> {
    const at = input.at ?? Date.now();
    positiveInt("reserve", input.reserve);
    need("subject", input.subject);
    need("runId", input.runId);
    if (input.key !== undefined) {
      const first = this.openHoldByKey(input.token, input.subject, input.key);
      if (first) return { ok: true, existing: true, seq: first.seq, runId: first.runId!, reserve: first.usd!, subject: first.subject! };
    }
    const same = this.holdByRun.get(k(input.token, input.runId));
    if (same) return { ok: true, existing: true, seq: same.seq, runId: same.runId!, reserve: same.usd!, subject: same.subject! };
    const t = this.tokens.get(input.token);
    if (!t) return { ok: false, reason: "unknown", free: 0 };
    const free = freeOf(t);
    if (t.successor !== undefined) return { ok: false, reason: "carried", free: Math.max(0, free), successor: t.successor };
    if (t.closed !== undefined) return { ok: false, reason: "closed", free: Math.max(0, free) };
    if (t.expires <= at) return { ok: false, reason: "expired", free: Math.max(0, free) };
    if (free < input.reserve) return { ok: false, reason: "short", free: Math.max(0, free) };
    t.held += input.reserve;
    const e = this.entry(at, "hold", { token: t.id, usd: input.reserve, subject: input.subject, runId: input.runId, key: input.key });
    if (input.key !== undefined) this.holdByKey.set(k(t.id, `${input.subject}\0${input.key}`), e);
    this.holdByRun.set(k(t.id, input.runId), e);
    return { ok: true, existing: false, seq: e.seq, runId: input.runId, reserve: input.reserve, subject: input.subject };
  }

  async charge(input: ChargeInput): Promise<ChargeResult> {
    const at = input.at ?? Date.now();
    need("runId", input.runId);
    need("subject", input.subject);
    const cost = int("cost", input.cost);
    const failed = input.outcome === "error" ? 1 : 0;
    if (input.token === undefined) {
      const due = chargeFor(input.price, cost, input.outcome);
      const key = k("", input.runId, input.subject);
      const done = this.chargeByRun.get(key);
      if (done) return { seq: done.seq, charged: 0, due, reserve: 0, existing: true };
      const e = this.entry(at, "charge", { usd: 0, subject: input.subject, runId: input.runId, cost, outcome: input.outcome });
      this.chargeByRun.set(key, e);
      this.daily(at, input.subject, 1, failed, 0, cost);
      return { seq: e.seq, charged: 0, due, reserve: 0, existing: false };
    }
    const token = input.token;
    const hold = this.holdByRun.get(k(token, input.runId));
    if (!hold) {
      if (!this.tokens.has(token)) throw new LedgerError("unknown_token", `no token ${token}`);
      throw new LedgerError("no_hold", `token ${token} holds nothing for run ${input.runId}`);
    }
    if (hold.subject !== input.subject) {
      throw new LedgerError("subject_mismatch", `run ${input.runId} was held for ${hold.subject}, charged as ${input.subject}`);
    }
    const reserve = hold.usd!;
    const done = this.chargeByRun.get(k(token, input.runId));
    if (done) {
      const due = chargeFor(input.price, done.cost!, done.outcome!, reserve);
      return { seq: done.seq, charged: done.usd!, due, reserve, existing: true };
    }
    const t = this.tokens.get(token)!;
    const available = Math.max(0, t.paid - t.spent - (t.held - reserve));
    const due = chargeFor(input.price, cost, input.outcome, reserve);
    // Never more than the hold: the reserve is the most a run could be
    // charged (decision 21); what a run spent past it is the seller's.
    const charged = Math.min(due, reserve, available);
    t.held -= reserve;
    t.spent += charged;
    const e = this.entry(at, "charge", { token, usd: charged, subject: input.subject, runId: input.runId, cost, outcome: input.outcome });
    this.chargeByRun.set(k(token, input.runId), e);
    this.daily(at, input.subject, 1, failed, charged, cost);
    const result: ChargeResult = { seq: e.seq, charged, due, reserve, existing: false };
    const left = freeOf(t);
    if (left > 0 && t.successor !== undefined) {
      const end = this.chainEnd(t.successor);
      if (end && end.closed === undefined) result.carried = { to: end.id, usd: this.move(at, t, end, left) };
      else result.expired = this.expire(at, t, left);
    } else if (left > 0 && t.closed !== undefined) {
      result.expired = this.expire(at, t, left);
    }
    return result;
  }

  async sweep(o: { now?: number } = {}): Promise<SweepResult> {
    const now = o.now ?? Date.now();
    let closed = 0;
    let expired = 0;
    for (const t of this.tokens.values()) {
      if (t.closed !== undefined || t.expires > now) continue;
      expired += this.expire(now, t, Math.max(0, freeOf(t)), now);
      closed++;
    }
    return { closed, expired };
  }

  async withdrawal(input: WithdrawalInput): Promise<LedgerEntry> {
    const at = input.at ?? Date.now();
    if (input.purpose === "worker") throw new LedgerError("worker_send", "only a payout's settle writes a worker's withdrawal (payoutSettled)");
    positiveInt("msat", input.msat);
    need("paymentHash", input.paymentHash);
    if (input.feeMsat !== undefined) int("feeMsat", input.feeMsat);
    if (input.usd !== undefined) int("usd", input.usd);
    const known = this.log.find((e) => e.kind === "withdrawal" && e.ref === input.paymentHash);
    if (known) return { ...known };
    return { ...this.entry(at, "withdrawal", { msat: input.msat, feeMsat: input.feeMsat, ref: input.paymentHash, actor: input.actor, usd: input.usd, subject: input.purpose ?? "withdrawal" }) };
  }

  async withdrawalOf(paymentHash: string): Promise<LedgerEntry | undefined> {
    const e = this.log.find((x) => x.kind === "withdrawal" && x.ref === paymentHash);
    return e ? { ...e } : undefined;
  }

  async deposit(input: DepositInput): Promise<Deposit> {
    const at = input.at ?? Date.now();
    positiveInt("msat", input.msat);
    need("paymentHash", input.paymentHash);
    int("at", at);
    if (input.owner !== undefined) need("owner", input.owner);
    const known = this.deposits.get(input.paymentHash);
    if (known) return { ...known };
    const a = input.owner !== undefined ? this.accountRow(input.owner) : undefined;
    const d: Deposit = { at, msat: input.msat, paymentHash: input.paymentHash, ...(input.actor !== undefined ? { actor: input.actor } : {}), ...(input.owner !== undefined ? { owner: input.owner } : {}) };
    this.deposits.set(input.paymentHash, d);
    if (a) {
      a.paid += input.msat;
      this.accountEntry({ at, owner: a.owner, kind: "deposit", msat: input.msat, key: input.paymentHash, ...(input.actor ? { actor: input.actor } : {}) });
    }
    return { ...d };
  }

  async depositOf(paymentHash: string): Promise<Deposit | undefined> {
    const d = this.deposits.get(paymentHash);
    return d ? { ...d } : undefined;
  }

  async deposited(range?: DayRange): Promise<DepositedRow[]> {
    const [from, to] = msRange(range);
    const out = new Map<string, DepositedRow>();
    for (const d of this.deposits.values()) {
      if (d.at < from || d.at >= to) continue;
      const day = dayOf(d.at);
      const r = out.get(day) ?? { day, count: 0, msat: 0 };
      r.count++;
      r.msat += d.msat;
      out.set(day, r);
    }
    return [...out.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  }

  async list(o: EntryListQuery = {}): Promise<LedgerEntry[]> {
    const limit = pageLimit(o.limit, ENTRIES_PAGE, ENTRIES_PAGE_MAX);
    const before = o.before ?? Number.MAX_SAFE_INTEGER;
    const out: LedgerEntry[] = [];
    for (let i = this.log.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.log[i]!;
      if (e.seq >= before || (o.kind && e.kind !== o.kind) || (o.runId && e.runId !== o.runId)) continue;
      out.push({ ...e });
    }
    return out;
  }

  // ── reads ─────────────────────────────────────────────────────────────

  async token(id: string): Promise<TokenBalance | undefined> {
    const t = this.tokens.get(id);
    return t ? balance(t) : undefined;
  }

  async entries(token: string, o: { limit?: number; before?: number } = {}): Promise<LedgerEntry[]> {
    const limit = pageLimit(o.limit, ENTRIES_PAGE, ENTRIES_PAGE_MAX);
    const before = o.before ?? Number.MAX_SAFE_INTEGER;
    const out: LedgerEntry[] = [];
    const list = this.byToken.get(token) ?? [];
    for (let i = list.length - 1; i >= 0 && out.length < limit; i--) if (list[i].seq < before) out.push({ ...list[i] });
    return out;
  }

  async findHold(token: string, subject: string, key: string): Promise<OpenHold | undefined> {
    const e = this.openHoldByKey(token, subject, key);
    return e ? holdOf(e) : undefined;
  }

  /** The hold `key` names on `token` for `subject` while its run is not
   *  charged: a key dedupes a launch in flight, never one that ended or never
   *  ran (its hold freed by a charge of nothing), as a free run's does
   *  (src/public-runs.ts), so the same input runs again once it is done. */
  private openHoldByKey(token: string, subject: string, key: string): LedgerEntry | undefined {
    const e = this.holdByKey.get(k(token, `${subject}\0${key}`));
    return e && !this.chargeByRun.has(k(token, e.runId!)) ? e : undefined;
  }

  async chargeOf(runId: string, subject: string): Promise<LedgerEntry | undefined> {
    const e = this.log.find((x) => x.kind === "charge" && x.runId === runId && x.subject === subject);
    return e ? { ...e } : undefined;
  }

  async openHolds(): Promise<OpenHold[]> {
    const out: OpenHold[] = [];
    for (const t of this.tokens.values()) {
      if (t.held <= 0) continue;
      for (const e of this.byToken.get(t.id) ?? []) {
        if (e.kind === "hold" && !this.chargeByRun.has(k(t.id, e.runId))) out.push(holdOf(e));
      }
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  async earnings(q: EarningsQuery): Promise<EarningsRow[]> {
    const from = q.from ?? "0000-00-00";
    const to = q.to ?? "9999-99-99";
    return rollUp([...this.days.values()].filter((r) => r.day >= from && r.day <= to), q);
  }

  async received(range?: DayRange): Promise<ReceivedRow[]> {
    const [from, to] = msRange(range);
    const out = new Map<string, ReceivedRow>();
    for (const e of this.log) {
      if (e.kind !== "payment" || e.at < from || e.at >= to) continue;
      const day = dayOf(e.at);
      const r = out.get(day) ?? { day, count: 0, msat: 0, usd: 0 };
      r.count++;
      r.msat += e.msat ?? 0;
      r.usd += e.usd ?? 0;
      out.set(day, r);
    }
    return [...out.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  }

  async withdrawn(range?: DayRange): Promise<WithdrawnRow[]> {
    const [from, to] = msRange(range);
    const out = new Map<string, WithdrawnRow>();
    for (const e of this.log) {
      if (e.kind !== "withdrawal" || e.at < from || e.at >= to) continue;
      const day = dayOf(e.at);
      const purpose = (e.subject ?? "withdrawal") as WithdrawnRow["purpose"];
      const r = out.get(k(day, purpose)) ?? { day, purpose, count: 0, msat: 0, feeMsat: 0 };
      r.count++;
      r.msat += e.msat ?? 0;
      r.feeMsat += e.feeMsat ?? 0;
      out.set(k(day, purpose), r);
    }
    return [...out.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.purpose < b.purpose ? -1 : 1));
  }

  async outstanding(): Promise<Outstanding> {
    const o: Outstanding = { tokens: 0, usd: 0, held: 0 };
    for (const t of this.tokens.values()) {
      if (t.closed !== undefined) continue;
      if (t.successor === undefined) o.tokens++;
      o.usd += t.paid - t.spent;
      o.held += t.held;
    }
    return o;
  }

  async recent(subject: string, o: { now?: number; days?: number } = {}): Promise<Recent> {
    const now = o.now ?? Date.now();
    const days = Math.max(1, Math.floor(o.days ?? RECENT_DAYS));
    const from = dayOf(now - (days - 1) * DAY_MS);
    const to = dayOf(now);
    let runs = 0;
    let failed = 0;
    let earned = 0;
    for (const r of this.days.values()) {
      if (r.subject !== subject || r.day < from || r.day > to) continue;
      runs += r.calls;
      failed += r.failed;
      earned += r.earned;
    }
    return { days, runs, failed, earned, average: runs ? Math.round(earned / runs) : 0 };
  }

  async today(subject: string, o: { now?: number } = {}): Promise<EarningsRow> {
    const r = this.days.get(k(dayOf(o.now ?? Date.now()), subject));
    return { key: subject, calls: r?.calls ?? 0, failed: r?.failed ?? 0, earned: r?.earned ?? 0, cost: r?.cost ?? 0 };
  }

  async scan(o: { after?: number; limit?: number } = {}): Promise<LedgerEntry[]> {
    const after = o.after ?? 0;
    const limit = pageLimit(o.limit, 1000, 10_000);
    return this.log.slice(after, after + limit).map((e) => ({ ...e }));
  }

  // ── worker pay (plans/human-steps.md §8.1) ──────────────────────────

  async pay(input: PayInput): Promise<PayResult> {
    const e = earningOf(input);
    if (input.owner !== undefined) need("owner", input.owner);
    const known = this.pays.get(e.lease);
    if (known) return { earning: { ...known }, existing: true };
    const tw = k(e.task, e.worker);
    if (this.payByTaskWorker.has(tw)) throw new Error(`UNIQUE constraint failed: pay.task, pay.worker (${e.task}, ${e.worker})`);
    if (input.owner !== undefined) this.accountRow(input.owner);
    this.pays.set(e.lease, e);
    this.payByTaskWorker.set(tw, e.lease);
    const p = this.payeeRows.get(e.worker);
    if (p) {
      p.accepted += e.msat;
      p.answers += 1;
      p.firstAt = Math.min(p.firstAt, e.at);
      p.lastAt = Math.max(p.lastAt, e.at);
    } else {
      this.payeeRows.set(e.worker, { accepted: e.msat, takenBack: 0, withdrawn: 0, out: 0, answers: 1, firstAt: e.at, lastAt: e.at });
    }
    const day = this.payDay(e);
    day.answers += 1;
    day.msat += e.msat;
    const charge = input.owner === undefined ? undefined : this.chargeAccount(e.at, { owner: input.owner, type: e.type, task: e.task, lease: e.lease, msat: e.msat });
    return { earning: { ...e }, existing: false, ...(charge ? { charge } : {}) };
  }

  async payOf(lease: string): Promise<Earning | undefined> {
    const e = this.pays.get(lease);
    return e ? { ...e } : undefined;
  }

  async payFor(tasks: readonly string[]): Promise<Earning[]> {
    const ids = new Set(tasks);
    return [...this.pays.values()]
      .filter((e) => ids.has(e.task))
      .sort((a, b) => (a.task < b.task ? -1 : a.task > b.task ? 1 : a.worker < b.worker ? -1 : a.worker > b.worker ? 1 : 0))
      .map((e) => ({ ...e }));
  }

  async takeBack(input: TakeBackInput): Promise<TakeBackResult> {
    const at = input.at ?? Date.now();
    need("lease", input.lease);
    need("why", input.why);
    int("at", at);
    const e = this.pays.get(input.lease);
    if (!e) return { lease: input.lease, result: "none" };
    if (e.takenBack === undefined && e.releases > at) {
      Object.assign(e, { takenBack: at, takenBackWhy: input.why, ...(input.by !== undefined ? { takenBackBy: input.by } : {}) });
      this.payeeRows.get(e.worker)!.takenBack += e.msat;
      const day = this.payDay(e);
      day.takenBackAnswers += 1;
      day.takenBackMsat += e.msat;
      const refund = this.refundAccount(at, input.lease, input.why, input.by);
      return { lease: input.lease, result: "taken", earning: { ...e }, ...(refund ? { refund } : {}) };
    }
    return { lease: input.lease, result: e.takenBack !== undefined ? "taken" : "released", earning: { ...e } };
  }

  async restore(input: RestoreInput): Promise<RestoreResult> {
    const at = input.at ?? Date.now();
    need("lease", input.lease);
    int("at", at);
    const e = this.pays.get(input.lease);
    if (!e) return { lease: input.lease, result: "none" };
    if (e.takenBack === undefined) return { lease: input.lease, result: "none", earning: { ...e } };
    if (e.releases <= at) return { lease: input.lease, result: "released", earning: { ...e } };
    this.restores.push({
      lease: e.lease,
      takenBack: e.takenBack,
      takenBackWhy: e.takenBackWhy ?? "",
      ...(e.takenBackBy !== undefined ? { takenBackBy: e.takenBackBy } : {}),
      restored: at,
      ...(input.by !== undefined ? { restoredBy: input.by } : {}),
    });
    delete e.takenBack;
    delete e.takenBackWhy;
    delete e.takenBackBy;
    this.payeeRows.get(e.worker)!.takenBack -= e.msat;
    const day = this.payDay(e);
    day.takenBackAnswers -= 1;
    day.takenBackMsat -= e.msat;
    const last = [...this.accountLog].reverse().find((x) => x.lease === input.lease && x.kind === "charge");
    const charge = last ? this.chargeAccount(at, { owner: last.owner, type: e.type, task: e.task, lease: e.lease, msat: e.msat }) : undefined;
    return { lease: input.lease, result: "restored", earning: { ...e }, ...(charge ? { charge } : {}) };
  }

  async restoresOf(lease: string): Promise<PayRestore[]> {
    return this.restores.filter((r) => r.lease === lease).map((r) => ({ ...r }));
  }

  async payeeBalance(worker: string, o: { now?: number } = {}): Promise<PayeeBalance> {
    return this.balanceOf(worker, o.now ?? Date.now()) ?? { ...ZERO_BALANCE };
  }

  async payeeEarned(worker: string): Promise<number> {
    const p = this.payeeRows.get(worker);
    return p ? Math.max(0, p.accepted - p.takenBack) : 0;
  }

  async payeeBalances(workers: readonly string[], o: { now?: number } = {}): Promise<Record<string, PayeeBalance>> {
    const now = o.now ?? Date.now();
    const out: Record<string, PayeeBalance> = {};
    for (const w of workers) {
      const b = this.balanceOf(w, now);
      if (b) out[w] = b;
    }
    return out;
  }

  async payDaily(range: DayRange = {}): Promise<PayDailyRow[]> {
    const from = range.from ?? "0000-00-00";
    const to = range.to ?? "9999-99-99";
    return [...this.payDays.values()]
      .filter((r) => r.day >= from && r.day <= to)
      .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.type < b.type ? -1 : a.type > b.type ? 1 : 0))
      .map((r) => ({ ...r }));
  }

  async owedToWorkers(o: { now?: number } = {}): Promise<WorkersOwed> {
    const now = o.now ?? Date.now();
    const out = { ...ZERO_OWED };
    for (const worker of this.payeeRows.keys()) {
      const b = this.balanceOf(worker, now)!;
      if (b.totalMsat <= 0) continue;
      out.payees += 1;
      out.owedMsat += b.totalMsat;
      out.heldMsat += b.heldMsat;
      out.withdrawableMsat += b.withdrawableMsat;
    }
    return out;
  }

  async adjust(input: Adjustment, o: { capMsat?: number } = {}): Promise<{ row: Adjustment; existing: boolean }> {
    const x = adjustmentOf(input);
    const known = this.adjustments.get(x.key);
    if (known) return { row: { ...known }, existing: true };
    if (o.capMsat !== undefined) {
      let given = 0;
      if (x.ref !== undefined) for (const a of this.adjustments.values()) if (a.ref === x.ref && a.worker === x.worker) given += a.msat;
      if (given + x.msat > o.capMsat) throw new LedgerError("over_cap", `${x.worker} was given ${given / 1000} sats on ${x.ref ?? "this"} already; ${x.msat / 1000} more passes the cap of ${o.capMsat / 1000}`);
    }
    if (x.owner !== undefined) {
      const a = accountOf(this.accountRow(x.owner));
      if (a.freeMsat < x.msat) throw new LedgerError("insufficient_funds", `${x.owner}'s account has ${a.freeMsat / 1000} sats free; the adjustment is ${x.msat / 1000}`);
      this.chargeAccount(x.at, { owner: x.owner, type: x.type, msat: x.msat, key: x.key, ...(x.by ? { actor: x.by } : {}), ...(x.why ? { why: x.why } : {}) });
    }
    this.adjustments.set(x.key, x);
    const p = this.payeeRows.get(x.worker) ?? { accepted: 0, takenBack: 0, withdrawn: 0, out: 0, answers: 0, firstAt: x.at, lastAt: x.at };
    this.payeeRows.set(x.worker, { ...p, accepted: p.accepted + x.msat, firstAt: Math.min(p.firstAt, x.at), lastAt: Math.max(p.lastAt, x.at) });
    this.payDay(x).msat += x.msat;
    return { row: { ...x }, existing: false };
  }

  async adjustmentTotals(q: { types?: readonly string[]; since?: number } = {}): Promise<AdjustmentTotal[]> {
    const sums = new Map<string, AdjustmentTotal>();
    for (const x of this.adjustments.values()) {
      if (x.at < (q.since ?? 0) || (q.types && !q.types.includes(x.type))) continue;
      const t = sums.get(k(x.type, x.kind)) ?? { type: x.type, kind: x.kind, msat: 0 };
      t.msat += x.msat;
      sums.set(k(x.type, x.kind), t);
    }
    return [...sums.values()];
  }

  // ── owner accounts (src/payments/accounts.ts) ──────────────────────────

  async openAccount(o: { owner: string; actor?: string; at?: number }): Promise<Account> {
    const p = ownerProblem(o?.owner);
    if (p) throw new RangeError(p);
    const at = o.at ?? Date.now();
    int("at", at);
    const row = this.accountRows.get(o.owner) ?? { owner: o.owner, paid: 0, spent: 0, held: 0, created: at, ...(o.actor ? { createdBy: o.actor } : {}) };
    this.accountRows.set(o.owner, row);
    return accountOf(row);
  }

  async account(owner: string): Promise<Account | undefined> {
    const row = this.accountRows.get(owner);
    return row ? accountOf(row) : undefined;
  }

  async accounts(): Promise<Account[]> {
    return [...this.accountRows.values()].sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0)).map((r) => accountOf(r));
  }

  async accountEntries(owner: string, o: { limit?: number; before?: number } = {}): Promise<AccountEntry[]> {
    const limit = pageLimit(o.limit, ENTRIES_PAGE, ENTRIES_PAGE_MAX);
    const before = o.before ?? Number.MAX_SAFE_INTEGER;
    return this.accountLog.filter((e) => e.owner === owner && e.seq < before).reverse().slice(0, limit).map((e) => ({ ...e }));
  }

  async accountCredit(input: AccountCreditInput): Promise<AccountCreditResult> {
    const c = accountCreditOf(input);
    const row = this.accountRow(c.owner);
    const known = this.accountLog.find((e) => e.owner === c.owner && e.key === c.key && (e.kind === "deposit" || e.kind === "adjustment"));
    if (known) return { ok: true, entry: { ...known }, account: accountOf(row), existing: true };
    if (c.msat < 0 && -c.msat > accountOf(row).freeMsat) return { ok: false, reason: "short", account: accountOf(row) };
    if (c.msat > 0) row.paid += c.msat;
    else row.spent += -c.msat;
    const entry = this.accountEntry({ at: c.at, owner: c.owner, kind: c.kind, msat: c.msat, key: c.key, ...(c.actor ? { actor: c.actor } : {}), ...(c.why ? { why: c.why } : {}) });
    return { ok: true, entry: { ...entry }, account: accountOf(row), existing: false };
  }

  async accountHold(input: AccountHoldInput): Promise<AccountHoldResult> {
    const h = accountHoldOf(input);
    const known = this.accountHoldRows.get(h.task);
    if (known) return { ok: true, hold: { ...known }, existing: true };
    const row = this.accountRow(h.owner);
    const free = accountOf(row).freeMsat;
    const t = this.accountTypeRows.get(h.type);
    const refused = holdRefusal({ msat: h.msat, freeMsat: free, ...(h.budgetMsat !== undefined ? { budgetMsat: h.budgetMsat } : {}), typeUsedMsat: t ? t.held + t.spent : 0 });
    if (refused) return { ok: false, reason: refused.reason, freeMsat: free, ...(refused.budgetLeftMsat !== undefined ? { budgetLeftMsat: refused.budgetLeftMsat } : {}) };
    const hold: AccountHold = { task: h.task, owner: h.owner, type: h.type, msat: h.msat, leftMsat: h.msat, at: h.at };
    this.accountHoldRows.set(h.task, hold);
    row.held += h.msat;
    this.typeMove(h.type, h.msat, 0);
    this.accountEntry({ at: h.at, owner: h.owner, kind: "hold", msat: h.msat, type: h.type, task: h.task });
    return { ok: true, hold: { ...hold }, existing: false };
  }

  async accountRelease(input: AccountReleaseInput): Promise<number> {
    need("task", input?.task);
    const keep = input.keepMsat ?? 0;
    int("keepMsat", keep);
    const at = input.at ?? Date.now();
    int("at", at);
    const h = this.accountHoldRows.get(input.task);
    const x = h ? Math.max(0, h.leftMsat - keep) : 0;
    if (!h || !x) return 0;
    h.leftMsat -= x;
    this.accountRows.get(h.owner)!.held -= x;
    this.typeMove(h.type, -x, 0);
    this.accountEntry({ at, owner: h.owner, kind: "release", msat: x, type: h.type, task: h.task, ...(input.why ? { why: input.why } : {}) });
    return x;
  }

  async accountHoldOf(task: string): Promise<AccountHold | undefined> {
    const h = this.accountHoldRows.get(task);
    return h ? { ...h } : undefined;
  }

  async accountHolds(o: { after?: string; limit?: number } = {}): Promise<AccountHold[]> {
    const limit = pageLimit(o.limit, ENTRIES_PAGE, ENTRIES_PAGE_MAX);
    const after = o.after ?? "";
    return [...this.accountHoldRows.values()]
      .filter((h) => h.leftMsat > 0 && h.task > after)
      .sort((a, b) => (a.task < b.task ? -1 : 1))
      .slice(0, limit)
      .map((h) => ({ ...h }));
  }

  async owedToOwners(): Promise<OwnersOwed> {
    let owedMsat = 0;
    let heldMsat = 0;
    for (const r of this.accountRows.values()) {
      owedMsat += r.paid - r.spent;
      heldMsat += r.held;
    }
    return { owedMsat, heldMsat, accounts: this.accountRows.size };
  }

  private accountRow(owner: string): AccountRow {
    const row = this.accountRows.get(owner);
    if (!row) throw new LedgerError("unknown_account", `no account ${owner} here: an admin opens it`);
    return row;
  }

  private accountEntry(e: Omit<AccountEntry, "seq">): AccountEntry {
    const entry: AccountEntry = { seq: this.accountLog.length + 1, ...e };
    this.accountLog.push(entry);
    return entry;
  }

  private typeMove(type: string, held: number, spent: number): void {
    const t = this.accountTypeRows.get(type) ?? { held: 0, spent: 0 };
    t.held += held;
    t.spent += spent;
    this.accountTypeRows.set(type, t);
  }

  /** `ledger-sqlite.ts`'s charge: the task's hold first, then what is free. */
  private chargeAccount(at: number, o: { owner: string; type: string; task?: string; lease?: string; msat: number; key?: string; actor?: string; why?: string }): AccountCharge {
    const row = this.accountRow(o.owner);
    const h = o.task ? this.accountHoldRows.get(o.task) : undefined;
    const split = chargeSplit({ msat: o.msat, leftMsat: h && h.owner === o.owner ? h.leftMsat : 0, freeMsat: accountOf(row).freeMsat });
    const msat = split.fromHold + split.fromFree;
    if (split.fromHold) h!.leftMsat -= split.fromHold;
    row.held -= split.fromHold;
    row.spent += msat;
    this.typeMove(o.type, -split.fromHold, msat);
    this.accountEntry({
      at,
      owner: o.owner,
      kind: "charge",
      msat,
      type: o.type,
      ...(o.task ? { task: o.task } : {}),
      ...(o.lease ? { lease: o.lease } : {}),
      ...(o.key ? { key: o.key } : {}),
      ...(o.actor ? { actor: o.actor } : {}),
      ...(o.why ? { why: o.why } : {}),
      ...(split.short ? { shortMsat: split.short } : {}),
    });
    return { owner: o.owner, msat, shortMsat: split.short };
  }

  /** Gives back what a lease's answer was charged, net of earlier refunds. */
  private refundAccount(at: number, lease: string, why: string, by?: string): { owner: string; msat: number } | undefined {
    const net = new Map<string, { owner: string; type: string; task?: string; msat: number }>();
    for (const e of this.accountLog) {
      if (e.lease !== lease || (e.kind !== "charge" && e.kind !== "refund")) continue;
      const key = k(e.owner, e.type, e.task);
      const n = net.get(key) ?? { owner: e.owner, type: e.type ?? "", ...(e.task ? { task: e.task } : {}), msat: 0 };
      n.msat += e.kind === "charge" ? e.msat : -e.msat;
      net.set(key, n);
    }
    let out: { owner: string; msat: number } | undefined;
    for (const n of net.values()) {
      if (n.msat <= 0) continue;
      this.accountRows.get(n.owner)!.spent -= n.msat;
      this.typeMove(n.type, 0, -n.msat);
      this.accountEntry({ at, owner: n.owner, kind: "refund", msat: n.msat, type: n.type, ...(n.task ? { task: n.task } : {}), lease, why, ...(by ? { actor: by } : {}) });
      out = { owner: n.owner, msat: n.msat };
    }
    return out;
  }

  async forgetWorkers(workers: readonly string[]): Promise<number> {
    const who = new Set(workers);
    let n = 0;
    for (const [lease, e] of [...this.pays]) {
      if (!who.has(e.worker)) continue;
      const d = this.payDay(e);
      d.answers -= 1;
      d.msat -= e.msat;
      if (e.takenBack !== undefined) {
        d.takenBackAnswers -= 1;
        d.takenBackMsat -= e.msat;
      }
      for (let i = this.restores.length - 1; i >= 0; i--) {
        if (this.restores[i]!.lease === lease) {
          this.restores.splice(i, 1);
          n++;
        }
      }
      this.pays.delete(lease);
      this.payByTaskWorker.delete(k(e.task, e.worker));
      n++;
    }
    for (const [key, a] of [...this.adjustments]) {
      if (!who.has(a.worker)) continue;
      this.payDay({ at: a.at, type: a.type }).msat -= a.msat;
      this.adjustments.delete(key);
      n++;
    }
    for (const [key, d] of [...this.payDays]) if (!d.answers && !d.msat && !d.takenBackAnswers && !d.takenBackMsat) this.payDays.delete(key);
    for (const w of who) if (this.payeeRows.delete(w)) n++;
    return n;
  }

  private payDay(e: Pick<Earning, "at" | "type">): PayDailyRow {
    const day = dayOf(e.at);
    const key = k(day, e.type);
    let r = this.payDays.get(key);
    if (!r) {
      r = { day, type: e.type, answers: 0, msat: 0, takenBackAnswers: 0, takenBackMsat: 0 };
      this.payDays.set(key, r);
    }
    return r;
  }

  private balanceOf(worker: string, now: number): PayeeBalance | undefined {
    const p = this.payeeRows.get(worker);
    if (!p) return undefined;
    let held = 0;
    let next: number | undefined;
    for (const e of this.pays.values()) {
      if (e.worker !== worker || e.takenBack !== undefined || e.releases <= now) continue;
      held += e.msat;
      next = next === undefined ? e.releases : Math.min(next, e.releases);
    }
    return payeeBalanceOf({ accepted: p.accepted, takenBack: p.takenBack, withdrawn: p.withdrawn, out: p.out, held, ...(next !== undefined ? { nextReleaseAt: next } : {}) });
  }

  // ── payouts (plans/human-steps.md §8.2) ─────────────────────────────────

  async reservePayout(input: ReservePayoutInput): Promise<ReservePayoutResult> {
    const i = reserveInputOf(input);
    const day = dayOf(i.at);
    const settings = this.settingsNow();
    const out = this.payoutList.find((p) => p.worker === i.worker && p.state === "out");
    const withdrawableMsat = this.balanceOf(i.worker, i.at)?.withdrawableMsat ?? 0;
    const today = this.payoutDay(day, i.worker);
    const r = payoutRefusal({ settings, msat: i.msat, maxFeeMsat: i.maxFeeMsat, ...(i.flatFee ? { flatFee: true } : {}), out, withdrawableMsat, workerTodayMsat: today.workerMsat ?? 0, serverTodayMsat: today.paidMsat + today.outMsat });
    if (r.reason) return { ok: false, reason: r.reason, maxMsat: r.maxMsat, ...(out ? { out: { ...out } } : {}), settings };
    if (this.payoutByKey.has(i.key)) throw new Error(`UNIQUE constraint failed: payouts.key (${i.key})`);
    const p: Payout = { seq: this.payoutList.length + 1, key: i.key, worker: i.worker, address: i.address, msat: i.msat, maxFeeMsat: i.maxFeeMsat, state: "out", at: i.at, day };
    this.payoutList.push(p);
    this.payoutByKey.set(p.key, p);
    this.payeeRows.get(i.worker)!.out += i.msat + i.maxFeeMsat;
    return { ok: true, payout: { ...p } };
  }

  async payoutSettled(input: PayoutSettledInput): Promise<{ payout: Payout; entry: LedgerEntry }> {
    const at = input.at ?? Date.now();
    need("key", input.key);
    int("feeMsat", input.feeMsat);
    if (input.usd !== undefined) int("usd", input.usd);
    const p = this.payoutByKey.get(input.key);
    if (!p) throw new LedgerError("unknown_payout", `no payout ${input.key}`);
    if (p.state === "paid") return { payout: { ...p }, entry: { ...this.log.find((e) => e.kind === "withdrawal" && e.ref === p.key)! } };
    if (p.state === "failed") throw new LedgerError("payout_failed", `payout ${p.key} failed (${p.why ?? "no reason"}): its reserve went back to the worker`);
    const entry = this.entry(at, "withdrawal", { msat: p.msat, feeMsat: input.feeMsat, ref: p.key, actor: p.worker, usd: input.usd, subject: "worker" });
    Object.assign(p, { state: "paid", feeMsat: input.feeMsat, ended: at, ...(input.paymentHash ? { paymentHash: input.paymentHash } : {}), ...(input.by !== undefined ? { by: input.by } : {}) });
    const payee = this.payeeRows.get(p.worker)!;
    payee.out -= p.msat + p.maxFeeMsat;
    payee.withdrawn += payoutChargeMsat(p, input.feeMsat);
    return { payout: { ...p }, entry: { ...entry } };
  }

  async payoutFailed(input: PayoutFailedInput): Promise<Payout> {
    const at = input.at ?? Date.now();
    need("key", input.key);
    need("why", input.why);
    const p = this.payoutByKey.get(input.key);
    if (!p) throw new LedgerError("unknown_payout", `no payout ${input.key}`);
    if (p.state !== "out") return { ...p };
    Object.assign(p, { state: "failed", why: input.why, ended: at, ...(input.by !== undefined ? { by: input.by } : {}) });
    this.payeeRows.get(p.worker)!.out -= p.msat + p.maxFeeMsat;
    return { ...p };
  }

  async setPayoutAddress(key: string, address: string): Promise<void> {
    need("key", key);
    need("address", address);
    const p = this.payoutByKey.get(key);
    if (p && p.state === "out") p.address = address;
  }

  async payoutOf(key: string): Promise<Payout | undefined> {
    const p = this.payoutByKey.get(key);
    return p ? { ...p } : undefined;
  }

  async payouts(q: PayoutListQuery = {}): Promise<Payout[]> {
    const limit = pageLimit(q.limit, ENTRIES_PAGE, ENTRIES_PAGE_MAX);
    const before = q.before ?? Number.MAX_SAFE_INTEGER;
    const out: Payout[] = [];
    for (let i = this.payoutList.length - 1; i >= 0 && out.length < limit; i--) {
      const p = this.payoutList[i]!;
      if (p.seq >= before || (q.state && p.state !== q.state) || (q.worker && p.worker !== q.worker)) continue;
      out.push({ ...p });
    }
    return out;
  }

  async payoutsToday(o: { now?: number; worker?: string } = {}): Promise<PayoutsToday> {
    return this.payoutDay(dayOf(o.now ?? Date.now()), o.worker);
  }

  async payoutSettings(): Promise<PayoutSettings> {
    return this.settingsNow();
  }

  async setPayoutSettings(input: PayoutSettingsInput): Promise<PayoutSettings> {
    const s = payoutSettingsOf(input);
    const at = input.at ?? Date.now();
    int("at", at);
    this.settingsRow = { ...s, ...(input.by !== undefined ? { changedBy: input.by } : {}), changedAt: at };
    return this.settingsNow();
  }

  private settingsNow(): PayoutSettings {
    return { ...(this.settingsRow ?? DEFAULT_PAYOUT_SETTINGS) };
  }

  private payoutDay(day: string, worker?: string): PayoutsToday {
    const t: PayoutsToday = { day, paidMsat: 0, outMsat: 0, count: 0, ...(worker !== undefined ? { workerMsat: 0 } : {}) };
    for (const p of this.payoutList) {
      if (p.day !== day || p.state === "failed") continue;
      if (p.state === "paid") t.paidMsat += p.msat;
      else t.outMsat += p.msat;
      t.count++;
      if (worker !== undefined && p.worker === worker) t.workerMsat! += p.msat;
    }
    return t;
  }

  async close(): Promise<void> {}

  // ── the steps of a write ───────────────────────────────────────────────

  private entry(at: number, kind: EntryKind, fields: Partial<LedgerEntry>): LedgerEntry {
    const e: LedgerEntry = { seq: this.log.length + 1, at, kind };
    for (const [name, v] of Object.entries(fields)) if (v !== undefined) (e as unknown as Record<string, unknown>)[name] = v;
    this.log.push(e);
    if (e.token !== undefined) {
      const list = this.byToken.get(e.token) ?? [];
      list.push(e);
      this.byToken.set(e.token, list);
    }
    return e;
  }

  private move(at: number, from: TokenRow, to: TokenRow, usd: Micros): Micros {
    const moved = Math.max(0, usd);
    from.spent += moved;
    from.successor = to.id;
    to.paid += moved;
    this.entry(at, "carry", { token: from.id, usd: -moved || 0, ref: to.id });
    this.entry(at, "carry", { token: to.id, usd: moved, ref: from.id });
    return moved;
  }

  private expire(at: number, t: TokenRow, usd: Micros, closeAt?: number): Micros {
    if (closeAt !== undefined) t.closed = closeAt;
    t.spent += usd;
    this.entry(at, "expiry", { token: t.id, usd, subject: EXPIRED_SUBJECT });
    this.daily(at, EXPIRED_SUBJECT, 0, 0, usd, 0);
    return usd;
  }

  private daily(at: number, subject: string, calls: number, failed: number, earned: Micros, cost: Micros): void {
    const day = dayOf(at);
    const key = k(day, subject);
    const r = this.days.get(key) ?? { key: subject, day, subject, calls: 0, failed: 0, earned: 0, cost: 0 };
    r.calls += calls;
    r.failed += failed;
    r.earned += earned;
    r.cost += cost;
    this.days.set(key, r);
  }

  private chainEnd(id: string): TokenRow | undefined {
    let t = this.tokens.get(id);
    for (let hops = 0; t && t.successor !== undefined && hops < CHAIN_MAX; hops++) t = this.tokens.get(t.successor);
    return t;
  }
}

function need(name: string, v: string | undefined): void {
  if (typeof v !== "string" || !v) throw new RangeError(`${name} is required`);
}

function freeOf(t: TokenRow): number {
  return t.paid - t.spent - t.held;
}

function balance(t: TokenRow): TokenBalance {
  const b: TokenBalance = {
    id: t.id,
    paymentHash: t.paymentHash,
    paid: t.paid,
    spent: t.spent,
    held: t.held,
    free: freeOf(t),
    rate: t.rate,
    msat: t.msat,
    created: t.created,
    expires: t.expires,
  };
  if (t.closed !== undefined) b.closed = t.closed;
  if (t.successor !== undefined) b.successor = t.successor;
  return b;
}

function holdOf(e: LedgerEntry): OpenHold {
  const h: OpenHold = { seq: e.seq, at: e.at, token: e.token!, runId: e.runId!, subject: e.subject!, reserve: e.usd! };
  if (e.key !== undefined) h.key = e.key;
  return h;
}
