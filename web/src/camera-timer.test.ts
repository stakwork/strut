import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  acquireScreenWakeLock,
  advanceAutoShutter,
  autoShutterProgress,
  canAutoTick,
  initialAutoShutter,
  pauseAutoShutter,
  selectPace,
  toggleAutoPause,
} from "./camera-timer";

describe("camera auto-shutter state machine", () => {
  it("starts Off by default, or at defaultSec when configured", () => {
    assert.deepEqual(initialAutoShutter(), { paceSec: 0, paused: false, elapsedMs: 0 });
    assert.deepEqual(initialAutoShutter(0), { paceSec: 0, paused: false, elapsedMs: 0 });
    assert.deepEqual(initialAutoShutter(3), { paceSec: 3, paused: false, elapsedMs: 0 });
  });

  it("selecting a pace arms the timer paused/ready until the user taps the shutter to start", () => {
    const s0 = initialAutoShutter();
    const armed = selectPace(s0, 3);
    assert.deepEqual(armed, { paceSec: 3, paused: true, elapsedMs: 0 });
    // Armed timer does not advance until started via toggleAutoPause (shutter tap)
    assert.deepEqual(advanceAutoShutter(armed, 5000), { state: armed, fire: false });
    const started = toggleAutoPause(armed);
    assert.deepEqual(started, { paceSec: 3, paused: false, elapsedMs: 0 });
    const mid = advanceAutoShutter(started, 1500);
    assert.equal(mid.fire, false);
    assert.equal(mid.state.elapsedMs, 1500);
    // Switching pace from running or paused always re-arms paused with elapsedMs reset to 0
    assert.deepEqual(selectPace(mid.state, 2), { paceSec: 2, paused: true, elapsedMs: 0 });
    assert.deepEqual(selectPace(armed, 4), { paceSec: 4, paused: true, elapsedMs: 0 });
    // Turning Off clears pace and pause
    assert.deepEqual(selectPace(pauseAutoShutter(mid.state), 0), { paceSec: 0, paused: false, elapsedMs: 0 });
  });

  it("fires when elapsedMs reaches paceSec * 1000 and resets cleanly for the next shot", () => {
    const s = toggleAutoPause(selectPace(initialAutoShutter(), 2));
    let r = advanceAutoShutter(s, 1999);
    assert.equal(r.fire, false);
    assert.equal(r.state.elapsedMs, 1999);
    r = advanceAutoShutter(r.state, 1);
    assert.equal(r.fire, true);
    assert.deepEqual(r.state, { paceSec: 2, paused: false, elapsedMs: 0 });
  });

  it("toggles pause/resume and auto-pauses cleanly with reset countdown", () => {
    const running = advanceAutoShutter(toggleAutoPause(selectPace(initialAutoShutter(), 3)), 2400).state;
    const paused = toggleAutoPause(running);
    assert.deepEqual(paused, { paceSec: 3, paused: true, elapsedMs: 0 });
    // Does not advance while paused
    assert.deepEqual(advanceAutoShutter(paused, 5000), { state: paused, fire: false });
    // Resuming starts a fresh full interval
    const resumed = toggleAutoPause(paused);
    assert.deepEqual(resumed, { paceSec: 3, paused: false, elapsedMs: 0 });
    // Auto-pause is idempotent and a no-op when Off
    assert.equal(pauseAutoShutter(initialAutoShutter()).paused, false);
    assert.deepEqual(pauseAutoShutter(running), { paceSec: 3, paused: true, elapsedMs: 0 });
    assert.equal(pauseAutoShutter(paused), paused);
  });

  it("freezes countdown when not ready, blocked (backpressure/error), hidden, or paused", () => {
    const armed = selectPace(initialAutoShutter(), 3);
    const running = toggleAutoPause(armed);
    const ok = { enabled: true, ready: true, blocked: false, hidden: false };
    assert.equal(canAutoTick(armed, ok), false);
    assert.equal(canAutoTick(running, ok), true);
    assert.equal(canAutoTick(running, { ...ok, enabled: false }), false);
    assert.equal(canAutoTick(running, { ...ok, ready: false }), false);
    assert.equal(canAutoTick(running, { ...ok, blocked: true }), false);
    assert.equal(canAutoTick(running, { ...ok, hidden: true }), false);
    assert.equal(canAutoTick(pauseAutoShutter(running), ok), false);
    assert.equal(canAutoTick(initialAutoShutter(), ok), false);
  });

  it("computes radial remainingRatio and whole-second remainingSec", () => {
    assert.deepEqual(autoShutterProgress(initialAutoShutter()), { remainingRatio: 0, remainingSec: 0 });
    const start = toggleAutoPause(selectPace(initialAutoShutter(), 3));
    assert.deepEqual(autoShutterProgress(start), { remainingRatio: 1, remainingSec: 3 });
    const mid = advanceAutoShutter(start, 1500).state;
    assert.deepEqual(autoShutterProgress(mid), { remainingRatio: 0.5, remainingSec: 2 });
    const almost = advanceAutoShutter(start, 2900).state;
    assert.equal(autoShutterProgress(almost).remainingSec, 1);
  });

  it("acquires and releases screen wake lock, ignoring unsupported or rejecting hosts", async () => {
    // Unsupported navigator
    const noop = acquireScreenWakeLock({});
    noop();

    // Supported navigator: release after resolve
    let released = 0;
    const release = acquireScreenWakeLock({
      wakeLock: {
        request: async () => ({
          release: async () => {
            released++;
          },
        }),
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    release();
    assert.equal(released, 1);

    // Release called before request resolves still releases the sentinel
    let releasedLate = 0;
    let resolveReq!: (s: { release(): Promise<void> }) => void;
    const releaseEarly = acquireScreenWakeLock({
      wakeLock: {
        request: () => new Promise((r) => (resolveReq = r)),
      },
    });
    releaseEarly();
    resolveReq({
      release: async () => {
        releasedLate++;
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(releasedLate, 1);

    // Rejected request (e.g. iOS WKWebView / low battery) never throws
    const releaseErr = acquireScreenWakeLock({
      wakeLock: {
        request: async () => {
          throw new Error("not allowed");
        },
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    releaseErr();
  });
});
