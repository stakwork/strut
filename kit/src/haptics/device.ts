/** The host's side of haptics (./protocol): the device the host's page plays
 *  them on, as it finds it — a native host's handler first (Peel), else the
 *  browser's vibration on a phone — and the player that keeps a page from
 *  playing them back to back. No React, no DOM beyond the window handed in. */
import { HAPTICS_BUZZ_GAP_MS, HAPTICS_MIN_GAP_MS, NATIVE_HAPTICS_HANDLER, VIBRATE_PATTERNS, type HapticKind, type NativeHapticsMessage } from "./protocol.js";

export interface HapticsDevice {
  /** Play one; true when the device took it. */
  play(kind: HapticKind): boolean;
}

/** The device behind `win`: a native host's `strutHaptics` handler, else
 *  `navigator.vibrate` where the main pointer is a finger (a desktop browser
 *  has the function and no motor). Undefined: nothing here plays one. */
export function hapticsDeviceOf(win: unknown = globalThis): HapticsDevice | undefined {
  const w = win as {
    webkit?: { messageHandlers?: Record<string, { postMessage?: (m: NativeHapticsMessage) => unknown } | undefined> };
    navigator?: { vibrate?: (pattern: number | number[]) => boolean };
    matchMedia?: (q: string) => { matches: boolean };
  } | undefined;
  const handler = w?.webkit?.messageHandlers?.[NATIVE_HAPTICS_HANDLER];
  if (handler && typeof handler.postMessage === "function") {
    return {
      play(kind) {
        try {
          // A reply handler answers a promise; nobody reads it.
          const r = handler.postMessage!({ v: 1, kind }) as { catch?: (f: () => void) => unknown } | undefined;
          if (r && typeof r.catch === "function") r.catch(() => {});
          return true;
        } catch {
          return false;
        }
      },
    };
  }
  const nav = w?.navigator;
  let touch = false;
  try {
    touch = w?.matchMedia?.("(pointer: coarse)").matches === true;
  } catch {
    // No media queries: no phone to tell.
  }
  if (nav && typeof nav.vibrate === "function" && touch) {
    return {
      play(kind) {
        try {
          const p = VIBRATE_PATTERNS[kind];
          return nav.vibrate!(typeof p === "number" ? p : [...p]) === true;
        } catch {
          return false;
        }
      },
    };
  }
  return undefined;
}

export interface HapticsPlayer {
  /** Play one, unless it comes too soon after the last or the page is not on
   *  screen: true when the device took it. */
  play(kind: HapticKind): boolean;
}

/** One per page, whichever frame asks: at most one play every
 *  `HAPTICS_MIN_GAP_MS`, a buzz at most every `HAPTICS_BUZZ_GAP_MS`, and none
 *  while `visible` says the page is hidden. */
export function createHapticsPlayer(device: HapticsDevice, o: { now?: () => number; visible?: () => boolean } = {}): HapticsPlayer {
  const now = o.now ?? (() => Date.now());
  let last = -Infinity;
  let lastBuzz = -Infinity;
  return {
    play(kind) {
      if (o.visible && !o.visible()) return false;
      const t = now();
      if (t - last < HAPTICS_MIN_GAP_MS) return false;
      if (kind === "buzz" && t - lastBuzz < HAPTICS_BUZZ_GAP_MS) return false;
      if (!device.play(kind)) return false;
      last = t;
      if (kind === "buzz") lastBuzz = t;
      return true;
    },
  };
}
