/**
 * Deliverables (plans/jobs.md §3): a workflow's output may carry
 * `artifacts: [{ id, kind?, title, path?, url?, content? }]` — what a run
 * hands the human to LOOK at, as opposed to read in prose. Strut resolves
 * the list once, where a host receives it (the `run.end` callback and
 * `GET …/runs/:runId/artifacts`): a `path` becomes a URL on this server —
 * in the job's directory for a run launched with a job, else in the run's
 * own artifact directory — a `url` and a `content` pass through (both, when
 * both are given — the fields are not exclusive), and a missing `kind` is
 * read off the file's extension (or a manifest's name). `output` itself is
 * never rewritten.
 *
 * An entry tagged with a `peer` (plans/builder-job.md §3) is ANOTHER
 * strut's — `strut/run-workflow` tags the deliverables of the run it
 * waited on there — and is left as it came: its `path` is relative to
 * that peer's `job` directory and its `url` is the peer's, so nothing here
 * resolves, checks or rewrites either (the handle rule, plans/federation.md
 * §2.2). The reader resolves it against the peer, by id.
 *
 * `kind` is the HOST's renderer vocabulary (hive's canvas chat:
 * `markdown | html | image | video | audio | pdf | url | diff |
 * pull_request | code | log | json`), passed through unchecked; the
 * inference below only picks a name from that list, or one of the WORK
 * PRODUCT kinds (plans/work-products.md) — what a person's work is made of:
 *
 *   `sheet`    a spreadsheet: `url` the live one (a Google Sheet), `render`
 *              a table file a page draws (CSV or table JSON); or `path`, the
 *              table file alone
 *   `table`    `path` a CSV / TSV / .xlsx / table JSON file, or `content`
 *              `{ columns: string[], rows: unknown[][] }` (or an array of
 *              row objects)
 *   `timeline` `path` a JSON file or `content`: `{ entries: [{ date, title,
 *              detail?, sources? }] }` (or the bare array); `date` ISO when
 *              it can be, `sources` the entry's ref_ids
 *   `docx`     `path` the .docx, `render` its HTML
 *   `redline`  `path` the tracked-changes .docx, `render` its HTML with the
 *              changes as `<ins>` / `<del>`
 *   `prd`      `path` a Requirements card, `prd.json` (plans/requirements-
 *              card.md; the kit's `parsePrd`): always declared, never read
 *              off a name
 *   `action_required`
 *              `path` (e.g. `action-required.json`) or inline `content`
 *              (the kit's `parseActionRequired`): human-required steps
 *              rendered as a compact Action Required card in Jamie chat
 *
 * A host that does not know a kind shows the link (`url`, or the file a
 * `path` resolved to): so a product of these kinds carries a `path` or a
 * `url` beside any `content`. Hive does exactly that (`readerKind`: an
 * unknown kind is a `url` card), and drops an entry that has only
 * `content` of a kind it does not know.
 *
 * PROVENANCE: `from` is the graph `ref_id`s the product was made from — the
 * Concepts whose rules it follows, the excerpts it quotes — and the
 * projector writes one `StrutArtifact -[:DERIVED_FROM]->` edge per ref the
 * graph holds. Finer than the product, `content.sources` (or the file's
 * own `sources`) maps an item to its refs: a sheet's or table's cell by its
 * address (`C4`, `'Deal Terms'!C4`) or a row by its key (its first
 * column's text, `"Non-solicit"`) — what SheetView marks — a timeline's entry
 * by its index (or the entry's own `sources`), a redline's change by its
 * index among the render's `<ins>` / `<del>` in document order.
 *
 * One kind is strut's own: `app`, `app: "<name>"` (+ `version?`) — an app
 * PUBLISHED in this workspace, what the builder hands over
 * (plans/builder-job.md; 2026-10-22) — resolved to that version's
 * document, `/apps/<name>/<vN>/files/dist/index.html` (the active version
 * unless one is named), with `app: { name, version, hash, builtAt }`
 * beside it. A host that knows apps renders the document through its
 * bridge (and reloads when the build's hash moves); one that does not shows
 * the link. A directory (`path`) is no app: a job's app is retired
 * (plans/chained-orchestrators.md §6).
 *
 * And one more: `claims`, `app: "<name>"` — that app's CLAIMS, its
 * journeys (plans/journey-claims.md), what Jamie hands over after running
 * the tests. Resolved as an app is (its live document is the `url` a host
 * that does not know the kind opens), with the kind kept: strut's own app
 * draws each journey's claim, its status and its walkthrough. Or `node:
 * "<Type>/<name>"` — the claims of a node a package keeps, a workspace's
 * journeys (plans/workspace-journey-claims.md): kept as named, no link.
 *
 * And `test`: `test: "<id>", concept: "<page>"` — a test of a change to a
 * page (knowledge/test), what a `Testing a Page Change` job hands over.
 * Kept as named, no link: strut's own app reads its result live
 * (knowledge/test-result), so the numbers a person reads are the ones on
 * file, never a model's retelling of them.
 */
