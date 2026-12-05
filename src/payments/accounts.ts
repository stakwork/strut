/**
 * OWNER ACCOUNTS (plans/task-owners.md): sats an OWNER of task types holds
 * in this server's ledger, in msat, from which its tasks' pay is set aside
 * when a task is made and charged when an answer is booked. An owner is an
 * id (`acme`) a task type names (`TaskType.owner`); strut knows nothing
 * else about it. Null on a type is the HOUSE: its pay comes from the wallet
 * as it always did.
 *
 * An account is one row of running totals, as a credit token is
 * (`tokens`), but in msat and with no expiry: `paid` is what came IN
 * (deposits, credits, refunds' undoing of a charge counts as less spent),
 * `spent` what went OUT (charges, debits), `held` what is set aside for
 * tasks still open; `free` = paid − spent − held, never below 0.
 *
 * Every change is an append-only ENTRY:
 * - `deposit`: sats in. Over Lightning (a settled invoice, with the wallet's
 *   own `deposits` row in the same transaction, `LedgerStore.deposit` with
 *   `owner`), or by hand for money that came some other way.
 * - `adjustment`: a person's correction, + or −; a − never takes more than
 *   is free.
 * - `hold`: a task's pay set aside, once per task (`account_holds`), refused
 *   when it is more than is free or than the type's budget has left.
 * - `release`: what a task set aside and will no longer need — it ended
 *   unanswered, asked fewer copies than it set aside for, or an answer that
 *   pays on OK was rejected.
 * - `charge`: an answer's pay, written in the transaction that books it to
 *   its worker (`pay`), or a worker's adjustment on the owner's type
 *   (`adjust`). It takes the task's hold first, then what is free; what
 *   neither covers (`short`: the type's pay rose after the task was made, or
 *   an answer was restored after its hold was released) is the house's.
 * - `refund`: a charge given back when its earning is taken back
 *   (`takeBack`), in the same transaction; a restore charges it again.
 *
 * The books (src/payments/earnings.ts): the wallet should hold what every
 * account has not spent (free + held) beside what workers are owed.
 */
import { int, positiveInt } from "./ledger.js";

/** An owner's id: what a task type's `owner` names. A customer is a
 *  member, so it is the member's own id (Stadeum's `<email name>-<cuid>`,
 *  up to 65 characters), hence 128. */
export const OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/;

export function ownerProblem(owner: unknown): string | undefined {
  if (typeof owner !== "string" || !OWNER_PATTERN.test(owner)) return "an owner is 1 to 128 lowercase letters, digits, '.', '_' or '-', starting and ending with a letter or digit";
  return undefined;
}

export type AccountEntryKind = "deposit" | "adjustment" | "hold" | "release" | "charge" | "refund";
export const ACCOUNT_ENTRY_KINDS: readonly AccountEntryKind[] = ["deposit", "adjustment", "hold", "release", "charge", "refund"];

/** An owner's account now. */
export interface Account {
  owner: string;
  /** In: deposits and credits. */
  paidMsat: number;
  /** Out: charges and debits, less refunds. */
  spentMsat: number;
  /** Set aside for tasks still open. */
  heldMsat: number;
  /** paid − spent − held: what a new task may set aside. */
  freeMsat: number;
  /** Epoch ms, when it was opened, and by whom. */
  created: number;
  createdBy?: string;
}

export interface AccountEntry {
  seq: number;
  /** Epoch ms. */
  at: number;
  owner: string;
  kind: AccountEntryKind;
  /** ≥ 0, but an adjustment's, whose sign says which way it went. */
  msat: number;
  /** The task type it counts under (hold, release, charge, refund). */
  type?: string;
  task?: string;
  /** charge, refund: the lease whose answer it pays. */
  lease?: string;
  /** deposit, adjustment: its retry key (a deposit over Lightning: the payment hash). */
  key?: string;
  actor?: string;
  why?: string;
  /** charge: what the account could not cover, the house's. */
  shortMsat?: number;
}

/** What one task set aside: `msat` when it was made, `leftMsat` still. */
export interface AccountHold {
  task: string;
  owner: string;
  type: string;
  msat: number;
  leftMsat: number;
  at: number;
}

/** Money in by hand (a `deposit`), or a person's correction (an `adjustment`). */
export interface AccountCreditInput {
  owner: string;
  kind: "deposit" | "adjustment";
  /** A deposit's > 0; an adjustment's ≠ 0, − to take money out. */
  msat: number;
  /** The same key on the same account again writes nothing. */
  key: string;
  actor?: string;
  why?: string;
  at?: number;
}

