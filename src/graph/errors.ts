/**
 * What went wrong, and what caused and fixed it (plans/organization-memory.md
 * §4.2). One `Error` per DISTINCT error, never one per occurrence: the same
 * place and the same first line (or the JSON it holds) once numbers, ids,
 * paths and quoted values are out of it (`stripMessage`), at most
 * `ERRORS_PER_PLACE` a place and one more for the rest. Code writes each one where strut already handles the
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
 *     and came within a day of the first use of the version it happened in;
 *     when it is itself that first use, within a day of the publish. No run
 *     (or crash report) from before the version said the same (`Before`).
 *   - FIXED `stopped after` (`fixOf`): it was still happening within
 *     `STILL_SECS` before the next version's first use, and since then a
 *     later version was used on `FIXED_AFTER_DAYS` days without it, over as
 *     many full days, and longer than it ever stayed away before
 *     (`longest_gap`). Decided when the thing is used, so nothing has to look
 *     on a clock.
 *   - Neither when another job may be the one: its version of the same thing,
 *     or of a step or workflow that thing uses, came at the same time, or was
 *     published just before and never used.
 *   - No fix for one that stopped by itself: the same version of the workflow
 *     ran again and worked, or people made an older version live again.
 *   - CAUSED `check`: the check failed on that pull request; and on its job,
 *     the first that delivered it, when that job made the commit that failed
 *     and it had not failed on one before.
 *   - FIXED `check`: the job made the commit that turned the checks green, in
 *     a turn told to fix them. A person's commit credits nobody, and nor does
 *     one with no change of its own (`madeAt`, src/pr-checks.ts).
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
/** How long before the next version's first use an error may last have been
 *  seen to be one still happening then: a nightly run's, with room to spare. */
const STILL_SECS = 1.5 * DAY_SECS;
/** The distinct errors one place holds. A new one takes the place of the
 *  oldest seen once; with none, it is counted on one record, `REST`. */
export const ERRORS_PER_PLACE = 50;
/** The failures from before a version that are read for an error's words. */
const LOOK_BACK = 500;
const REST = "(other errors)";
/** The sample an error keeps of one occurrence. */
export const SAMPLE_MAX_CHARS = 4000;
const TITLE_MAX_CHARS = 140;

/** A job's node, made when the graph has none; null when there is no such
 *  job (projector.ts `jobNodeRef`). */
export type JobRefOf = (job: string) => Promise<string | null>;

/** Cut to `max`, on a whole character: half of one (an emoji's) is not kept
 *  as it was written, and would match nothing again. */
const cap = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s).replace(/\p{Cs}/gu, "");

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

/** Where a JSON object, or a list of them, begins. */
const JSON_START = /(?:\[\s*)?\{\s*"/;
/** What an error's JSON says of it: each `message`, the `path` it is about (a
 *  Zod issue's), its `type`, and an HTTP status. */
const SAYS = /"(?:(message|path|type)"\s*:\s*("(?:[^"\\\n]|\\.)*"|\[[^[\]]*\])|(status)(?:_?code)?"\s*:\s*([1-5]\d\d)\b)/gi;

const plain = (s: string) => s.replace(URL_TEXT, "<url>").replace(EMAIL, "<id>").replace(FILE, "<path>").replace(PATH, "<path>").replace(UUID, "<id>").replace(ID, "<id>").replace(NUMBER, (_, status?: string) => status ?? "<n>");
const words = (s: string) => plain(s.replace(QUOTED, '"…"'));
/** The lines that say something. */
const linesOf = (s: string) => s.split(/[\r\n]+/).filter((l) => /[\p{L}\p{N}]/u.test(l));

/** The end of the JSON that begins at `from`: of the text, when it is cut off. */
function jsonEnd(text: string, from: number): number {
  let depth = 0;
  for (let i = from, quoted = false; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
  }
  return text.length;
}