import { DOCUMENT_FILE } from "./apps/build.js";
import { nodeOfSubject } from "./graph/claims.js";

export interface ArtifactEntry {
  /** Stable across turns: the same id later is a newer version of the same
   *  thing. Optional as declared: `artifactIdOf` gives one left out. */
  id: string;
  kind?: string;
  title: string;
  /** What it is to the reader — "Plan", "Screenshot", "Pod". */
  label?: string;
  summary?: string;
  /** Relative to the job directory (a plain run: its artifact directory). */
  path?: string;
  /** Absolute (a pod, a pull request), or strut-relative starting with `/`. */
  url?: string;
  /** Inline: a diff, a JSON value, short markdown. */
  content?: unknown;
  /** A rendition a page can draw in place of the file itself — a .docx's
   *  HTML, a sheet's table file: a path like `path`, or a url. */
  render?: string;
  /** The graph `ref_id`s it was made from: Concepts, document excerpts. */
  from?: string[];
  /** A published app, by name (`kind: "app"`): its active version, or `version`. */
  app?: string;
  version?: string;
  /** With `app`: deep-link inputs the app opens with (sent to `useToolInput`). */
  input?: Record<string, string | number | boolean>;
  /** A node a package keeps, `<Type>/<name>`: its claims (`kind: "claims"`). */
  node?: string;
  /** A test of a change to a page (`kind: "test"`): its id, and the page. */
  test?: string;
  concept?: string;
  /** Another strut's deliverable: the peer's id, as this strut names it. */
  peer?: string;
  /** With `peer`, two hops away: the strut that holds it, as `peer` names
   *  it — its files are `peer`'s read-through, `/peers/<via>/…` there. */
  via?: string;
  /** With `peer`: the job its files are under on that peer (on `via`, when set). */
  job?: string;
}

/** One resolved entry, as a host receives it. */
export interface ArtifactRef {
  id: string;
  kind: string;
  title: string;
  label?: string;
  summary?: string;
  url?: string;
  content?: unknown;
  /** The rendition's link (`render` resolved like `path`); absent when the
   *  file is not there. */
  render?: string;
  /** The graph `ref_id`s it was made from, as declared. */
  from?: string[];
  /** Why there is no `url`/`content`: the file is not there, the url is
   *  not one, the content is over the cap. The host shows "unavailable". */
  error?: string;
  /** Another strut's deliverable, left as it came: `path` (relative to
   *  `job`'s directory there) and `url` are THAT peer's, for the reader to
   *  resolve against it by id — never a link on this strut. */
  peer?: string;
  /** With `peer`, two hops away: the strut that holds it, as `peer` names
   *  it (plans/chained-orchestrators.md §5) — open `path` through `peer`'s
   *  read-through, `/peers/<via>/jobs/<job>/files/<path>`. */
  via?: string;
  job?: string;
  /** With `peer` only. */
  path?: string;
  /** An APP (`kind: "app"`): what a host's bridge needs to render it (`url`
   *  is its document) and the build the document came from (`dist/build.json`
   *  — a new `hash` is a new document to reload): the published app by name
   *  and version. On a peer's entry the name and version as given, nothing
   *  resolved. */
  app?: WorkspaceAppRef;
  /** The claims of a node a package keeps (`kind: "claims"`), as named:
   *  `<Type>/<name>`. */
  node?: string;
  /** A test of a change to a page (`kind: "test"`), as named: its id, and the page. */
  test?: string;
  concept?: string;
}

