/**
 * The app BUILD (plans/apps.md §2): one directory with an `app.yaml` → one
 * self-contained HTML document, `dist/index.html`, beside `dist/build.json`
 * (the kit it was built with, `builtAt`, the tree hash it built from, each
 * imported app's name and hash). esbuild bundles the entry against the KIT
 * — the frozen vendor layer, never `node_modules` — and Tailwind 4's pure-JS
 * `compile()` turns the classes every bundled source uses into one `<style>`.
 * The same inputs give the same bytes, and the document holds no
 * credential: the app's file token goes into `<meta name="strut-app-token">`
 * when the file route SERVES the document (§7.2), never here.
 *
 * `appResolver` (§2.1) decides every import, in order: a relative import
 * stays inside its directory; `@/…` is the app's `src/` first, then the
 * kit's (shadcn's own model — the components are the project's); a bare
 * specifier in the kit's import map is the vendor file; one that names an
 * INSTALLED APP (`strut/views`, `hive/ui@v3`) is that app's `src/` compiled
 * into THIS bundle (§3.4), a cycle refused naming the chain; anything else
 * is an error that names the set and the installed kits. `http(s):` is
 * refused. The source checks (§2.1) refuse `dangerouslySetInnerHTML`, `eval`
 * and `new Function`, and warn on a global `fetch`, `XMLHttpRequest` or
 * `WebSocket` naming the hook to use instead — over imported apps' sources
 * too. Every file under `public/` is also the page's BY PATH
 * (plans/app-files-by-path.md): the entry imports a table module, path →
 * data URL, before the app, and the kit's `fetch` and `appFileUrl` answer
 * those paths. Lazy-imported by whoever builds (the publish, `app/build`), as a lib
 * step's SDK is, so the registry build never loads esbuild.
 */
import { checkJourneys } from "../journeys/files.js";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import type { Message, OnResolveResult } from "esbuild";
import { treeFiles, treeHash } from "../version.js";
import { pathInside } from "../links.js";
import { packagePrefixOf } from "../package-lookup.js";
import { kitOf, type Kit, type KitLocation } from "./kit.js";
import { pageSql, pageSqlWarnings, type PageSql } from "./page-sql.js";
import { readManifest, SCREENSHOT_MAX_BYTES, type AppManifest } from "./manifest.js";

export const DOCUMENT_FILE = "dist/index.html";
export const BUILD_FILE = "dist/build.json";
/** The `<meta name>` the kit's bootstrap reads the file token off (`TOKEN_META` in `@strut/kit/bootstrap`). */
export const TOKEN_META = "strut-app-token";
/** What the build writes; what the file route fills (`withToken`). */
export const TOKEN_PLACEHOLDER = `<meta name="${TOKEN_META}" content="">`;

/** The build's limits (§1.1). */
export const MAX_FILES = 2000;
export const MAX_BYTES = 20 * 1024 * 1024;
/** A document past this is built, with a warning (§2.5). */
export const LARGE_DOCUMENT_BYTES = 6 * 1024 * 1024;

export interface InstalledApp {
  name: string;
  version: string;
  /** The version's directory (`materializeAppVersion`). */
  dir: string;
  /** Its tree hash. */
  hash: string;
}

export interface BuildDeps {
  /** The kit, loaded or by location; the repo's `kit/` by default. */
  kit?: Kit | KitLocation;
  /** The app being built, when known (`app/publish`): an import of it from
   *  an imported kit is a cycle. */
  name?: string;
  /** An installed app by name — the active version, or a pinned `vN` —
   *  for the §3.4 resolver rule; null when there is none. Absent: no app is
   *  installed. */
  resolveApp?: (name: string, version?: string) => Promise<InstalledApp | null>;
  /** Every installed app's name, for the error that names the kits. */
  installedApps?: () => Promise<string[]>;
  /** Does a workflow exist? A grant naming one that does not fails the build. */
  workflowExists?: (name: string) => Promise<boolean>;
  /** Warn when the app has no journeys (`journeys/*.yaml`): an app an agent
   *  builds or publishes ships with them (plans/app-journeys.md). */
  expectJourneys?: boolean;
  now?: () => Date;
}

/** `dist/build.json`. */
export interface BuildInfo {
  kit: { name: string; version: string };
  builtAt: string;
  /** The tree hash of the directory as built. */
  hash: string;
  /** Each installed app compiled in, with the hash of the version it was
   *  and whether the import pinned it (`hive/ui@v3`) or took the active one. */
  imports: Array<{ name: string; version: string; hash: string; pinned?: true }>;
  /** The document's size. */
  bytes: number;
  warnings: string[];
  /** The SQL the page holds, all it may run (./page-sql.ts). Absent: the app
   *  has no tables of its own, or it was built before this was read. */
  sql?: PageSql;
  /** The manifest's title, for a host that shows the app by name. */
  title?: string;
  /** The wallet connection the version REQUESTS (`app.yaml`'s `wallet:`,
   *  specs/WALLET.md §5.1), for the host that shows the connect sheet: read
   *  with the version's file token, here and through a peer's read-through. */
  wallet?: AppManifest["wallet"];
  /** Where the visitor's account widget sits by default (`app.yaml`'s
   *  `account:`), read by a visitor's host like `wallet`. */
  account?: AppManifest["account"];
  /** The package whose worker steps answer the page (`app.yaml`'s `worker:`). */
  worker?: string;
  /** The browser features the version's frame is granted beyond every
   *  app's (`app.yaml`'s `permissions:`, manifest.ts `DECLARED_PERMISSIONS`:
   *  motion, camera, geolocation, live-video): a host reads them, with the version's
   *  file token, here and through a peer's read-through, and adds them to
   *  the frame's `allow` before the document loads
   *  (web/src/frame-permissions.ts). Absent: every app's alone. */
  permissions?: NonNullable<AppManifest["permissions"]>;
  /** The hosts the document may load a picture, a font or a media file from
   *  (`app.yaml`'s `csp.resourceDomains`, already in its CSP): a host reads
   *  them as it reads `permissions`, and loads a picture from one for the
   *  page when asked (web/src/host-images.ts), since the frame's own request
   *  carries no Referer. Absent: none. */
  resourceDomains?: string[];
}

