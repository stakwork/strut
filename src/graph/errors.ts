/**
 * What went wrong, and what caused and fixed it (plans/organization-memory.md
 * §4.2). One `Error` per DISTINCT error, never one per occurrence: the same
 * place and the same message once numbers, ids, paths and quoted values are
 * out of it (`stripMessage`). Code writes each one where strut already
 * handles the event, with no model call:
 *
 *   - `noteRun`: a top-level run ended (the projector). In an error: its
 *     deepest failing step's. In success: its version was used.
 *   - `noteCrash`: an app's page crashed (a kept `app/report-error` run).
 *   - `noteUse`: an app's page made a call (createStrut).
 *   - `noteChecks`: a job's pull request was read (src/pr-checks.ts).
 *
 *   Error ──ABOUT──▶ StrutWorkflow | StrutApp | StrutArtifact (a pull request's)
 *   StrutJob ──CAUSED──▶ Error ◀──FIXED── StrutJob
 *   StrutArtifact ──CAUSED──▶ Error (a check that failed on it)
 *
 * `CAUSED` and `FIXED` carry `how` it is known and `at`, when (epoch
 * seconds, as the error's own times):
 *
 *   - CAUSED `check`: the check failed on that job's pull request.
 *   - CAUSED `first version`: the error was first seen within
 *     `CAUSE_WITHIN_SECS` of the first use of the version it happened in,
 *     and that version records its job. Otherwise the cause is unknown and
 *     stays so: an unknown cause is better than a wrong one.
 *   - FIXED `check`: after the job's fix turn, another commit's checks are
 *     green, the one that failed among them.
 *   - FIXED `stopped after`: a later version has been in use for
 *     `FIXED_AFTER_SECS` without the error. Decided when the thing is used
 *     again, so nothing has to look on a clock. The job is the one that
 *     made the FIRST such version to be used; one a person published by
 *     hand, or one from before versions recorded their job, names no fixer.
 *
 * An edge is written once (the edge writer never writes a second between the
 * same two nodes). An error seen again after its fix keeps that fix, whose
 * `at` is then before `last_seen_at`: it came back.
 *
 * A test is neither an error nor a use: a trial, a check's own run, a run
 * another run started, an app's preview. A journey plays on a strut of its
 * own (src/journeys/copy.ts), so nothing it does reaches this graph.
 */
import { createHash } from "node:crypto";
import { isPreviewLabel } from "../apps/files.js";
import type { PullRequestStatus } from "../steps/lib/git/_forge.js";
import type { RunStore } from "../store.js";
import type { GraphBackend } from "./backend.js";
import type { EdgeInput } from "./edge-writer.js";
import { composeNodeKey } from "./node-writer.js";
import { ERROR_TYPE } from "./seed-types.js";
import { PREVIEW_MAX_CHARS, getStrutSchema } from "./strut-schemas.js";

/** An error first seen this soon after its version's first use is that version's. */
export const CAUSE_WITHIN_SECS = 24 * 60 * 60;
/** An error not seen for this long, in use on a later version, is fixed. */
export const FIXED_AFTER_SECS = 7 * 24 * 60 * 60;
/** The sample an error keeps of one occurrence. */
export const SAMPLE_MAX_CHARS = 4000;
const TITLE_MAX_CHARS = 140;

/** A job's node, made when the graph has none; null when there is no such
 *  job (projector.ts `jobNodeRef`). */
export type JobRefOf = (job: string) => Promise<string | null>;

const cap = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

// ── One error or two ────────────────────────────────────────────────────────

const URL_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)\]}]+/gi;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
/** Absolute, home or dotted: `/a/b`, `~/a`, `./a`, `C:\a`. Never the slash in `read/write` or `github/fetch-pr`. */
const PATH = /(?<![\w<>/\\.~-])(?:~|\.{1,2}|[A-Za-z]:)?[\\/][\w.@+~-]+(?:[\\/][\w.@+~-]*)*/g;
/** Relative, to a file with an extension: `src/a/b.ts`. */
const FILE = /(?<![\w/])(?:[\w.@+-]+\/)+[\w@+-]+(?:\.[A-Za-z]\w{0,4})+\b/g;
const UUID = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;
/** A word no person wrote: hex of 7 or more holding a digit and a letter (a
 *  commit), or 12 or more characters with two digits or more (a key, a
 *  request's id). */