/** A published app at a version (`version` is unresolved, so absent when
 *  not given, only on a peer's entry). */
export interface WorkspaceAppRef {
  name: string;
  version?: string;
  hash?: string;
  builtAt?: string;
  /** Deep-link inputs the app opens with (`?app=<key>&input=…`). */
  input?: Record<string, string>;
}

/** The kind of a deliverable that is an app. */
export const APP_KIND = "app";

/** The kind of a deliverable that is an app's claims (its journeys). */
export const CLAIMS_KIND = "claims";

/** The kind of a deliverable that is a test of a change to a page. */
export const TEST_KIND = "test";

/** The link strut serves an app version's document at. */
export function appDocumentUrl(name: string, version: string): string {
  return `/apps/${encodeURIComponent(name)}/${version}/files/${DOCUMENT_FILE}`;
}

/** Inline content larger than this is refused (the ref carries `error`). */
export const ARTIFACT_CONTENT_MAX_CHARS = 50_000;

/** At most this many `from` refs are kept per artifact. */
export const ARTIFACT_FROM_MAX = 200;

const KIND_BY_EXT: Record<string, string> = {
  md: "markdown", markdown: "markdown",
  html: "html", htm: "html",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", svg: "image",
  mp4: "video", webm: "video", mov: "video",
  mp3: "audio", wav: "audio", m4a: "audio", ogg: "audio",
  pdf: "pdf",
  json: "json",
  diff: "diff", patch: "diff",
  log: "log", txt: "log",
  js: "code", ts: "code", tsx: "code", jsx: "code", py: "code", sh: "code", rb: "code", go: "code", rs: "code",
  yaml: "code", yml: "code", toml: "code", xml: "code", css: "code", sql: "code",
  csv: "table", tsv: "table", xlsx: "table",
  docx: "docx",
};

/** The link strut serves a job's file at — what a deliverable's `path`
 *  resolves to and what a step's `notify` names, so a host can tell they
 *  are the same file (plans/live-artifacts.md §5). */
export function jobFileUrl(job: string, rel: string): string {
  return `/jobs/${encodeURIComponent(job)}/files/${rel.replace(/^\/+/, "")}`;
}

/** A recording's manifest (`browser/walkthrough`, plans/live-artifacts.md
 *  §4): named, not extended — a `.json` that IS a walkthrough. The kind a
 *  step's result already says; this is the fallback where none was given. */
export const WALKTHROUGH_MANIFEST = "walkthrough.json";

/** A captcha round's manifest (`browser/captcha-ask`, src/browser/captcha.ts):
 *  `captcha-<round>.json`, which the host's captcha card reads. The same
 *  fallback: a model that lists the round's artifact without its kind
 *  (2026-10-17, swarm38) still hands the host a captcha, not JSON. */
export const CAPTCHA_MANIFEST = /^captcha-\d+\.json$/;

/** The renderer kind for a file path or URL, by extension; `url` when the
 *  extension says nothing (a link is always showable). */
