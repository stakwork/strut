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
  scrollY: number;
  scrollTo(x: number, y: number): void;
  root: { style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty"> };
}

/** Keep `--visual-height` on the root at the visual viewport's height and
 *  the window at the top. Returns the function that stops it. */
export function followVisualViewport(host: ViewportHost = browserHost()): () => void {
  const vv = host.visualViewport;
  if (!vv) return () => {};
  const on = () => {
    if (vv.scale > 1.01) return;
    host.root.style.setProperty("--visual-height", `${Math.round(vv.height)}px`);
    if (host.scrollY) host.scrollTo(0, 0);
  };
  on();
  vv.addEventListener("resize", on);
  vv.addEventListener("scroll", on);
  return () => {
    vv.removeEventListener("resize", on);
    vv.removeEventListener("scroll", on);
    host.root.style.removeProperty("--visual-height");
  };
}

function browserHost(): ViewportHost {
  return {
    visualViewport: window.visualViewport,
    get scrollY() {
      return window.scrollY;
    },
    scrollTo: (x, y) => window.scrollTo(x, y),
    root: document.documentElement,
  };
}