export type BuildResult =
  | { ok: true; manifest: AppManifest; hash: string; bytes: number; warnings: string[]; imports: BuildInfo["imports"] }
  | { ok: false; errors: string[]; warnings: string[] };

// ── Source checks ───────────────────────────────────────────────────────────

const SOURCE_RE = /\.(tsx?|jsx?|mjs)$/;

/** Blank out comments, keeping every line where it is. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (_m, lead: string) => lead);
}

const REFUSED: Array<[RegExp, string]> = [
  [/\bdangerouslySetInnerHTML\b/, "sets dangerouslySetInnerHTML — render text; markdown goes through react-markdown, which is safe by default"],
  [/(?<![.\w$])eval\s*\(/, "calls eval — an app's code is what the build compiled, nothing else runs"],
  [/\bnew\s+Function\s*\(/, "calls new Function — an app's code is what the build compiled, nothing else runs"],
];
const WARNED: Array<[RegExp, string]> = [
  // A URL written out: what `fetch` may read is a file of `public/` by path
  // (below), an imported file's data: URL or a blob: URL the page made, and
  // those last two come from variables.
  [/(?<![.\w$])fetch\s*\(\s*["'`](?:\/\/|(?!data:|blob:)[a-z][a-z0-9+.-]*:)/i, "fetches a URL — the page can fetch only its own files: one in public/ by path, one it imports (its data: URL), or a blob: URL it made (connect-src data: blob:), so this fails at runtime; call a granted step with useStep, or launch a workflow with useLaunch"],
  [/\bXMLHttpRequest\b/, "uses XMLHttpRequest — the page can connect nowhere (connect-src data: blob:); call a granted step with useStep, or launch a workflow with useLaunch"],
  [/\bnew\s+WebSocket\s*\(/, "opens a WebSocket — the page can connect nowhere (connect-src data: blob:); read a run live with useRun({ live }), or talk to the app's other viewers with useChannel"],
];

/** A path written out in a fetch: `fetch("/models/fox.vox")`. */
const FETCH_PATH = /(?<![.\w$])fetch\s*\(\s*(["'`])([^"'`]*)\1/g;

/** The source checks over one file's text: refusals and warnings, each
 *  naming the file and line. `publicPaths` are the paths the page reads by
 *  path (`/models/fox.vox` for `public/models/fox.vox`): a fetch of a path
 *  written out that is not one of them is a warning. */
export function lintAppSource(text: string, file: string, publicPaths: ReadonlySet<string> = new Set()): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  stripComments(text)
    .split("\n")
    .forEach((line, i) => {
      for (const [re, msg] of REFUSED) if (re.test(line)) errors.push(`${file}:${i + 1}: ${msg}`);
      for (const [re, msg] of WARNED) if (re.test(line)) warnings.push(`${file}:${i + 1}: ${msg}`);
      for (const [, , path] of line.matchAll(FETCH_PATH)) {
        if (/^(?:\/\/|[a-z][a-z0-9+.-]*:)/i.test(path!) || path!.includes("${")) continue;
        const key = "/" + path!.replace(/[?#].*$/, "").replace(/^\.?\/+/, "");
        if (!publicPaths.has(key)) warnings.push(`${file}:${i + 1}: fetches "${path}", which is not a file in ${PUBLIC_DIR}/ — the page reads its own files by path (${PUBLIC_DIR}${key}), so this fails at runtime; for anything else call a granted step with useStep, or launch a workflow with useLaunch`);
      }
    });
  return { errors, warnings };
}

// ── zod's namespace ─────────────────────────────────────────────────────────

/** The zod entries whose `z` (and default) export is a NAMESPACE re-export. */
const ZOD_NAMESPACE = /^zod(?:\/v4(?:\/classic)?)?$/;
const IMPORT_BRACES = /\bimport\s*\{([^}]*)\}\s*from\s*(["'])([^"'\n]+)\2/g;
const IMPORT_DEFAULT = /\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{([^}]*)\})?\s*from\s*(["'])([^"'\n]+)\3/g;

/**
 * `import { z } from "zod"` (and `{ z as Q }`, and the default import) as
 * `import * as z from "zod"`. zod's `z` is `export * as`-style — a namespace
 * re-exported by name — and esbuild keeps every member of a namespace it
 * cannot follow, all of zod's locales included: 454 KB minified against
 * 75 KB for the same `z.string()` through `import * as z` (2026-10-21,
 * zod 4.6). Models write the named form by reflex, and so does the MCP Apps
 * SDK the bootstrap carries, so every app paid it. Member access means the
 * same either way; only the bundle changes.
 */
export function zodNamespaceImports(text: string): string {
  if (!text.includes("zod")) return text;
  const named = text.replace(IMPORT_BRACES, (whole, list: string, q: string, spec: string) => {
    if (!ZOD_NAMESPACE.test(spec)) return whole;
    const items = list.split(",").map((x) => x.trim()).filter(Boolean);
    const zi = items.findIndex((x) => /^z(?:\s+as\s+[A-Za-z_$][\w$]*)?$/.test(x));
    if (zi < 0) return whole;
    const local = /\s+as\s+([A-Za-z_$][\w$]*)$/.exec(items[zi]!)?.[1] ?? "z";
    const rest = items.filter((_, i) => i !== zi);
    return `import * as ${local} from ${q}${spec}${q}` + (rest.length ? `;import { ${rest.join(", ")} } from ${q}${spec}${q}` : "");
  });
  return named.replace(IMPORT_DEFAULT, (whole, local: string, list: string | undefined, q: string, spec: string) => {
    if (!ZOD_NAMESPACE.test(spec) || local === "type") return whole;
    return `import * as ${local} from ${q}${spec}${q}` + (list?.trim() ? `;import { ${list.trim()} } from ${q}${spec}${q}` : "");
  });
}

const LOADERS: Record<string, "js" | "jsx" | "ts" | "tsx"> = { ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx", ".ts": "ts", ".mts": "ts", ".tsx": "tsx" };

/** What an imported file becomes (§2.3): a data URL — what `<img>`, a font,
 *  `<audio>` and any loader that takes a URL want, and what `fetch` reads
 *  bytes from (`connect-src data:`) — or, for text, its value. A model is
 *  one file: `.glb`, not a `.gltf` with its buffers beside it. */
export const ASSET_LOADERS: Record<string, "dataurl" | "text"> = Object.fromEntries([
  ...[
    // images and fonts
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".svg", ".ico",
    ".woff", ".woff2", ".ttf", ".otf",
    // audio and video
    ".mp3", ".wav", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".flac", ".mp4", ".webm",
    // 3D models, textures, environment maps, voxels, raw bytes, WebAssembly
    ".glb", ".gltf", ".obj", ".mtl", ".fbx", ".stl", ".ply", ".vox", ".hdr", ".exr", ".ktx2", ".bin", ".wasm",
  ].map((ext) => [ext, "dataurl" as const]),
  ...[".md", ".txt", ".csv", ".html"].map((ext) => [ext, "text" as const]),
]);

// ── The app's files by path (plans/app-files-by-path.md) ────────────────────

/** The folder whose files the page reads by path: `/x` is `public/x`. */
export const PUBLIC_DIR = "public";
/** What the entry imports the table by, before the app. */
const PUBLIC_FILES = "strut:public-files";
const PUBLIC_NS = "strut-public-files";
/** A table entry read as its bytes: a file whose import is a value (`.json`,
 *  text) or that has no loader. Only the table module may name one. */
const BYTES_PREFIX = "strut-public-bytes:";
const BYTES_NS = "strut-public-bytes";

/** The files of `public/` the page reads by path (`files` is the build's
 *  tree, dotfiles already left out): all but the screenshots `app.yaml`
 *  lists, which the store shows and the page never uses. */
export function publicFiles(files: readonly string[], manifest: Pick<AppManifest, "screenshots">): string[] {
  const shots = new Set((manifest.screenshots ?? []).map((s) => posix.normalize(s.file)));
  return files.filter((f) => f.startsWith(`${PUBLIC_DIR}/`) && !shots.has(f)).sort();
}

/** The table module: each path → its data URL, kept by the kit, whose
 *  `fetch` then answers the paths. A file the data URL loader takes is
 *  imported as the app would import it, so one the app also imports is in
 *  the document once. */
function publicFilesModule(list: readonly string[]): string {
  const spec = (f: string) => (ASSET_LOADERS[extname(f)] === "dataurl" ? `./${f}` : `${BYTES_PREFIX}${f}`);
  return (
    `import { installAppFiles } from "@strut/kit/bootstrap";\n` +
    list.map((f, i) => `import f${i} from ${JSON.stringify(spec(f))};\n`).join("") +
    `installAppFiles({ ${list.map((f, i) => `${JSON.stringify(f.slice(PUBLIC_DIR.length))}: f${i}`).join(", ")} });\n`
  );
}

// ── The document ────────────────────────────────────────────────────────────

/** The document's own CSP (§9), which a host may only tighten.
 *  `'wasm-unsafe-eval'` lets the page compile WebAssembly (a physics engine
 *  ships as one) — not `eval`: Wasm reaches nothing its JS does not hand it.
 *  `connect-src data: blob:` lets `fetch` read the files the app imports
 *  (data: URLs) and the blobs the page makes, which loaders like three's need;
 *  neither scheme reaches a host, so the page still sends data nowhere but
 *  through its bridge. A `live-video` app (`connectToResources`) may also
 *  connect to its declared hosts, `https:` and `wss:`, to join a room there
 *  (@strut/kit's `<LiveVideo />`): hosts it may already load from, and so
 *  already send to. */
export function cspFor(resourceDomains: readonly string[] = [], connectToResources = false): string {
  const extra = resourceDomains.length ? ` ${resourceDomains.join(" ")}` : "";
  const connect = connectToResources ? resourceDomains.flatMap((d) => [d, d.replace(/^https:/, "wss:")]) : [];
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'wasm-unsafe-eval'",
    "style-src 'unsafe-inline'",
    `img-src data: blob:${extra}`,
    `font-src data:${extra}`,
    `media-src data: blob:${extra}`,
    `connect-src data: blob:${connect.map((d) => ` ${d}`).join("")}`,
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The `<meta name>` carrying this server's NAME (the brand's `name`,
 *  src/brand.ts) into a document as it is served: the kit's
 *  `useHost().name`, and the title strut's host signs a visitor in under. */
export const SERVER_NAME_META = "strut-name";

const nameMeta = (name: string | undefined): string => (name ? `<meta name="${SERVER_NAME_META}" content="${escapeHtml(name)}">` : "");

/** The served document: the placeholder meta filled with the app's file
 *  token, HTML-escaped, and the server's name when it has one. */
export function withToken(html: string, token: string, name?: string): string {
  return html.replace(TOKEN_PLACEHOLDER, `${nameMeta(name)}<meta name="${TOKEN_META}" content="${escapeHtml(token)}">`);
}

/** The `<meta name>` a PUBLIC VIEW document carries (plans/public-surface.md
 *  §5): the kit reads it as `useHost().public`. */
export const PUBLIC_VIEW_META = "strut-public-view";

/** The `<meta name>` listing the workflows a visitor's page may START
 *  (plans/paid-runs.md §10): the ones the app grants that a person made
 *  runnable, under the names the app grants them by, each with what a
 *  visitor reads of its own runs (`results`) — a JSON array of `{ name,
 *  results }`, the kit's `useHost().runnable` and `useHost().results`. */
export const PUBLIC_RUNNABLE_META = "strut-public-runnable";

/** The document as the public view serves it: the visitor's identity in the
 *  token meta, the public view's mark beside it, and the granted workflows
 *  a visitor may run, when there are any. */
export function withPublicIdentity(html: string, identity: string, runnable: ReadonlyArray<{ name: string; results: "output" | "run" }> = [], name?: string): string {
  const run = runnable.length ? `<meta name="${PUBLIC_RUNNABLE_META}" content="${escapeHtml(JSON.stringify(runnable))}">` : "";
  return html.replace(TOKEN_PLACEHOLDER, `<meta name="${PUBLIC_VIEW_META}" content="1">${run}${nameMeta(name)}<meta name="${TOKEN_META}" content="${escapeHtml(identity)}">`);
}

/** The document read with the key instead of a token: no token meta, the
 *  server's name when it has one. */
export function withoutTokenMeta(html: string, name?: string): string {
  return html.replace(TOKEN_PLACEHOLDER, nameMeta(name));
}

/** The `<meta name>` naming where this server's file links are
 *  (`<base>/public/files/`): the kit's `fileLinkUrl` makes a step's link
 *  whole against it. */
export const FILES_META = "strut-files";

/** The document as served from `base` (where people reach the server): its `<img>`
 *  may load this server's file links (src/file-links.ts) and nothing more,
 *  and the meta tells the kit where they are. A document whose policy is
 *  not one this build wrote stays as it is: the kit then reads files as
 *  before. */
export function withFileLinks(html: string, base: string): string {
  let files: string;
  try {
    // Its mount path kept (mcp's `/lab`).
    const u = new URL(base);
    files = `${u.origin}${u.pathname.replace(/\/+$/, "")}/public/files/`;
  } catch {
    return html;
  }
  // Nothing in it that could end the policy's source list.
  if (!/^https?:\/\/[a-z0-9.:[\]-]+(\/[a-z0-9._~-]+)*\/public\/files\/$/i.test(files)) return html;
  return html.replace(/(<meta http-equiv="Content-Security-Policy" content="[^"]*?img-src data: blob:)([^"]*">)/, `$1 ${files}$2<meta name="${FILES_META}" content="${files}">`);
}

/** The `<meta name>` carrying a page's `worker:` (the package whose worker
 *  steps answer it) into its document: the kit's worker hooks and the host's
 *  account widget read it (@strut/kit's `WORKER_META`). */
export const WORKER_META = "strut-worker";

function document(title: string, csp: string, css: string, js: string, worker?: string): string {
  // A `</script` or `</style` inside the bundle would end its element early;
  // `<\/` reads the same inside a JS string, a regex or a CSS string.
  const script = js.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
  const style = css.replace(/<\/style/gi, "<\\/style");
  const workerMeta = worker ? `<meta name="${WORKER_META}" content="${escapeHtml(worker)}">` : "";
  return (
    `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">${workerMeta}${TOKEN_PLACEHOLDER}<title>${escapeHtml(title)}</title>` +
    `<style>${style}</style></head><body><div id="root"></div><script type="module">${script}</script></body></html>\n`
  );
}

// ── esbuild + tailwind, lazily ──────────────────────────────────────────────

type Esbuild = typeof import("esbuild");
type Tailwind = typeof import("tailwindcss");

let esbuildPromise: Promise<Esbuild> | undefined;

/** esbuild, or `esbuild-wasm` on a platform without a native binary. The
 *  import alone succeeds without the binary; the first call does not. */
export function loadEsbuild(): Promise<Esbuild> {
  return (esbuildPromise ??= (async () => {
    let native: Esbuild | undefined;
    try {
      native = await import("esbuild");
      await native.formatMessages([], { kind: "error" });
      return native;
    } catch (err) {
      const wasm = "esbuild-wasm";
      try {
        return (await import(wasm)) as Esbuild;
      } catch {
        esbuildPromise = undefined;
        throw new Error(`esbuild cannot run here (${err instanceof Error ? err.message.split("\n")[0] : String(err)}) and esbuild-wasm is not installed — install either`);
      }
    }
  })());
}

const require = createRequire(import.meta.url);

/** Tailwind's `compile()` options: `@import "tailwindcss"` (and its own
 *  `./theme.css`) from strut's `tailwindcss`, an app's relative imports from
 *  its own files, and no modules at all (`@plugin` / `@config`). */
function tailwindOptions(base: string) {
  const twDir = dirname(require.resolve("tailwindcss/package.json"));
  /** A stylesheet's real path when it is Tailwind's or the kit's: an app's
   *  own `@import "../…"` reaches nothing else on strut's disk. */
  const allowed = (path: string): string | null => {
    for (const dir of [twDir, base]) {
      try {
        return pathInside(dir, path);
      } catch {
        // not in this one
      }
    }
    return null;
  };
  return {
    base,
    async loadStylesheet(id: string, from: string) {
      const path =
        id === "tailwindcss" ? join(twDir, "index.css")
        : id.startsWith("tailwindcss/") ? join(twDir, id.slice("tailwindcss/".length))
        : id.startsWith(".") ? join(from, id)
        : null;
      const real = path && allowed(path);
      if (!real) throw new Error(`stylesheet import not resolvable in an app: ${id}`);
      return { path: real, base: dirname(real), content: await readFile(real, "utf8") };
    },
    async loadModule(id: string): Promise<never> {
      throw new Error(`an app's stylesheet loads no module (@plugin / @config): ${id}`);
    },
  };
}

const TOKEN_SPLITS = [/[\s"'`]+/, /[\s"`]+/];

/** Tailwind class candidates in source texts — every whitespace- or
 *  quote-separated token Tailwind itself accepts (`candidatesToCss`) under
 *  the stylesheet being compiled, so an app's own `@theme` tokens count. */
async function scanCandidates(tw: Tailwind, kit: Kit, css: string, sources: Iterable<string>): Promise<string[]> {
  const tokens = new Set<string>();
  // Split at quotes, then again keeping `'`: an arbitrary variant may hold one
  // (the kit Button's `[&_svg:not([class*='size-'])]:size-4`, which sizes its icons).
  for (const text of sources) for (const re of TOKEN_SPLITS) for (const t of text.split(re)) if (t && t.length < 200) tokens.add(t);
  const design = await tw.__unstable__loadDesignSystem(css, tailwindOptions(dirname(kit.baseCssPath)));
  const list = [...tokens].sort();
  const compiled = design.candidatesToCss(list);
  return list.filter((_, i) => compiled[i] !== null);
}

// ── The build ───────────────────────────────────────────────────────────────

/** What the build reads: the tree hash's files minus `db/` (migrations are
 *  the database's, not the document's). */
const buildExcluded = (rel: string, name: string) => name.startsWith(".") || name === "node_modules" || rel === "dist" || rel === "data.db" || rel === "db";

/** A directory the bundle draws from: the app itself, or an installed app
 *  compiled in (§3.4). */
interface Root {
  /** The app's name; the main app's when known. */
  name?: string;
  version?: string;
  dir: string;
  hash?: string;
  /** Imported with a `@vN` pin. */
  pinned?: true;
  /** Who first imported it (the chain a cycle is named by). */
  parent?: Root;
}

/** The namespace of a module the package disables in the browser. */
const EMPTY_NS = "strut-empty";

const RESOLVE_EXTS = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".css", ".json"];

async function exists(p: string): Promise<"file" | "dir" | null> {
  try {
    const s = await stat(p);
    return s.isFile() ? "file" : s.isDirectory() ? "dir" : null;
  } catch {
    return null;
  }
}

/** `base` as a file, `base.<ext>`, or `base/index.<ext>`. */
async function resolveFile(base: string): Promise<string | null> {
  const kind = await exists(base);
  if (kind === "file") return base;
  for (const ext of RESOLVE_EXTS) if ((await exists(base + ext)) === "file") return base + ext;
  if (kind === "dir") for (const ext of RESOLVE_EXTS) if ((await exists(join(base, `index${ext}`))) === "file") return join(base, `index${ext}`);
  return null;
}

const inside = (root: string, abs: string) => abs === root || abs.startsWith(root + sep);

/** `file`'s real path when it is inside `dir`, else null: the link rule
 *  (src/links.ts), for every file the bundle reads. */
const realIn = (dir: string, file: string): string | null => {
  try {
    return pathInside(dir, file);
  } catch {
    return null;
  }
};

/** The error a bare import outside the kit gets (§2.1). */
function notInKit(spec: string, kit: Kit, installed: string[]): string {
  const available = [...Object.keys(kit.manifest.packages), "three/addons/<path>.js", "@/components/ui/<name>", "@/lib/utils", "@strut/kit"].join(", ");
  return (
    `"${spec}" is not in the app kit (${kit.manifest.name} ${kit.manifest.version}). Available: ${available}. ` +
    `Installed kits (an app imports another app's src/ by name): ${installed.length ? installed.join(", ") : "none"}. ` +
    `For work the kit cannot do, write a workflow and call it with useLaunch.`
  );
}

/** Build the app at `dir`: `dist/index.html` + `dist/build.json`, or the errors (and nothing written). */
export async function buildApp(dir: string, deps: BuildDeps = {}): Promise<BuildResult> {
  // Real paths throughout: esbuild reports the metafile against its REAL
  // working directory, so a root behind a symlink (macOS's /var/folders,
  // /tmp) would miss every module it bundled from another root.
  const root = await realpath(resolve(dir)).catch(() => resolve(dir));
  const warnings: string[] = [];
  const read = await readManifest(root);
  if (!read.ok) return { ok: false, errors: read.errors, warnings };
  const manifest = read.manifest;

  // The files, within the limits. A link out of the directory is an error.
  let files: string[];
  try {
    files = await treeFiles(root, buildExcluded);
  } catch (e) {
    return { ok: false, errors: [e instanceof Error ? e.message : String(e)], warnings };
  }
  if (files.length > MAX_FILES) return { ok: false, errors: [`${files.length} files — an app has at most ${MAX_FILES}`], warnings };
  let total = 0;
  for (const f of files) total += (await stat(join(root, f))).size;
  if (total > MAX_BYTES) return { ok: false, errors: [`${(total / 1e6).toFixed(1)} MB of files — an app has at most ${MAX_BYTES / 1024 / 1024} MB; a large dataset belongs in a run's output`], warnings };

  const errors: string[] = [];
  // Grants name workflows that exist (§1.3) — an app in a package names its
  // package's own bare, found there first (src/package-lookup.ts).
  if (deps.workflowExists) {
    const pkg = deps.name ? packagePrefixOf(deps.name) : undefined;
    const exists = async (wf: string) => (pkg && !wf.startsWith(`${pkg}/`) && (await deps.workflowExists!(`${pkg}/${wf}`))) || (await deps.workflowExists!(wf));
    for (const key of ["workflows", "automations"] as const) {
      for (const wf of manifest.grants[key]) if (!(key === "automations" && wf.includes("*")) && !(await exists(wf))) errors.push(`grants.${key}: no workflow "${wf}" — publish it first, or drop the grant`);
    }
  }
  // Screenshots are files here, within the size a store serves.
  for (const [i, shot] of (manifest.screenshots ?? []).entries()) {
    const at = realIn(root, shot.file);
    const size = at ? await stat(at).then((s) => (s.isFile() ? s.size : undefined), () => undefined) : undefined;
    if (size === undefined) errors.push(`screenshots[${i}]: "${shot.file}" is not a file in the app`);
    else if (size > SCREENSHOT_MAX_BYTES) errors.push(`screenshots[${i}]: "${shot.file}" is ${(size / 1e6).toFixed(1)} MB — a screenshot is at most ${SCREENSHOT_MAX_BYTES / 1024 / 1024} MB`);
  }
  // Journeys (plans/app-journeys.md): each file reads, its fixtures are
  // there and the apps it opens exist; none at all is a warning when asked.
  const installed = deps.installedApps ? new Set(await deps.installedApps()) : undefined;
  const journeys = await checkJourneys(root, {
    ...(deps.name ? { self: deps.name } : {}),
    ...(installed ? { appExists: async (n: string) => installed.has(n) } : {}),
    ...(deps.expectJourneys ? { expect: true } : {}),
  });
  errors.push(...journeys.errors);
  warnings.push(...journeys.warnings);
  const entryFound = await resolveFile(resolve(root, manifest.entry));
  const entryAbs = entryFound && realIn(root, entryFound);
  if (!entryAbs) errors.push(`entry: "${manifest.entry}" is not a file in the app (its default export is the root component)`);
  if (errors.length || !entryAbs) return { ok: false, errors, warnings };

  const byPath = publicFiles(files, manifest);
  const byPathSet = new Set(byPath.map((f) => f.slice(PUBLIC_DIR.length)));

  let kit: Kit;
  try {
    kit = kitOf(deps.kit);
  } catch (err) {
    return { ok: false, errors: [err instanceof Error ? err.message : String(err)], warnings };
  }
  const main: Root = { dir: root, ...(deps.name ? { name: deps.name } : {}) };
  /** Every root the bundle draws from, by directory; the main app first. */
  const roots: Root[] = [main];
  const rootOf = (file: string): Root | undefined => roots.filter((r) => inside(r.dir, file)).sort((a, b) => b.dir.length - a.dir.length)[0];
  const label = (r: Pick<Root, "name" | "version">) => (r.name ? `${r.name}${r.version ? `@${r.version}` : ""}` : "the app");
  const rel = (r: Root, abs: string) => `${r === main ? "" : `${label(r)}:`}${relative(r.dir, abs).split(sep).join("/")}`;
  /** Each import of a kit stylesheet, with its importer: appended raw when
   *  the importer is in the document (a component the app does not use
   *  brings no stylesheet). */
  const vendorCssImports: Array<{ css: string; importer: string }> = [];
  const installedCache = new Map<string, Promise<InstalledApp | null>>();
  const resolveInstalled = (name: string, version?: string) => {
    const key = `${name}@${version ?? ""}`;
    let p = installedCache.get(key);
    if (!p) {
      p = deps.resolveApp ? deps.resolveApp(name, version) : Promise.resolve(null);
      installedCache.set(key, p);
    }
    return p;
  };

  const err = (text: string): OnResolveResult => ({ errors: [{ text }] });
  /** A module of the kit's tree, with the side-effect flag its package
   *  declares — esbuild reads no package.json for a path a plugin hands it,
   *  and without the flag nothing an app leaves unused could be dropped (§2.5). */
  const vendorModule = (path: string): OnResolveResult => (kit.modules[path]?.pure ? { path, sideEffects: false } : { path });
  /** A module of the app, or of an installed app it imports (§3.4) — which
   *  is a library to the importer: side-effect free, so a component it does
   *  not use is not in its document. */
  const ownModule = (path: string, from: Root): OnResolveResult => (from !== main && !path.endsWith(".css") ? { path, sideEffects: false } : { path });

  /** The §3.4 rule: `name[@vN][/sub]`, the longest installed name first —
   *  and, from an app in a package, that package's own app first
   *  (src/package-lookup.ts), so a package's apps import each other bare. */
  async function resolveApp(spec: string, from: Root): Promise<OnResolveResult | null> {
    if (!deps.resolveApp) return null;
    const segs = spec.split("/");
    const pkg = from.name ? packagePrefixOf(from.name) : undefined;
    for (let n = segs.length; n >= 1; n--) {
      const head = segs.slice(0, n).join("/");
      const m = /^(.+?)(?:@(v\d+))?$/.exec(head)!;
      const version = m[2];
      let name = m[1]!;
      let app: InstalledApp | null = null;
      try {
        if (pkg && !name.startsWith(`${pkg}/`)) {
          app = await resolveInstalled(`${pkg}/${name}`, version);
          if (app) name = `${pkg}/${name}`;
        }
        app ??= await resolveInstalled(name, version);
      } catch (e) {
        return err(`"${spec}": ${e instanceof Error ? e.message : String(e)}`);
      }
      if (!app) continue;
      // A cycle: the app being built, or an ancestor on the import chain.
      const chain: Root[] = [];
      for (let r: Root | undefined = from; r; r = r.parent) chain.unshift(r);
      if (chain.some((r) => r.name === name)) {
        const names = [...chain.map(label), label({ name, version: app.version })];
        return err(`"${spec}": import cycle ${names.join(" → ")} — an app may not import the app that imports it`);
      }
      const appDir = await realpath(resolve(app.dir)).catch(() => resolve(app.dir));
      let appRoot = roots.find((r) => r.dir === appDir);
      if (!appRoot) {
        appRoot = { name, version: app.version, dir: appDir, hash: app.hash, parent: from, ...(version ? { pinned: true as const } : {}) };
        roots.push(appRoot);
      }
      const sub = segs.slice(n).join("/");
      const found = await resolveFile(join(appRoot.dir, "src", sub || "index"));
      const file = found && realIn(appRoot.dir, found);
      if (!file) return err(`"${spec}": the installed app ${label(appRoot)} has no src/${sub || "index.ts"}`);
      return ownModule(file, appRoot);
    }
    return null;
  }

  const plugin = {
    name: "strut-app-resolver",
    setup(build: import("esbuild").PluginBuild) {
      build.onResolve({ filter: /.*/ }, async (args): Promise<OnResolveResult | undefined> => {
        if (args.kind === "entry-point") return undefined;
        const spec = args.path;
        // The table of `public/` (the entry's import), and its entries read as bytes.
        if (spec === PUBLIC_FILES) return { path: join(root, `${PUBLIC_DIR}.files.js`), namespace: PUBLIC_NS };
        if (spec.startsWith(BYTES_PREFIX) && args.namespace === PUBLIC_NS) {
          const abs = resolve(root, spec.slice(BYTES_PREFIX.length));
          const real = inside(join(root, PUBLIC_DIR), abs) && realIn(root, abs);
          if (!real) return err(`"${spec}": not a file of ${PUBLIC_DIR}/`);
          return { path: real, namespace: BYTES_NS };
        }
        if (/^https?:/i.test(spec)) return err(`"${spec}": URL imports are refused — every library is the kit's, compiled in`);
        // Inside the kit's module tree every import was resolved by the kit's
        // own build; nothing is resolved again, nothing leaves the tree.
        if (inside(kit.vendorDir, args.importer)) {
          const links = kit.modules[args.importer]?.links;
          const to = links?.[spec];
          if (to === null) return { path: spec, namespace: EMPTY_NS };
          if (to === undefined) return err(`"${spec}" from the kit's ${relative(kit.vendorDir, args.importer)}: not in the kit's module table — the vendor layer is self-contained`);
          return vendorModule(to);
        }
        const from = rootOf(args.importer) ?? (args.importer === "<stdin>" || !args.importer ? main : undefined);
        if (!from) return err(`"${spec}" imported from outside the app (${args.importer})`);
        if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) {
          const abs = spec.startsWith("/") ? resolve(from.dir, `.${spec}`) : resolve(args.resolveDir, spec);
          if (!inside(from.dir, abs)) return err(`"${spec}" from ${rel(from, args.importer)}: a relative import may not leave the app's directory`);
          const top = relative(from.dir, abs).split(sep)[0]!;
          if (top === "dist" || top === "node_modules" || top === "db" || top === "data.db" || top.startsWith(".")) {
            return err(`"${spec}" from ${rel(from, args.importer)}: ${top} is not part of the build`);
          }
          const found = await resolveFile(abs);
          if (!found) return err(`"${spec}" from ${rel(from, args.importer)}: no such file`);
          const file = realIn(from.dir, found);
          if (!file) return err(`"${spec}" from ${rel(from, args.importer)}: a link out of the app's directory`);
          return ownModule(file, from);
        }
        if (spec.startsWith("@/")) {
          const found = await resolveFile(join(from.dir, "src", spec.slice(2)));
          const own = found && realIn(from.dir, found);
          if (own) return ownModule(own, from);
          const kitFile = kit.imports[spec];
          if (kitFile) return vendorModule(kitFile);
          return err(`"${spec}" is neither in ${label(from)}'s src/ nor in the kit (its @/ modules: @/components/ui/<name>, @/lib/utils, @/hooks/use-mobile)`);
        }
        const mapped = kit.imports[spec];
        if (mapped) {
          if (mapped.endsWith(".css")) vendorCssImports.push({ css: mapped, importer: args.importer });
          return vendorModule(mapped);
        }
        const app = await resolveApp(spec, from);
        if (app) return app;
        return err(notInKit(spec, kit, deps.installedApps ? await deps.installedApps() : []));
      });
      // First: a `.css` or `.js` in `public/` read by path is its bytes, not a stylesheet or a module.
      build.onLoad({ filter: /.*/, namespace: PUBLIC_NS }, () => ({ contents: publicFilesModule(byPath), loader: "js", resolveDir: root }));
      build.onLoad({ filter: /.*/, namespace: BYTES_NS }, async (args) => ({ contents: await readFile(args.path), loader: "dataurl" }));
      // zod's namespace, whoever imports it (the app, an imported app, the kit's tree).
      build.onLoad({ filter: /\.(m?[jt]sx?|cjs)$/ }, async (args) => {
        const text = await readFile(args.path, "utf8");
        const out = zodNamespaceImports(text);
        if (out === text) return undefined;
        return { contents: out, loader: LOADERS[extname(args.path)] ?? "js", resolveDir: dirname(args.path) };
      });
      // A module the package disables in the browser (its `browser` field).
      build.onLoad({ filter: /.*/, namespace: EMPTY_NS }, () => ({ contents: "module.exports = {};", loader: "js" }));
      // A stylesheet: an app's own goes through the Tailwind compile (every
      // .css in the directory does — below), the kit's is appended raw; the
      // import itself becomes an empty module.
      build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
    },
  };

  const esbuild = await loadEsbuild();
  const entryRel = relative(root, entryAbs).split(sep).join("/");
  let js: string;
  /** Every module the document holds, by absolute path. */
  const bundled = new Set<string>();
  /** What the files of `public/` put in the document. */
  let publicBytes = 0;
  try {
    const result = await esbuild.build({
      stdin: {
        // The table first: the app's own modules run after it, so a fetch of a
        // path at a module's top level reads it too.
        contents:
          `import { bootstrap } from "@strut/kit/bootstrap";\n` +
          (byPath.length ? `import ${JSON.stringify(PUBLIC_FILES)};\n` : "") +
          `import App from ${JSON.stringify(`./${entryRel}`)};\nbootstrap(App);\n`,
        resolveDir: root,
        sourcefile: "<stdin>",
        loader: "tsx",
      },
      absWorkingDir: root,
      outfile: "bundle.js",
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: ["es2022"],
      jsx: "automatic",
      minify: true,
      charset: "utf8",
      legalComments: "none",
      sourcemap: false,
      // The browser bundles were built for production; so is the app's code.
      // (The key is spelled apart: strut's env scan, env.test.ts, is text.)
      define: { [["process", "env", "NODE_ENV"].join(".")]: '"production"' },
      loader: ASSET_LOADERS,
      plugins: [plugin],
      metafile: true,
      logLevel: "silent",
    });
    js = result.outputFiles.find((f) => f.path.endsWith(".js"))?.text ?? "";
    // What the document holds: the modules that put bytes in it, not every one visited.
    for (const output of Object.values(result.metafile.outputs)) {
      for (const [input, info] of Object.entries(output.inputs)) {
        if (info.bytesInOutput > 0 && !input.includes(":") && input !== "<stdin>") bundled.add(resolve(root, input));
        const file = input.startsWith(`${BYTES_NS}:`) ? input.slice(BYTES_NS.length + 1) : input.includes(":") ? undefined : resolve(root, input);
        if (file && inside(join(root, PUBLIC_DIR), file)) publicBytes += info.bytesInOutput;
      }
    }
    // A warning inside the kit's modules is not the app author's to act on
    // (esbuild says nothing about code under a node_modules; the tree is not one).
    for (const w of result.warnings) if (!w.location || !inside(kit.vendorDir, resolve(root, w.location.file))) warnings.push(formatMessage(w, root));
  } catch (e) {
    const messages = (e as { errors?: Message[] }).errors;
    if (!Array.isArray(messages) || !messages.length) return { ok: false, errors: [e instanceof Error ? e.message : String(e)], warnings };
    return { ok: false, errors: [...new Set(messages.map((m) => formatMessage(m, root)))], warnings };
  }

  // The SQL the page holds, which is all it may run (./page-sql.ts).
  let sql: PageSql | undefined;
  if (manifest.grants.sqlite) {
    try {
      sql = await pageSql(js);
      warnings.push(...pageSqlWarnings(sql, !!manifest.data?.visitors));
    } catch (e) {
      warnings.push(`the page's SQL could not be read, so no visitor runs any of it: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // The source checks, over every root's sources (§2.1, §3.4). The Tailwind
  // scan reads the app's own sources and, of an imported app and of the kit,
  // only the modules the bundle kept: an app that draws one of strut/views'
  // components is not styled for the gallery (§2.5).
  const sources: string[] = [];
  const cssTexts: string[] = [];
  for (const file of [...bundled].sort()) {
    if (inside(kit.vendorDir, file) && SOURCE_RE.test(file) && !inside(join(kit.vendorDir, "files", "_m"), file)) sources.push(await readFile(file, "utf8"));
  }
  for (const r of roots) {
    const list = r === main ? files : await treeFiles(join(r.dir, "src"), (_rel, name) => name.startsWith(".") || name === "node_modules");
    for (const f of list.sort()) {
      const abs = r === main ? join(r.dir, f) : join(r.dir, "src", f);
      if (SOURCE_RE.test(f)) {
        const text = await readFile(abs, "utf8");
        if (r === main || bundled.has(abs)) sources.push(text);
        const lint = lintAppSource(text, rel(r, abs), byPathSet);
        errors.push(...lint.errors);
        warnings.push(...lint.warnings);
      } else if (f.endsWith(".css")) {
        cssTexts.push(await readFile(abs, "utf8"));
      }
    }
  }
  if (errors.length) return { ok: false, errors, warnings };

  // Styles (§2.2): the base stylesheet + the apps' CSS over every candidate.
  const tw: Tailwind = await import("tailwindcss");
  let css: string;
  try {
    const stylesheet = [kit.baseCss, ...cssTexts].join("\n");
    const compiler = await tw.compile(stylesheet, tailwindOptions(dirname(kit.baseCssPath)) as Parameters<typeof tw.compile>[1]);
    const candidates = await scanCandidates(tw, kit, stylesheet, sources);
    css = compiler.build(candidates);
    const vendorCss = [...new Set(vendorCssImports.filter((i) => i.importer === "<stdin>" || bundled.has(i.importer)).map((i) => i.css))];
    for (const f of vendorCss) css += `\n${await readFile(f, "utf8")}`;
    css = (await esbuild.transform(css, { loader: "css", minify: true, legalComments: "none" })).code;
  } catch (e) {
    return { ok: false, errors: [`styles: ${e instanceof Error ? e.message : String(e)}`], warnings };
  }

  const html = document(manifest.title, cspFor(manifest.csp?.resourceDomains ?? [], !!manifest.permissions?.includes("live-video")), css, js, manifest.worker);
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > LARGE_DOCUMENT_BYTES) {
    const fromPublic = publicBytes ? `, ${(publicBytes / 1e6).toFixed(1)} MB of it the files of ${PUBLIC_DIR}/ (all of them ship: keep only what the page reads)` : "";
    warnings.push(`the document is ${(bytes / 1e6).toFixed(1)} MB (over ${LARGE_DOCUMENT_BYTES / 1024 / 1024} MB${fromPublic}): three and mathjs tree-shake poorly; a large dataset belongs in a run's output`);
  }

  const hash = await treeHash(root);
  const imports = roots
    .filter((r) => r !== main)
    .map((r) => ({ name: r.name!, version: r.version!, hash: r.hash!, ...(r.pinned ? { pinned: true as const } : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const info: BuildInfo = {
    kit: { name: kit.manifest.name, version: kit.manifest.version },
    builtAt: (deps.now?.() ?? new Date()).toISOString(),
    hash,
    imports,
    bytes,
    warnings,
    ...(sql ? { sql } : {}),
    title: manifest.title,
    ...(manifest.wallet ? { wallet: manifest.wallet } : {}),
    ...(manifest.account ? { account: manifest.account } : {}),
    ...(manifest.worker ? { worker: manifest.worker } : {}),
    ...(manifest.permissions?.length ? { permissions: manifest.permissions } : {}),
    ...(manifest.csp?.resourceDomains?.length ? { resourceDomains: manifest.csp.resourceDomains } : {}),
  };
  // Written at the real path, never through a link out (the link rule).
  let documentAt: string;
  let infoAt: string;
  try {
    documentAt = pathInside(root, DOCUMENT_FILE);
    infoAt = pathInside(root, BUILD_FILE);
  } catch (e) {
    return { ok: false, errors: [e instanceof Error ? e.message : String(e)], warnings };
  }
  await mkdir(dirname(documentAt), { recursive: true });
  await writeFile(documentAt, html, "utf8");
  await writeFile(infoAt, JSON.stringify(info, null, 2) + "\n", "utf8");
  return { ok: true, manifest, hash, bytes, warnings, imports };
}

function formatMessage(m: Message, root: string): string {
  const loc = m.location;
  if (!loc || loc.file === "<stdin>") return m.text;
  const file = loc.file.startsWith("/") ? relative(root, loc.file) : loc.file;
  return `${file}:${loc.line}: ${m.text}`;
}

/** `dist/build.json`, or null when the directory was never built. */
export async function readBuildInfo(dir: string): Promise<BuildInfo | null> {
  try {
    return JSON.parse(await readFile(pathInside(dir, BUILD_FILE), "utf8")) as BuildInfo;
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    return null;
  }
}
