/**
 * What went wrong, and what caused and fixed it (plans/organization-memory.md
 * §4.2). One `Error` per DISTINCT error, never one per occurrence: the same
 * place and the same first line once numbers, ids, paths and quoted values
 * are out of it (`stripMessage`), at most `ERRORS_PER_PLACE` a place and one
 * more for the rest. Code writes each one where strut already handles the
 * event, with no model call:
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
 * seconds, as the error's own times). The error keeps that date too
 * (`caused_at`, `fixed_at`) as long as it has the link: a link moves no
 * date of its node's, and a reader of what changed since it last looked (the
 * dream) reads `updated_at`. One rule stands above the others: an
 * unknown cause or fix is better than a wrong one, so where two jobs could
 * be meant, neither is written. "A day" is `DAY_SECS`; a USE is one that
 * worked, so a failure never makes its own version look new.
 *
 *   - CAUSED `first version` (`causeOf`): the error was never seen before,
 *     and came within a day of the first use of the version it happened in,
 *     itself within a day of its publish. (One first used later may have had
 *     uses strut never saw: a page that makes no calls, a workflow that ran
 *     inside others.)
 *   - FIXED `stopped after` (`fixOf`): it still happened within a day before
 *     the next version's first use, and since then a later version was used
 *     on `FIXED_AFTER_DAYS` days without it. Decided when the thing is used,
 *     so nothing has to look on a clock.
 *   - Neither when another job may be the one (`unclear`): its version of
 *     the same thing, or of a step or workflow that thing uses, came within
 *     a day of that first use, or was published just before and never used.
 *   - CAUSED `check`: the check failed on that pull request; and on its job,
 *     the first that delivered it, when that job made the commit that failed.
 *   - FIXED `check`: the job made the commit that turned the checks green, in
 *     a turn told to fix them. A person's commit credits nobody.
 *
 * A version is new once: one that people went back to earns neither, and a
 * version a test published names no job (`publishedFrom`, src/workspace.ts).
 * The job is read from the version's own field, never from its `PUBLISHED`
 * link, which a version imported from files has none of.
 *
 * An error seen again loses its `FIXED`, and a later fix writes a new one. A
 * check that passes on the commit it failed on was luck: its `CAUSED` goes.
 *
 * A test is neither an error nor a use: a trial, a check's own run, a run
 * another run started, an app's preview. A journey plays on a strut of its
 * own (src/journeys/copy.ts), so nothing it does reaches this graph.
 */
import { createHash } from "node:crypto";
import { isPreviewLabel } from "../apps/files.js";
import { pullRequestAt } from "../git-hosts.js";
import type { PullRequestStatus } from "../steps/lib/git/_forge.js";
import type { RunStore } from "../store.js";
import type { GraphBackend } from "./backend.js";
import type { GraphTx } from "./engine.js";
import { composeNodeKey } from "./node-writer.js";
import { ERROR_TYPE } from "./seed-types.js";
import { getStrutSchema } from "./strut-schemas.js";
import { writeAnew } from "./write-anew.js";

const DAY_SECS = 24 * 60 * 60;
/** The days a later version must be used on, without the error, to have ended it. */
export const FIXED_AFTER_DAYS = 7;
/** The distinct errors one place holds. Any other is counted on one record, `REST`. */
export const ERRORS_PER_PLACE = 50;
const REST = "(other errors)";
/** The sample an error keeps of one occurrence. */
export const SAMPLE_MAX_CHARS = 4000;
const TITLE_MAX_CHARS = 140;

/** A job's node, made when the graph has none; null when there is no such
 *  job (projector.ts `jobNodeRef`). */
export type JobRefOf = (job: string) => Promise<string | null>;

const cap = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

// ── One error or two ────────────────────────────────────────────────────────

/** What is read of a message, and what is kept of its line: a page may send
 *  one of any length. Each pattern below reads a line once, whatever is in
 *  it: none may start again inside a stretch it has already given up on. */
const READ_MAX_CHARS = 4000;
const LINE_MAX_CHARS = 200;

