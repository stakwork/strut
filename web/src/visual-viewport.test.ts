import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { followVisualViewport, type ViewportHost } from "./visual-viewport";

function fakeHost(height: number) {
  const vvListeners = new Map<string, () => void>();
  const winListeners = new Map<string, () => void>();
  const props = new Map<string, string>();
  const scrolls: number[] = [];
  let nextTimer = 1;
  const timers = new Map<number, () => void>();
  const vv = {
    height,
    scale: 1,
    addEventListener: (type: string, fn: () => void) => void vvListeners.set(type, fn),
    removeEventListener: (type: string) => void vvListeners.delete(type),
  };
  const host = {
    visualViewport: vv,
    innerHeight: height,
    scrollY: 0,
    scrollTo: (_x: number, y: number) => {
      scrolls.push(y);
      host.scrollY = y;
    },
    addEventListener: (type: string, fn: () => void) => void winListeners.set(type, fn),
    removeEventListener: (type: string) => void winListeners.delete(type),
    setTimeout: (fn: () => void) => {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id: number) => {
      timers.delete(id);
    },
    root: { style: { setProperty: (k: string, v: string) => void props.set(k, v), removeProperty: (k: string) => (props.delete(k), "") } },
  };
  const flushTimers = () => {
    for (const [id, fn] of [...timers]) {
      timers.delete(id);
      fn();
    }
  };
  return {
    host: host as unknown as ViewportHost & { innerHeight: number; scrollY: number },
    vv,
    listeners: vvListeners,
    winListeners,
    props,
    scrolls,
    timers,
    flushTimers,
  };
}

test("the page follows the height the keyboard leaves, held at the top, and clears when full", () => {
  const f = fakeHost(844);
  const stop = followVisualViewport(f.host);
  // At full layout height, --visual-height is unset so CSS 100dvh governs.
  assert.equal(f.props.has("--visual-height"), false);
  // The keyboard opens: the visual viewport shrinks and the browser scrolls the window.
  f.vv.height = 508.4;
  f.host.scrollY = 300;
  f.listeners.get("resize")!();
  assert.equal(f.props.get("--visual-height"), "508px");
  assert.deepEqual(f.scrolls, [0]);
  // The keyboard closes: --visual-height is cleared back to CSS 100dvh.
  f.vv.height = 844;
  f.listeners.get("resize")!();
  assert.equal(f.props.has("--visual-height"), false);
  stop();
  assert.equal(f.props.has("--visual-height"), false);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.winListeners.size, 0);
  assert.equal(f.timers.size, 0);
});

test("pinch-zoomed, the page is left as it is", () => {
  const f = fakeHost(844);
  followVisualViewport(f.host);
  f.vv.scale = 2;
  f.vv.height = 422;
  f.host.scrollY = 100;
  f.listeners.get("scroll")!();
  assert.equal(f.props.has("--visual-height"), false);
  assert.deepEqual(f.scrolls, []);
});

test("keyboard dismissed while zoomed clears a stale --visual-height", () => {
  const f = fakeHost(791);
  followVisualViewport(f.host);
  // Keyboard shrinks viewport to 382px.
  f.vv.height = 382;
  f.listeners.get("resize")!();
  assert.equal(f.props.get("--visual-height"), "382px");
  // iOS input auto-zooms slightly while keyboard closes: vv.height * vv.scale covers innerHeight.
  f.vv.scale = 1.1;
  f.vv.height = 791 / 1.1;
  f.listeners.get("resize")!();
  assert.equal(f.props.has("--visual-height"), false);
});

test("window resize / orientationchange / focusout recover after iOS WKWebView settles", () => {
  const f = fakeHost(791);
  const stop = followVisualViewport(f.host);
  // Keyboard opens, shrinking --visual-height to 382px.
  f.vv.height = 382;
  f.listeners.get("resize")!();
  assert.equal(f.props.get("--visual-height"), "382px");
  // Input blurs (focusout) without visualViewport firing resize yet; height updates after animation.
  f.winListeners.get("focusout")!();
  assert.equal(f.props.get("--visual-height"), "382px");
  assert.equal(f.timers.size, 1);
  f.vv.height = 791;
  f.flushTimers();
  assert.equal(f.props.has("--visual-height"), false);
  // Rotate landscape -> portrait: orientationchange fires before vv.height catches up.
  f.host.innerHeight = 382;
  f.vv.height = 300;
  f.listeners.get("resize")!();
  assert.equal(f.props.get("--visual-height"), "300px");
  f.winListeners.get("orientationchange")!();
  f.host.innerHeight = 791;
  f.vv.height = 791;
  f.flushTimers();
  assert.equal(f.props.has("--visual-height"), false);
  stop();
  assert.equal(f.timers.size, 0);
});

