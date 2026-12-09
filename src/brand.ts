import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateAppName } from "./apps/files.js";

// ── The BRAND (specs/API.md §14.12) ─────────────────────────────────────────
//
// What every app on this server looks like, set by a person, never built
// into one: a color, a corner radius, a font, and optionally a PALETTE — the
// page's surfaces, text, borders and status colors per theme — and a SCHEME
// that holds every page to one theme (a brand drawn on a dark green page is
// never shown light). An app's page takes its look from its HOST — the kit's
// stylesheet reads the MCP Apps style variables (`--color-background-inverse`,
// `--color-background-primary`, `--border-radius-md`, `--font-sans`, …)
// before its own defaults (kit/src/styles/base.css) — so strut's host sends
// the brand as those variables (web/src/app-host.ts) and every app,
// published or not, picks it up the next time it loads.
//
// Only STANDARD variable names: the MCP Apps client checks the host's
// variables against the spec's list, and another host's page reads the
// same names. One record, `<dataDir>/brand.json`, written by a person
// (`PUT /brand`, full scope); every credential reads it (`GET /brand`).
//
// And a NAME: who this server is to the people who use it — the employer a
// worker works for. Not a style: it rides in each app document as it is
// served (`<meta name="strut-name">`, apps/build.ts), the kit's
// `useHost().name`, so Tasks heads its page with it and strut's host signs a
// visitor in under it (Peel names the server's pages by that title); and
// the invite page says it (src/public-join.ts).

export const BRAND_FILE = "brand.json";

export type Scheme = "light" | "dark";

export interface Brand {
  /** The name people know this server by: the employer, the org. Plain
   *  text, 1 to 60 characters. */
  name?: string;
  /** The brand's color, `#rrggbb`: primary buttons, the selected item,
   *  focus rings. Its text color is the theme's palette background when that
   *  reads on it, else picked for contrast. */
  color?: string;
  /** The color in the dark theme; `color` when unset. */
  colorDark?: string;
  /** Corner radius, a CSS length (`0.5rem`, `6px`). */
  radius?: string;
  /** A font-family list (`"Avenir Next", system-ui, sans-serif`). An app's
   *  page loads no font from the network, so a face renders when the
   *  viewer's machine has it or strut ships it (`SHIPPED_FONTS`: Inter,
   *  Figtree, Instrument Sans), whose `@font-face` rides in the styles. */
  font?: string;
  /** The page's colors per theme, `#rrggbb` each; a theme or color left out
   *  keeps the kit's own. */
  palette?: { light?: Palette; dark?: Palette };
  /** Every page in this one theme, whatever its host asks for: a brand
   *  whose palette is drawn for one. Absent: the host's light or dark. */
  scheme?: Scheme;
  /** App names that opt out of visual brand styles (colors, palette, radius,
   *  font, forced scheme). `name` still rides in their documents. */
  unbranded?: string[];
}

/** One theme's colors. Each is sent as the MCP Apps variable beside it. */
export interface Palette {
  /** The page: `--color-background-primary`. */
  background?: string;
  /** Quiet fills — a choice to tap, a hover, a checklist:
   *  `--color-background-secondary` (and `-tertiary` with no `card`). */
  muted?: string;
  /** A card on the page: `--color-background-tertiary`; `muted` without it. */
  card?: string;
  /** Text: `--color-text-primary`. */
  text?: string;
  /** Secondary text: `--color-text-secondary`. */
  textMuted?: string;
  /** Hairlines: `--color-border-primary`. */
  border?: string;
  /** Status: `--color-text-success` / `-warning` / `-danger`. */
  success?: string;
  warning?: string;
  danger?: string;
}

