// ── The page alone, sized to what shows (SoloApp) ──────────────────────────
// A phone's on-screen keyboard covers the bottom of the window without
// resizing it (iOS; Chrome too, unless the viewport meta's
// `interactive-widget=resizes-content` asks it to), so an app's bottom — a
// chat's composer — sits behind the keyboard, and the browser scrolls the
// whole page to show the focused field, header and all. The page alone
// follows the VISUAL viewport instead: `--visual-height` on the root is the
// height the keyboard leaves (`.app-solo` takes it), and the window is held
// at the top, so the app's own scroller is the only one. Pinch-zoomed, the
// page is left as it is.

/** What `followVisualViewport` reads and writes: the window's, in a page. */
export interface ViewportHost {
  visualViewport: Pick<VisualViewport, "height" | "scale" | "addEventListener" | "removeEventListener"> | null;
  innerHeight: number;
  scrollY: number;
  scrollTo(x: number, y: number): void;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
  root: { style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty"> };
}

/** Delay for a post-animation re-read: iOS WKWebView often updates
 *  `visualViewport.height` after `orientationchange` / `focusout` settles. */
export const SETTLE_MS = 250;

/** Keep `--visual-height` on the root at the visual viewport's height while
 *  an on-screen keyboard shrinks it, and hold the window at the top. When the
 *  visual viewport fills the layout viewport, `--visual-height` is cleared so
 *  CSS `100dvh` tracks native resizes without a stale pixel height. Returns
 *  the function that stops it. */
export function followVisualViewport(host: ViewportHost = browserHost()): () => void {
  const vv = host.visualViewport;
  if (!vv) return () => {};
  let settleTimer: number | undefined;
  const sync = () => {
    const layoutHeight = Math.round(host.innerHeight);
    if (vv.scale > 1.01) {
      // Pinch-zoomed: leave the page as it is, except clear a stale keyboard
      // height once the unscaled visual viewport covers the layout viewport.
      if (Math.round(vv.height * vv.scale) >= layoutHeight - 2) {
        host.root.style.removeProperty("--visual-height");
      }
      return;
    }
    const visualHeight = Math.round(vv.height);
    if (visualHeight >= layoutHeight - 1) {
      host.root.style.removeProperty("--visual-height");
    } else {
      host.root.style.setProperty("--visual-height", `${visualHeight}px`);
    }
    if (host.scrollY) host.scrollTo(0, 0);
  };
  const syncWithSettle = () => {
    sync();
    if (settleTimer !== undefined) host.clearTimeout(settleTimer);
    settleTimer = host.setTimeout(() => {
      settleTimer = undefined;
      sync();
    }, SETTLE_MS);
  };
  sync();
  vv.addEventListener("resize", sync);
  vv.addEventListener("scroll", sync);
  host.addEventListener("resize", syncWithSettle);
  host.addEventListener("orientationchange", syncWithSettle);
  host.addEventListener("pageshow", sync);
  host.addEventListener("focusout", syncWithSettle);
  return () => {
    if (settleTimer !== undefined) host.clearTimeout(settleTimer);
    vv.removeEventListener("resize", sync);
    vv.removeEventListener("scroll", sync);
    host.removeEventListener("resize", syncWithSettle);
    host.removeEventListener("orientationchange", syncWithSettle);
    host.removeEventListener("pageshow", sync);
    host.removeEventListener("focusout", syncWithSettle);
    host.root.style.removeProperty("--visual-height");
  };
}

function browserHost(): ViewportHost {
  return {
    visualViewport: window.visualViewport,
    get innerHeight() {
      return window.innerHeight;
    },
    get scrollY() {
      return window.scrollY;
    },
    scrollTo: (x, y) => window.scrollTo(x, y),
    addEventListener: (type, fn) => window.addEventListener(type, fn),
    removeEventListener: (type, fn) => window.removeEventListener(type, fn),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (id) => window.clearTimeout(id),
    root: document.documentElement,
  };
}