const URL_TEXT = /\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s"'`<>)\]}]+/gi;
const EMAIL = /(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
/** Absolute, home or dotted: `/a/b`, `~/a`, `./a`, `C:\a`. Never the slash in `read/write` or `github/fetch-pr`. */
const PATH = /(?<![\w<>/\\.~-])(?:~|\.{1,2}|[A-Za-z]:)?[\\/][\w.@+~-]+(?:[\\/][\w.@+~-]*)*/g;
/** Relative, to a file with an extension: `src/a/b.ts`. */
const FILE = /(?<![\w.@+/-])(?:[\w.@+-]+\/)+[\w@+-]+(?:\.[A-Za-z]\w{0,4})+\b/g;
const UUID = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;
/** A word no person wrote: hex of 7 or more holding a digit and a letter (a
 *  commit), or 12 or more characters with two digits or more (a key, a
 *  request's id). */
const ID = /\b(?:(?=[0-9a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,}|(?=[A-Za-z_]*\d[A-Za-z_]*\d)(?=\d*[A-Za-z_])\w{12,})\b/gi;
/** Any number but an HTTP status (`HTTP 401`, `"status":500`), kept: 401 and 500 are two errors. */
const NUMBER = /((?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?)\W{0,4}[1-5]\d\d)(?!\w|[.,:]\d)|\d+(?:[.,:]\d+)*/gi;
/** Text in quotes. An apostrophe inside a word opens nothing (`can't`). */
const QUOTED = /"[^"\n]*"|`[^`\n]*`|(?<!\w)'[^'\n]*'(?!\w)|“[^“”\n]*”/g;

/** The first line of `message` that says something, without what differs
 *  between two occurrences of one error: URLs, emails, paths, ids, numbers
 *  and quoted values, each as a placeholder. A JSON object in it (a
 *  provider's error body) keeps its strings: they ARE the message. */
export function stripMessage(message: string): string {
  const line = message.slice(0, READ_MAX_CHARS).split(/[\r\n]+/).find((l) => /[\p{L}\p{N}]/u.test(l)) ?? "";
  const plain = (s: string) => s.replace(URL_TEXT, "<url>").replace(EMAIL, "<id>").replace(FILE, "<path>").replace(PATH, "<path>").replace(UUID, "<id>").replace(ID, "<id>").replace(NUMBER, (_, status?: string) => status ?? "<n>");
  const words = (s: string) => plain(s.replace(QUOTED, '"…"'));
  const json = line.search(/\{\s*"/);
  const end = line.lastIndexOf("}") + 1;
  const out = json < 0 ? words(line) : words(line.slice(0, json)) + (end > json ? plain(line.slice(json, end)) + words(line.slice(end)) : plain(line.slice(json)));
  return cap(out.replace(/\s+/g, " ").trim(), LINE_MAX_CHARS);
}

// ── Writing one ─────────────────────────────────────────────────────────────

interface Sighting {
  kind: "run" | "page" | "check";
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
  newest_version?: string;
  open_seen_at?: number;
  /** It has a `CAUSED`, a `FIXED`. */
  caused: boolean;
  fixed: boolean;
}

const HELD = ["ref_id", "error_message", "last_seen_at", "seen_count", "last_version", "newest_version", "open_seen_at"];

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

/** A row's own attributes: an absent one is null in what a graph returns. */
const present = <T>(row: unknown) => Object.fromEntries(Object.entries(row as Record<string, unknown>).filter(([, x]) => x != null)) as T;

/** Every error a place holds (`ERRORS_PER_PLACE` and one, at most). */
async function errorsAt(b: GraphBackend, place: string): Promise<HeldError[]> {
  const d = b.dialect;
  const at = d.node("e", ERROR_TYPE, { namespace: "$ns", error_place: "$place" });
  const params = { ns: b.namespace, place };
  const rows = await b.query(`MATCH ${at} WHERE ${d.live("e")} RETURN ${d.project("e", HELD)} AS e`, params);
  if (!rows.length) return [];
  const links = await b.query(`MATCH (x)-[r:CAUSED|FIXED]->${at} RETURN DISTINCT e.ref_id AS ref, ${d.edgeType("r")} AS edge`, params);
  const has = (ref: string, edge: string) => links.some((l) => l["ref"] === ref && l["edge"] === edge);
  return rows.map((r) => {
    const e = present<HeldError>(r["e"]);
    return { ...e, caused: has(e.ref_id, "CAUSED"), fixed: has(e.ref_id, "FIXED") };
  });
}

/** Which of a place's errors this is a sighting of: one it holds, a new one,
 *  or, in a place that is full, the one record for the rest. `first`: it is
 *  known never to have been seen before. */
function errorOf(here: HeldError[], s: Sighting): { s: Sighting; held?: HeldError; first: boolean; rest: boolean } {
  const line = stripMessage(s.message);
  const held = here.find((e) => e.error_message === line);
  const rest = here.find((e) => e.error_message === REST);
  if (held) return { s, held, first: false, rest: held === rest };
  if (here.length < ERRORS_PER_PLACE) return { s, first: !rest, rest: false };
  return { s: { ...s, message: REST, title: "Other errors" }, ...(rest ? { held: rest } : {}), first: false, rest: true };
}

/** Where the error keeps when each was written. */
const DATED = { CAUSED: "caused_at", FIXED: "fixed_at" } as const;

/** Take back every `edge` into an error. */
async function unlink(b: GraphBackend, edge: keyof typeof DATED, error: string, tx: GraphTx): Promise<void> {
  await tx.run(`MATCH (x)-[r:${edge}]->${b.dialect.node("e", ERROR_TYPE, { namespace: "$ns", ref_id: "$e" })} DELETE r`, { ns: b.namespace, e: error });
  await b.nodes.update(error, { remove: [DATED[edge]] }, { tx });
}

/** Write `edge` into an error from each of `from` that has none, dated on both. */
async function link(b: GraphBackend, edge: keyof typeof DATED, error: string, from: { by: string; how: string }[], at: number, tx: GraphTx): Promise<void> {
  const links = await b.edges.writeMany(from.map((c) => ({ edge, source_ref_id: c.by, target_ref_id: error, properties: { how: c.how, at } })), tx);
  if (links.some((l) => l.created)) await b.nodes.update(error, { set: { [DATED[edge]]: at } }, { tx });
}

/** The error as this sighting leaves it, `ABOUT` where it happened, no
 *  longer fixed, and what is known to have caused it, in one transaction. */
async function write(b: GraphBackend, s: Sighting, held: HeldError | undefined, about: string, causes: { by: string; how: string }[], open: Pick<HeldError, "newest_version" | "open_seen_at"> = {}): Promise<void> {
  await b.tx(async (tx) => {
    let ref = held?.ref_id;
    let known = causes;
    if (held && ref) {
      const newest = s.at >= held.last_seen_at;
      await b.nodes.update(ref, { set: { seen_count: held.seen_count + 1, ...(newest ? { last_seen_at: s.at, ...(s.version ? { last_version: s.version } : {}) } : {}), ...open } }, { tx });
      if (held.fixed) await unlink(b, "FIXED", ref, tx);
    } else {
      const message = stripMessage(s.message);
      const data = {
        error_key: createHash("sha256").update([s.place, message].join("\0")).digest("hex").slice(0, 32),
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
        ...open,
      };
      const w = await writeAnew(b, ERROR_TYPE, data, ["CAUSED", "FIXED"], tx);
      ref = w.ref;
      // One that was deleted, back again: this is not its first time.
      if (!w.created) known = [];
    }
    await b.edges.write({ edge: "ABOUT", source_ref_id: ref, target_ref_id: about }, tx);
    await link(b, "CAUSED", ref, known, s.at, tx);
  });
}

async function writeFix(b: GraphBackend, error: string, jobRef: string, how: string, at: number): Promise<void> {
  await b.tx((tx) => link(b, "FIXED", error, [{ by: jobRef, how }], at, tx));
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
  /** Its node's type. */
  type: string;
  ref_id: string;
  content_hash: string;
  version_label?: string;
  job?: string;
  published_at: number;
  /** Its first use that worked. */
  first_used_at?: number;
  /** The days (UTC) it was used on and worked, its first `FIXED_AFTER_DAYS`. */
  used_days?: string[];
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
     RETURN ${d.project("v", ["ref_id", "content_hash", "version_label", "job", "published_at", "first_used_at", "used_days"])} AS v`,
    { ns: b.namespace, name: t.name, ...(one !== undefined ? { one } : {}) },
  );
  return rows.map((r) => ({ ...present<Version>(r["v"]), type: version }));
}

const nearly = (at: number, start: number) => Math.abs(at - start) <= DAY_SECS;

/** Could another job's change be what happened when `v` came into use, at
 *  `start`? Its version of the same thing began within a day of it, or was
 *  published after `before`, the last version known to be otherwise, and no
 *  later than `v`, which then holds that change too. Or its version of a
 *  step or a workflow `v` uses came within that day. */
async function unclear(b: GraphBackend, versions: Version[], v: Version, before: Version | undefined, start: number): Promise<boolean> {
  const others = versions.filter((o) => o.job !== v.job);
  if (others.some((o) => nearly(o.first_used_at ?? o.published_at, start) || (o !== before && o.published_at <= v.published_at && o.published_at >= (before?.published_at ?? 0)))) return true;
  const d = b.dialect;
  const parts = await b.query(
    `MATCH ${d.node("v", v.type, { ref_id: "$v" })}-[:USES_STEP|DEPENDS_ON|USES_WORKFLOW]->(part)<-[:VERSION_OF]-(pv) RETURN DISTINCT ${d.project("pv", ["job", "published_at"])} AS pv`,
    { v: v.ref_id },
  );
  return parts.map((r) => present<Version>(r["pv"])).some((p) => p.job !== v.job && nearly(p.published_at, start));
}

/** The job whose version `v` brought an error never seen before, at `at`. */
async function causeOf(b: GraphBackend, versions: Version[], v: Version, at: number): Promise<string | undefined> {
  const used = v.first_used_at !== undefined && v.first_used_at <= at;
  const start = used ? v.first_used_at! : v.published_at;
  if (!v.job || !nearly(start, v.published_at) || !nearly(at, start)) return undefined;
  // A later version was in use already: people went back to this one.
  if (versions.some((o) => o.published_at > v.published_at && o.first_used_at !== undefined && o.first_used_at <= at)) return undefined;
  const [before] = versions.filter((o) => o.published_at < v.published_at && o.first_used_at !== undefined).sort((x, y) => y.published_at - x.published_at);
  return (await unclear(b, versions, v, before, start)) ? undefined : v.job;
}

/** The job whose version ended an error: `last` is the newest version it was
 *  ever seen in, `fix` the first one after it to be used. */
async function fixOf(b: GraphBackend, versions: Version[], last: Version, fix: Version, openSeenAt: number): Promise<string | undefined> {
  const start = fix.first_used_at!;
  const days = new Set(versions.filter((v) => v.published_at > last.published_at).flatMap((v) => v.used_days ?? []));
  if (!fix.job || days.size < FIXED_AFTER_DAYS || openSeenAt > start || !nearly(openSeenAt, start)) return undefined;
  return (await unclear(b, versions, fix, last, start)) ? undefined : fix.job;
}

/** The version after `last` that was used first. */
const nextUsed = (versions: Version[], last: Version) =>
  versions.filter((v) => v.published_at > last.published_at && v.first_used_at !== undefined).sort((x, y) => x.first_used_at! - y.first_used_at! || x.published_at - y.published_at)[0];

/** The thing was used at this version, and it worked: its first use and the
 *  days it was used on are kept on it, and an error of the thing that a
 *  later version ended gets its fix. */
async function used(b: GraphBackend, t: Thing, at: number, jobRef: JobRefOf): Promise<void> {
  const [current] = t.version ? await versionsOf(b, t, t.version) : [];
  if (!current) return;
  const days = current.used_days ?? [];
  const day = new Date(at * 1000).toISOString().slice(0, 10);
  const set = {
    ...(at < (current.first_used_at ?? Infinity) ? { first_used_at: at } : {}),
    ...(days.length < FIXED_AFTER_DAYS && !days.includes(day) ? { used_days: [...days, day] } : {}),
  };
  if (Object.keys(set).length) await b.nodes.update(current.ref_id, { set });

  const open = (await errorsAt(b, placeOf(t))).filter((e) => !e.fixed && e.newest_version && e.open_seen_at !== undefined && e.open_seen_at <= at);
  if (!open.length) return;
  const versions = await versionsOf(b, t);
  for (const e of open) {
    const last = versions.find((v) => labelOf(v) === e.newest_version);
    // One published since is another thing's, made under the name of one that was deleted.
    if (!last || last.published_at > e.open_seen_at!) continue;
    const fix = nextUsed(versions, last);
    if (fix) {
      const job = await fixOf(b, versions, last, fix, e.open_seen_at!);
      const by = job && (await jobRef(job));
      if (by) await writeFix(b, e.ref_id, by, "stopped after", at);
    } else if (current.published_at < last.published_at) {
      // People went back to a version from before it: that ended it, not whichever comes next.
      await b.nodes.update(e.ref_id, { remove: ["open_seen_at"] });
    }
  }
}

interface Failure {
  kind: "run" | "page";
  stepType?: string;
  message: string;
  sample: string;
  logRef: string;
  /** When it went wrong, epoch seconds. */
  at: number;
}

/** The thing failed, in a use of it that began at `usedAt`. */
async function failed(b: GraphBackend, t: Thing, usedAt: number, f: Failure, jobRef: JobRefOf): Promise<void> {
  const about = await thingRef(b, t);
  if (!about) return;
  const versions = await versionsOf(b, t);
  const v = versions.find((x) => x[TYPES[t.kind].by] === t.version);
  const { s, held, first, rest } = errorOf(await errorsAt(b, placeOf(t)), { ...f, place: placeOf(t), ...(v ? { version: labelOf(v) } : {}) });
  if (rest) return write(b, s, held, about, []);
  const job = first && v ? await causeOf(b, versions, v, f.at) : undefined;
  const by = job && (await jobRef(job));
  // How far up it was ever seen, and when it last was while nothing later
  // was in use. Seen at a version nobody knows, it may be at the latest.
  const was = versions.find((x) => labelOf(x) === held?.newest_version);
  const newest = v && (!held?.newest_version || (was && v.published_at > was.published_at)) ? v : was;
  const next = v && newest && nextUsed(versions, newest);
  const open = !next || next.first_used_at! > usedAt ? { open_seen_at: Math.max(usedAt, held?.open_seen_at ?? 0) } : {};
  await write(b, s, held, about, by ? [{ by, how: "first version" }] : [], { ...(newest ? { newest_version: labelOf(newest) } : {}), ...open });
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

/** A run's end: its error, or that its version was used, and the errors it
 *  did not have. A run stopped by hand says neither. */
export function noteRun(b: GraphBackend, run: EndedRun, jobRef: JobRefOf): Promise<void> {
  const t: Thing = { kind: "workflow", name: run.workflow, ...(run.version ? { version: run.version } : {}) };
  return inTurn(b, async () => {
    if (run.failure) {
      const { path, message, stack, ...f } = run.failure;
      const sample = `${path ? `${path}: ` : ""}${stack?.includes(message) ? stack : [message, stack].filter(Boolean).join("\n")}`;
      return failed(b, t, run.startedAt, { ...f, kind: "run", message, sample, logRef: `${run.workflow}/${run.runId}` }, jobRef);
    }
    if (run.success) await used(b, t, run.startedAt, jobRef);
  });
}

/** An app's page made a call that worked: the app was used, at this version. */
export function noteUse(b: GraphBackend, app: { name: string; version: string }, at: number, jobRef: JobRefOf): Promise<void> {
  return inTurn(b, () => used(b, { kind: "app", ...app }, at, jobRef));
}

/** The run key a page's crash report is kept under (app/report-error). */
export const CRASH_KEY = "step:app/report-error";

/** A kept crash report: an error of the app whose page sent it. None of a
 *  trial's, a check's or a load test's person's (`isTest`). */
export async function noteCrash(b: GraphBackend, store: Pick<RunStore, "getRunSummary">, runId: string, jobRef: JobRefOf, isTest: (actor: string) => boolean = () => false): Promise<void> {
  const s = await store.getRunSummary(CRASH_KEY, runId);
  const out = (s?.output ?? {}) as { message?: unknown; stack?: unknown };
  if (!s?.app || isPreviewLabel(s.app.version) || s.trial || s.origin === "verify" || (s.actor && isTest(s.actor)) || typeof out.message !== "string" || !out.message.trim()) return;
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
  /** When a job itself made the commit these checks are of (epoch seconds),
   *  and whether in a turn told to fix them; undefined when it did not, or
   *  nothing tells. */
  made: (job: string) => Promise<{ at: number; fixing: boolean } | undefined>;
}

/** What an error of a check says, and is known by. */
const checkMessage = (name: string) => `${name} failed`;

/** The job whose run first delivered this pull request, and its artifact;
 *  undefined when no run is known to have, or two did at once. */
async function firstDelivered(b: GraphBackend, url: string): Promise<{ job: string; ref: string } | undefined> {
  const d = b.dialect;
  const page = (u: string) => pullRequestAt(u)?.url ?? u;
  const rows = await b.query(
    `MATCH ${d.node("r", "StrutRun")}-[:DELIVERED]->${d.node("a", "StrutArtifact", { namespace: "$ns" })} WHERE a.url STARTS WITH $url AND ${d.live("a")}
     RETURN a.ref_id AS ref, a.job_id AS job, a.url AS url, r.started_at AS at`,
    { ns: b.namespace, url: page(url) },
  );
  const [first, ...more] = rows.filter((r) => page(r["url"] as string) === page(url)).sort((x, y) => Number(x["at"]) - Number(y["at"]));
  if (!first || more.some((r) => r["job"] !== first["job"] && Number(r["at"]) === Number(first["at"]))) return undefined;
  return { job: first["job"] as string, ref: first["ref"] as string };
}

/**
 * A pull request's checks, once none runs. Failed: an error of the pull
 * request for each check; read again (the pass reads it every few minutes),
 * the same failure is not counted twice: a new one is on another commit, or
 * finished later. Passed, on the commit it was last seen failing on: luck,
 * so what was blamed for it is taken back and nothing fixed it. All green:
 * the job that made this commit in its fix turn fixed the errors whose check
 * passed.
 */
export function noteChecks(b: GraphBackend, r: ChecksRead, jobRef: JobRefOf): Promise<void> {
  const { status } = r;
  if (status.counts.running > 0 || status.state === "closed") return Promise.resolve();
  const now = Math.floor(Date.now() / 1000);
  const commit = status.headSha.slice(0, 7);
  // Shards of one check (`test (1/4)`) are one: the last of them to finish.
  const checks = (want: string) => {
    const out = new Map<string, { name: string; url?: string; at?: number }>();
    for (const c of status.checks) {
      if (c.status !== want) continue;
      const key = stripMessage(checkMessage(c.name));
      const t = Date.parse(c.finishedAt ?? "");
      const at = Number.isNaN(t) ? undefined : Math.floor(t / 1000);
      const had = out.get(key);
      if (!had || (at ?? 0) > (had.at ?? 0)) out.set(key, { name: c.name, ...(c.url ? { url: c.url } : {}), ...(at !== undefined ? { at } : {}) });
    }
    return out;
  };
  const failing = checks("failed");
  const passed = checks("passed");
  for (const key of failing.keys()) passed.delete(key);
  return inTurn(b, async () => {
    const here = await errorsAt(b, status.url);
    const passes = here.filter((e) => e.caused && passed.has(e.error_message));
    for (const e of passes) if (e.last_version === commit) await b.tx((tx) => unlink(b, "CAUSED", e.ref_id, tx));

    if (status.counts.failed === 0) {
      const green = passes.filter((e) => !e.fixed && e.last_version !== commit);
      const made = green.length ? await r.made(r.job) : undefined;
      const fixed = made?.fixing ? green.filter((e) => made.at >= e.last_seen_at) : [];
      const by = fixed.length ? await jobRef(r.job) : null;
      if (by) for (const e of fixed) await writeFix(b, e.ref_id, by, "check", passed.get(e.error_message)!.at ?? now);
      return;
    }
    if (status.state === "merged") return;
    let blamed: { pr: string; causes: { by: string; how: string }[] } | undefined;
    for (const c of failing.values()) {
      const message = checkMessage(c.name);
      const where = `${message} on ${status.repo}#${status.number}`;
      const { s, held, rest } = errorOf(await errorsAt(b, status.url), { kind: "check", place: status.url, message, title: where, sample: `${where}, at ${status.headSha}${c.url ? `\n${c.url}` : ""}`, at: c.at ?? now, version: commit });
      const again = held?.last_version === commit;
      if (held && again && !(c.at !== undefined && c.at > held.last_seen_at)) continue;
      if (!blamed) {
        const first = await firstDelivered(b, status.url);
        const pr = first?.ref ?? (await b.reader.getNodeByKey("StrutArtifact", composeNodeKey(getStrutSchema("StrutArtifact")!, { job_id: r.job, artifact_id: r.artifact })))?.ref_id;
        if (!pr) return;
        const job = first && (await r.made(first.job)) ? await jobRef(first.job) : null;
        blamed = { pr, causes: [pr, ...(job ? [job] : [])].map((by) => ({ by, how: "check" })) };
      }
      await write(b, s, held, blamed.pr, again || rest ? [] : blamed.causes);
    }
  });
}
