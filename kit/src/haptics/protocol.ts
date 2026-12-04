// ── The host's haptics ─────────────────────────────────────────────────────
// An app's frame cannot tap or buzz the device: Chrome blocks
// `navigator.vibrate` in a cross-origin frame (an app's has an opaque
// origin), and WebKit has no vibration at all. So the HOST plays it, as it
// draws the camera: the page names a kind, and the host's own page (strut's
// UI, the main frame) plays it — through a native host's handler (Peel's
// `strutHaptics`) or, on a phone's browser, `navigator.vibrate`. Every app
// may ask; a host offers it only where it can play one.

/** What a host puts in `ui/initialize`'s `hostCapabilities.experimental`
 *  when it plays haptics: `{ v: 1 }`. */
export const HAPTICS_CAPABILITY = "strut/haptics";
/** Page → host: play one. `{ kind? }` → `{ played }`: false when the host
 *  dropped it (too soon after the last, or the page is not on screen). */
export const HAPTICS_PLAY_METHOD = "strut/haptics/play";
/** How long a page waits for the host's answer. */
export const HAPTICS_PLAY_TIMEOUT_MS = 5_000;

/** What a page may play: a tap of three weights, the tick of a picker's
 *  wheel, an outcome, and the long buzz. */
export const HAPTIC_KINDS = ["selection", "light", "medium", "heavy", "success", "warning", "error", "buzz"] as const;
export type HapticKind = (typeof HAPTIC_KINDS)[number];
/** What `play()` with no kind plays. */
export const DEFAULT_HAPTIC: HapticKind = "medium";

export interface HapticsPlayParams {
  kind?: HapticKind;
}

/** Whether the host plays haptics for this page. */
export function hapticsCapabilityOf(hostCapabilities: unknown): boolean {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[HAPTICS_CAPABILITY];
  return typeof c === "object" && c !== null && (c as { v?: unknown }).v === 1;
}

export const isHapticKind = (k: unknown): k is HapticKind => (HAPTIC_KINDS as readonly unknown[]).includes(k);

/** A page's play params, checked: `{ kind? }` and nothing else. */
export function parsePlayParams(params: unknown): { ok: true; kind: HapticKind } | { ok: false; error: string } {
  const p = (params ?? {}) as Record<string, unknown>;
  if (typeof p !== "object" || Array.isArray(p)) return { ok: false, error: "haptics: params must be an object { kind? }" };
  for (const k of Object.keys(p)) if (k !== "kind") return { ok: false, error: `haptics: unknown field "${k}" (only kind)` };
  if (p["kind"] !== undefined && !isHapticKind(p["kind"])) return { ok: false, error: `haptics: kind is one of ${HAPTIC_KINDS.join(", ")}` };
  return { ok: true, kind: (p["kind"] as HapticKind | undefined) ?? DEFAULT_HAPTIC };
}

/** The bridge's own schema stand-in: params pass through, checked by each side. */
export const HAPTICS_PASS_THROUGH = {
  "~standard": { version: 1 as const, vendor: "strut", validate: (value: unknown) => ({ value }) },
};

// ── The device (the host's side) ───────────────────────────────────────────

/** The script message handler a native host's web view offers strut's UI
 *  (Peel on iPhone): `window.webkit.messageHandlers.strutHaptics`. Its being
 *  there is the offer. strut's UI posts `NativeHapticsMessage` and reads no
 *  reply; the native host answers only its main frame. */
export const NATIVE_HAPTICS_HANDLER = "strutHaptics";
export interface NativeHapticsMessage {
  v: 1;
  kind: HapticKind;
}

/** Each kind as `navigator.vibrate` plays it (milliseconds; a list
 *  alternates on and off), for a phone's browser with no native host. */
export const VIBRATE_PATTERNS: Readonly<Record<HapticKind, number | readonly number[]>> = {
  selection: 8,
  light: 12,
  medium: 20,
  heavy: 35,
  success: [15, 70, 25],
  warning: [30, 80, 30],
  error: [40, 60, 40, 60, 40],
  buzz: 400,
};

/** The least time between two plays, and between two buzzes. */
export const HAPTICS_MIN_GAP_MS = 50;
export const HAPTICS_BUZZ_GAP_MS = 1_000;