const ID = /\b(?:(?=[0-9a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,}|(?=[A-Za-z_]*\d[A-Za-z_]*\d)(?=\d*[A-Za-z_])\w{12,})\b/gi;
const NUMBER = /\d+(?:[.,:]\d+)*/g;
/** Text in quotes. An apostrophe inside a word opens nothing (`can't`). */
const QUOTED = /"[^"\n]*"|`[^`\n]*`|(?<!\w)'[^'\n]*'(?!\w)|“[^”\n]*”/g;
/** A JSON object in a message (a provider's error body): its strings ARE the message. */
const JSON_PART = /\{\s*"[\s\S]*\}/;

/** `message` without what differs between two occurrences of one error:
 *  URLs, emails, paths, ids, numbers and quoted values, each as a
 *  placeholder, on one line. The text inside JSON keeps its strings. */
export function stripMessage(message: string): string {
  const plain = (s: string) => s.replace(URL_TEXT, "<url>").replace(EMAIL, "<id>").replace(FILE, "<path>").replace(PATH, "<path>").replace(UUID, "<id>").replace(ID, "<id>").replace(NUMBER, "<n>");
  const words = (s: string) => plain(s.replace(QUOTED, '"…"'));
  const json = JSON_PART.exec(message);
  const out = json ? words(message.slice(0, json.index)) + plain(json[0]) + words(message.slice(json.index + json[0].length)) : words(message);
  return cap(out.replace(/\s+/g, " ").trim(), PREVIEW_MAX_CHARS);
}

// ── Writing one ─────────────────────────────────────────────────────────────

type ErrorKind = "run" | "page" | "check";

interface Sighting {
  kind: ErrorKind;
  place: string;
  stepType?: string;
  message: string;
  title?: string;
  sample: string;
  logRef?: string;
  /** Epoch seconds. */
  at: number;
  version?: string;
}

interface HeldError {
  ref_id: string;
  error_message: string;
  last_seen_at: number;
  seen_count: number;
  last_version?: string;
}

const HELD = ["ref_id", "error_message", "last_seen_at", "seen_count", "last_version"] as const;

const keyOf = (s: Sighting) => createHash("sha256").update([s.kind, s.place, s.stepType ?? "", stripMessage(s.message)].join("\0")).digest("hex").slice(0, 32);

/** Does this graph hold `Error` as strut seeds it? One with a type of its
 *  own under that name gets none. */
async function holdsErrors(b: GraphBackend): Promise<boolean> {
  return (await b.schemas.schema(ERROR_TYPE))?.key_spec === "error-error_key";
}

const turns = new WeakMap<GraphBackend, Promise<unknown>>();

/** `fn` after every write here before it, on a graph that holds errors: two
 *  sightings of one error at once are counted as two. */
async function inTurn(b: GraphBackend, fn: () => Promise<void>): Promise<void> {
  const next = (turns.get(b) ?? Promise.resolve()).then(async () => {
    if (await holdsErrors(b)) await fn();
  });
  turns.set(b, next.catch(() => undefined));
  return next;
}

/** Resolves once every write started here has ended. */
export async function errorsSettled(b: GraphBackend): Promise<void> {
  for (let t = turns.get(b); t; t = turns.get(b)) {
    await t;
    if (turns.get(b) === t) return;
  }
}

async function heldError(b: GraphBackend, s: Sighting): Promise<HeldError | undefined> {
  const d = b.dialect;
  const key = composeNodeKey((await b.schemas.schema(ERROR_TYPE))!, { error_key: keyOf(s) });
  const [row] = await b.query(`MATCH ${d.node("e", ERROR_TYPE, { key: "$key", namespace: "$ns" })} WHERE ${d.live("e")} RETURN ${d.project("e", HELD)} AS e`, { key, ns: b.namespace });
  return row?.["e"] as HeldError | undefined;
}

/** The error as this sighting leaves it, `ABOUT` where it happened, and what
 *  is known to have caused it, in one transaction. */
async function write(b: GraphBackend, s: Sighting, held: HeldError | undefined, about: string, causes: { by: string; how: string }[]): Promise<void> {
  await b.tx(async (tx) => {
    let ref = held?.ref_id;
    if (held && ref) {
      const newest = s.at >= held.last_seen_at;
      await b.nodes.update(ref, { set: { seen_count: held.seen_count + 1, ...(newest ? { last_seen_at: s.at, ...(s.version ? { last_version: s.version } : {}) } : {}) } }, { tx });
    } else {
      const message = stripMessage(s.message);
      const data = {
        error_key: keyOf(s),
        title: cap(s.title ?? message, TITLE_MAX_CHARS),
        error_kind: s.kind,
        error_place: s.place,
        error_message: message,
        error_sample: cap(s.sample, SAMPLE_MAX_CHARS),
        first_seen_at: s.at,
        last_seen_at: s.at,
        seen_count: 1,
        ...(s.stepType ? { step_type: s.stepType } : {}),
        ...(s.logRef ? { log_ref: s.logRef } : {}),
        ...(s.version ? { first_version: s.version, last_version: s.version } : {}),
      };
      ref = (await b.nodes.write({ type: ERROR_TYPE, data }, "upsert", { tx })).ref_id;
    }
    const edges: EdgeInput[] = [
      { edge: "ABOUT", source_ref_id: ref, target_ref_id: about },
      ...causes.map((c) => ({ edge: "CAUSED", source_ref_id: c.by, target_ref_id: ref!, properties: { how: c.how, at: s.at } })),
    ];
    await b.edges.writeMany(edges, tx);
  });
}

async function writeFix(b: GraphBackend, error: string, jobRef: string, how: string, at: number): Promise<void> {
  await b.edges.write({ edge: "FIXED", source_ref_id: jobRef, target_ref_id: error, properties: { how, at } });
}

/** The errors of one place not fixed since they were last seen. */
async function openErrors(b: GraphBackend, place: string): Promise<HeldError[]> {
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${d.node("e", ERROR_TYPE, { namespace: "$ns", error_place: "$place" })}
     WHERE ${d.live("e")} AND NOT EXISTS { MATCH (j)-[f:FIXED]->(e) WHERE f.at >= e.last_seen_at }
     RETURN ${d.project("e", HELD)} AS e`,
    { ns: b.namespace, place },
  );
  return rows.map((r) => r["e"] as HeldError);
}

// ── A workflow's run, an app's page ─────────────────────────────────────────

/** A workflow or an app, at the version that was used: a workflow's by its
 *  content hash, an app's by its label. */
export interface Thing {
  kind: "workflow" | "app";
  name: string;
  version?: string;
}

const TYPES = {
  workflow: { type: "StrutWorkflow", version: "StrutWorkflowVersion", by: "content_hash" },
  app: { type: "StrutApp", version: "StrutAppVersion", by: "version_label" },
} as const;

interface Version {
  ref_id: string;
  content_hash: string;
  version_label?: string;
  job?: string;
  published_at: number;
  first_used_at?: number;
}

const placeOf = (t: Thing) => `${t.kind}:${t.name}`;
const labelOf = (v: Version) => v.version_label ?? v.content_hash;

async function thingRef(b: GraphBackend, t: Thing): Promise<string | undefined> {
  const d = b.dialect;
  const [row] = await b.query(`MATCH ${d.node("t", TYPES[t.kind].type, { namespace: "$ns", name: "$name" })} WHERE ${d.live("t")} RETURN t.ref_id AS ref LIMIT 1`, { ns: b.namespace, name: t.name });
  return row?.["ref"] as string | undefined;
}

/** The thing's versions, or the one it names. */
async function versionsOf(b: GraphBackend, t: Thing, one?: string): Promise<Version[]> {
  const d = b.dialect;
  const { version, by } = TYPES[t.kind];
  const rows = await b.query(
    `MATCH ${d.node("v", version, { namespace: "$ns", name: "$name", ...(one !== undefined ? { [by]: "$one" } : {}) })} WHERE ${d.live("v")}
     RETURN ${d.project("v", ["ref_id", "content_hash", "version_label", "job", "published_at", "first_used_at"])} AS v`,
    { ns: b.namespace, name: t.name, ...(one !== undefined ? { one } : {}) },
  );
  return rows.map((r) => {
    const v = r["v"] as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x != null)) as unknown as Version;
  });
}

/** The version the thing was used at, with its first use kept on it. */
async function used(b: GraphBackend, t: Thing, at: number): Promise<Version | undefined> {
  const [v] = t.version ? await versionsOf(b, t, t.version) : [];
  if (v && (v.first_used_at === undefined || at < v.first_used_at)) {
    await b.nodes.update(v.ref_id, { set: { first_used_at: at } });
    v.first_used_at = at;
  }
  return v;
}

/** The errors of a thing just used without one, that a later version ended. */
async function settle(b: GraphBackend, t: Thing, current: Version, at: number, jobRef: JobRefOf): Promise<void> {
  const quiet = (await openErrors(b, placeOf(t))).filter((e) => at - e.last_seen_at >= FIXED_AFTER_SECS);
  if (!quiet.length) return;
  const versions = await versionsOf(b, t);
  for (const e of quiet) {
    const last = versions.find((v) => labelOf(v) === e.last_version);
    if (!last || current.published_at <= last.published_at) continue;
    const [fix] = versions.filter((v) => v.published_at > last.published_at && v.first_used_at !== undefined).sort((x, y) => x.first_used_at! - y.first_used_at! || x.published_at - y.published_at);
    if (!fix?.job || at - fix.first_used_at! < FIXED_AFTER_SECS) continue;
    const by = await jobRef(fix.job);
    if (by) await writeFix(b, e.ref_id, by, "stopped after", at);
  }
}

interface Failure {
  kind: ErrorKind;
  stepType?: string;
  message: string;
  sample: string;
  logRef: string;
  /** When it went wrong, epoch seconds. */
  at: number;
}

async function failed(b: GraphBackend, t: Thing, usedAt: number, f: Failure, jobRef: JobRefOf): Promise<void> {
  const about = await thingRef(b, t);
  if (!about) return;
  const v = await used(b, t, usedAt);
  const s: Sighting = { ...f, place: placeOf(t), ...(v ? { version: labelOf(v) } : {}) };
  const held = await heldError(b, s);
  const causes: { by: string; how: string }[] = [];
  if (!held && v?.job && f.at - v.first_used_at! <= CAUSE_WITHIN_SECS) {
    const by = await jobRef(v.job);
    if (by) causes.push({ by, how: "first version" });
  }
  await write(b, s, held, about, causes);
}

/** A top-level run that has ended, no test, as the projector read its log. */
export interface EndedRun {
  workflow: string;
  runId: string;
  /** The content hash of the version it ran. */
  version?: string;
  success: boolean;
  /** Epoch seconds. */
  startedAt: number;
  /** What ended it, when it ended in an error: its deepest failing step's. */
  failure?: { stepType?: string; path?: string; message: string; stack?: string; at: number };
}

/** A run's end: its version was used, and its error, or the ones it did not
 *  have. A run stopped by hand says neither. */
export function noteRun(b: GraphBackend, run: EndedRun, jobRef: JobRefOf): Promise<void> {
  const t: Thing = { kind: "workflow", name: run.workflow, ...(run.version ? { version: run.version } : {}) };
  return inTurn(b, async () => {
    if (run.failure) {
      const { path, message, stack, ...f } = run.failure;
      const sample = `${path ? `${path}: ` : ""}${stack?.includes(message) ? stack : [message, stack].filter(Boolean).join("\n")}`;
      return failed(b, t, run.startedAt, { ...f, kind: "run", message, sample, logRef: `${run.workflow}/${run.runId}` }, jobRef);
    }
    const v = await used(b, t, run.startedAt);
    if (v && run.success) await settle(b, t, v, run.startedAt, jobRef);
  });
}

/** An app's page made a call that worked: the app was used, at this version. */
export function noteUse(b: GraphBackend, app: { name: string; version: string }, at: number, jobRef: JobRefOf): Promise<void> {
  const t: Thing = { kind: "app", ...app };
  return inTurn(b, async () => {
    const v = await used(b, t, at);
    if (v) await settle(b, t, v, at, jobRef);
  });
}

/** The run key a page's crash report is kept under (app/report-error). */
export const CRASH_KEY = "step:app/report-error";

/** A kept crash report: an error of the app whose page sent it. */
export async function noteCrash(b: GraphBackend, store: Pick<RunStore, "getRunSummary">, runId: string, jobRef: JobRefOf): Promise<void> {
  const s = await store.getRunSummary(CRASH_KEY, runId);
  const out = (s?.output ?? {}) as { message?: unknown; stack?: unknown };
  if (!s?.app || isPreviewLabel(s.app.version) || typeof out.message !== "string" || !out.message.trim()) return;
  const { message, stack } = out;
  const at = Math.floor(Date.parse(s.startedAt) / 1000);
  const sample = typeof stack === "string" && stack.includes(message) ? stack : [message, stack].filter((x) => typeof x === "string" && x).join("\n");
  return inTurn(b, () => failed(b, { kind: "app", name: s.app!.name, version: s.app!.version }, at, { kind: "page", message, sample, logRef: `${CRASH_KEY}/${runId}`, at }, jobRef));
}

// ── A pull request's checks ─────────────────────────────────────────────────

/** One read of a job's pull request (src/pr-checks.ts). */
export interface ChecksRead {
  job: string;
  /** The id of the job's artifact that is the pull request. */
  artifact: string;
  status: PullRequestStatus;
  /** When the job's newest turn told to fix these checks started (ms). */
  fixTurn: () => Promise<number | undefined>;
}

/** What an error of a check says, and is known by. */
const checkMessage = (name: string) => `${name} failed`;

/**
 * A pull request's checks, once none runs. Failed: an error of the pull
 * request for each check, that the pull request and its job caused; read
 * again (the pass reads it every few minutes), the same failure is not
 * counted twice: a new one is on another commit, or finished later. Green:
 * the job fixed the errors whose check passed on another commit than they
 * were last seen on, after its fix turn. The same commit passing on a second
 * try is luck, and fixes nothing.
 */
export function noteChecks(b: GraphBackend, r: ChecksRead, jobRef: JobRefOf): Promise<void> {
  const { status } = r;
  if (status.counts.running > 0 || status.state === "closed") return Promise.resolve();
  const now = Math.floor(Date.now() / 1000);
  const doneAt = (c: { finishedAt?: string }) => {
    const t = Date.parse(c.finishedAt ?? "");
    return Number.isNaN(t) ? undefined : Math.floor(t / 1000);
  };
  const commit = status.headSha.slice(0, 7);
  return inTurn(b, async () => {
    if (status.counts.failed > 0) {
      if (status.state === "merged") return;
      const schema = getStrutSchema("StrutArtifact")!;
      const pr = await b.reader.getNodeByKey("StrutArtifact", composeNodeKey(schema, { job_id: r.job, artifact_id: r.artifact }));
      const job = pr && (await jobRef(r.job));
      if (!pr || !job) return;
      // Shards of one check (`test (1/4)`) are one error: the last to finish.
      const checks = new Map<string, { name: string; url?: string; at?: number }>();
      for (const c of status.checks) {
        if (c.status !== "failed") continue;
        const key = stripMessage(checkMessage(c.name));
        const at = doneAt(c);
        const had = checks.get(key);
        if (!had || (at ?? 0) > (had.at ?? 0)) checks.set(key, { name: c.name, ...(c.url ? { url: c.url } : {}), ...(at !== undefined ? { at } : {}) });
      }
      for (const c of checks.values()) {
        const message = checkMessage(c.name);
        const where = `${message} on ${status.repo}#${status.number}`;
        const s: Sighting = { kind: "check", place: status.url, message, title: where, sample: `${where}, at ${status.headSha}${c.url ? `\n${c.url}` : ""}`, at: c.at ?? now, version: commit };
        const held = await heldError(b, s);
        if (held && held.last_version === commit && !(c.at !== undefined && c.at > held.last_seen_at)) continue;
        await write(b, s, held, pr.ref_id, [pr.ref_id, job].map((by) => ({ by, how: "check" })));
      }
      return;
    }
    const passed = new Map(status.checks.filter((c) => c.status === "passed").map((c) => [stripMessage(checkMessage(c.name)), doneAt(c)]));
    const green = (await openErrors(b, status.url)).filter((e) => passed.has(e.error_message) && e.last_version !== commit);
    if (!green.length) return;
    const turn = await r.fixTurn();
    if (turn === undefined) return;
    const fixed = green.filter((e) => Math.floor(turn / 1000) >= e.last_seen_at);
    const by = fixed.length ? await jobRef(r.job) : null;
    if (by) for (const e of fixed) await writeFix(b, e.ref_id, by, "check", passed.get(e.error_message) ?? now);
  });
}
