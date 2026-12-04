/**
 * 3-part variable task pay schedule (start/inspection + server-measured active
 * minutes + verified success bonus) and lease-component ledger key helpers.
 *
 * Kept pure and modular so task stores, the task service, the approval card
 * (`task/set-type`) and Workers views share one source of truth.
 */

export const DEFAULT_MIN_INSPECT_SEC = 10;
export const MAX_MIN_INSPECT_SEC = 3600;
export const MAX_PAY_MINUTES = 1440;
/** Maximum gap between consecutive verified channel heartbeats/commands that
 *  counts as continuous active control time. Longer gaps indicate idle or
 *  disconnected periods and are not credited. */
export const DEFAULT_ACTIVITY_GAP_MAX_MS = 15_000;

export type PaySchedulePart = "start" | "time" | "bonus";

/** Optional 3-part pay schedule on a task type (backwards-compatible with fixed `paySats`). */
export interface PaySchedule {
  /** Credited once per lease after `minInspectSec` of verified active session (sats to the msat). */
  startSats: number;
  /** Minimum verified active session seconds before `startSats` is earned (default 10). */
  minInspectSec: number;
  /** Credited per minute of server-measured active control time (sats to the msat). */
  perMinuteSats: number;
  /** Maximum billable active minutes per lease. */
  maxMinutes: number;
  /** Credited only when `task/reply` or `staff/review` sets `verdict: "ok"` (at most once per task). */
  bonusSats: number;
}

export interface PayScheduleInput {
  startSats?: number;
  minInspectSec?: number;
  perMinuteSats?: number;
  maxMinutes?: number;
  bonusSats?: number;
}

/** Per-lease 3-part earnings breakdown surfaced in Workers (`staff/tasks`) and `task/history`. */
export interface PayBreakdown {
  startMsat: number;
  timeMsat: number;
  bonusMsat: number;
  activeMs: number;
}

/** Deterministic ledger `pay` idempotency key for one component of a lease. */
export function scheduleLeaseKey(leaseId: string, part: PaySchedulePart): string {
  return `${leaseId}:${part}`;
}

/** Extracts the component suffix from a ledger `pay` key, if it is a scheduled component. */
export function leaseKeyPart(ledgerKey: string): PaySchedulePart | undefined {
  if (ledgerKey.endsWith(":start")) return "start";
  if (ledgerKey.endsWith(":time")) return "time";
  if (ledgerKey.endsWith(":bonus")) return "bonus";
  return undefined;
}

/** Strips a `:start` / `:time` / `:bonus` component suffix to recover the lease id. */
export function baseLeaseId(ledgerKey: string): string {
  const part = leaseKeyPart(ledgerKey);
  return part ? ledgerKey.slice(0, -(part.length + 1)) : ledgerKey;
}

/** Worst-case cap per lease in msat: `startSats + maxMinutes * perMinuteSats + bonusSats`. */
export function payScheduleMaxMsat(ps: PaySchedule): number {
  const start = ps.startSats > 0 ? Math.round(ps.startSats * 1000) : 0;
  const time = ps.perMinuteSats > 0 && ps.maxMinutes > 0 ? Math.round(ps.maxMinutes * ps.perMinuteSats * 1000) : 0;
  const bonus = ps.bonusSats > 0 ? Math.round(ps.bonusSats * 1000) : 0;
  return start + time + bonus;
}

/** Worst-case cap per lease in sats (to the msat). */
export function payScheduleMaxSats(ps: PaySchedule): number {
  return Math.round(payScheduleMaxMsat(ps)) / 1000;
}

/** Bonus component in msat. */
export function payScheduleBonusMsat(ps: PaySchedule): number {
  return ps.bonusSats > 0 ? Math.round(ps.bonusSats * 1000) : 0;
}

/** Computes earned session components (`startMsat` and `timeMsat`) from server-measured `activeMs`.
 *  `bonusMsat` is never included here — it is only credited on `verdict: "ok"`. */
export function computeScheduleSessionPay(ps: PaySchedule, activeMs: number): { startMsat: number; timeMsat: number } {
  const safeActive = Number.isFinite(activeMs) && activeMs > 0 ? Math.floor(activeMs) : 0;
  const startMsat = ps.startSats > 0 && safeActive >= ps.minInspectSec * 1000 ? Math.round(ps.startSats * 1000) : 0;
  const billableMinutes = ps.perMinuteSats > 0 && ps.maxMinutes > 0 ? Math.min(safeActive / 60_000, ps.maxMinutes) : 0;
  const timeMsat = Math.round(billableMinutes * ps.perMinuteSats * 1000);
  return { startMsat, timeMsat };
}

