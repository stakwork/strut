import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HAPTICS_BUZZ_GAP_MS, HAPTICS_CAPABILITY, HAPTICS_MIN_GAP_MS, HAPTICS_PLAY_METHOD, HAPTIC_KINDS, NATIVE_HAPTICS_HANDLER, NO_HAPTICS, VIBRATE_PATTERNS,
  createBridgeHaptics, createHapticsPlayer, hapticsDeviceOf, parsePlayParams, type HapticKind,
} from "./index.js";

describe("the host's haptics contract", () => {
  it("is available only when the host offers it; play asks the host and answers whether it played", async () => {
    const asked: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let answer: unknown = { played: true };
    const mk = (cap: unknown) =>
      createBridgeHaptics({
        getHostCapabilities: () => (cap === undefined ? {} : { experimental: { [HAPTICS_CAPABILITY]: cap } }),
        request: async (r) => {
          asked.push(r);
          if (answer instanceof Error) throw answer;
          return answer;
        },
      });
    const on = mk({ v: 1 });
    assert.equal(on.available(), true);
    assert.equal(await on.play("success"), true);
    assert.equal(await on.play(), true);
    assert.deepEqual(asked, [
      { method: HAPTICS_PLAY_METHOD, params: { kind: "success" } },
      { method: HAPTICS_PLAY_METHOD, params: { kind: "medium" } },
    ]);
    answer = { played: false };
    assert.equal(await on.play("buzz"), false);
    // A host that fails or times out is no reason to break the page.
    answer = new Error("timed out");
    assert.equal(await on.play("light"), false);
    // No host's offer: nothing asked, false.
    asked.length = 0;
    const off = mk(undefined);
    assert.equal(off.available(), false);
    assert.equal(await off.play("heavy"), false);
    assert.equal(mk({ v: 2 }).available(), false);
    assert.deepEqual(asked, []);
    // A kind the contract does not know is the page's mistake: it rejects.
    await assert.rejects(on.play("rumble" as HapticKind), /not a kind/);
    assert.equal(NO_HAPTICS.available(), false);
    assert.equal(await NO_HAPTICS.play("light"), false);
    await assert.rejects(NO_HAPTICS.play("rumble" as HapticKind), /not a kind/);
  });

  it("checks a page's params: { kind? } and nothing else", () => {
    assert.deepEqual(parsePlayParams(undefined), { ok: true, kind: "medium" });
    for (const kind of HAPTIC_KINDS) assert.deepEqual(parsePlayParams({ kind }), { ok: true, kind });
    assert.match((parsePlayParams({ kind: "rumble" }) as { error: string }).error, /kind is one of/);
    assert.match((parsePlayParams({ kind: "light", ms: 900 }) as { error: string }).error, /unknown field "ms"/);
    assert.match((parsePlayParams([]) as { error: string }).error, /an object/);
  });
});

describe("the host's device", () => {
  it("is the native host's handler first: one message { v: 1, kind }, no reply read", () => {
    const posted: unknown[] = [];
    const win = {
      webkit: { messageHandlers: { [NATIVE_HAPTICS_HANDLER]: { postMessage: (m: unknown) => (posted.push(m), Promise.reject(new Error("not answered"))) } } },
      navigator: { vibrate: () => assert.fail("the native host plays it") },
      matchMedia: () => ({ matches: true }),
    };
    const device = hapticsDeviceOf(win)!;
    assert.equal(device.play("buzz"), true);
    assert.deepEqual(posted, [{ v: 1, kind: "buzz" }]);
    // A handler that throws took nothing.
    const broken = hapticsDeviceOf({ webkit: { messageHandlers: { [NATIVE_HAPTICS_HANDLER]: { postMessage: () => { throw new Error("gone"); } } } } })!;
    assert.equal(broken.play("light"), false);
  });

  it("else the browser's vibration, only where the main pointer is a finger", () => {
    const played: unknown[] = [];
    const nav = { vibrate: (p: number | number[]) => (played.push(p), true) };
    const phone = hapticsDeviceOf({ navigator: nav, matchMedia: (q: string) => ({ matches: q === "(pointer: coarse)" }) })!;
    assert.equal(phone.play("light"), true);
    assert.equal(phone.play("error"), true);
    assert.deepEqual(played, [VIBRATE_PATTERNS.light, [...(VIBRATE_PATTERNS.error as number[])]]);
    // A desktop browser has the function and no motor.
    assert.equal(hapticsDeviceOf({ navigator: nav, matchMedia: () => ({ matches: false }) }), undefined);
    // Firefox, Safari: no vibration at all.
    assert.equal(hapticsDeviceOf({ navigator: {}, matchMedia: () => ({ matches: true }) }), undefined);
    assert.equal(hapticsDeviceOf(undefined), undefined);
    // Refused (Chrome may wait for a tap on the page): the browser answers false.
    assert.equal(hapticsDeviceOf({ navigator: { vibrate: () => false }, matchMedia: () => ({ matches: true }) })!.play("medium"), false);
  });

  it("the player drops a play too soon after the last, a buzz within a second, and any while the page is hidden", () => {
    const played: HapticKind[] = [];
    let t = 1_000;
    let visible = true;
    const player = createHapticsPlayer({ play: (k) => (played.push(k), true) }, { now: () => t, visible: () => visible });
    assert.equal(player.play("light"), true);
    t += HAPTICS_MIN_GAP_MS - 1;
    assert.equal(player.play("light"), false);
    t += 1;
    assert.equal(player.play("buzz"), true);
    t += HAPTICS_MIN_GAP_MS;
    assert.equal(player.play("buzz"), false);
    assert.equal(player.play("success"), true);
    t += HAPTICS_BUZZ_GAP_MS;
    visible = false;
    assert.equal(player.play("buzz"), false);
    visible = true;
    assert.equal(player.play("buzz"), true);
    assert.deepEqual(played, ["light", "buzz", "success", "buzz"]);
    // A play the device refused does not count against the next.
    const refusing = createHapticsPlayer({ play: () => false }, { now: () => t });
    assert.equal(refusing.play("medium"), false);
  });
});
