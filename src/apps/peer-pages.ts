/**
 * A LINKED BOX'S WORK PAGE, SERVED HERE (plans/peer-work-pages.md).
 *
 * A customer's box ("theirs") has a work page its people built there. This
 * box ("ours") has the workers. A public view entry names the page by the
 * peer it lives on (`{ name: "acme/<app>", peer: "acme" }`), and this box
 * keeps a COPY of the version their box has live, published here under
 * that name: an ordinary app of ours from then on, so a worker signs in,
 * uploads, follows a channel and opens a file link on it as on any work app
 * here.
 *
 * The copy's `app.yaml` is theirs, rewritten (`copiedManifest`): its worker
 * steps are this box's (the package that answers `human` here), and its
 * other grants, steps and workflows, are RELAYED, kept beside the copy and
 * never in it. A call the page makes to one of those runs on their box,
 * over the link, as this box's account there (`relay`): the customer's own
 * logic stays theirs. Nothing else of theirs comes over: no database (its
 * file or its migrations), no graph types, no host it may load from, and
 * no journeys (`copiedFile`): theirs open apps of their box, in practice
 * mode there, and a journey naming an app this box does not have fails the
 * copy's build.
 * A file a relayed call names by its `upload` (sent here in parts first,
 * `app/upload` running here) is sent to their box the same way, through
 * their own `app/upload`, and the call names theirs (`uploadsNamed`,
 * `withUploads`): their box is never sent an upload it does not have.
 *
 * The copy's record (`peer-pages.json` in the data directory) is written by
 * the copy alone. Per version of ours: the peer, the app and version there,
 * and what is relayed. A version published here by anyone else is in no
 * record, so it is a plain app of ours, and the copy never replaces it.
 *
 * Freshness: their box is asked for the app's live version at most once a
 * minute per page, when a worker opens it (`ensure`); a version not copied
 * yet is copied before the page is served. Their box out of reach, the copy
 * here is served, and only the relayed calls fail.
 *
 * A copy that fails is kept in the record too, the last one per page
 * (`failed`: which of their versions, when, and why), until the copy here
 * is their live version again. The package that answers `human` here reads
 * one peer's pages with it (`list`, bound by its fence as
 * `ctx.services.peerPages`), so the customer whose page it is can be told.
 *
 * That package also puts a page of theirs in the public view (`show`), when
 * the customer's app declares its work: their box cannot edit ours, so
 * without it a person had to add each page here by hand.
 */
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_ATTACHMENT_BYTES, UPLOAD_PART_BYTES, formatBytes, namesUpload, openUpload } from "../ai/attachments.js";
import { globToRegExp } from "../closure.js";
import type { PeerFetchInit } from "../peers.js";
import { dumpYaml, loadYaml } from "../yaml.js";
import { DOCUMENT_FILE, TOKEN_META } from "./build.js";
import { MIGRATIONS_DIR } from "./data.js";
import { writeAppFiles } from "./files.js";
import { MANIFEST_FILE } from "./manifest.js";

/** A worker page's jobs (the kit's `WORKER_JOBS`, kit/src/folds/worker-steps.ts):
 *  the step of each is `<worker package>/<job>`. */
export const WORKER_JOBS = ["next", "submit", "skip", "file", "me", "history", "withdraw", "list", "save"] as const;

/** How often their box is asked for a page's live version, at most. */
export const PEER_PAGE_CHECK_MS = 60_000;

/** The app tool's name on their `/mcp` (`STEP_RUN_TOOL`, ./tools.ts). */
const STEP_RUN = "step_run";

/** What a copy's calls reach on their box: their app's grants. */
export interface PeerRelay {
  steps: string[];
  workflows: string[];
  /** Their `worker:`: its worker jobs are never relayed (their worker is not ours). */
  worker?: string;
}

/** A version of a copy: where it came from, and what it relays. */
export interface PeerPage {
  /** The peer it lives on: our record's id for their box. */
  peer: string;
  /** Its name there. */
  app: string;
  /** Its version there. */
  version: string;
  relay: PeerRelay;
}