/** Accumulates server-measured active control time from verified heartbeats/commands.
 *  Gaps larger than `gapMaxMs` are treated as idle/disconnected and are not credited. */
export function accumulateActivity(
  prevActiveMs: number,
  prevLastAt: number | undefined,
  at: number,
  gapMaxMs = DEFAULT_ACTIVITY_GAP_MAX_MS,
): { activeMs: number; lastActivityAt: number } {
  const base = Number.isFinite(prevActiveMs) && prevActiveMs > 0 ? Math.floor(prevActiveMs) : 0;
  if (prevLastAt === undefined) return { activeMs: base, lastActivityAt: at };
  if (at <= prevLastAt) return { activeMs: base, lastActivityAt: prevLastAt };
  const delta = at - prevLastAt;
  return { activeMs: base + (delta <= gapMaxMs ? delta : 0), lastActivityAt: at };
}

const isSatsToMsat = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max && Math.abs(v * 1000 - Math.round(v * 1000)) <= 1e-6;

const ALLOWED_KEYS = new Set(["startSats", "minInspectSec", "perMinuteSats", "maxMinutes", "bonusSats"]);

/** Validates and normalizes a `paySchedule` input. Throws an `Error` on invalid fields.
 *  Returns `undefined` when `v` is null/undefined or all monetary components are 0. */
export function normalizePaySchedule(v: unknown, maxSats: number): PaySchedule | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) {
    throw new Error("paySchedule is { startSats?, minInspectSec?, perMinuteSats?, maxMinutes?, bonusSats? }, or null for none");
  }
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!ALLOWED_KEYS.has(k)) throw new Error(`paySchedule has startSats, minInspectSec, perMinuteSats, maxMinutes and bonusSats, not ${k}`);
  }
  const startSats = o["startSats"] === undefined ? 0 : o["startSats"];
  if (!isSatsToMsat(startSats, maxSats)) {
    throw new Error(`paySchedule.startSats is sats to the msat, from 0 to ${maxSats}`);
  }
  const minInspectSec = o["minInspectSec"] === undefined ? DEFAULT_MIN_INSPECT_SEC : o["minInspectSec"];
  if (typeof minInspectSec !== "number" || !Number.isInteger(minInspectSec) || minInspectSec < 0 || minInspectSec > MAX_MIN_INSPECT_SEC) {
    throw new Error(`paySchedule.minInspectSec is a whole number of seconds from 0 to ${MAX_MIN_INSPECT_SEC}`);
  }
  const perMinuteSats = o["perMinuteSats"] === undefined ? 0 : o["perMinuteSats"];
  if (!isSatsToMsat(perMinuteSats, maxSats)) {
    throw new Error(`paySchedule.perMinuteSats is sats to the msat, from 0 to ${maxSats}`);
  }
  const maxMinutes = o["maxMinutes"] === undefined ? 0 : o["maxMinutes"];
  if (typeof maxMinutes !== "number" || !Number.isFinite(maxMinutes) || maxMinutes < 0 || maxMinutes > MAX_PAY_MINUTES) {
    throw new Error(`paySchedule.maxMinutes is a number of minutes from 0 to ${MAX_PAY_MINUTES}`);
  }
  if (perMinuteSats > 0 && maxMinutes <= 0) {
    throw new Error("paySchedule.maxMinutes must be greater than 0 when perMinuteSats is set");
  }
  const bonusSats = o["bonusSats"] === undefined ? 0 : o["bonusSats"];
  if (!isSatsToMsat(bonusSats, maxSats)) {
    throw new Error(`paySchedule.bonusSats is sats to the msat, from 0 to ${maxSats}`);
  }
  const schedule: PaySchedule = {
    startSats: Math.round(startSats * 1000) / 1000,
    minInspectSec,
    perMinuteSats: Math.round(perMinuteSats * 1000) / 1000,
    maxMinutes: Math.round(maxMinutes * 1000) / 1000,
    bonusSats: Math.round(bonusSats * 1000) / 1000,
  };
  if (payScheduleMaxMsat(schedule) === 0) return undefined;
  return schedule;
}
