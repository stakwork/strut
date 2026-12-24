/**
 * Pure helpers and types for embedding `strut/jamie` across Strut apps:
 * v1 layout modes (`full`, `left-sidebar`, `right-drawer`), trigger styles
 * (`none`, `button`, `bottom-bar`), themes (`dark`, `paper`), dynamic
 * `place` / `context` chips, and `showCanvas` integration.
 */
import type { ConversationTurn } from "./types";

/** Core v1 layout modes for embedded Jamie instances. */
export type JamieLayout = "full" | "left-sidebar" | "right-drawer";

/** How a collapsed embedded Jamie surface is reopened. */
export type JamieTrigger = "none" | "button" | "bottom-bar";

/** Visual themes supported by embedded Jamie instances. */
export type JamieTheme = "dark" | "paper";

/** Structured location/context label shown as a clean chip and sent with turns. */
export interface JamiePlace {
  label: string;
  detail?: string;
}

/** Lightweight thread summary for the right-drawer / sidebar history switcher. */
export interface JamieThreadSummary {
  id: string;
  title: string;
  updatedAt?: string;
}

/** One-shot programmatic turn request (`ask` on active thread, `seed` on a fresh/named thread). */
export interface JamieTurnRequest {
  id: string;
  kind: "ask" | "seed";
  prompt: string;
  session?: string;
  context?: Record<string, unknown>;
  about?: string;
}

export const JAMIE_V1_LAYOUTS: readonly JamieLayout[] = ["full", "left-sidebar", "right-drawer"] as const;
export const JAMIE_THEMES: readonly JamieTheme[] = ["dark", "paper"] as const;

/** Normalize a layout prop to a supported v1 layout mode (default `"full"`). */
export function resolveJamieLayout(layout?: JamieLayout, fallback: JamieLayout = "full"): JamieLayout {
  if (layout === "full" || layout === "left-sidebar" || layout === "right-drawer") return layout;
  return fallback;
}

/** Default trigger style for a layout mode when `trigger` is not explicitly set. */
export function resolveJamieTrigger(layout: JamieLayout, trigger?: JamieTrigger): JamieTrigger {
  if (trigger === "none" || trigger === "button" || trigger === "bottom-bar") return trigger;
  if (layout === "left-sidebar") return "bottom-bar";
  if (layout === "right-drawer") return "button";
  return "none";
}

/** Format a `place` prop into display text and wire context string. */
export function normalizeJamiePlace(place?: string | JamiePlace | null): { label: string; detail?: string; line: string } | null {
  if (!place) return null;
  if (typeof place === "string") {
    const trimmed = place.trim();
    return trimmed ? { label: trimmed, line: trimmed } : null;
  }
  const label = place.label.trim();
  const detail = place.detail?.trim() || undefined;
  if (!label) return null;
  return {
    label,
    ...(detail ? { detail } : {}),
    line: detail ? `${label}: ${detail}` : label,
  };
}

/** Merge base `turnContext` with dynamic host-app `context`, `place`, and `showCanvas`. */
export function buildJamieTurnContext(
  base: Record<string, unknown>,
  opts: {
    extraContext?: Record<string, unknown>;
    place?: string | JamiePlace | null;
    showCanvas?: boolean;
  } = {},
): Record<string, unknown> {
  const place = normalizeJamiePlace(opts.place);
  return {
    ...base,
    ...(opts.extraContext ?? {}),
    ...(place ? { place: place.line } : {}),
    ...(opts.showCanvas ? { showCanvas: true } : {}),
  };
}

/** True when a turn has reached a terminal status (not running/paused/cancelling). */
export function isSettledTurnStatus(status: string | undefined): boolean {
  return status === "success" || status === "error" || status === "cancelled" || status === "stale";
}

/** Find turns that transitioned to a settled state and have not yet been reported. */
export function newlySettledTurns(
  turns: readonly ConversationTurn[],
  reported: ReadonlySet<string>,
): ConversationTurn[] {
  return turns.filter((t) => isSettledTurnStatus(t.status) && !reported.has(t.runId));
}
