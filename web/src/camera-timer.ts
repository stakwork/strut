// ── Continuous auto-shutter timer (components/CameraSheet.tsx) ─────────────
//
// With `review: false` and `autoShutter`, the viewfinder shows a pace picker
// (Off / 2s / 3s / 4s) and fires `take()` on each full interval without a tap.
// The pure state transitions live here so they are tested without Preact.

export interface AutoShutterState {
  /** Active interval in seconds, or 0 when Off (manual). */
  paceSec: number;
  /** Paused by tapping the shutter, backgrounding the page, or an error. */
  paused: boolean;
  /** Milliseconds elapsed in the current interval, in [0, paceSec * 1000). */
  elapsedMs: number;
}

export interface AutoShutterTickFlags {
  /** Auto-shutter is enabled for the current ask (`!review && !!autoShutter`). */
  enabled: boolean;
  /** Camera video has a live frame ready to capture. */
  ready: boolean;
  /** Temporarily blocked (error, shot review, code caught, finishing, or JPEG backpressure). */
  blocked: boolean;
  /** Document is hidden (backgrounded). */
  hidden: boolean;
}

/** Initial timer state when the sheet opens (starts Off unless `defaultSec` > 0). */
export function initialAutoShutter(defaultSec = 0): AutoShutterState {
  return { paceSec: defaultSec > 0 ? defaultSec : 0, paused: false, elapsedMs: 0 };
}

/** User selects a pace (0 = Off, > 0 = interval in seconds). Picking a pace
 *  arms the timer in the paused/ready state (elapsedMs = 0) so the user taps
 *  the shutter (▶) when ready to start the continuous countdown loop. */
export function selectPace(state: AutoShutterState, sec: number): AutoShutterState {
  if (sec <= 0) return { paceSec: 0, paused: false, elapsedMs: 0 };
  return { paceSec: sec, paused: true, elapsedMs: 0 };
}

/** Tapping the shutter while auto-shutter is active toggles pause/resume,
 *  always resetting `elapsedMs` so resuming gives a full interval. */
export function toggleAutoPause(state: AutoShutterState): AutoShutterState {
  if (state.paceSec <= 0) return state;
  return { paceSec: state.paceSec, paused: !state.paused, elapsedMs: 0 };
}

/** Auto-pause (on backgrounding, capture error, or finishing action). */
export function pauseAutoShutter(state: AutoShutterState): AutoShutterState {
  if (state.paceSec <= 0 || state.paused) return state;
  return { paceSec: state.paceSec, paused: true, elapsedMs: 0 };
}

/** Whether the countdown clock should advance right now. */
export function canAutoTick(state: AutoShutterState, flags: AutoShutterTickFlags): boolean {
  return flags.enabled && state.paceSec > 0 && !state.paused && flags.ready && !flags.blocked && !flags.hidden;
}

/** Advance the countdown by `deltaMs`. Returns `{ state, fire: true }` when an
 *  interval completes, resetting `elapsedMs` to 0 for the next cycle. */
export function advanceAutoShutter(state: AutoShutterState, deltaMs: number): { state: AutoShutterState; fire: boolean } {
  if (state.paceSec <= 0 || state.paused || deltaMs <= 0) return { state, fire: false };
  const intervalMs = state.paceSec * 1000;
  const next = state.elapsedMs + deltaMs;
  if (next >= intervalMs) {
    return { state: { ...state, elapsedMs: 0 }, fire: true };
  }
  return { state: { ...state, elapsedMs: next }, fire: false };
}

/** Progress helpers for the radial countdown ring and reduced-motion digit. */
export function autoShutterProgress(state: AutoShutterState): { remainingRatio: number; remainingSec: number } {
  if (state.paceSec <= 0) return { remainingRatio: 0, remainingSec: 0 };
  const intervalMs = state.paceSec * 1000;
  const remainingMs = Math.max(0, intervalMs - state.elapsedMs);
  return {
    remainingRatio: remainingMs / intervalMs,
    remainingSec: Math.max(1, Math.ceil(remainingMs / 1000)),
  };
}

/** Request a screen wake lock where supported (gracefully ignoring unsupported
 *  environments like iOS WKWebView or rejected requests). Returns a release fn. */
export function acquireScreenWakeLock(
  nav: { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } } | undefined = typeof navigator !== "undefined"
    ? (navigator as unknown as { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } })
    : undefined,
): () => void {
  if (!nav?.wakeLock?.request) return () => undefined;
  let released = false;
  let sentinel: { release(): Promise<void> } | null = null;
  void nav.wakeLock
    .request("screen")
    .then((s) => {
      if (released) {
        void s.release().catch(() => undefined);
      } else {
        sentinel = s;
      }
    })
    .catch(() => undefined);
  return () => {
    released = true;
    const s = sentinel;
    sentinel = null;
    if (s) void s.release().catch(() => undefined);
  };
}
