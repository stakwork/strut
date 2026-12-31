// Where a deliverable shows (plans/jamie-app.md §4): what `strut/views`
// draws better in the thread than the host's viewer — an image, a table, a
// recording's frames, a Google Sheet, a Requirements card, a document's HTML
// rendition, words the entry carries — in place, read through `run/files`
// (or `sheets/get-values`); every other file — a page, markdown, text, a
// PDF, a video — an app and another workspace's file are handed to the HOST
// as a strut deep link (`?artifact=<served path>`, `?app=<key>`) on the
// first click, which opens it beside the app (the host's panel: a page with
// its styles and scripts, a file whole) or in its own page. Pure; tested by
// src/apps/jamie.test.ts.

import { artifactKind, peerArtifactPath } from "@strut/kit/folds";
import { prKey, prOf } from "./pr";
import type { ArtifactRef, ConversationTurn } from "./types";

/** A run whose files a served path is read through (`run/files`). */
export interface FileRun {
  workflow: string;
  runId: string;
}

/** What a served file draws as in place: `html` only for a document's
 *  rendition (`render`, a docx's), never an agent's page. */
export type InlineKind = "html" | "image" | "table" | "walkthrough";

export type ArtifactPlace =
  /** Read through `run/files` — `run` when the turn knows one, else the
   *  card finds a run of `job` (`job/get`). */
  | { show: "file"; kind: InlineKind; path: string; run?: FileRun; job?: string }
  /** Words the artifact carries itself. */
  | { show: "content"; kind: "markdown" | "text"; text: string }
  /** A Google Sheet, drawn by SheetView. */
  | { show: "sheet"; spreadsheet: string }
  /** A captcha a person answers (src/browser/captcha.ts's manifest). */
  | { show: "captcha"; job: string; path: string; run?: FileRun }
  /** A Requirements card a person answers (`prd.json`, plans/requirements-card.md). */
  | { show: "prd"; job: string; path: string; run?: FileRun }
  /** An Action Required card for human-required steps (`kind: "action_required"`). */
  | { show: "action_required"; job?: string; path?: string; run?: FileRun; content?: unknown }
  /** An app's claims, its journeys (plans/journey-claims.md), or a node's
   *  that a package keeps, a workspace's (`<Type>/<name>`,
   *  plans/workspace-journey-claims.md): drawn by AppClaims. */
  | { show: "claims"; app: string }
  | { show: "claims"; node: string }
  /** A test of a change to a page (knowledge/test): drawn by TestCard,
   *  read live from what was judged. */
  | { show: "test"; test: string; concept: string }
  /** The host opens it: a strut deep link, or a link out. */
  | { show: "link"; href: string; external: boolean; what: string }
  | { show: "missing"; text: string };

const SHEET = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)/;

/** A served path without its query: `/jobs/<job>/files/…` or
 *  `/artifacts/<runId>/…` (a token is never part of what we pass on). */
