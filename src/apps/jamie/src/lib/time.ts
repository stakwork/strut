// Relative timestamps, exact hover labels, day dividers, and 15-minute gap
// headers for Jamie (tested by src/apps/jamie.test.ts). Pure functions with
// no React or kit imports; every formatter respects an optional IANA timeZone
// (from the host) and falls back cleanly on an invalid zone or bad ISO string.

import type { ConversationTurn } from "./types";
import { inFlight, silentReply, wakeCarded, wakeOwnedByCard } from "./chat";
import { turnDeliverables } from "./artifacts";
import { conceptsReadBy } from "./trace";

/** Minimum gap between two turns on the same day before showing a gap header. */
export const GAP_HEADER_MS = 15 * 60 * 1000;

/** Parse an ISO timestamp string; returns null if absent or invalid. */
export function parseIso(iso: string | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Run an `Intl.DateTimeFormat` with the requested IANA zone, falling back to
 *  UTC if the zone is invalid, or the runtime's local zone when omitted. */
function formatInZone(date: Date, options: Intl.DateTimeFormatOptions, timeZone?: string, locale?: string): string {
  const zone = timeZone?.trim();
  if (!zone) return new Intl.DateTimeFormat(locale, options).format(date);
  try {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: zone }).format(date);
  } catch {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(date);
  }
}

/** Calendar parts (year, month 1–12, day 1–31) in `timeZone` (or local). */
function calendarParts(date: Date, timeZone?: string): { year: number; month: number; day: number } {
  const zone = timeZone?.trim();
  const build = (tz?: string) =>
    new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      ...(tz ? { timeZone: tz } : {}),
    }).formatToParts(date);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = build(zone || undefined);
  } catch {
    parts = build("UTC");
  }
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: num("year"), month: num("month"), day: num("day") };
}