/** Each palette field and the standard variables it is sent as. */
const PALETTE_VARS: Record<keyof Palette, readonly string[]> = {
  background: ["--color-background-primary"],
  muted: ["--color-background-secondary"],
  card: ["--color-background-tertiary"],
  text: ["--color-text-primary"],
  textMuted: ["--color-text-secondary"],
  border: ["--color-border-primary"],
  success: ["--color-text-success"],
  warning: ["--color-text-warning"],
  danger: ["--color-text-danger"],
};
const PALETTE_FIELDS = Object.keys(PALETTE_VARS) as (keyof Palette)[];

/** The variables a page is handed for one theme, standard names only. */
export interface BrandStyles {
  variables: Record<string, string>;
}

/** What a host sends: each theme's variables, the one theme every page
 *  is shown in when the brand holds it to one, and the `@font-face` CSS of
 *  the font strut ships when the brand's font names one (`fonts`, the MCP
 *  Apps host context's `styles.css.fonts`). */
export interface BrandStyleSet {
  light: BrandStyles;
  dark: BrandStyles;
  scheme?: Scheme;
  fonts?: string;
}

// ── The fonts strut ships ───────────────────────────────────────────────────
//
// A brand's font renders on a page only if the viewer's machine has it — an
// app's page loads nothing from the network (`font-src data:`) — so the
// faces most machines lack ship here, each a Latin variable woff2 from
// Fontsource (src/fonts, SIL OFL: src/fonts/LICENSES.txt). A brand whose
// font list names one gets its `@font-face`, the file as a data URL, in its
// styles; strut's host hands it to every page (the kit's applyHostContext
// adds it once) and draws its own frame in it.

/** By lowercased family name: the canonical name, its file, its weights. */
export const SHIPPED_FONTS: Record<string, { family: string; file: string; weight: string }> = {
  inter: { family: "Inter", file: "inter.woff2", weight: "100 900" },
  figtree: { family: "Figtree", file: "figtree.woff2", weight: "300 900" },
  "instrument sans": { family: "Instrument Sans", file: "instrument-sans.woff2", weight: "400 700" },
};

const FONTS_DIR = fileURLToPath(new URL("./fonts/", import.meta.url));
/** Fontsource's `latin` subset: anything else falls through the list. */
const LATIN =
  "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
const faces = new Map<string, string>();

/** The `@font-face` CSS for each face strut ships that `font` names, or
 *  undefined when it names none. Each file is read once. */