export function artifactKind(pathOrUrl: string): string {
  const file = pathOrUrl.split("?")[0]!.split("#")[0]!.split("/").pop() ?? "";
  if (file === WALKTHROUGH_MANIFEST) return "walkthrough";
  if (CAPTCHA_MANIFEST.test(file)) return "captcha";
  const dot = file.lastIndexOf(".");
  if (dot <= 0) return "url";
  return KIND_BY_EXT[file.slice(dot + 1).toLowerCase()] ?? "url";
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

export interface ResolveArtifactsAt {
  runId: string;
  /** The job the run was launched with, if any. */
  job?: string;
  /** Whether the file behind a strut-relative url exists. Absolute urls are
   *  never checked. */
  exists: (url: string) => Promise<boolean>;
  /** A published app's version — the active one, or the one named — with
   *  its build; null for no such app or version. Absent where there are no
   *  apps: an `app` entry is then an error. */
  appVersion?: (name: string, version?: string) => Promise<{ version: string; hash?: string; builtAt?: string } | null>;
  /** The addresses the run's job holds now (its holds' `url`s), read only
   *  when an entry is a link: a link on one of their origins is left out,
   *  since the job's card already shows what the job holds (a pod's app),
   *  and the link an agent copies there is often a short-lived sign-in. */
  held?: () => Promise<readonly string[]>;
}

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/** The `artifacts` list of a run's output, if it carries one — the raw
 *  entries, unresolved. */
export function artifactEntriesOf(output: unknown): unknown[] | undefined {
  if (!isRecord(output) || !Array.isArray(output["artifacts"])) return undefined;
  return output["artifacts"];
}

/** A `from` as declared → the refs kept: strings, trimmed, deduped, capped. */
function refsOf(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = [...new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean))].slice(0, ARTIFACT_FROM_MAX);
  return out.length ? out : undefined;
}