export type AccountCreditResult =
  | { ok: true; entry: AccountEntry; account: Account; existing: boolean }
  | { ok: false; reason: "short"; account: Account };

export interface AccountHoldInput {
  owner: string;
  task: string;
  type: string;
  /** What to set aside, > 0. */
  msat: number;
  /** The type's budget (`limits.budgetSats`), msat: what its tasks may set
   *  aside and be charged together, in all. */
  budgetMsat?: number;
  at?: number;
}

export type AccountHoldRefusal = "short" | "over_budget";

export type AccountHoldResult =
  | { ok: true; hold: AccountHold; existing: boolean }
  | { ok: false; reason: AccountHoldRefusal; freeMsat: number; budgetLeftMsat?: number };

export interface AccountReleaseInput {
  task: string;
  /** What the task may still be charged (its answers not booked yet); the
   *  rest of what it set aside is released. Default 0: all of it. */
  keepMsat?: number;
  why?: string;
  at?: number;
}

/** A charge written beside a booking: who paid what, and what was short. */
export interface AccountCharge {
  owner: string;
  msat: number;
  shortMsat: number;
}

/** What every account holds together: the books' second debt. */
export interface OwnersOwed {
  /** paid − spent over every account: free and held. */
  owedMsat: number;
  heldMsat: number;
  accounts: number;
}

export const ZERO_OWNERS_OWED: Readonly<OwnersOwed> = Object.freeze({ owedMsat: 0, heldMsat: 0, accounts: 0 });

/** Running totals as an account view. */
export function accountOf(o: { owner: string; paid: number; spent: number; held: number; created: number; createdBy?: string | null }): Account {
  return {
    owner: o.owner,
    paidMsat: o.paid,
    spentMsat: o.spent,
    heldMsat: o.held,
    freeMsat: Math.max(0, o.paid - o.spent - o.held),
    created: o.created,
    ...(o.createdBy ? { createdBy: o.createdBy } : {}),
  };
}

/** How a charge of `msat` splits: the task's hold first, then what is free;
 *  the rest is short (the house's). Both stores call this one copy. */
export function chargeSplit(o: { msat: number; leftMsat: number; freeMsat: number }): { fromHold: number; fromFree: number; short: number } {
  const fromHold = Math.min(Math.max(0, o.leftMsat), o.msat);
  const fromFree = Math.min(Math.max(0, o.freeMsat), o.msat - fromHold);
  return { fromHold, fromFree, short: o.msat - fromHold - fromFree };
}

/** Why a hold is refused, or undefined: its free balance first, then the
 *  type's budget (what it set aside and was charged, in all). */
export function holdRefusal(o: { msat: number; freeMsat: number; budgetMsat?: number; typeUsedMsat: number }): { reason: AccountHoldRefusal; budgetLeftMsat?: number } | undefined {
  if (o.budgetMsat !== undefined && o.typeUsedMsat + o.msat > o.budgetMsat) return { reason: "over_budget", budgetLeftMsat: Math.max(0, o.budgetMsat - o.typeUsedMsat) };
  if (o.msat > o.freeMsat) return { reason: "short" };
  return undefined;
}

export function accountCreditOf(input: AccountCreditInput): AccountCreditInput & { at: number } {
  const p = ownerProblem(input?.owner);
  if (p) throw new RangeError(p);
  if (input.kind !== "deposit" && input.kind !== "adjustment") throw new RangeError("kind is deposit or adjustment");
  if (input.kind === "deposit") positiveInt("msat", input.msat);
  else if (!Number.isSafeInteger(input.msat) || input.msat === 0) throw new RangeError(`an adjustment's msat is a whole number, not 0: ${input.msat}`);
  if (typeof input.key !== "string" || !input.key) throw new RangeError("key is required");
  const at = input.at ?? Date.now();
  int("at", at);
  return { ...input, at };
}

export function accountHoldOf(input: AccountHoldInput): AccountHoldInput & { at: number } {
  const p = ownerProblem(input?.owner);
  if (p) throw new RangeError(p);
  for (const k of ["task", "type"] as const) if (typeof input[k] !== "string" || !input[k]) throw new RangeError(`${k} is required`);
  positiveInt("msat", input.msat);
  if (input.budgetMsat !== undefined) int("budgetMsat", input.budgetMsat);
  const at = input.at ?? Date.now();
  int("at", at);
  return { ...input, at };
}