/** The last copy of a page that failed, until the copy here is their live version. */
export interface CopyFailure {
  /** Their version it was copying; absent when their box could not be asked which. */
  version?: string;
  /** When (ISO). */
  at: string;
  /** Why: a build's own errors, or what went wrong. */
  why: string;
}

/** A page of one peer's here, as the package that answers `human` reads it. */
export interface PeerPageListed {
  /** Its name here (`<peer>/<app>`). */
  name: string;
  /** Its name on their box. */
  app: string;
  failed?: CopyFailure;
}

/** A linked box's page put in the public view (`show`): its name here, and
 *  whether this call added it (false: it was there already). */
export interface PeerPageShown {
  name: string;
  added: boolean;
}

/** On the server's bag: one peer's pages here, for the package `pkg` if it
 *  answers `human` here (refused otherwise). The fence hands that package
 *  `PeerPagesCapability`, bound to it, and takes this off every step's bag. */
export interface PeerPagesDoor {
  list(pkg: string, peer: string): Promise<PeerPageListed[]>;
  /** Puts `<peer>/<app>`, the page `app` on the linked box `peer`, in the
   *  public view, so this box serves its workers a copy: what the customer's
   *  own declaration of its work does (a linked box cannot edit this box's
   *  view). Refused for a peer with no record here, and for a name that is
   *  an app of this box no copy made. Copies nothing: the first worker who
   *  opens it does. */
  show(pkg: string, peer: string, app: string): Promise<PeerPageShown>;
}

