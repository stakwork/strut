/**
 * THE PAY DOOR: a package records what people earn here.
 *
 * A package whose `strut.yaml` says `requires.pay: true` (shown at install,
 * src/packages/format.ts) has `ctx.services.pay` on its steps' bag, and no
 * other step has it: strut hands the door to the registry, and the fence
 * puts it on that package's steps alone (src/packages/fence.ts). It books
 * into the ledger's WORKER PAY (src/payments/ledger.ts), the tables strut's
 * task store books into, so what a package records is part of the one
 * balance a person has here: what `task/me` shows, what a payout draws on,
 * what the books count as owed to workers.
 *
 * NOTHING ON IT SENDS MONEY. It does not pay out, read the wallet, change
 * the payout settings or name where money goes. A person withdraws through
 * strut's own door (src/payments/payouts.ts), inside its switch, minimum,
 * day caps and solvency check.
 *
 * NAMESPACED. Every row is the calling package's: a reference `ref` is kept
 * as `<package>:<ref>` (the `pay` row's lease and task, an adjustment's key
 * and ref) and a label as `<package>:<label>` (the row's type). The task
 * store's leases and tasks are 32 hex and its type names hold no `:`, so it
 * never reaches a package's rows, nor a package its; and every call here
 * prefixes the package it was made for, so one package never names
 * another's. Answers read in the package's own terms, the prefix taken off.
 *
 * The run that booked is on the row (`workflow`, `runId`, `path`), and the
 * run's person is `by` on a take-back, a restore and an adjustment.
 */
import { LedgerError, type Adjustment, type Earning, type LedgerStore, type PayeeBalance, ZERO_BALANCE } from "./ledger.js";

/** One earning a package recorded, in its own terms. */
export interface PackageEarning {
  /** The package's reference: the same ref again books nothing. */
  ref: string;
  /** The person it is owed to: their actor. */
  to: string;
  msat: number;
  label: string;
  /** When it was booked, epoch ms. */
  at: number;
  /** When it can be withdrawn; until then it may be taken back. */
  releases: number;
  /** The run that booked it. */
  workflow?: string;
  runId?: string;
  path?: string;
  /** When it was taken back, why and by whom; it no longer counts. */
  takenBack?: number;
  takenBackWhy?: string;
  takenBackBy?: string;
}

/** One adjustment a package recorded, in its own terms. */
export interface PackageAdjustment {
  key: string;
  to: string;
  msat: number;
  label: string;
  at: number;
  /** What it was given on, which its cap counts. */
  ref?: string;
  note?: string;
  by?: string;
}

export interface PayBookInput {
  /** The person it is owed to: their actor. */
  to: string;
  /** Whole msat > 0. */
  msat: number;
  /** The package's own reference; the same ref again books nothing and
   *  answers the first. */
  ref: string;
  /** What it is for, in reports. Default `pay`. */
  label?: string;
  /** Held until then, epoch ms: it may be taken back until it releases.
   *  Absent or past: withdrawable at once. */
  holdUntil?: number;
}

export interface PayAdjustInput {
  to: string;
  /** Whole msat > 0. */
  msat: number;
  /** Unique: the same key again writes nothing and answers the first. */
  key: string;
  label?: string;
  /** What it is given on: with `capMsat`, refused (`over_cap`) when what
   *  `to` was already given on this ref and this would pass the cap. */
  ref?: string;
  capMsat?: number;
  /** A note for whoever reads the books. */
  note?: string;
}

export type PayTakeBackResult = { ref: string; result: "taken" | "released" | "none"; earning?: PackageEarning };
export type PayRestoreResult = { ref: string; result: "restored" | "released" | "none"; earning?: PackageEarning };

