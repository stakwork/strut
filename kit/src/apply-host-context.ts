import type { HostContext } from "./host.js";

const FONTS_STYLE_ID = "strut-host-fonts";

/** The variables the last context set on each document. */
const applied = new WeakMap<Document, Set<string>>();

/** Apply what the host sent to the document (plans/apps.md §2.4): the theme
 *  as `data-theme` + `color-scheme` (and the `dark` class, so both of the
 *  stylesheet's conventions hold), the display mode as `data-display-mode`,
 *  the style variables as inline custom properties on `<html>` — where the
 *  base stylesheet's `var(--color-…, fallback)` reads them — and the host's
 *  `@font-face` CSS once. Idempotent; called at initialize and on every
 *  `host-context-changed`. */
export function applyHostContext(ctx: HostContext | undefined, doc: Document = document): void {
  if (!ctx) return;
  const root = doc.documentElement;
  if (ctx.theme) {
    root.setAttribute("data-theme", ctx.theme);
    root.classList.toggle("dark", ctx.theme === "dark");
    root.style.colorScheme = ctx.theme;
  }
  if (ctx.displayMode) root.setAttribute("data-display-mode", ctx.displayMode);
  // The page's language, for a screen reader and the browser's hyphens.
  if (ctx.locale) root.lang = ctx.locale;
  const vars = ctx.styles?.variables;
  if (vars) {
    // A set replaces the last whole: a theme's palette leaves nothing of the
    // other theme's behind when the host switches.
    const set = new Set<string>();
    for (const [name, value] of Object.entries(vars)) {
      if (!name.startsWith("--")) continue;
      if (value === undefined || value === null || value === "") root.style.removeProperty(name);
      else {
        root.style.setProperty(name, value);
        set.add(name);
      }
    }
    for (const name of applied.get(doc) ?? []) if (!set.has(name)) root.style.removeProperty(name);
    applied.set(doc, set);
  }
  // Words in the brand's color (`text-brand`, base.css) only where they read.
  if (vars || ctx.theme) {
    const style = root.style;
    const color = style.getPropertyValue("--color-background-inverse").trim();
    const page = style.getPropertyValue("--color-background-primary").trim() || (root.getAttribute("data-theme") === "dark" ? KIT_DARK : KIT_LIGHT);
    root.toggleAttribute("data-brand-text", readsOn(color, page));
  }
  const fonts = ctx.styles?.css?.fonts;
  if (fonts && !doc.getElementById(FONTS_STYLE_ID)) {
    const style = doc.createElement("style");
    style.id = FONTS_STYLE_ID;
    style.textContent = fonts;
    doc.head.appendChild(style);
  }
}

/** The kit's own page colors (base.css's fallbacks), for a host that sends
 *  the brand's color and no background. */
const KIT_LIGHT = "#ffffff";
const KIT_DARK = "#0a0a0a";
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Whether text in `color` reads on `background`: WCAG 4.5:1, both `#rrggbb`
 *  (or `#rgb`); anything else (a host's `oklch(…)`) is not known to. */
export function readsOn(color: string, background: string): boolean {
  if (!HEX.test(color) || !HEX.test(background)) return false;
  const [hi, lo] = [luminance(color), luminance(background)].sort((a, b) => b - a) as [number, number];
  return (hi + 0.05) / (lo + 0.05) >= 4.5;
}

function luminance(hex: string): number {
  const h = hex.length === 4 ? hex.slice(1).replace(/./g, (c) => c + c) : hex.slice(1);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