export function brandFontFaces(font: string | undefined): string | undefined {
  if (!font) return undefined;
  const names = new Set(font.split(",").map((f) => f.trim().replace(/^["']|["']$/g, "").toLowerCase()));
  const css: string[] = [];
  for (const name of names) {
    const shipped = SHIPPED_FONTS[name];
    if (!shipped) continue;
    let face = faces.get(name);
    if (face === undefined) {
      const data = readFileSync(join(FONTS_DIR, shipped.file)).toString("base64");
      face = `@font-face{font-family:"${shipped.family}";font-style:normal;font-display:swap;font-weight:${shipped.weight};src:url(data:font/woff2;base64,${data}) format("woff2");unicode-range:${LATIN}}`;
      faces.set(name, face);
    }
    css.push(face);
  }
  return css.length ? css.join("\n") : undefined;
}

const FIELDS = ["name", "color", "colorDark", "radius", "font", "palette", "scheme", "unbranded"] as const;
/** The fields that are a look: what `brandStyles` maps. */
const STYLE_FIELDS = ["color", "colorDark", "radius", "font", "palette", "scheme"] as const;
const SHAPE = "the brand is { name?, color?, colorDark?, radius?, font?, palette?, scheme?, unbranded? }";
/** Plain text, no control characters. */
const NAME = /^[^\p{Cc}]{1,60}$/u;
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const LENGTH = /^(?:0|\d{1,3}(?:\.\d{1,3})?(?:px|rem|em))$/;
/** Names, quotes, commas and spaces: nothing that could end the value. */
const FONT = /^[\p{L}\p{N} "',._-]{1,200}$/u;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Why `body` is not a brand, or undefined. An empty string or null clears
 *  a field. */
export function brandProblem(body: unknown): string | undefined {
  if (!isRecord(body)) return SHAPE;
  for (const [k, v] of Object.entries(body)) {
    if (!(FIELDS as readonly string[]).includes(k)) return `unknown field "${k}" (${SHAPE})`;
    if (v === null || v === "") continue;
    if (k === "palette") {
      const problem = paletteProblem(v);
      if (problem) return problem;
      continue;
    }
    if (k === "unbranded") {
      const problem = unbrandedProblem(v);
      if (problem) return problem;
      continue;
    }
    if (typeof v !== "string") return `${k} is a string`;
    if ((k === "color" || k === "colorDark") && !HEX.test(v)) return `${k} is a hex color, #rrggbb`;
    if (k === "radius" && !LENGTH.test(v)) return "radius is a length in px, rem or em (0.5rem, 6px)";
    if (k === "font" && !FONT.test(v)) return "font is a font-family list (\"Avenir Next\", system-ui, sans-serif)";
    if (k === "name" && !NAME.test(v.trim())) return "name is plain text, 1 to 60 characters";
    if (k === "scheme" && v !== "light" && v !== "dark") return `scheme is "light" or "dark"`;
  }
  return undefined;
}

function paletteProblem(v: unknown): string | undefined {
  if (!isRecord(v)) return "palette is { light?, dark? }";
  for (const [theme, colors] of Object.entries(v)) {
    if (theme !== "light" && theme !== "dark") return `unknown palette theme "${theme}" (palette is { light?, dark? })`;
    if (colors === null) continue;
    if (!isRecord(colors)) return `palette.${theme} is { ${PALETTE_FIELDS.join("?, ")}? }`;
    for (const [k, c] of Object.entries(colors)) {
      if (!(PALETTE_FIELDS as string[]).includes(k)) return `unknown palette color "${k}" (${PALETTE_FIELDS.join(", ")})`;
      if (c === null || c === "") continue;
      if (typeof c !== "string" || !HEX.test(c)) return `palette.${theme}.${k} is a hex color, #rrggbb`;
    }
  }
  return undefined;
}

function unbrandedProblem(v: unknown): string | undefined {
  if (!Array.isArray(v)) return "unbranded is an array of app names";
  for (const item of v) {
    if (typeof item !== "string" || !item.trim()) return "unbranded entries are non-empty app names";
    try {
      validateAppName(item.trim());
    } catch (err) {
      return err instanceof Error ? err.message : `invalid app name "${item}"`;
    }
  }
  return undefined;
}

/** The brand as kept: empty fields dropped, a color as lowercase `#rrggbb`. */
export function normalizeBrand(body: Record<string, unknown>): Brand {
  const out: Brand = {};
  for (const k of FIELDS) {
    const v = body[k];
    if (k === "palette") {
      const palette = normalizePalette(v);
      if (palette) out.palette = palette;
      continue;
    }
    if (k === "unbranded") {
      if (!Array.isArray(v)) continue;
      const names = [...new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean))].sort();
      if (names.length) out.unbranded = names;
      continue;
    }
    if (typeof v !== "string" || !v.trim()) continue;
    if (k === "scheme") out.scheme = v.trim() as Scheme;
    else out[k] = k === "color" || k === "colorDark" ? longHex(v) : v.trim();
  }
  return out;
}

function normalizePalette(v: unknown): Brand["palette"] | undefined {
  if (!isRecord(v)) return undefined;
  const out: NonNullable<Brand["palette"]> = {};
  for (const theme of ["light", "dark"] as const) {
    const colors = v[theme];
    if (!isRecord(colors)) continue;
    const kept: Palette = {};
    for (const k of PALETTE_FIELDS) {
      const c = colors[k];
      if (typeof c === "string" && c.trim()) kept[k] = longHex(c);
    }
    if (Object.keys(kept).length) out[theme] = kept;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Strip any `@...` version or preview suffix from an app name. */
export function baseAppName(appName: string): string {
  const at = appName.indexOf("@");
  return (at === -1 ? appName : appName.slice(0, at)).trim();
}

/** The variables for one app, or null when the brand sets nothing or the
 *  app opted out via `brand.unbranded`. Strips any `@...` version/preview
 *  suffix before matching. */
export function brandStylesFor(brand: Brand, appName?: string | null): BrandStyleSet | null {
  if (appName) {
    const base = baseAppName(appName);
    if (base && brand.unbranded?.includes(base)) return null;
  }
  return brandStyles(brand);
}

/** The variables for each theme, or null when the brand sets nothing. */
export function brandStyles(brand: Brand): BrandStyleSet | null {
  if (!STYLE_FIELDS.some((k) => brand[k])) return null;
  const forTheme = (color: string | undefined, palette: Palette | undefined): BrandStyles => {
    const v: Record<string, string> = {};
    for (const k of PALETTE_FIELDS) {
      const c = palette?.[k];
      if (c) for (const name of PALETTE_VARS[k]) v[name] = c;
    }
    // No card of its own: a card is the quiet fill.
    if (palette?.muted && !palette.card) v["--color-background-tertiary"] = palette.muted;
    if (color) {
      v["--color-background-inverse"] = color;
      v["--color-text-inverse"] = textOnColor(color, palette?.background);
      v["--color-ring-primary"] = color;
    }
    if (brand.radius) v["--border-radius-md"] = brand.radius;
    if (brand.font) v["--font-sans"] = brand.font;
    return { variables: v };
  };
  const fonts = brandFontFaces(brand.font);
  return {
    light: forTheme(brand.color ?? brand.colorDark, brand.palette?.light),
    dark: forTheme(brand.colorDark ?? brand.color, brand.palette?.dark),
    ...(brand.scheme ? { scheme: brand.scheme } : {}),
    ...(fonts ? { fonts } : {}),
  };
}

/** Text on the brand's color: the page's own background when it reads
 *  there (dark green on lime, the page's color carried into its buttons),
 *  else near-black or white, whichever reads better. */
export function textOnColor(color: string, background?: string): string {
  return background && contrast(color, background) >= 4.5 ? longHex(background) : textOn(color);
}

/** Near-black or white, whichever reads better on `hex` (WCAG contrast). */
export function textOn(hex: string): string {
  const l = luminance(hex);
  const dark = 0.0032; // #0a0a0a, the kit's foreground
  return (l + 0.05) / (dark + 0.05) >= 1.05 / (l + 0.05) ? "#0a0a0a" : "#ffffff";
}

/** The WCAG contrast ratio of two colors, 1 to 21. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

function luminance(hex: string): number {
  const h = longHex(hex).slice(1);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function longHex(hex: string): string {
  const h = hex.trim().toLowerCase();
  return h.length === 4 ? `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}` : h;
}

export async function readBrand(dataDir: string): Promise<Brand> {
  let raw: string;
  try {
    raw = await readFile(join(dataDir, BRAND_FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const parsed: unknown = JSON.parse(raw);
  const problem = brandProblem(parsed);
  if (problem) throw new Error(`${BRAND_FILE}: ${problem}`);
  return normalizeBrand(parsed as Record<string, unknown>);
}

/** Writes the brand; one that sets nothing removes the file. */
export async function writeBrand(dataDir: string, brand: Brand): Promise<void> {
  const file = join(dataDir, BRAND_FILE);
  const hasField = FIELDS.some((k) => {
    const v = brand[k];
    return Array.isArray(v) ? v.length > 0 : Boolean(v);
  });
  if (!hasField) {
    await rm(file, { force: true });
    return;
  }
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(brand, null, 2)}\n`, "utf8");
  await rename(tmp, file);
}