/** `ctx.services.peerPages`, as the package that answers `human` holds it. */
export interface PeerPagesCapability {
  list(peer: string): Promise<PeerPageListed[]>;
  show(peer: string, app: string): Promise<PeerPageShown>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const reaches = (list: readonly string[], type: string) => list.some((g) => (g.includes("*") ? globToRegExp(g).test(type) : g === type));

/** What of their `app.yaml` the copy keeps as it is. */
const KEPT = ["title", "description", "icon", "entry", "screenshots", "account"] as const;

/**
 * The copy's `app.yaml`, from theirs (parsed), and what it relays. `worker`
 * is the package that answers `human` here. The copy grants this box's
 * worker job for each one their grants reach under their `worker:`; their
 * grants, steps and workflows, are what is relayed; and nothing else that
 * reaches out comes over (`sqlite`, `automations`, `data`, `hosts`,
 * `wallet`, `csp`, `tasks`, `admin`, `workers`, the `live-video`
 * permission). Pure.
 */
export function copiedManifest(theirs: unknown, worker: string | undefined): { manifest: Record<string, unknown>; relay: PeerRelay } {
  const m = isRecord(theirs) ? theirs : {};
  const grants = isRecord(m["grants"]) ? m["grants"] : {};
  const steps = strings(grants["steps"]);
  const workflows = strings(grants["workflows"]);
  const theirWorker = typeof m["worker"] === "string" && m["worker"] ? m["worker"] : undefined;
  const ours = worker && theirWorker ? WORKER_JOBS.filter((job) => reaches(steps, `${theirWorker}/${job}`)).map((job) => `${worker}/${job}`) : [];
  const manifest: Record<string, unknown> = {};
  for (const k of KEPT) if (m[k] !== undefined) manifest[k] = m[k];
  const permissions = strings(m["permissions"]).filter((p) => p !== "live-video");
  if (permissions.length) manifest["permissions"] = permissions;
  if (worker && theirWorker) manifest["worker"] = worker;
  manifest["grants"] = { workflows: [], steps: ours, sqlite: false, automations: [] };
  return { manifest, relay: { steps, workflows, ...(theirWorker ? { worker: theirWorker } : {}) } };
}

/** Is this call one the copy relays to their box: a step their app grants,
 *  or `run/*` on a workflow it grants? Never a worker job of their worker.
 *  `type` is the bare type. Pure. */
export function relayed(relay: PeerRelay, type: string, config: Record<string, unknown>): boolean {
  if (relay.worker && WORKER_JOBS.some((job) => type === `${relay.worker}/${job}`)) return false;
  if (type.startsWith("run/")) return typeof config["workflow"] === "string" && relay.workflows.includes(config["workflow"]);
  return reaches(relay.steps, type);
}

/** The identity their document carries (`<meta name="strut-app-token">`), unescaped. */
export function identityIn(html: string): string | undefined {
  const raw = html.match(new RegExp(`<meta name="${TOKEN_META}" content="([^"]*)">`))?.[1];
  return raw?.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** The files a call names by an upload (`namesUpload`, src/ai/attachments.ts:
 *  `{ name, mediaType?, upload }`, sent in parts first), anywhere in it —
 *  run/launch's `attachments`, job/upload's own fields, a step of theirs
 *  that takes files — each upload once. Pure. */
export function uploadsNamed(value: unknown, out: Map<string, string> = new Map()): Map<string, string> {
  if (Array.isArray(value)) for (const v of value) uploadsNamed(v, out);
  else if (isRecord(value)) {
    if (namesUpload(value) && !out.has(value.upload)) out.set(value.upload, value.name.trim());
    for (const v of Object.values(value)) uploadsNamed(v, out);
  }
  return out;
}

/** `value` with each upload `moved` names replaced by the one it moved to. Pure. */
export function withUploads(value: unknown, moved: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map((v) => withUploads(v, moved));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = withUploads(v, moved);
  if (namesUpload(value) && moved.has(value.upload)) out["upload"] = moved.get(value.upload);
  return out;
}

/** A relayed call refused here, its reason as the page reads it. */
class RelayRefused extends Error {}

/** The folders of their app's files a copy leaves out (`copiedFile`):
 *  `dist/`, which is built here; `journeys/`, theirs to play on their box,
 *  whose journeys open apps of theirs (a build here checks each is on this
 *  box, and refuses the copy); and `db/`, the migrations of a database the
 *  copy has none of (`sqlite` is dropped). */
const NOT_COPIED = ["dist", "journeys", MIGRATIONS_DIR] as const;

/** Is this file of their app's (a path in its listing) one a copy takes?
 *  Not under a folder it leaves out (`NOT_COPIED`), and not their
 *  database. Pure. */
export function copiedFile(path: string): boolean {
  const segments = path.split("/");
  return !(NOT_COPIED as readonly string[]).includes(segments[0]!) && !segments.includes("data.db");
}

/** A copy whose build failed: the message logged, and its errors alone (`why`). */
class NotBuilt extends Error {
  constructor(
    message: string,
    readonly why: string,
  ) {
    super(message);
  }
}

/** A path of an app's files as a URL's, each segment encoded. */
const urlPath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

interface RecordFile {
  pages: Record<string, { peer: string; app: string; versions: Record<string, { version: string; relay: PeerRelay }>; failed?: CopyFailure }>;
}

export interface PeerPagesDeps {
  /** Where the copy's record is kept. */
  file: string;
  /** A request to a peer with THIS BOX's token for it, never a person's own:
   *  their box sees this box's account. Throws `peer_unknown:` for no record. */
  fetch(peer: string, path: string, init?: PeerFetchInit): Promise<Response>;
  /** The app store: the copy is published, and held at a release when the app is. */
  apps: {
    publish(dir: string, name: string, opts: { surface: "person"; source: "api"; publisher: string }): Promise<{ ok: true; version: string; live: boolean } | { ok: false; errors: string[] }>;
    manifestOf(name: string): Promise<{ version: string } | null>;
    promote(name: string, version: string, opts?: { by?: string }): Promise<unknown>;
  };
  /** The package that answers `human` here, as the last package write left it. */
  worker(): string | undefined;
  now?: () => number;
  log?: (line: string) => void;
}

export interface PeerPages {
  /** Copy the version `peer` has live of the app `name` names, unless it is
   *  here already or was asked within the minute. A copy in flight is
   *  waited on. Never throws: a failure is logged and kept (`list`), and
   *  the copy here stays. */
  ensure(name: string, peer: string): Promise<void>;
  /** The pages of `peer` here, copied or tried, by name: each its last
   *  failed copy, until the copy here is their live version. */
  list(peer: string): Promise<PeerPageListed[]>;
  /** The copy a version of ours is, or undefined for a plain app of ours. */
  of(name: string, version: string): Promise<PeerPage | undefined>;
  /** Run one call of a copy's page on their box, with their identity for
   *  the version, as this box's account there: the step's output, or the
   *  reason it failed. */
  relay(page: PeerPage, call: { type: string; config: Record<string, unknown>; input?: unknown }): Promise<{ result: unknown } | { error: string }>;
}

export function createPeerPages(deps: PeerPagesDeps): PeerPages {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((line: string) => console.warn(line));
  let loaded: RecordFile | undefined;
  const load = async (): Promise<RecordFile> => {
    if (loaded) return loaded;
    const text = await readFile(deps.file, "utf8").catch(() => "");
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    loaded = isRecord(parsed) && isRecord(parsed["pages"]) ? (parsed as unknown as RecordFile) : { pages: {} };
    return loaded;
  };
  // One write at a time: two pages copied at once share the record.
  let saving: Promise<void> = Promise.resolve();
  const save = (rec: RecordFile): Promise<void> => {
    const write = async () => {
      await mkdir(dirname(deps.file), { recursive: true });
      const tmp = `${deps.file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(rec, null, 2));
      await rename(tmp, deps.file);
    };
    saving = saving.then(write, write);
    return saving;
  };

  const reply = async (peer: string, path: string): Promise<Response> => {
    const res = await deps.fetch(peer, path);
    if (!res.ok) throw new Error(`${peer} answered ${res.status} for ${path.split("?")[0]}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
    return res;
  };
  /** Their file token for a version, and the files route under it. */
  const filesOf = async (peer: string, app: string, version: string) => {
    const base = `/apps/${encodeURIComponent(app)}/${encodeURIComponent(version)}/files`;
    const listing = (await (await reply(peer, base)).json()) as { files?: unknown; token?: unknown };
    const t = typeof listing.token === "string" ? `?t=${encodeURIComponent(listing.token)}` : "";
    return { base, t, files: strings(listing.files) };
  };

  // Their identity for a version (`app:<name>@<vN>.<their token>`): read
  // off their document, kept in memory and read again when it is missing.
  const identities = new Map<string, string>();
  const identityKey = (p: Pick<PeerPage, "peer" | "app" | "version">) => `${p.peer}\n${p.app}\n${p.version}`;
  const readIdentity = async (page: Pick<PeerPage, "peer" | "app" | "version">): Promise<string> => {
    const { base, t } = await filesOf(page.peer, page.app, page.version);
    const identity = identityIn(await (await reply(page.peer, `${base}/${DOCUMENT_FILE}${t}`)).text());
    if (!identity) throw new Error(`${page.peer}'s ${page.app}@${page.version} carries no identity in its document`);
    identities.set(identityKey(page), identity);
    return identity;
  };

  /** Copy their live version of `name` here, unless it is here already.
   *  `tried.version` is the version of theirs it copies, once known. */
  const copy = async (name: string, peer: string, tried: { version?: string }): Promise<void> => {
    const app = name.slice(peer.length + 1);
    const listed = (await (await reply(peer, "/apps")).json()) as { apps?: Array<{ name?: unknown; activeVersion?: unknown }> };
    const live = listed.apps?.find((a) => a.name === app)?.activeVersion;
    if (typeof live !== "string" || !live) throw new Error(`${peer} lists no app "${app}" to this box`);
    tried.version = live;
    const rec = await load();
    const here = await deps.apps.manifestOf(name).catch(() => null);
    const page = rec.pages[name];
    if (here && !page?.versions[here.version]) {
      throw new Error(`"${name}" ${here.version} is an app of this box that no copy made: a copy of ${peer}'s ${app} never replaces it`);
    }
    if (here && page?.versions[here.version]?.version === live) {
      // Their live version is the copy here: an older failure is over.
      if (page.failed) {
        delete page.failed;
        await save(rec);
      }
      return;
    }

    const { base, t, files: listing } = await filesOf(peer, app, live);
    // The sources, without what is theirs alone (`copiedFile`).
    const sources = listing.filter(copiedFile);
    const files: Record<string, string | { base64: string }> = Object.fromEntries(
      await Promise.all(sources.map(async (path) => [path, { base64: Buffer.from(await (await reply(peer, `${base}/${urlPath(path)}${t}`)).arrayBuffer()).toString("base64") }] as const)),
    );
    const theirs = files[MANIFEST_FILE];
    if (!theirs || typeof theirs === "string") throw new Error(`${peer}'s ${app}@${live} has no ${MANIFEST_FILE}`);
    const { manifest, relay } = copiedManifest(loadYaml(Buffer.from(theirs.base64, "base64").toString("utf8")), deps.worker());
    files[MANIFEST_FILE] = dumpYaml(manifest);
    const identity = identityIn(await (await reply(peer, `${base}/${DOCUMENT_FILE}${t}`)).text());

    const dir = await mkdtemp(join(tmpdir(), "strut-peer-page-"));
    let published: Awaited<ReturnType<PeerPagesDeps["apps"]["publish"]>>;
    try {
      await writeAppFiles(dir, files);
      published = await deps.apps.publish(dir, name, { surface: "person", source: "api", publisher: `peer:${peer}` });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    if (!published.ok) throw new NotBuilt(`the copy of ${peer}'s ${app}@${live} did not build: ${published.errors.join("; ")}`, published.errors.join("; "));
    // Held at a release (the public view holds what it shows): the copy is
    // what their box has live, so the release moves with it.
    if (!published.live) await deps.apps.promote(name, published.version, { by: `peer:${peer}` });
    const fresh = await load();
    const entry = (fresh.pages[name] ??= { peer, app, versions: {} });
    entry.versions[published.version] = { version: live, relay };
    delete entry.failed;
    await save(fresh);
    if (identity) identities.set(identityKey({ peer, app, version: live }), identity);
  };

  const checked = new Map<string, number>();
  const running = new Map<string, Promise<void>>();

  return {
    ensure(name, peer) {
      const inFlight = running.get(name);
      if (inFlight) return inFlight;
      const last = checked.get(name);
      if (last !== undefined && now() - last < PEER_PAGE_CHECK_MS) return Promise.resolve();
      checked.set(name, now());
      const tried: { version?: string } = {};
      const go = copy(name, peer, tried)
        .catch(async (err) => {
          const message = err instanceof Error ? err.message : String(err);
          log(`[peer-pages] ${name}: ${message}`);
          // Kept for the customer whose page it is (`list`).
          const rec = await load();
          const entry = (rec.pages[name] ??= { peer, app: name.slice(peer.length + 1), versions: {} });
          entry.failed = { ...(tried.version ? { version: tried.version } : {}), at: new Date(now()).toISOString(), why: err instanceof NotBuilt ? err.why : message };
          await save(rec).catch((e) => log(`[peer-pages] ${name}: its failure was not kept: ${e instanceof Error ? e.message : String(e)}`));
        })
        .finally(() => running.delete(name));
      running.set(name, go);
      return go;
    },

    async of(name, version) {
      const page = (await load()).pages[name];
      const v = page?.versions[version];
      return page && v ? { peer: page.peer, app: page.app, version: v.version, relay: v.relay } : undefined;
    },

    async list(peer) {
      const rec = await load();
      return Object.entries(rec.pages)
        .filter(([, p]) => p.peer === peer)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, p]) => ({ name, app: p.app, ...(p.failed ? { failed: { ...p.failed } } : {}) }));
    },

    async relay(page, call) {
      /** One `step_run` on their `/mcp`, with their identity for the version. */
      const stepRun = async (identity: string, type: string, config: Record<string, unknown>, input: unknown): Promise<{ result: unknown } | { error: string }> => {
        const res = await deps.fetch(page.peer, "/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: STEP_RUN, arguments: { app: identity, type, config, ...(input !== undefined ? { input } : {}) } },
          }),
        });
        const text = await res.text();
        if (!res.ok) return { error: `${page.peer} answered ${res.status}: ${text.slice(0, 300)}` };
        const line = text.split("\n").find((l) => l.startsWith("data: "));
        let body: { result?: { isError?: boolean; content?: Array<{ text?: unknown }> }; error?: { message?: unknown } };
        try {
          body = JSON.parse(line ? line.slice(6) : text);
        } catch {
          return { error: `${page.peer} answered something that is not JSON-RPC: ${text.slice(0, 200)}` };
        }
        if (body.error) return { error: `${page.peer}: ${String(body.error.message ?? "the call failed")}` };
        const content = body.result?.content?.[0]?.text;
        let out: unknown;
        try {
          out = typeof content === "string" ? JSON.parse(content) : null;
        } catch {
          out = content;
        }
        if (!body.result?.isError) return { result: out };
        return { error: isRecord(out) && typeof out["error"] === "string" ? out["error"] : String(content ?? `${type} failed on ${page.peer}`) };
      };
      let identity: string | undefined;
      /** One call there. Their signing secret moved since the identity was
       *  read: read it again, once. */
      const there = async (type: string, config: Record<string, unknown>, input?: unknown) => {
        identity ??= identities.get(identityKey(page)) ?? (await readIdentity(page));
        const out = await stepRun(identity, type, config, input);
        if (!("error" in out) || !/not a valid app identity/.test(out.error)) return out;
        identity = await readIdentity(page);
        return stepRun(identity, type, config, input);
      };
      /** A file sent here in parts, sent there in parts the same way (their
       *  own `app/upload`, which every page has): their upload's id. */
      const send = async (file: { name: string; path: string; size: number }): Promise<string> => {
        if (file.size > MAX_ATTACHMENT_BYTES) throw new RelayRefused(`step_run refused: ${file.name} is ${formatBytes(file.size)}; the limit is ${formatBytes(MAX_ATTACHMENT_BYTES)}`);
        const handle = await open(file.path, "r");
        try {
          let theirs: string | undefined;
          let at = 0;
          do {
            const part = Buffer.alloc(Math.min(UPLOAD_PART_BYTES, file.size - at));
            const { bytesRead } = await handle.read(part, 0, part.length, at);
            if (bytesRead !== part.length) throw new RelayRefused(`step_run refused: ${file.name} changed while it was sent to ${page.peer}`);
            const out = await there("app/upload", { ...(theirs ? { upload: theirs } : {}), at, data: part.toString("base64") });
            if ("error" in out) throw new RelayRefused(`step_run refused: ${file.name} could not be sent to ${page.peer}, where this call runs: ${out.error}`);
            const got = out.result as { upload?: unknown; size?: unknown } | null;
            if (typeof got?.upload !== "string" || got.size !== at + part.length) {
              throw new RelayRefused(`step_run refused: ${page.peer} answered a part of ${file.name} with ${JSON.stringify(got)}`);
            }
            theirs = got.upload;
            at += part.length;
          } while (at < file.size);
          return theirs;
        } finally {
          await handle.close();
        }
      };
      // The files the call names by an upload are this box's (`app/upload`
      // runs here for a copy's page): each is sent to their box first, and
      // the call names theirs. One this box does not have is refused, never
      // sent on.
      const named = new Map([...uploadsNamed(call.config), ...uploadsNamed(call.input)]);
      const files: Array<{ id: string; name: string; path: string; size: number }> = [];
      try {
        for (const [id, name] of named) files.push({ id, name, ...openUpload(id, `${call.type} (${name})`) });
      } catch (err) {
        return { error: `step_run refused: ${err instanceof Error ? err.message : String(err)}` };
      }
      try {
        const moved = new Map<string, string>();
        for (const file of files) moved.set(file.id, await send(file));
        const config = moved.size ? (withUploads(call.config, moved) as Record<string, unknown>) : call.config;
        const input = moved.size && call.input !== undefined ? withUploads(call.input, moved) : call.input;
        return await there(call.type, config, input);
      } catch (err) {
        if (err instanceof RelayRefused) return { error: err.message };
        return { error: `${page.peer} could not be reached: ${err instanceof Error ? err.message : String(err)}` };
      } finally {
        // The call takes the files it names, sent or not, as every reader of an upload does.
        await Promise.all(files.map((f) => rm(f.path, { force: true })));
      }
    },
  };
}