/** What a JSON text says went wrong, each thing once; "" when it says none. */
function said(json: string): string {
  const out = new Set<string>();
  let about = "";
  for (const [, key, value, , status] of json.matchAll(SAYS)) {
    let v: unknown = status ? `status ${status}` : value;
    try {
      if (value) v = JSON.parse(value);
    } catch {
      // not JSON after all: as it is written
    }
    const text = Array.isArray(v) ? plain(v.join(".")) : words(linesOf(String(v))[0] ?? "");
    if (key?.toLowerCase() === "path") about = text;
    else if (text) {
      out.add(about ? `${about}: ${text}` : text);
      about = "";
    }
  }
  if (about) out.add(about);
  return [...out].join("; ");
}

/** The first line of `message` that says something, without what differs
 *  between two occurrences of one error: URLs, emails, paths, ids, numbers
 *  and quoted values, each as a placeholder. JSON that begins on that line,
 *  or under one that ends in a colon, is read whole: what it says (`said`),
 *  else its strings, are the message. */
export function stripMessage(message: string): string {
  const text = message.slice(0, READ_MAX_CHARS);
  const json = text.search(JSON_START);
  const head = json < 0 ? text : text.slice(0, json);
  const [line = "", ...more] = linesOf(head);
  let out = words(line);
  if (json >= 0 && !more.length && (!line || head.endsWith(line) || /:\s*$/.test(line))) {
    const end = jsonEnd(text, json);
    const body = text.slice(json, end);
    out += ` ${said(body) || plain(body)}${words(text.slice(end).split(/[\r\n]/)[0]!)}`;
  }
  return cap(out.replace(/[\s\x00-\x1f]+/g, " ").trim(), LINE_MAX_CHARS);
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

/** Display name for an `Error` node: its `title`, falling back to `error_key`
 *  when `title` is missing or empty. */
export function errorName(title: string | undefined, errorKey: string): string {
  const trimmed = title?.trim();
  return trimmed ? title! : errorKey;
}

interface HeldError {
  ref_id: string;
  error_key: string;
  title?: string;
  error_message: string;
  last_seen_at: number;
  seen_count: number;
  last_version?: string;
  /** The newest version it was seen in, and when it last was while nothing
   *  newer was in use: absent once no later version can have ended it. */
  newest_version?: string;
  open_seen_at?: number;
  /** The longest it stayed away before it came back, in seconds. */
  longest_gap?: number;
  /** When its `CAUSED` and its `FIXED` were written: absent while it has none. */
  caused_at?: number;
  fixed_at?: number;
}

const HELD = ["ref_id", "error_key", "title", "error_message", "last_seen_at", "seen_count", "last_version", "newest_version", "open_seen_at", "longest_gap", "caused_at", "fixed_at"];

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

/** The errors a place holds (`ERRORS_PER_PLACE` and one, at most); with
 *  `openAt`, the ones a later version may have ended by then, in one read. */
async function errorsAt(b: GraphBackend, place: string, openAt?: number): Promise<HeldError[]> {
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${d.node("e", ERROR_TYPE, { namespace: "$ns", error_place: "$place" })} WHERE ${d.live("e")}${openAt === undefined ? "" : " AND e.fixed_at IS NULL AND e.open_seen_at <= $openAt"} RETURN ${d.project("e", HELD)} AS e`,
    { ns: b.namespace, place, ...(openAt !== undefined ? { openAt } : {}) },
  );
  return rows.map((r) => present<HeldError>(r["e"]));
}

/** The oldest of a place's errors that was seen once and that nothing live links
 *  to (including `(:Cause)-[:CAUSED]->(:Error)`): the one a new error takes the place of. */
async function forgettable(b: GraphBackend, here: HeldError[]): Promise<string | undefined> {
  const once = here.filter((e) => e.seen_count === 1 && e.error_message !== REST).sort((x, y) => x.last_seen_at - y.last_seen_at);
  if (!once.length) return undefined;
  const d = b.dialect;
  const linked = await b.query(
    `MATCH (x)-[r]->${d.node("e", ERROR_TYPE)} WHERE e.ref_id IN $refs AND ${d.live("x")} AND ${d.edgeLive("r")} RETURN DISTINCT e.ref_id AS ref`,
    { refs: once.map((e) => e.ref_id) },
  );
  return once.find((e) => !linked.some((l) => l["ref"] === e.ref_id))?.ref_id;
}

/** Which of a place's errors this is a sighting of. */
interface Known {
  s: Sighting;
  /** One it holds. */
  held?: HeldError;
  /** A new one, known never to have been seen before. */
  first: boolean;
  /** The one record for any other, in a place that is full. */
  rest: boolean;
  /** The one a new error takes the place of. */
  instead?: string;
}

async function errorOf(b: GraphBackend, here: HeldError[], s: Sighting): Promise<Known> {
  const line = stripMessage(s.message);
  const held = here.find((e) => e.error_message === line);
  const rest = here.find((e) => e.error_message === REST);
  if (held) return { s, held, first: false, rest: held === rest };
  const instead = here.length < ERRORS_PER_PLACE ? undefined : await forgettable(b, here);
  if (here.length < ERRORS_PER_PLACE || instead) return { s, first: !rest, rest: false, ...(instead ? { instead } : {}) };
  return { s: { ...s, message: REST, title: "Other errors" }, ...(rest ? { held: rest } : {}), first: false, rest: true };
}

/** Where the error keeps when each was written. */
const DATED = { CAUSED: "caused_at", FIXED: "fixed_at" } as const;
/** Source node types whose `CAUSED` edges `errors.ts` manages (never `Cause`). */
const ERROR_CAUSED_SOURCES = ["StrutJob", "StrutArtifact"] as const;

type ErrorRef = Pick<HeldError, "ref_id" | "error_key" | "title">;

/** Take back every `edge` into an error managed by `errors.ts`. */
async function unlink(b: GraphBackend, edge: keyof typeof DATED, error: ErrorRef, tx: GraphTx): Promise<void> {
  const sourceFilter = edge === "CAUSED" ? ` WHERE ${b.dialect.isType("x", ERROR_CAUSED_SOURCES)}` : "";
  await tx.run(
    `MATCH (x)-[r:${edge}]->${b.dialect.node("e", ERROR_TYPE, { namespace: "$ns", ref_id: "$e" })}${sourceFilter} DELETE r`,
    { ns: b.namespace, e: error.ref_id },
  );
  await b.nodes.update(error.ref_id, { set: { name: errorName(error.title, error.error_key) }, remove: [DATED[edge]] }, { tx });
}

/** Write `edge` into an error from each of `from` that has none, dated on both. */
async function link(b: GraphBackend, edge: keyof typeof DATED, error: ErrorRef, from: { by: string; how: string }[], at: number, tx: GraphTx): Promise<void> {
  const links = await b.edges.writeMany(from.map((c) => ({ edge, source_ref_id: c.by, target_ref_id: error.ref_id, properties: { how: c.how, at } })), tx);
  if (links.some((l) => l.created)) await b.nodes.update(error.ref_id, { set: { name: errorName(error.title, error.error_key), [DATED[edge]]: at } }, { tx });
}

/** The error as this sighting leaves it, `ABOUT` where it happened, no
 *  longer fixed, and what is known to have caused it, in one transaction. */
async function write(b: GraphBackend, { s, held, instead }: Known, about: string, causes: { by: string; how: string }[], open: Pick<HeldError, "newest_version" | "open_seen_at"> = {}): Promise<void> {
  await b.tx(async (tx) => {
    let error: ErrorRef;
    let known = causes;
    if (held) {
      error = held;
      const gap = s.at - held.last_seen_at;
      const latest = gap < 0 ? {} : { last_seen_at: s.at, longest_gap: Math.max(gap, held.longest_gap ?? 0), ...(s.version ? { last_version: s.version } : {}) };
      await b.nodes.update(held.ref_id, { set: { name: errorName(held.title, held.error_key), seen_count: held.seen_count + 1, ...latest, ...open } }, { tx });
      if (held.fixed_at !== undefined) await unlink(b, "FIXED", held, tx);
    } else {
      if (instead) await b.nodes.deleteNode(instead, { reason: "a new error took its place", tx });
      const message = stripMessage(s.message);
      const error_key = createHash("sha256").update([s.place, message].join("\0")).digest("hex").slice(0, 32);
      const title = cap(s.title ?? message, TITLE_MAX_CHARS);
      const data = {
        error_key,
        name: errorName(title, error_key),
        title,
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
      error = { ref_id: w.ref, error_key, title };
      // One that was deleted, back again: this is not its first time.
      if (!w.created) known = [];
    }
    await b.edges.write({ edge: "ABOUT", source_ref_id: error.ref_id, target_ref_id: about }, tx);
    await link(b, "CAUSED", error, known, s.at, tx);
  });
}

async function writeFix(b: GraphBackend, error: ErrorRef, jobRef: string, how: string, at: number): Promise<void> {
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

/** The content hash of the version that is live. */
async function liveHash(b: GraphBackend, t: Thing): Promise<string | undefined> {
  const d = b.dialect;
  const [row] = await b.query(`MATCH ${d.node("t", TYPES[t.kind].type, { namespace: "$ns", name: "$name" })} WHERE ${d.live("t")} RETURN t.active_version AS hash LIMIT 1`, { ns: b.namespace, name: t.name });
  return row?.["hash"] as string | undefined;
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
/** When a version came: its first use, or its publish while it has none. */
const cameAt = (v: Version) => v.first_used_at ?? v.published_at;

type Part = Pick<Version, "job" | "published_at">;

/** Every version of each step and workflow `v` uses. */
async function partsOf(b: GraphBackend, v: Version): Promise<Part[]> {
  const rows = await b.query(
    `MATCH ${b.dialect.node("v", v.type, { ref_id: "$v" })}-[:USES_STEP|DEPENDS_ON|USES_WORKFLOW]->(part)<-[:VERSION_OF]-(pv) RETURN DISTINCT ${b.dialect.project("pv", ["job", "published_at"])} AS pv`,
    { v: v.ref_id },
  );
  return rows.map((r) => present<Part>(r["pv"]));
}

/** Did another job than `v`'s change one of its parts in this time? */
const changed = (parts: Part[], v: Version, from: number, to: number) => parts.some((p) => p.job !== v.job && p.published_at >= from && p.published_at <= to);

/** Did the thing go wrong with the same words before this time? */
type Before = (line: string, time: number) => Promise<boolean>;

/** The job whose version `v` brought an error never seen before, at `at`;
 *  `here` is every error the thing had. */
async function causeOf(b: GraphBackend, versions: Version[], v: Version, here: HeldError[], at: number, line: string, before: Before): Promise<string | undefined> {
  const start = v.first_used_at !== undefined && v.first_used_at <= at ? v.first_used_at : v.published_at;
  if (!v.job || !nearly(at, start)) return undefined;
  // A later version was in use already, whether it worked or only failed:
  // people went back to this one.
  if (versions.some((o) => o.published_at > v.published_at && ((o.first_used_at ?? Infinity) <= at || here.some((e) => e.newest_version === labelOf(o))))) return undefined;
  // Another job's came the same day, or since the last one known to do
  // without the error: `v` holds that change too.
  const [last] = versions.filter((o) => o.published_at < v.published_at && o.first_used_at !== undefined).sort((x, y) => y.published_at - x.published_at);
  if (versions.some((o) => o.job !== v.job && (nearly(cameAt(o), start) || (o !== last && o.published_at <= v.published_at && o.published_at >= (last?.published_at ?? 0))))) return undefined;
  if (changed(await partsOf(b, v), v, Math.min(v.published_at, start) - DAY_SECS, start + DAY_SECS)) return undefined;
  return (await before(line, v.published_at)) ? undefined : v.job;
}

/** The job whose version ended an error: `last` is the newest version it was
 *  ever seen in, `fix` the first one after it to be used. Undefined while it
 *  is too early to say, null when nobody ever can. */
async function fixOf(versions: Version[], last: Version, fix: Version, e: HeldError, at: number, parts: (v: Version) => Promise<Part[]>): Promise<string | null | undefined> {
  const start = fix.first_used_at!;
  const seen = e.open_seen_at!;
  // It may have been away as long as it ever was, and not over: until then,
  // whatever another job changes may be what ended it.
  const gap = Math.max(DAY_SECS, e.longest_gap ?? 0);
  const later = versions.filter((o) => o.published_at > last.published_at);
  if (!fix.job || seen > start || start - seen > STILL_SECS) return null;
  if (later.some((o) => o.job !== fix.job && (o.published_at <= fix.published_at || cameAt(o) <= start + gap))) return null;
  const days = new Set(later.flatMap((v) => v.used_days ?? []));
  if (days.size < FIXED_AFTER_DAYS || at - start < FIXED_AFTER_DAYS * DAY_SECS || at - start <= gap) return undefined;
  return changed(await parts(fix), fix, Math.min(fix.published_at, seen, start - DAY_SECS), start + gap) ? null : fix.job;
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

  const open = await errorsAt(b, placeOf(t), at);
  if (!open.length) return;
  const versions = await versionsOf(b, t);
  const read = new Map<Version, Promise<Part[]>>();
  const parts = (v: Version) => read.get(v) ?? read.set(v, partsOf(b, v)).get(v)!;
  const older = open.some((e) => current.published_at < (versions.find((v) => labelOf(v) === e.newest_version)?.published_at ?? 0));
  const back = older && (await liveHash(b, t)) === current.content_hash;
  for (const e of open) {
    const last = versions.find((v) => labelOf(v) === e.newest_version);
    const fix = last && nextUsed(versions, last);
    const over =
      // That version is gone, or is another thing's, made under the name of one that was deleted.
      !last || last.published_at > e.open_seen_at! ||
      // It stopped by itself: what failed works again, unchanged. A page's call says nothing of its crash.
      (t.kind === "workflow" && current.ref_id === last.ref_id && at >= e.last_seen_at) ||
      // People went back to a version from before it: that ended it, not whichever comes next.
      (back && !fix && current.published_at < last.published_at);
    const job = over ? null : fix && (await fixOf(versions, last, fix, e, at, parts));
    if (job === undefined) continue;
    const by = job && (await jobRef(job));
    if (by) await writeFix(b, e, by, "stopped after", at);
    else await b.nodes.update(e.ref_id, { set: { name: errorName(e.title, e.error_key) }, remove: ["open_seen_at"] });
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
async function failed(b: GraphBackend, t: Thing, usedAt: number, f: Failure, jobRef: JobRefOf, before: Before): Promise<void> {
  const about = await thingRef(b, t);
  if (!about) return;
  const versions = await versionsOf(b, t);
  const v = versions.find((x) => x[TYPES[t.kind].by] === t.version);
  const here = await errorsAt(b, placeOf(t));
  const known = await errorOf(b, here, { ...f, place: placeOf(t), ...(v ? { version: labelOf(v) } : {}) });
  const { held } = known;
  if (known.rest) return write(b, known, about, []);
  const job = known.first && v ? await causeOf(b, versions, v, here, f.at, stripMessage(f.message), before) : undefined;
  const by = job && (await jobRef(job));
  // How far up it was ever seen, and when it last was while nothing later
  // was in use. Seen at a version nobody knows, it may be at the latest.
  const was = versions.find((x) => labelOf(x) === held?.newest_version);
  const newest = v && (!held?.newest_version || (was && v.published_at > was.published_at)) ? v : was;
  const next = v && newest && nextUsed(versions, newest);
  const open = !next || next.first_used_at! > usedAt ? { open_seen_at: Math.max(usedAt, held?.open_seen_at ?? 0) } : {};
  await write(b, known, about, by ? [{ by, how: "first version" }] : [], { ...(newest ? { newest_version: labelOf(newest) } : {}), ...open });
}

/** What a workflow's failed runs said before a time, in the graph since long
 *  before any `Error` was: its last `LOOK_BACK`. */
const runsBefore = (b: GraphBackend, workflow: string): Before => async (line, time) => {
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${d.node("r", "StrutRun", { namespace: "$ns", workflow_name: "$workflow" })} WHERE ${d.live("r")} AND r.error_message IS NOT NULL AND r.started_at < $time
     RETURN left(r.error_message, ${READ_MAX_CHARS}) AS message ORDER BY r.started_at DESC LIMIT ${LOOK_BACK}`,
    { ns: b.namespace, workflow, time },
  );
  return rows.some((r) => stripMessage(r["message"] as string) === line);
};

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
      return failed(b, t, run.startedAt, { ...f, kind: "run", message, sample, logRef: `${run.workflow}/${run.runId}` }, jobRef, runsBefore(b, run.workflow));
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
 *  trial's, a check's or a load test's person's (`isTest`), nor of a page
 *  strut's own browser opened (`app.use`). */