test("no visual viewport: nothing to follow", () => {
  const f = fakeHost(844);
  const stop = followVisualViewport({ ...f.host, visualViewport: null });
  assert.equal(f.props.size, 0);
  stop();
});

const PHONE_VIEWPORTS = [
  { name: "iPhone SE", width: 375, height: 667, keyboardHeight: 260 },
  { name: "iPhone 11", width: 414, height: 896, keyboardHeight: 346 },
  { name: "iPhone 15 Pro", width: 393, height: 852, keyboardHeight: 336 },
  { name: "iPhone 15 Pro Max", width: 430, height: 932, keyboardHeight: 346 },
  { name: "Android compact", width: 360, height: 800, keyboardHeight: 300 },
] as const;

describe("multi-viewport phone recovery (portrait, landscape, keyboard, zoom)", () => {
  for (const device of PHONE_VIEWPORTS) {
    test(`${device.name} (${device.width}x${device.height}): keyboard, zoom, orientationchange, and pageshow`, () => {
      // Portrait start at full height: --visual-height stays unset (CSS 100dvh).
      const f = fakeHost(device.height);
      const stop = followVisualViewport(f.host);
      assert.equal(f.props.has("--visual-height"), false);

      // Keyboard opens in portrait: shrinks to remaining height and resets scroll.
      const portraitWithKeyboard = device.height - device.keyboardHeight;
      f.vv.height = portraitWithKeyboard;
      f.host.scrollY = 180;
      f.listeners.get("resize")!();
      assert.equal(f.props.get("--visual-height"), `${portraitWithKeyboard}px`);
      assert.deepEqual(f.scrolls, [0]);

      // Keyboard dismisses via focusout without an immediate visualViewport resize.
      f.winListeners.get("focusout")!();
      f.vv.height = device.height;
      f.flushTimers();
      assert.equal(f.props.has("--visual-height"), false);

      // Keyboard opens again, then closes while iOS input auto-zoom (scale > 1.01) is active.
      f.vv.height = portraitWithKeyboard;
      f.listeners.get("resize")!();
      assert.equal(f.props.get("--visual-height"), `${portraitWithKeyboard}px`);
      f.vv.scale = 1.15;
      f.vv.height = device.height / 1.15;
      f.listeners.get("resize")!();
      assert.equal(f.props.has("--visual-height"), false);
      f.vv.scale = 1;

      // Rotate to landscape (height = device.width) with keyboard open, then back to portrait.
      f.host.innerHeight = device.width;
      const landscapeWithKeyboard = Math.round(device.width * 0.5);
      f.vv.height = landscapeWithKeyboard;
      f.listeners.get("resize")!();
      assert.equal(f.props.get("--visual-height"), `${landscapeWithKeyboard}px`);

      f.winListeners.get("orientationchange")!();
      f.host.innerHeight = device.height;
      f.vv.height = device.height;
      f.flushTimers();
      assert.equal(f.props.has("--visual-height"), false);

      // Stale height recovered on pageshow (e.g. bfcache / app switch back).
      f.vv.height = portraitWithKeyboard;
      f.listeners.get("resize")!();
      assert.equal(f.props.get("--visual-height"), `${portraitWithKeyboard}px`);
      f.vv.height = device.height;
      f.winListeners.get("pageshow")!();
      assert.equal(f.props.has("--visual-height"), false);

      stop();
      assert.equal(f.listeners.size, 0);
      assert.equal(f.winListeners.size, 0);
      assert.equal(f.timers.size, 0);
    });
  }
});

test("SoloApp camera-sheet CSS overrides shrunk --visual-height to full viewport", () => {
  const css = readFileSync(new URL("./styles/components.css", import.meta.url), "utf8");
  assert.match(css, /#app > \.app-solo:not\(\.apps-page\):has\(\.camera-sheet\)\s*\{[^}]*height:\s*100dvh;/s);
  assert.match(css, /#app > \.app-solo:not\(\.apps-page\) > \.app-host > \.camera-sheet\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*height:\s*100dvh;/s);
});