const pathOf = (url: string) => url.split(/[?#]/, 1)[0]!;

/** `/jobs/<job>/files/<rel>` → job + rel; `/artifacts/<runId>/<rel>` → runId + rel. */
export function servedFile(url: string): { job: string; rel: string } | { runId: string; rel: string } | null {
  const p = pathOf(url);
  let m = /^\/jobs\/([^/]+)\/files\/(.+)$/.exec(p);
  if (m) return { job: decodeURIComponent(m[1]!), rel: m[2]! };
  m = /^\/artifacts\/([^/]+)\/(.+)$/.exec(p);
  if (m) return { runId: decodeURIComponent(m[1]!), rel: m[2]! };
  return null;
}

/** What a file draws as in place, or null for one the host shows: the kind
 *  the entry declares where it says more than the extension (a recording,
 *  a table), else the extension's. A table is drawn from CSV, TSV or JSON
 *  only: a spreadsheet file (`.xlsx`) goes to the host. A page, markdown or
 *  text goes there too: in place it would be a stripped copy (no styles, no
 *  scripts) cut at `run/files`' 2 MB. */
export function inlineKind(path: string, kind?: string): Exclude<InlineKind, "html"> | null {
  if (kind === "captcha" || kind === "prd" || kind === "action_required") return null;
  if (/\.(csv|tsv)$/i.test(path)) return "table";
  if (kind === "table") return /\.json$/i.test(path) ? "table" : null;
  if (kind === "walkthrough") return "walkthrough";
  const k = artifactKind(path);
  return k === "image" || k === "walkthrough" ? k : null;
}

/** An app version's document as strut serves it: `/apps/<name>/<vN>/files/…`. */
const APP_DOCUMENT = /^\/apps\/(.+)\/(v\d+)\/files\//;

/** An app deliverable's host key: `name`, `name@vN`; `@<peer>/name` for
 *  another workspace's. An app named only by its document's link (a reply
 *  that copied the url) is read off the link. */
export function appKey(ref: ArtifactRef): string | null {
  const doc = !ref.app && !ref.peer && ref.url ? APP_DOCUMENT.exec(pathOf(ref.url)) : null;
  const app = ref.app ?? (doc ? { name: decodeURIComponent(doc[1]!), version: doc[2]! } : undefined);
  if (!app?.name) return null;
  const name = ref.peer ? `@${ref.peer}/${app.name}` : app.name;
  return app.version && !ref.peer ? `${name}@${app.version}` : name;
}

/** A deliverable that opens something: a link, words, an app, a node's
 *  claims, a test, or another workspace's file. One with none of them — a copy that
 *  kept only a title, a file that is not there — is no card among a reply's
 *  own. */
export function openable(ref: ArtifactRef): boolean {
  return !!ref.url || ref.content !== undefined || !!ref.app || !!ref.node || !!(ref.test && ref.concept) || !!(ref.peer && ref.path);
}

/** A JOB's deliverable has a card even when strut could not resolve it: it
 *  says why (a file that is not there, an app not published) rather than
 *  vanishing from what the job made. */
export function carded(ref: ArtifactRef): boolean {
  return openable(ref) || !!ref.error;
}

/** Declared kinds whose words are plain text, never markdown. */
const TEXT_KINDS = new Set(["text", "code", "diff", "log", "json", "yaml", "csv", "tsv"]);

/** What a card says it is, in a word: the agent's own `label` ("Plan",
 *  "Screenshot") when it gave one, else its kind's. Empty for a page of
 *  words, whose title says it all. */
export function cardWord(ref: Pick<ArtifactRef, "kind" | "label">, path = ""): string {
  if (ref.label) return ref.label;
  const kind = ref.kind === "url" || !ref.kind ? (artifactKind(path) ?? "") : ref.kind;
  return KIND_WORDS[kind] ?? (kind === "directory" ? "folder" : "file");
}

const KIND_WORDS: Record<string, string> = {
  markdown: "", text: "", html: "page", image: "image", video: "video", audio: "audio", pdf: "PDF",
  walkthrough: "recording", table: "table", sheet: "sheet", docx: "document", redline: "redline", claims: "tests", test: "test",
  code: "code", diff: "diff", log: "log", json: "JSON", app: "app", captcha: "captcha", pull_request: "pull request", prd: "requirements", action_required: "action required",
};

/** Two app entries targeting the same app with the same deep-link input. */
function sameApp(a: NonNullable<ArtifactRef["app"]>, b: NonNullable<ArtifactRef["app"]>): boolean {
  if (a.name !== b.name) return false;
  const ai = a.input ?? {};
  const bi = b.input ?? {};
  const ak = Object.keys(ai);
  const bk = Object.keys(bi);
  return ak.length === bk.length && ak.every((k) => ai[k] === bi[k]);
}

/** Two entries for the same thing: one id, one link, or one app (with the same input). */
function same(a: ArtifactRef, b: ArtifactRef): boolean {
  if (a.id === b.id) return true;
  if (a.app && b.app) return sameApp(a.app, b.app);
  return !!a.url && !!b.url && pathOf(a.url) === pathOf(b.url);
}

/** What the thread shows ONE card of, in the newest turn naming it: a pull
 *  request (by repository and number), a Requirements card (by its file: the
 *  job's, whose newer versions keep its path). Null for the rest, which show
 *  where each turn lists them. */
export function threadCardKey(ref: ArtifactRef): string | null {
  const pr = prOf(ref);
  if (pr) return prKey(pr);
  if (ref.kind === "prd" && ref.url && servedFile(ref.url)) return `prd:${pathOf(ref.url)}`;
  if (ref.kind === "action_required" && ref.url && servedFile(ref.url)) return `action_required:${pathOf(ref.url)}`;
  return null;
}

/** Each thread card's turn (its newest mention) and how many turns named
 *  it — a Requirements card's version, the how-manieth its job delivered. */
export function threadCards(turns: ReadonlyArray<Pick<ConversationTurn, "runId" | "artifacts" | "delivered">>): Map<string, { runId: string; count: number }> {
  const cards = new Map<string, { runId: string; count: number }>();
  for (const t of turns) {
    const { delivered, own } = turnDeliverables(t);
    const keys = new Set([...delivered, ...own].map(({ artifact }) => threadCardKey(artifact)).filter((k): k is string => !!k));
    for (const k of keys) cards.set(k, { runId: t.runId, count: (cards.get(k)?.count ?? 0) + 1 });
  }
  return cards;
}

/** A card, and the job it came from when known (a pull request's Fix asks it). */
export interface Shown {
  artifact: ArtifactRef;
  job?: string;
}

/**
 * What a turn shows: under a wake's reply, what the job run(s) it woke on
 * delivered (`delivered`, a failed one saying why); then the reply's own
 * deliverables, less any of those again — the reply's copy of a deliverable
 * shows once, as the job made it — and only those that open something.
 */
export function turnDeliverables(turn: Pick<ConversationTurn, "artifacts" | "delivered">): { delivered: Shown[]; own: Shown[] } {
  const delivered = (turn.delivered ?? []).flatMap((d) => d.artifacts.filter(carded).map((artifact) => ({ artifact, job: d.job })));
  const own = (turn.artifacts ?? []).filter((a) => openable(a) && !delivered.some((d) => same(a, d.artifact))).map((artifact) => ({ artifact }));
  return { delivered, own };
}

/** One served image in a gallery passed to the host's side viewer (`?gallery=`). */
export interface GalleryLinkItem {
  path: string;
  title?: string;
}

/** A served path without its query, when `url` is a file strut serves. */
export function servedPathOf(url: string | undefined): string | null {
  if (!url) return null;
  return servedFile(url) ? pathOf(url) : null;
}

/** One candidate image in a screenshot group (a turn's strip or the artifacts panel). */
export interface GalleryEntry {
  key: string;
  path?: string;
  title: string;
}

export interface GalleryPosition {
  index: number;
  count: number;
  prevKey?: string;
  nextKey?: string;
  links: GalleryLinkItem[];
}

/** Navigation state for `activeKey` inside an ordered list of images; null
 *  when there is only one image or `activeKey` is not among them. */
export function galleryPosition(entries: readonly GalleryEntry[], activeKey: string): GalleryPosition | null {
  if (entries.length <= 1) return null;
  const index = entries.findIndex((e) => e.key === activeKey);
  if (index < 0) return null;
  const prev = index > 0 ? entries[index - 1] : undefined;
  const next = index < entries.length - 1 ? entries[index + 1] : undefined;
  const links: GalleryLinkItem[] = [];
  for (const e of entries) {
    if (e.path) links.push(e.title.trim() ? { path: e.path, title: e.title.trim() } : { path: e.path });
  }
  return {
    index,
    count: entries.length,
    ...(prev ? { prevKey: prev.key } : {}),
    ...(next ? { nextKey: next.key } : {}),
    links,
  };
}

/** A deep link the host follows (`ui/open-link`), relative to strut's UI. */
export const artifactLink = (servedPath: string, title?: string, gallery?: readonly GalleryLinkItem[], conversation?: string) => {
  const q = new URLSearchParams({ artifact: servedPath });
  if (title?.trim()) q.set("title", title.trim());
  if (gallery && gallery.length > 1) {
    q.set("gallery", JSON.stringify(gallery.map((g) => (g.title?.trim() ? { p: g.path, t: g.title.trim() } : { p: g.path }))));
  }
  if (conversation?.trim()) q.set("conversation", conversation.trim());
  return `?${q}`;
};
/** A deep link the host follows (`ui/open-link`) to download a served file directly. */
export const artifactDownloadLink = (servedPath: string) =>
  `?${new URLSearchParams({ artifact: servedPath, open: "download" })}`;

/** The served file path to download for `ref`, or null for non-file artifacts
 *  (apps, links out, claims, tests, PRs, inline-only words, folders, recordings). */
export function downloadableFile(ref: ArtifactRef): string | null {
  if (ref.kind === "app" || ref.app || ref.kind === "claims" || ref.kind === "test" || ref.kind === "captcha" || ref.kind === "prd" || ref.kind === "action_required" || ref.kind === "directory" || ref.kind === "walkthrough" || prOf(ref)) return null;
  if (ref.peer) {
    const through = peerArtifactPath(ref);
    return through && !through.endsWith("/") && artifactKind(through) !== "walkthrough" ? through : null;
  }
  if (!ref.url) return null;
  const served = servedFile(ref.url);
  if (!served || served.rel.endsWith("/") || artifactKind(served.rel) === "walkthrough") return null;
  return pathOf(ref.url);
}

function soloArtifactUrl(uiBase: string | undefined, servedPath: string, title?: string): string | null {
  if (!uiBase) return null;
  try {
    const url = new URL(uiBase);
    const page = new URL(url.pathname, url.origin);
    page.searchParams.set("artifact", servedPath);
    if (title?.trim()) page.searchParams.set("title", title.trim());
    page.searchParams.set("solo", "1");
    return page.href;
  } catch {
    return null;
  }
}

/** Standalone URL that opens just `ref` itself (without the sidebar or chat):
 *  a served file (`?artifact=<path>&solo=1`), an app (`?app=<key>&solo=1`), or
 *  an external http(s) URL; null when `ref` has no standalone URL or `uiBase`
 *  is absent for strut-served items. */
export function artifactShareUrl(ref: ArtifactRef, uiBase?: string): string | null {
  if (ref.kind === "claims" || ref.kind === "test" || ref.kind === "captcha" || ref.kind === "prd" || ref.kind === "action_required" || prOf(ref)) return null;
  if (ref.kind === "app" || ref.app) {
    const key = appKey(ref);
    if (!key || !uiBase) return null;
    try {
      const url = new URL(uiBase);
      const page = new URL(url.pathname, url.origin);
      page.searchParams.set("app", key);
      const inner = new URLSearchParams(ref.app?.input).toString();
      if (inner) page.searchParams.set("input", inner);
      page.searchParams.set("solo", "1");
      return page.href;
    } catch {
      return null;
    }
  }
  if (ref.peer) {
    const through = peerArtifactPath(ref);
    if (through) return soloArtifactUrl(uiBase, through, ref.title);
    return ref.url && /^https?:\/\//i.test(ref.url) ? ref.url : null;
  }
  if (!ref.url) return null;
  if (/^https?:\/\//i.test(ref.url)) return ref.url;
  if (!servedFile(ref.url)) return null;
  return soloArtifactUrl(uiBase, pathOf(ref.url), ref.title);
}
/** The same link @strut/kit's `appLink` builds (kit/src/links.ts): `input`
 *  as a query string the host hands the app as its tool-input. */
export function appLink(key: string, input?: Record<string, string>): string {
  const q = new URLSearchParams({ app: key });
  const inner = new URLSearchParams(input).toString();
  if (inner) q.set("input", inner);
  return `?${q}`;
}

/**
 * Where `ref` shows. `runs` are the runs the turn knows, by job and by run
 * id (its own, the jobs it started, the job run a wake woke on), so a file's
 * bytes are read through the right run.
 */
export function placeArtifact(
  ref: ArtifactRef,
  runs: { byJob: ReadonlyMap<string, FileRun>; byRun: ReadonlyMap<string, FileRun> },
  conversation?: string,
): ArtifactPlace {
  if (ref.kind === "claims" && ref.app?.name) return { show: "claims", app: ref.app.name };
  if (ref.kind === "claims" && ref.node) return { show: "claims", node: ref.node };
  if (ref.kind === "test" && ref.test && ref.concept) return { show: "test", test: ref.test, concept: ref.concept };
  if (ref.kind === "app" || ref.app) {
    const key = appKey(ref);
    return key ? { show: "link", href: appLink(key, ref.app?.input), external: false, what: ref.label || "app" } : { show: "missing", text: ref.error ?? "This app is not published here." };
  }
  // Another workspace's: its path is THAT strut's, opened through this one's read-through.
  if (ref.peer) {
    const through = peerArtifactPath(ref);
    if (through) return { show: "link", href: artifactLink(through, ref.title), external: false, what: `@${ref.peer}` };
    if (ref.url && /^https?:\/\//i.test(ref.url)) return { show: "link", href: ref.url, external: true, what: `@${ref.peer}` };
    return { show: "missing", text: `In @${ref.peer}: ${ref.error ?? "nothing to open here"}` };
  }
  if (ref.error && !ref.url && ref.content === undefined) return { show: "missing", text: ref.error };
  if (ref.content !== undefined && ref.url === undefined) {
    if (ref.kind === "action_required") return { show: "action_required", content: ref.content };
    const text = typeof ref.content === "string" ? ref.content : JSON.stringify(ref.content, null, 2);
    // Words are markdown unless their kind is plain text: a diff's `-`/`+`
    // lines are not a list.
    return { show: "content", kind: typeof ref.content === "string" && !TEXT_KINDS.has(ref.kind) ? "markdown" : "text", text };
  }
  const url = ref.url ?? "";
  const sheet = SHEET.exec(url);
  if (sheet) return { show: "sheet", spreadsheet: sheet[1]! };
  if (/^https?:\/\//i.test(url)) return { show: "link", href: url, external: true, what: hostOf(url) };
  const served = servedFile(url);
  if (!served) return { show: "missing", text: ref.error ?? "Nothing to open." };
  const run = "job" in served ? runs.byJob.get(served.job) : runs.byRun.get(served.runId);
  const job = "job" in served ? served.job : undefined;
  if (ref.kind === "captcha" && job) return { show: "captcha", job, path: served.rel, ...(run ? { run } : {}) };
  if (ref.kind === "prd" && job) return { show: "prd", job, path: served.rel, ...(run ? { run } : {}) };
  if (ref.kind === "action_required" && (job || run)) return { show: "action_required", ...(job ? { job } : {}), path: served.rel, ...(run ? { run } : {}) };
  // A document's rendition (`render`: the HTML strut made of a docx or a
  // redline) is what draws inline; the file itself still opens beside.
  const rendition = ref.render ? servedFile(ref.render) : null;
  if (rendition && /\.html?$/i.test(rendition.rel) && (run || job)) {
    return { show: "file", kind: "html", path: rendition.rel, ...(run ? { run } : {}), ...(job ? { job } : {}) };
  }
  // A recording listed by its directory plays from the manifest inside.
  const rel = ref.kind === "walkthrough" && !served.rel.endsWith("walkthrough.json") ? `${served.rel.replace(/\/+$/, "")}/walkthrough.json` : served.rel;
  const kind = inlineKind(rel, ref.kind);
  // A served file the page cannot read without a run (an `/artifacts/` path
  // of a run the turn does not know) or does not draw in place (a page,
  // markdown, text, a PDF, a video): the host shows it, on the first click.
  if (!kind || (!run && !job)) return { show: "link", href: artifactLink(pathOf(url), ref.title, undefined, conversation), external: false, what: cardWord(ref, served.rel) };
  return { show: "file", kind, path: rel, ...(run ? { run } : {}), ...(job ? { job } : {}) };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "link";
  }
}


// ── How a set of deliverables lays out (Hive's ChatArtifacts) ─────────────
// Pictures in a strip of thumbnails — an image, a recording, a video — so a
// glance shows what the job saw; things to act on or open (a page, a pull
// request, an app, a link) as rows; reference material (a log, JSON, code,
// a diff) folded into one line, "3 more · Log, JSON", each name opening it.

export type Placement = "thumb" | "row" | "folded";

const FOLDED_KINDS = new Set(["log", "json", "code", "diff", "yaml"]);

/** Where one deliverable sits, by where it shows (`placeArtifact`). */
export function placementOf(ref: Pick<ArtifactRef, "kind" | "url">, place: ArtifactPlace): Placement {
  if (place.show === "file" && (place.kind === "image" || place.kind === "walkthrough")) return "thumb";
  if (place.show === "link" && !place.external && (ref.kind === "video" || artifactKind(pathOf(ref.url ?? "")) === "video")) return "thumb";
  // Reference material: its words carried in place, or its file opening beside the chat.
  if (FOLDED_KINDS.has(ref.kind) && ((place.show === "content" && place.kind === "text") || (place.show === "link" && !place.external))) return "folded";
  return "row";
}

/** A claim's evidence (`latest.locator`), as the claim draws it: a
 *  screenshot or a recording in place, any other file or page a link. */
export type Evidence = { show: "image" | "walkthrough"; path: string; href: string } | { show: "link"; href: string; external: boolean } | null;

export function evidenceOf(locator: { url?: string; file?: string } | undefined): Evidence {
  const url = locator?.url;
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return { show: "link", href: url, external: true };
  const served = servedFile(url);
  if (!served) return null;
  const k = artifactKind(served.rel);
  if (k === "image" || k === "walkthrough") return { show: k, path: served.rel, href: artifactLink(pathOf(url)) };
  return { show: "link", href: artifactLink(pathOf(url)), external: false };
}