export async function noteCrash(b: GraphBackend, store: Pick<RunStore, "getRunSummary" | "listRuns">, runId: string, jobRef: JobRefOf, isTest: (actor: string) => boolean = () => false): Promise<void> {
  const s = await store.getRunSummary(CRASH_KEY, runId);
  const out = (s?.output ?? {}) as { message?: unknown; stack?: unknown };
  if (!s?.app || isPreviewLabel(s.app.version) || s.trial || s.app.use === false || s.origin === "verify" || (s.actor && isTest(s.actor)) || typeof out.message !== "string" || !out.message.trim()) return;
  const { message, stack } = out;
  const at = Math.floor(Date.parse(s.startedAt) / 1000);
  const sample = typeof stack === "string" && stack.includes(message) ? stack : [message, stack].filter((x) => typeof x === "string" && x).join("\n");
  // The reports kept since long before any `Error` was, newest first.
  const before: Before = async (line, time) => {
    for (const id of (await store.listRuns(CRASH_KEY)).slice(0, LOOK_BACK)) {
      const was = await store.getRunSummary(CRASH_KEY, id);
      const said = (was?.output as { message?: unknown } | undefined)?.message;
      if (was?.app?.name === s.app!.name && Date.parse(was.startedAt) < time * 1000 && typeof said === "string" && stripMessage(said) === line) return true;
    }
    return false;
  };
  return inTurn(b, () => failed(b, { kind: "app", name: s.app!.name, version: s.app!.version }, at, { kind: "page", message, sample, logRef: `${CRASH_KEY}/${runId}`, at }, jobRef, before));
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
    const passes = here.filter((e) => e.caused_at !== undefined && passed.has(e.error_message));
    for (const e of passes) if (e.last_version === commit) await b.tx((tx) => unlink(b, "CAUSED", e, tx));

    if (status.counts.failed === 0) {
      const green = passes.filter((e) => e.fixed_at === undefined && e.last_version !== commit);
      const made = green.length ? await r.made(r.job) : undefined;
      const fixed = made?.fixing ? green.filter((e) => made.at >= e.last_seen_at) : [];
      const by = fixed.length ? await jobRef(r.job) : null;
      if (by) for (const e of fixed) await writeFix(b, e, by, "check", passed.get(e.error_message)!.at ?? now);
      return;
    }
    if (status.state === "merged") return;
    let blamed: { pr: string; causes: { by: string; how: string }[] } | undefined;
    for (const c of failing.values()) {
      const message = checkMessage(c.name);
      const where = `${message} on ${status.repo}#${status.number}`;
      const known = await errorOf(b, await errorsAt(b, status.url), { kind: "check", place: status.url, message, title: where, sample: `${where}, at ${status.headSha}${c.url ? `\n${c.url}` : ""}`, at: c.at ?? now, version: commit });
      const { held } = known;
      const again = held?.last_version === commit;
      if (held && again && !(c.at !== undefined && c.at > held.last_seen_at)) continue;
      if (!blamed) {
        const first = await firstDelivered(b, status.url);
        const pr = first?.ref ?? (await b.reader.getNodeByKey("StrutArtifact", composeNodeKey(getStrutSchema("StrutArtifact")!, { job_id: r.job, artifact_id: r.artifact })))?.ref_id;
        if (!pr) return;
        const job = first && (await r.made(first.job)) ? await jobRef(first.job) : null;
        blamed = { pr, causes: [pr, ...(job ? [job] : [])].map((by) => ({ by, how: "check" })) };
      }
      // One it has a cause for was failing before this commit.
      await write(b, known, blamed.pr, again || known.rest || held?.caused_at !== undefined ? [] : blamed.causes);
    }
  });
}