/** `ctx.services.pay`: what a package with `requires.pay` may do. */
export interface PayCapability {
  /** Records what `to` earned: withdrawable once `holdUntil` passes. */
  book(input: PayBookInput): Promise<{ earning: PackageEarning; existing: boolean }>;
  /** Takes an earning back while it is held: `released` past its hold (the
   *  person's), `taken` now or already, `none` when the ref booked nothing. */
  takeBack(input: { ref: string; why: string }): Promise<PayTakeBackResult>;
  /** Undoes a take-back while the earning is still held. */
  restore(input: { ref: string }): Promise<PayRestoreResult>;
  /** Gives `to` sats at once, beside what they earned: no hold, no take-back. */
  adjust(input: PayAdjustInput): Promise<{ adjustment: PackageAdjustment; existing: boolean }>;
  /** The earnings these refs booked (this package's alone). */
  earnings(refs: readonly string[]): Promise<PackageEarning[]>;
  /** What a person is owed here, held and withdrawable: their one balance,
   *  whoever booked it. */
  balance(actor: string): Promise<PayeeBalance>;
  /** The same for several people; one with nothing earned is left out. */
  balances(actors: readonly string[]): Promise<Record<string, PayeeBalance>>;
  /** Everything a person ever earned here, msat (a withdrawal never lowers it). */
  earned(actor: string): Promise<number>;
}

/** What the door reads and writes through. */
export interface PayDoorDeps {
  /** The ledger, opened on first use. */
  ledger: () => Promise<LedgerStore>;
  /** The ledger when one is open or on disk; reads answer zero without one. */
  ledgerIfAny?: () => Promise<LedgerStore | null | undefined>;
  /** The clock holds are read by: the task store's. */
  now?: () => number;
}

/** The run a package's step works in: what a booking records. */
export interface PayRun {
  actor?: string;
  workflow?: string;
  runId?: string;
  path?: string;
}

/** Makes the package's `pay` for one call (the fence's). */
export type PayDoor = (pkg: string, run: PayRun) => PayCapability;

const REF_MAX = 256;
const ACTOR_MAX = 512;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9._/-]{0,62}[a-z0-9])?$/;
const DEFAULT_LABEL = "pay";
const ADJUSTMENT_KIND = "bonus";

const refused = (code: string, why: string): Error => new Error(`${code}: ${why}`);

function text(name: string, v: unknown, max: number): string {
  if (typeof v !== "string" || !v) throw refused("bad_request", `${name} is required`);
  if (v.length > max || /[\u0000-\u001f\u007f]/.test(v)) throw refused("bad_request", `${name} is at most ${max} characters, with no control characters`);
  return v;
}

function labelOf(v: unknown): string {
  if (v === undefined) return DEFAULT_LABEL;
  if (typeof v !== "string" || !LABEL_RE.test(v)) throw refused("bad_request", `a label is lowercase letters, digits, ".", "_", "-" and "/", at most 64 (got ${JSON.stringify(v)})`);
  return v;
}

function msatOf(name: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw refused("bad_request", `${name} is whole msat > 0`);
  return v;
}

/**
 * The door: `door(pkg, run)` is the `pay` a step of `pkg` holds in `run`.
 * Only the fence calls it, for a package whose installed version holds the
 * grant (`upstream.pay`).
 */