/** Deep-link inputs on an `app` entry: flat string/number/boolean values as strings. */
function appInputOf(v: unknown): Record<string, string> | undefined {
  if (!isRecord(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (!k) continue;
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") out[k] = String(val);
  }
  return Object.keys(out).length ? out : undefined;
}

/** Where an `app` entry opens: the app, with its `input` as a query string,
 *  keys sorted (`canvas?at=ref-1`), so two links into one app are two
 *  entries. */
function appPlaceOf(raw: Record<string, unknown>): string | undefined {
  const app = text(raw["app"]);
  const input = app ? appInputOf(raw["input"]) : undefined;
  return input ? `${app}?${new URLSearchParams(Object.entries(input).sort(([a], [b]) => (a < b ? -1 : 1)))}` : app;
}

/** An entry's id: its own, else where it is (its `path`, `url` or `app`
 *  with its `input`), else its title. A model often leaves the id out, and a
 *  file's path is already the same thing next turn.
 *  kit/src/folds/work-products.ts keeps its own copy of this rule. */
export function artifactIdOf(raw: Record<string, unknown>): string | undefined {
  return text(raw["id"]) ?? text(raw["path"]) ?? text(raw["url"]) ?? appPlaceOf(raw) ?? text(raw["title"]);
}

/** At most this many entries ride on a tool call's `step.end`. */
const LIFTED_MAX = 50;

/**
 * The artifacts a STEP declared in its output, for its `step.end` event —
 * what an agent's tool call cannot otherwise carry, since the log keeps
 * only a preview of a tool's result (plans/work-products.md §3). The raw
 * entries with a `title`, each with its id (`artifactIdOf`), a `content`
 * over the inline cap left out; undefined when there are none. Never resolved: the page reads files
 * through `run/files`, and the run's own output is the record.
 */
export function liftedArtifacts(output: unknown): Record<string, unknown>[] | undefined {
  const entries = artifactEntriesOf(output);
  if (!entries) return undefined;
  const out: Record<string, unknown>[] = [];
  for (const raw of entries) {
    if (!isRecord(raw) || !text(raw["title"])) continue;
    const entry = text(raw["id"]) ? raw : { ...raw, id: artifactIdOf(raw) };
    const c = entry["content"];
    const size = c === undefined ? 0 : typeof c === "string" ? c.length : (JSON.stringify(c) ?? "").length;
    if (size > ARTIFACT_CONTENT_MAX_CHARS) {
      const { content: _dropped, ...rest } = entry;
      out.push(rest);
    } else out.push(entry);
    if (out.length >= LIFTED_MAX) break;
  }
  return out.length ? out : undefined;
}

/**
 * Resolve a run's declared artifacts. Entries with no `title` are dropped
 * (nothing to name them by); every other entry comes back, its id given
 * when it has none (`artifactIdOf`), with a `url` and/or `content`, or an
 * `error`. Undefined when the output declares none.
 */
export async function resolveArtifactRefs(output: unknown, at: ResolveArtifactsAt): Promise<ArtifactRef[] | undefined> {
  const entries = artifactEntriesOf(output);
  if (!entries) return undefined;
  let heldOrigins: Promise<Set<string>> | undefined;
  const held = () =>
    (heldOrigins ??= (at.held?.() ?? Promise.resolve([])).then(
      (urls) => new Set(urls.map(originOf).filter((o): o is string => !!o)),
      () => new Set<string>(),
    ));
  const out: ArtifactRef[] = [];
  for (const raw of entries) {
    if (!isRecord(raw)) continue;
    const title = text(raw["title"]);
    if (!title) {
      console.warn(`[run ${at.runId}] artifacts: an entry without a title was dropped`);
      continue;
    }
    const id = artifactIdOf(raw)!;
    const ref: ArtifactRef = {
      id,
      kind: text(raw["kind"]) ?? "url",
      title,
      ...(text(raw["label"]) ? { label: raw["label"] as string } : {}),
      ...(text(raw["summary"]) ? { summary: raw["summary"] as string } : {}),
    };
    const from = refsOf(raw["from"]);
    if (from) ref.from = from;
    const path = text(raw["path"]);
    const render = text(raw["render"]);
    const url = text(raw["url"]);
    const appName = text(raw["app"]);
    const appVersion = text(raw["version"]);
    const appInput = appInputOf(raw["input"]);
    const hasContent = raw["content"] !== undefined && raw["content"] !== null;
    // A node's claims: named, nothing to resolve — strut's own app reads them.
    const node = text(raw["node"]);
    if (node !== undefined && path === undefined && url === undefined && appName === undefined && text(raw["peer"]) === undefined) {
      out.push(nodeOfSubject(node) ? { ...ref, kind: CLAIMS_KIND, node } : { ...ref, error: `a node is named <Type>/<name> of a package's type, not "${node}"` });
      continue;
    }
    // A test of a change to a page: named, nothing to resolve — strut's own app reads its result.
    const test = text(raw["test"]);
    if (test !== undefined && path === undefined && url === undefined && appName === undefined && text(raw["peer"]) === undefined) {
      const concept = text(raw["concept"]);
      out.push(concept ? { ...ref, kind: TEST_KIND, test, concept } : { ...ref, error: `a test is handed over with the page it is on: { kind: "test", test, concept }` });
      continue;
    }
    if (path === undefined && url === undefined && appName === undefined && !hasContent) {
      out.push({ ...ref, error: "one of path, url, app or content is required" });
      continue;
    }
    // The three are not exclusive: a model names a pull request by its
    // link AND its fields, and both reach the host. Only a `path` needs
    // strut (it knows where the file is); it takes the place of a `url`.
    // A `content` rides along whichever way the location resolved.
    let error: string | undefined;
    const fileUrl = (r: string) => (at.job ? jobFileUrl(at.job, r) : `/artifacts/${encodeURIComponent(at.runId)}/${r}`);
    const peer = text(raw["peer"]);
    if (peer) {
      // Another strut's: kept as it came. Its path and url are the peer's,
      // for the reader to resolve there — nothing here checks either.
      const job = text(raw["job"]);
      const via = text(raw["via"]);
      if (!text(raw["kind"])) ref.kind = appName ? APP_KIND : artifactKind((path ?? url) ?? "");
      Object.assign(ref, { peer, ...(via ? { via } : {}), ...(job ? { job } : {}), ...(path !== undefined ? { path } : {}), ...(url !== undefined ? { url } : {}), ...(render !== undefined ? { render } : {}) });
      if (appName) ref.app = { name: appName, ...(appVersion ? { version: appVersion } : {}), ...(appInput ? { input: appInput } : {}) };
    } else if (appName !== undefined && path === undefined && url === undefined) {
      // A published app, by name: the version's document, or why not. Its
      // claims (`claims`) are named the same way, and keep their kind.
      ref.kind = text(raw["kind"]) === CLAIMS_KIND ? CLAIMS_KIND : APP_KIND;
      if (!at.appVersion) error = "no apps here";
      else {
        const v = await at.appVersion(appName, appVersion).catch(() => null);
        if (!v) error = appVersion ? `no such app version: ${appName} ${appVersion}` : `no such app: ${appName}`;
        else {
          ref.url = appDocumentUrl(appName, v.version);
          ref.app = { name: appName, version: v.version, ...(v.hash ? { hash: v.hash } : {}), ...(v.builtAt ? { builtAt: v.builtAt } : {}), ...(appInput ? { input: appInput } : {}) };
        }
      }
    } else if (path !== undefined) {
      let rel = path.replace(/^\/+/, "");
      const bad = rel.split("/").includes("..") || !rel;
      // A recording handed over by its directory (`walkthroughs/001`): the
      // manifest inside is what every viewer plays, so it is the entry's file.
      if (!bad && rel.split("/").pop() !== WALKTHROUGH_MANIFEST && (ref.kind === "walkthrough" || (!text(raw["kind"]) && artifactKind(rel) === "url"))) {
        const manifest = `${rel.replace(/\/+$/, "")}/${WALKTHROUGH_MANIFEST}`;
        if (await at.exists(fileUrl(manifest))) {
          rel = manifest;
          ref.kind = "walkthrough";
        }
      }
      if (!text(raw["kind"]) && ref.kind !== "walkthrough") ref.kind = artifactKind(rel);
      if (bad) error = "bad path";
      else if (ref.kind === APP_KIND) error = `an app is handed over by name once published — { kind: "app", app: "<name>" } after app/publish; a directory is no app`;
      else if (await at.exists(fileUrl(rel))) ref.url = fileUrl(rel);
      else error = "not found";
    } else if (url !== undefined) {
      const origin = /^https?:\/\//i.test(url) ? originOf(url) : null;
      if (origin && at.held && (await held()).has(origin)) continue;
      if (!text(raw["kind"])) ref.kind = artifactKind(url);
      if (/^(https?:\/\/|\/)/.test(url)) ref.url = url;
      else error = "bad url";
    }
    // The rendition: a file of the run's like `path`, or a link as given.
    // One that is not there is left out — the thing itself still shows.
    if (render !== undefined && !peer) {
      const r = render.replace(/^\/+/, "");
      if (/^https?:\/\//.test(render) || render.startsWith("/")) ref.render = render;
      else if (r && !r.split("/").includes("..") && (await at.exists(fileUrl(r)))) ref.render = fileUrl(r);
    }
    if (hasContent) {
      const size = typeof raw["content"] === "string" ? raw["content"].length : JSON.stringify(raw["content"]).length;
      if (size > ARTIFACT_CONTENT_MAX_CHARS) error ??= "too large";
      else ref.content = raw["content"];
    }
    // An error only when nothing could be shown: a bad path beside good
    // inline content is still something to look at, and so is a peer's path.
    if (error && ref.url === undefined && ref.path === undefined && ref.content === undefined) ref.error = error;
    out.push(ref);
  }
  return out;
}