/** `YYYY-MM-DD` local calendar day key in `timeZone` (or the viewer's local zone). */
export function localDayKey(date: Date, timeZone?: string): string {
  const { year, month, day } = calendarParts(date, timeZone);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Whole calendar days between `earlier` and `later` in `timeZone`, DST-safe. */
export function calendarDaysBetween(earlier: Date, later: Date, timeZone?: string): number {
  const a = calendarParts(earlier, timeZone);
  const b = calendarParts(later, timeZone);
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((msB - msA) / 86_400_000);
}

function toDate(now: number | Date): Date {
  return now instanceof Date ? now : new Date(now);
}

/**
 * Relative age string for a timestamp:
 * - full (`compact: false`, default): "Just now", "4m ago", "1h ago", "2d ago", "2w ago", "3mo ago", "1y ago"
 * - compact (`compact: true`, for sidebar rows): "now", "4m", "1h", "2d", "2w", "3mo", "1y"
 *
 * Past 24 hours, uses local calendar-day distance so a timestamp from two
 * calendar days ago never reads "1d ago" when it is under 48 elapsed hours.
 */
export function relativeTime(
  iso: string | undefined,
  now: number | Date,
  opts?: { compact?: boolean; timeZone?: string },
): string | undefined {
  const date = parseIso(iso);
  if (!date) return undefined;
  const nowDate = toDate(now);
  const compact = !!opts?.compact;
  const diffSec = Math.max(0, Math.floor((nowDate.getTime() - date.getTime()) / 1000));
  if (diffSec < 60) return compact ? "now" : "Just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return compact ? `${mins}m` : `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return compact ? `${hrs}h` : `${hrs}h ago`;
  const days = Math.max(1, calendarDaysBetween(date, nowDate, opts?.timeZone));
  if (days < 7) return compact ? `${days}d` : `${days}d ago`;
  if (days < 30) {
    const weeks = Math.floor(days / 7);
    return compact ? `${weeks}w` : `${weeks}w ago`;
  }
  if (days < 365) {
    const months = Math.max(1, Math.floor(days / 30));
    return compact ? `${months}mo` : `${months}mo ago`;
  }
  const years = Math.max(1, Math.floor(days / 365));
  return compact ? `${years}y` : `${years}y ago`;
}

/** Spelled-out relative age for tooltips: "Just now", "4 minutes ago", "2 days ago". */
export function relativeTimeLong(iso: string | undefined, now: number | Date, timeZone?: string): string | undefined {
  const date = parseIso(iso);
  if (!date) return undefined;
  const nowDate = toDate(now);
  const diffSec = Math.max(0, Math.floor((nowDate.getTime() - date.getTime()) / 1000));
  if (diffSec < 60) return "Just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"} ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} hour${hrs === 1 ? "" : "s"} ago`;
  const days = Math.max(1, calendarDaysBetween(date, nowDate, timeZone));
  if (days < 7) return `${days} day${days === 1 ? "" : "s"} ago`;
  if (days < 30) {
    const weeks = Math.floor(days / 7);
    return `${weeks} week${weeks === 1 ? "" : "s"} ago`;
  }
  if (days < 365) {
    const months = Math.max(1, Math.floor(days / 30));
    return `${months} month${months === 1 ? "" : "s"} ago`;
  }
  const years = Math.max(1, Math.floor(days / 365));
  return `${years} year${years === 1 ? "" : "s"} ago`;
}

/** Local clock time, e.g. "11:48 AM". */
export function formatClockTime(iso: string | undefined, timeZone?: string): string | undefined {
  const date = parseIso(iso);
  if (!date) return undefined;
  return formatInZone(date, { hour: "numeric", minute: "2-digit" }, timeZone);
}

/** Exact local date and time for hover tooltips, e.g. "Wed, Dec 16, 2026 at 11:48 AM". */
export function formatExactDateTime(iso: string | undefined, timeZone?: string): string | undefined {
  const date = parseIso(iso);
  if (!date) return undefined;
  const datePart = formatInZone(date, { weekday: "short", month: "short", day: "numeric", year: "numeric" }, timeZone);
  const timePart = formatInZone(date, { hour: "numeric", minute: "2-digit" }, timeZone);
  return `${datePart} at ${timePart}`;
}

/** Exact local date for day-divider tooltips, e.g. "Monday, Dec 14, 2026". */
export function formatExactDate(iso: string | undefined, timeZone?: string): string | undefined {
  const date = parseIso(iso);
  if (!date) return undefined;
  return formatInZone(date, { weekday: "long", month: "short", day: "numeric", year: "numeric" }, timeZone);
}

/** Subtle day divider label: "Today", "Yesterday", "Dec 14" (with year when not this year). */
export function formatDayDivider(iso: string | undefined, now: number | Date, timeZone?: string): string | undefined {
  const date = parseIso(iso);
  if (!date) return undefined;
  const nowDate = toDate(now);
  const diff = calendarDaysBetween(date, nowDate, timeZone);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  const sameYear = calendarParts(date, timeZone).year === calendarParts(nowDate, timeZone).year;
  return formatInZone(date, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }, timeZone);
}

/** Short duration string matching DetailsLine: "5.1s", "2m 14s". */
export function formatDuration(ms: number | undefined): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

/** Human-readable actor display name: strips strut's trailing hex id suffix. */
export function actorDisplayName(actor: string | undefined): string {
  return actor?.replace(/-[0-9a-f]{12,}$/, "").trim() ?? "";
}

/** Who sent a user turn, for hover tooltips: "Sent by you" or "Sent by <name>". */
export function senderLabel(by: string | undefined, viewer: string | undefined, opts?: { readOnly?: boolean }): string | undefined {
  if (by) {
    if (viewer && by === viewer) return "Sent by you";
    const name = actorDisplayName(by);
    return name ? `Sent by ${name}` : undefined;
  }
  return opts?.readOnly ? undefined : "Sent by you";
}

/** Whether a non-wake turn has visible user content (a prompt or attachments)
 *  for a message bubble and its timestamp. */
export function hasUserMessage(turn: Pick<ConversationTurn, "wake" | "prompt" | "attachments">): boolean {
  return !turn.wake && (!!turn.prompt || !!turn.attachments?.length);
}

/** Whether a turn renders visible content in the thread (a silent wake owned
 *  by its job card renders nothing and should not trigger a dangling divider). */
export function isTurnVisible(turn: ConversationTurn, carded: ReadonlySet<string>): boolean {
  if (!turn.wake) return true;
  if (!wakeCarded(turn.wake, carded)) return true;
  const working = inFlight(turn.status);
  if (working) return true;
  if (conceptsReadBy(turn.concepts).length > 0) return true;
  const ownedByCard = wakeOwnedByCard(turn, carded);
  if (turn.text && !silentReply(turn.text) && !ownedByCard) return true;
  if (turn.ask && !ownedByCard) return true;
  if (turn.status === "error" || turn.status === "cancelled" || turn.status === "stale") return true;
  if (turn.jobs.length > 0) return true;
  if (turn.proposals.some((p) => !p.replacedBy)) return true;
  const { delivered, own } = turnDeliverables(turn);
  return delivered.length > 0 || own.length > 0;
}

export interface TurnMarkerEntry {
  at: string;
  label: string;
  exact: string;
  relative: string;
}

export interface TurnMarker {
  /** Shown when this turn begins a new local calendar day. */
  day?: TurnMarkerEntry;
  /** Shown when this turn is at least 15 minutes after the previous visible turn on the same day. */
  gap?: TurnMarkerEntry;
}

/**
 * Compute day dividers and 15-minute gap headers for a list of turns (oldest
 * first). Hidden silent wake turns are skipped so they never produce orphaned
 * dividers or swallow the gap before the next visible turn.
 */
export function turnMarkers(
  turns: readonly ConversationTurn[],
  now: number | Date,
  opts?: { timeZone?: string; carded?: ReadonlySet<string> },
): TurnMarker[] {
  const timeZone = opts?.timeZone;
  const carded = opts?.carded;
  const out: TurnMarker[] = [];
  let prevDay: string | null = null;
  let prevMs: number | null = null;

  for (const t of turns) {
    if (carded && !isTurnVisible(t, carded)) {
      out.push({});
      continue;
    }
    const d = parseIso(t.at);
    if (!d) {
      out.push({});
      continue;
    }
    const dk = localDayKey(d, timeZone);
    const ms = d.getTime();
    const marker: TurnMarker = {};

    if (dk !== prevDay) {
      const label = formatDayDivider(t.at, now, timeZone);
      const exact = formatExactDate(t.at, timeZone);
      const rel = relativeTimeLong(t.at, now, timeZone);
      if (label && exact && rel) {
        marker.day = { at: t.at, label, exact, relative: calendarDaysBetween(d, toDate(now), timeZone) === 0 ? "Today" : rel };
      }
    } else if (prevMs !== null && ms - prevMs >= GAP_HEADER_MS) {
      const rel = relativeTime(t.at, now, { timeZone });
      const exact = formatExactDateTime(t.at, timeZone);
      const relLong = relativeTimeLong(t.at, now, timeZone);
      if (rel && exact && relLong) {
        marker.gap = { at: t.at, label: rel, exact, relative: relLong };
      }
    }

    prevDay = dk;
    prevMs = ms;
    out.push(marker);
  }

  return out;
}
