import { test } from "node:test";
import assert from "node:assert/strict";
import { followVisualViewport, type ViewportHost } from "./visual-viewport";

function fakeHost(height: number) {
  const listeners = new Map<string, () => void>();
  const props = new Map<string, string>();
  const scrolls: number[] = [];
  const vv = {
    height,
    scale: 1,
    addEventListener: (type: string, fn: () => void) => void listeners.set(type, fn),
    removeEventListener: (type: string) => void listeners.delete(type),
  };
  const host = {
    visualViewport: vv,
    scrollY: 0,
    scrollTo: (_x: number, y: number) => {
      scrolls.push(y);
      host.scrollY = y;
    },
    root: { style: { setProperty: (k: string, v: string) => void props.set(k, v), removeProperty: (k: string) => (props.delete(k), "") } },
  };
  return { host: host as unknown as ViewportHost & { scrollY: number }, vv, listeners, props, scrolls };
}

test("the page follows the height the keyboard leaves, held at the top", () => {
  const f = fakeHost(844);
  const stop = followVisualViewport(f.host);
  assert.equal(f.props.get("--visual-height"), "844px");
  // The keyboard opens: the visual viewport shrinks and the browser scrolls the window.
  f.vv.height = 508.4;
  f.host.scrollY = 300;
  f.listeners.get("resize")!();
  assert.equal(f.props.get("--visual-height"), "508px");
  assert.deepEqual(f.scrolls, [0]);
  stop();
  assert.equal(f.props.has("--visual-height"), false);
  assert.equal(f.listeners.size, 0);
});

test("pinch-zoomed, the page is left as it is", () => {
  const f = fakeHost(844);
  followVisualViewport(f.host);
  f.vv.scale = 2;
  f.vv.height = 422;
  f.host.scrollY = 100;
  f.listeners.get("scroll")!();
  assert.equal(f.props.get("--visual-height"), "844px");
  assert.deepEqual(f.scrolls, []);
});

test("no visual viewport: nothing to follow", () => {
  const f = fakeHost(844);
  const stop = followVisualViewport({ ...f.host, visualViewport: null });
  assert.equal(f.props.size, 0);
  stop();
});