export function payDoor(deps: PayDoorDeps): PayDoor {
  const now = deps.now ?? Date.now;
  const readLedger = async () => (deps.ledgerIfAny ? await deps.ledgerIfAny() : await deps.ledger());
  return (pkg, run) => {
    const prefix = `${pkg}:`;
    const own = (ref: unknown) => `${prefix}${text("ref", ref, REF_MAX)}`;
    const ownLabel = (label: unknown) => `${prefix}${labelOf(label)}`;
    const bare = (v: string) => (v.startsWith(prefix) ? v.slice(prefix.length) : v);
    const earningOf = (e: Earning): PackageEarning => ({
      ref: bare(e.lease),
      to: e.worker,
      msat: e.msat,
      label: bare(e.type),
      at: e.at,
      releases: e.releases,
      ...(e.workflow ? { workflow: e.workflow } : {}),
      ...(e.runId ? { runId: e.runId } : {}),
      ...(e.path ? { path: e.path } : {}),
      ...(e.takenBack !== undefined ? { takenBack: e.takenBack } : {}),
      ...(e.takenBackWhy !== undefined ? { takenBackWhy: e.takenBackWhy } : {}),
      ...(e.takenBackBy !== undefined ? { takenBackBy: e.takenBackBy } : {}),
    });
    const adjustmentOf = (a: Adjustment): PackageAdjustment => ({
      key: bare(a.key),
      to: a.worker,
      msat: a.msat,
      label: bare(a.type),
      at: a.at,
      ...(a.ref ? { ref: bare(a.ref) } : {}),
      ...(a.why ? { note: a.why } : {}),
      ...(a.by ? { by: a.by } : {}),
    });
    const by = run.actor ? { by: run.actor } : {};
    const cap: PayCapability = {
      async book(input) {
        const lease = own(input.ref);
        const to = text("to", input.to, ACTOR_MAX);
        const msat = msatOf("msat", input.msat);
        const type = ownLabel(input.label);
        if (input.holdUntil !== undefined && !Number.isSafeInteger(input.holdUntil)) throw refused("bad_request", "holdUntil is epoch ms");
        const at = now();
        const r = await (await deps.ledger()).pay({
          lease,
          task: lease,
          worker: to,
          type,
          msat,
          at,
          releases: Math.max(at, input.holdUntil ?? at),
          ...(run.workflow ? { workflow: run.workflow } : {}),
          ...(run.runId ? { runId: run.runId } : {}),
          ...(run.path ? { path: run.path } : {}),
        });
        return { earning: earningOf(r.earning), existing: r.existing };
      },
      async takeBack(input) {
        const lease = own(input.ref);
        const why = text("why", input.why, 2000);
        const r = await (await deps.ledger()).takeBack({ lease, why, ...by, at: now() });
        return { ref: bare(r.lease), result: r.result, ...(r.earning ? { earning: earningOf(r.earning) } : {}) };
      },
      async restore(input) {
        const lease = own(input.ref);
        const r = await (await deps.ledger()).restore({ lease, ...by, at: now() });
        return { ref: bare(r.lease), result: r.result, ...(r.earning ? { earning: earningOf(r.earning) } : {}) };
      },
      async adjust(input) {
        const key = own(input.key);
        const to = text("to", input.to, ACTOR_MAX);
        const msat = msatOf("msat", input.msat);
        const type = ownLabel(input.label);
        const ref = input.ref === undefined ? undefined : own(input.ref);
        const capMsat = input.capMsat === undefined ? undefined : msatOf("capMsat", input.capMsat);
        if (capMsat !== undefined && ref === undefined) throw refused("bad_request", "capMsat caps what was given on a ref: name the ref");
        const note = input.note === undefined ? undefined : text("note", input.note, 2000);
        try {
          const r = await (await deps.ledger()).adjust(
            { key, worker: to, kind: ADJUSTMENT_KIND, type, msat, at: now(), ...(note ? { why: note } : {}), ...by, ...(ref ? { ref } : {}) },
            capMsat === undefined ? {} : { capMsat },
          );
          return { adjustment: adjustmentOf(r.row), existing: r.existing };
        } catch (err) {
          // The ledger names the row by its namespaced ref: say it in the package's terms.
          if (err instanceof LedgerError && err.code === "over_cap" && ref) throw refused("over_cap", err.message.slice("over_cap: ".length).split(ref).join(bare(ref)));
          throw err;
        }
      },
      async earnings(refs) {
        if (!Array.isArray(refs)) throw refused("bad_request", "refs is a list");
        if (!refs.length) return [];
        const ledger = await readLedger();
        if (!ledger) return [];
        const rows = await ledger.payFor([...new Set(refs.map(own))]);
        return rows.filter((e) => e.lease.startsWith(prefix)).map(earningOf);
      },
      async balance(actor) {
        const ledger = await readLedger();
        return ledger ? ledger.payeeBalance(text("actor", actor, ACTOR_MAX), { now: now() }) : { ...ZERO_BALANCE };
      },
      async balances(actors) {
        if (!Array.isArray(actors)) throw refused("bad_request", "actors is a list");
        const ledger = actors.length ? await readLedger() : undefined;
        return ledger ? ledger.payeeBalances(actors.map((a) => text("actor", a, ACTOR_MAX)), { now: now() }) : {};
      },
      async earned(actor) {
        const ledger = await readLedger();
        return ledger ? ledger.payeeEarned(text("actor", actor, ACTOR_MAX)) : 0;
      },
    };
    return Object.freeze(cap);
  };
}
