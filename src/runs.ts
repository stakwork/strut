/**
 * RUNS as a capability (plans/apps.md §5): what the `run/*` lib steps are
 * thin over — list, read, launch and cancel runs, read a workflow's
 * contract, one of a run's files and one of its agents' transcripts — the
 * same layers the HTTP routes call (`GET …/runs`, `GET …/runs/:runId`,
 * `…/events`, `…/artifacts`, `…/transcripts/<path>`, `POST …/run`,
 * `…/cancel`), one implementation. `createStrut` builds it into
 * `ctx.services.runs` (the launcher, the controllers and the artifact
 * resolver live there); this module is the contract and the pure parts: the
 * list filter, the event cap, the file result, the transcript cap.
 *
 * Unsealed, unlike the `meta/*` twins (EVOLVE_SPEC §6): grantable to an
 * agent as `agentTools: ["run/*"]`, and what an APP reaches through
 * `step_run` on its `grants.workflows` — the kit's `useRuns`, `useRun`,
 * `useRunEvents`, `useTranscript`, `useLaunch`, `useCancel` and
 * `useWorkflow` name these steps (kit/src/hooks.ts). A sealed workflow (a
 * grading harness) is still refused by name: the steps are a model's door.
 */
import type { AppRef, McpServer, PeerOpen, RunEvent, RunSummary, RunTrial } from "./core.js";
import type { ArtifactRef } from "./artifact-refs.js";
import type { AuthoringCapability } from "./authoring.js";
import type { AttachmentInput } from "./ai/attachments.js";
import { slimEvent } from "./run-step.js";
import { localRuns, type PartialRunSummary, type RunStore } from "./store.js";
import type { Provenance, ProvenanceSubject } from "./provenance.js";

/** `run/list`'s filter: one workflow's runs, or — `job` alone — a job's
 *  runs across every workflow it ran (its record's run lines). */
export interface RunListQuery {
  workflow?: string;
  /** Newest first; default 50, at most 500. A filter looks through the
   *  newest `RUN_LIST_SCAN_MAX` runs, no further. */
  limit?: number;
  /** `success | error | cancelled`, or a live state (`running`, `paused`). */
  status?: string;
  /** Runs launched at or after this moment (ISO, or ms since the epoch) —
   *  a resumed run by its first launch (`launchedAt`). */
  since?: string | number;
  /** Runs an automation fired, by its id. */
  automation?: string;
  /** Runs launched under a job. */
  job?: string;
  /** Public runs one visit launched (plans/paid-runs.md §10): the visit's
   *  hash. Set by the visitor's door alone (src/public-surface.ts
   *  `visitorRuns`), never from a step's config. */
  visitor?: string;
  /** Runs one actor launched: a signed-in visitor's own (plans/app-repos.md
   *  §5.1). Set by the visitor's door alone, never from a step's config. */
  actor?: string;
  /** A trial's runs too (`leftOutTrial`): left out without it. */
  trials?: boolean;
}

/** One row of `run/list`: the summary without its payloads (`input`,
 *  `output`, `stepCounts` — `run/get` has them), plus the resolved
 *  deliverables, so a list draws a run's status, cost and links alone. */
export type RunListEntry = Omit<RunSummary, "input" | "output" | "stepCounts"> & {
  artifacts?: ArtifactRef[];
};

/** What `run/get` returns: the summary, whole, with its deliverables
 *  resolved; a run still in flight comes as the partial summary its log
 *  gives (`partial: true`, store.ts) with a live `status`. */
export type RunGetResult = (RunSummary | PartialRunSummary) & { artifacts?: ArtifactRef[] };

export interface RunLaunchQuery {
  workflow: string;
  input?: unknown;
  params?: Record<string, unknown>;
  /** Launch under a job (`POST …/run { job }`); `title` names it. */
  job?: string;
  title?: string;
  /** Dedupe in flight (§5.1): a run of this workflow launched under the
   *  same key and still running is returned instead of a second launch. */
  key?: string;
  /** Files for the run (`POST …/run { attachments }`'s shape and caps,
   *  src/ai/attachments.ts): saved under the run's artifacts, never in
   *  `input`, which `run.start` keeps for good. */
  attachments?: AttachmentInput[];
  /** The conversation a JOB turn belongs to (`POST …/run { conversation }`,
   *  plans/jamie-app.md §1.2): its wake goes there when the turn ends.
   *  A page names one: strut's own app one its viewer may continue (§2.2),
   *  a package's one of its own chats with them. A captcha's answer is a
   *  job turn the page launches. */
  conversation?: string;
  /** A new chat's first turn: the graph node the chat is about, linked as
   *  the person when strut writes the chat's record (src/about.ts). A
   *  page's own call alone; a chat already on file keeps its links. */
  about?: string;
  /** Wake the chat this turn is in when a job it starts ends (src/wake.ts):
   *  a package page's to ask for. Strut's own app always does. */
  wake?: boolean;
}

/** Who is launching, and for what — from the calling step's context. */
/** Who is asking: the step's actor, and the app a page's call is for
 *  (`ctx.app`). A SEALED workflow a person granted that app
 *  (src/apps/grants.ts) opens to it — and only to the runs the app launched
 *  for this same actor: a sealed workflow's runs are its people's. */
export interface RunCaller {
  actor?: string;
  app?: AppRef;
  /** The host the call came through (`ctx.host.name`). A paired device's
   *  (`device`, src/devices.ts) reaches only the runs it launched, sealed
   *  or not: one robot never reads or cancels another's. */
  host?: string;
  /** An admin of this server asks (`isAdmin`, src/proposals.ts). Read by
   *  `cancel` alone: a run a paired device launched is cancelled by that
   *  device, an admin, or a caller with no actor (the key, an automation). */
  admin?: boolean;
  /** The asking run is a trial (`ctx.trial`, set by the runner's
   *  `bindTrial`): so is the run it launches, and with a `cut` it reads only
   *  the runs of then and its own (`runSeen`). */
  trial?: RunTrial;
  /** With `trial`: the asking run's job, each sample's own. */
  trialJob?: string;
  /** The asking run's Concept branch (`ctx.branch`): a workflow is the
   *  version it is at there, and a run it launches is on it too
   *  (src/branches.ts). */
  branch?: string;
}

export interface RunLaunchBy extends RunCaller {
  principal?: string;
  /** The caller's MCP servers, handed on (`ctx.mcp`). */
  mcp?: McpServer[];
}

export interface RunLaunchResult {
  runId: string;
  /** The in-flight run launched under the same `key` (§5.1): nothing new ran. */
  existing?: true;
}

export interface WorkflowInfo {
  name: string;
  description?: string;
  category?: string;
  activeVersion?: string;
  /** The workflow's `input:` block, when it declares one. */
  input?: Record<string, unknown>;
  /** The `params` defaults. */
  params?: Record<string, unknown>;
  sealed?: true;
  peer?: PeerOpen;
}

/** One file of a run (`run/files`): text as text, anything else as base64,
 *  capped — a page cannot fetch a URL (§9), so the bytes come through the
 *  tool. */
export interface RunFile {
  path: string;
  mediaType: string;
  /** The file's size on disk. */
  bytes: number;
  text?: string;
  base64?: string;
  /** The content was cut at the cap (`RUN_FILE_MAX_BYTES`). */
  truncated?: true;
}

/** One agent's transcript (`run/transcript`): what `GET
 *  …/runs/:runId/transcripts/<path>` serves — the `messages` of that path's
 *  last `step.end` (AI SDK model messages: system, user, assistant, tool) —
 *  capped, since a page cannot follow the link the run log hands out. */
export interface RunTranscript {
  path: string;
  messages: Array<{ role: string; content: unknown }>;
  /** `full` stitched a session turn's thread from the session store (the
   *  route's `?full=1`): the system prompt, every earlier turn, this one. */
  full?: true;
  /** What the cap (`RUN_TRANSCRIPT_MAX_CHARS`) cut: absent when nothing was. */
  truncated?: TranscriptCut;
}

/** What `capTranscript` cut, so a reader can say so. */
export interface TranscriptCut {
  /** The whole transcript's size, in JSON chars. */
  chars: number;
  /** How many strings (tool results, file contents, long prompts) were cut
   *  to their head and tail, and the length each was cut to. */
  strings: number;
  stringMax: number;
  /** Messages left out of the middle: `count` of them, before index `at` of
   *  what came back — when the cut strings were not enough. */
  messages?: { at: number; count: number };
}

/** Every method refuses a SEALED workflow (a grading harness) by name —
 *  these are a model's door, as the meta/* twins are (EVOLVE_SPEC §6) —
 *  unless `by.app` holds a person's grant of it (`RunCaller`). */
export interface RunsCapability {
  list(q: RunListQuery, by?: RunCaller): Promise<RunListEntry[]>;
  /** `wait` holds the call up to that many ms (at most `RUN_GET_MAX_WAIT_MS`)
   *  while the run is in flight, then answers with whatever it is. Null for a
   *  run that does not exist. */
  get(q: { workflow: string; runId: string; wait?: number }, by?: RunCaller): Promise<RunGetResult | null>;
  /** The log from `skip` on, transcripts as links, capped (`capEvents`). */
  events(q: { workflow: string; runId: string; skip?: number }, by?: RunCaller): Promise<RunEvent[]>;
  launch(q: RunLaunchQuery, by: RunLaunchBy): Promise<RunLaunchResult>;
  cancel(q: { workflow: string; runId: string; force?: boolean }, by?: RunCaller): Promise<{ ok: true; runId: string; state: string } | { ok: false; error: string }>;
  workflow(q: { workflow: string }, by?: RunCaller): Promise<WorkflowInfo>;
  /** Null when the run or the file is not there. */
  files(q: { workflow: string; runId: string; path: string }, by?: RunCaller): Promise<RunFile | null>;
  /** One agent's transcript by step path (`wf/review`, a sub-agent's
   *  `wf/review/003-agent`), capped (`capTranscript`). Throws what the route
   *  answers 404 with: no transcript at the path, or (`full`) a session gone. */
  transcript(q: { workflow: string; runId: string; path: string; full?: boolean }, by?: RunCaller): Promise<RunTranscript>;
  /** Where a thing in the run's output came from (`run/provenance`, src/provenance.ts):
   *  read off the RAW log, transcripts and long inputs included — what the
   *  capped `events` and `transcript` leave out. Null for a run that is not there.
   *  Optional: an embedder's own capability may not have it. */
  provenance?(q: { workflow: string; runId: string } & ProvenanceSubject, by?: RunCaller): Promise<Provenance | null>;
}

/** The most `run/get { wait }` may hold: under a client's request timeout,
 *  and the kit asks for 20 s. */
export const RUN_GET_MAX_WAIT_MS = 55_000;
export const RUN_LIST_DEFAULT_LIMIT = 50;
export const RUN_LIST_MAX_LIMIT = 500;
/** The most runs one `run/list` reads: a filter that matches few runs (a
 *  status, an automation, a scoped caller's own) would otherwise read every
 *  summary of a workflow at each call, and a page polls it. Above
 *  `RUN_LIST_MAX_LIMIT`, so an unfiltered list is never cut. */
export const RUN_LIST_SCAN_MAX = 1_000;

/** One page of a workflow's run ids, as `GET /workflows/:name/runs` serves
 *  them: `ids` newest first (`RunStore.listRuns`' order), the ones after
 *  `before` — the last id of the page before — `limit` of them (the default
 *  when missing or not a number, at most `RUN_LIST_MAX_LIMIT`). The cursor is
 *  compared, not looked up, so it holds when that run has been deleted. */
export function runsPage(ids: string[], q: { limit?: string | number; before?: string }): string[] {
  return idsAfter(ids, q.before).slice(0, pageLimit(q.limit));
}

/** `runsPage` passing over the ids `keep` refuses: it reads on until the page
 *  is full or the ids run out, so a page shorter than `limit` still means no
 *  older run passes. At most `scan` ids are tried. */
export async function runsPageWhere(ids: string[], q: { limit?: string | number; before?: string }, keep: (runId: string) => Promise<boolean>, scan = Infinity): Promise<string[]> {
  const limit = pageLimit(q.limit);
  const out: string[] = [];
  for (const [read, runId] of idsAfter(ids, q.before).entries()) {
    if (out.length >= limit || read >= scan) break;
    if (await keep(runId)) out.push(runId);
  }
  return out;
}

const pageLimit = (v: string | number | undefined): number => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 ? Math.min(RUN_LIST_MAX_LIMIT, Math.floor(n)) : RUN_LIST_DEFAULT_LIMIT;
};
const idsAfter = (ids: string[], before: string | undefined): string[] => (before ? ids.filter((id) => id.localeCompare(before) < 0) : ids);
/** `run/events` keeps this many events: the head, plus the terminal event
 *  when the log has one — so a cut log still reads as settled (the kit's
 *  `eventsSettled`); `skip` pages past the cut. */
export const RUN_EVENTS_MAX = 5_000;
/** `run/files`: the most of a file that comes through (text or base64). */
export const RUN_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** `run/transcript`: the most of a transcript that comes through, in JSON chars. */
export const RUN_TRANSCRIPT_MAX_CHARS = 2 * 1024 * 1024;
/** The lengths `capTranscript` cuts long strings to, in turn, before it
 *  leaves messages out. */
const TRANSCRIPT_STRING_LEVELS = [65_536, 16_384, 4_096];

export function requireRuns(services: unknown): RunsCapability {
  const runs = (services as { runs?: RunsCapability } | undefined)?.runs;
  if (!runs) {
    throw new Error(
      "run/* steps need the runs capability (ctx.services.runs). " +
        "The standard strut server provides it; an embedder builds one over its own launcher.",
    );
  }
  return runs;
}

/** `since` as ms since the epoch, or undefined for nothing usable. */
export function sinceMs(since: string | number | undefined): number | undefined {
  if (since === undefined || since === null || since === "") return undefined;
  const ms = typeof since === "number" ? since : /^\d+$/.test(since) ? Number(since) : Date.parse(since);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Does a run (its summary, or a live row) pass the list filter? The
 *  workflow and the limit are the caller's. */
export function matchesRunFilter(run: Partial<RunSummary> & { runId: string; status: string }, q: Omit<RunListQuery, "workflow" | "limit">): boolean {
  if (q.status && run.status !== q.status) return false;
  if (q.automation && run.automation?.id !== q.automation) return false;
  if (q.job && run.job !== q.job) return false;
  if (q.visitor && run.visitor !== q.visitor) return false;
  if (q.actor && run.actor !== q.actor) return false;
  const from = sinceMs(q.since);
  if (from !== undefined) {
    const launched = launchedAt(run);
    if (launched !== undefined && launched < from) return false;
  }
  return true;
}

/** When a run was LAUNCHED (ms since the epoch): its id, which is that
 *  moment (`generateRunId`) — the order `listRuns` keeps, so a newest-first
 *  scan for `since` stops at the first id before it. A summary's
 *  `startedAt` is read only for an id that is no moment: it is the latest
 *  attempt's, which a durable resume restarts. Undefined when neither says. */
export function launchedAt(run: { runId: string; startedAt?: string | undefined }): number | undefined {
  const t = /^\d+$/.test(run.runId) ? Number(run.runId) : run.startedAt ? Date.parse(run.startedAt) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

/** The run that asks for others, when it is a trial's. */
export type TrialCaller = Pick<RunCaller, "trial" | "trialJob"> & {
  /** A person's own door (their assistant, the run list over HTTP): a hidden
   *  task's runs are theirs to read (`hiddenFrom`). Never a run's
   *  (`runDoorsAs`). */
  person?: true;
};

/** Whether a run is of the asking trial's own sample: the same case, under the
 *  same job. One that says no job is taken for its own, so a run another
 *  sample of the case launched under none (a custom workflow's `run/launch`)
 *  is too. */
export const ofSample = (run: { trial?: RunTrial | undefined; job?: string | undefined } | null | undefined, by: TrialCaller): boolean =>
  !!by.trial && run?.trial?.case === by.trial.case && (run.job ?? by.trialJob) === by.trialJob;

/** Whether a run is a HIDDEN task's: a trial's, of a case that sealed claims
 *  alone test, so its stamp names no claim (`RunTrial.claims`). What it was
 *  asked, did and left is its own sample's, its checks' (`runDoorsAs`) and a
 *  person's. Any other asker is told it is not there (`hiddenFrom`): a job
 *  that tunes a workflow on it has its trial's counts and nothing else. */
export const hiddenRun = (run: { trial?: RunTrial | undefined } | null | undefined): boolean => !!run?.trial && !run.trial.claims?.length;

export const hiddenFrom = (run: { trial?: RunTrial | undefined; job?: string | undefined } | null | undefined, by?: TrialCaller): boolean =>
  hiddenRun(run) && !by?.person && !(by && ofSample(run, by));

/** A TRIAL'S RUN (src/trials.ts) is a case run again to be judged, never work
 *  done here: every listing of runs leaves it out, but for one that asks for
 *  trials on purpose (`trials`: someone looking at a trial's samples), less a
 *  hidden task's (`hiddenFrom`), and the asking trial's own sample's
 *  (`ofSample`), which its later turns read back. `run` is its summary or
 *  `run.start`; a run with neither says nothing. */
export const leftOutTrial = (run: { trial?: RunTrial | undefined; job?: string | undefined } | null | undefined, by?: TrialCaller, trials?: boolean): boolean =>
  trials ? hiddenFrom(run, by) : !!run?.trial && !(by && ofSample(run, by));

/** The doors to runs on a bag (`runs`, `authoring`) asked as `asks`, over
 *  whatever a step passes: the trial the asking run is (none: no trial), or
 *  for a check the one it judges. */
export function runDoorsAs(bag: { runs?: RunsCapability; authoring?: AuthoringCapability }, asks: TrialCaller): { runs?: RunsCapability; authoring?: AuthoringCapability } {
  const { runs, authoring } = bag;
  return {
    // Each of the runs capability's methods is asked `(what, by)`.
    ...(runs
      ? {
          runs: Object.fromEntries(
            Object.entries(runs as unknown as Record<string, (q: unknown, by?: object) => unknown>).map(([k, f]) => [k, typeof f === "function" ? (q: unknown, { person: _, ...given }: TrialCaller = {}) => f(q, { ...given, ...asks }) : f]),
          ) as unknown as RunsCapability,
        }
      : {}),
    ...(authoring
      ? {
          authoring: {
            ...authoring,
            listRuns: (name, limit, _by, trials) => authoring.listRuns(name, limit, asks, trials),
            getRun: (name, runId, opts) => authoring.getRun(name, runId, opts, asks),
            searchRuns: (name, pattern, opts) => authoring.searchRuns(name, pattern, opts, asks),
          },
        }
      : {}),
  };
}

/** The newest `limit` of `ids` that are no trial's, or with `trials` no
 *  hidden task's (`leftOutTrial`), off each one's summary, else its `run.start`. */
export async function workRuns(
  store: Pick<RunStore, "getRunSummary"> & Partial<Pick<RunStore, "getRunStart">>,
  workflow: string,
  ids: readonly string[],
  limit: number,
  by?: TrialCaller,
  trials?: boolean,
): Promise<string[]> {
  const out: string[] = [];
  for (const runId of ids) {
    if (out.length >= limit) break;
    const run = (await store.getRunSummary(workflow, runId)) ?? (await store.getRunStart?.(workflow, runId).catch(() => null));
    if (!leftOutTrial(run, by, trials)) out.push(runId);
  }
  return out;
}

/** What a trial may read of a run. With a `cut`: of one launched before it,
 *  what it had logged by `then`; of its own sample's, `all`, whatever its
 *  time; of any other, nothing. The run of the past job being tested, and its
 *  answer, are not there. With no cut, all of every run. */
export async function runSeen(store: Pick<RunStore, "getRunStart">, by: TrialCaller | undefined, workflow: string, runId: string): Promise<"all" | "then" | false> {
  const cut = by?.trial?.cut;
  if (!by || !cut) return "all";
  const before = (at: number | undefined) => at === undefined || at < Date.parse(cut);
  const at = launchedAt({ runId });
  if (at !== undefined && before(at)) return "then";
  // A run launched since is on this disk if it is the sample's own: no archived log is restored to ask.
  const start = await localRuns(store).getRunStart(workflow, runId).catch(() => null);
  if (ofSample(start, by)) return "all";
  return at === undefined && before(start?.ts ? Date.parse(start.ts) : undefined) ? "then" : false;
}

/** The runs of a store as a trial reads them (`runSeen`): one it may not is
 *  not there, and one still going at the cut has its events up to then and no
 *  summary, as it had. The store itself with no cut. */
export function runsAsOf(store: RunReads, by: TrialCaller | undefined): RunReads {
  if (!by?.trial?.cut) return store;
  const cut = Date.parse(by.trial.cut);
  const since = (at: string | undefined) => !!at && Date.parse(at) >= cut;
  const seen = (workflow: string, runId: string) => runSeen(store, by, workflow, runId);
  const view: RunReads & { local(): RunReads } = {
    async listRuns(workflow) {
      const out: string[] = [];
      for (const id of await store.listRuns(workflow)) if (await seen(workflow, id)) out.push(id);
      return out;
    },
    getRunStart: async (workflow, runId) => ((await seen(workflow, runId)) ? store.getRunStart(workflow, runId) : null),
    async getRunSummary(workflow, runId) {
      const what = await seen(workflow, runId);
      const summary = what ? await store.getRunSummary(workflow, runId) : null;
      return what === "then" && since(summary?.finishedAt) ? null : summary;
    },
    async getRunEvents(workflow, runId) {
      const what = await seen(workflow, runId);
      const events = what ? await store.getRunEvents(workflow, runId) : [];
      return what === "then" ? events.filter((e) => !since(e.ts)) : events;
    },
    local: () => runsAsOf(localRuns(store), by),
  };
  return view;
}
type RunReads = Pick<RunStore, "listRuns" | "getRunStart" | "getRunSummary" | "getRunEvents">;

/** A summary as a list row: its payloads dropped. */
export function listEntryOf(summary: RunSummary): RunListEntry {
  const { input: _i, output: _o, stepCounts: _s, ...rest } = summary;
  return rest;
}

/** The log from `skip` on, each event slimmed (`slimEvent`: a string field
 *  over 64 KB replaced by its size), cut at `RUN_EVENTS_MAX` keeping the
 *  head and the last event — the terminal one, when the log has it. */
export function capEvents(events: RunEvent[], skip = 0, max = RUN_EVENTS_MAX): RunEvent[] {
  const rest = events.slice(Math.max(0, skip)).map(slimEvent);
  if (rest.length <= max) return rest;
  return [...rest.slice(0, max - 1), rest[rest.length - 1]!];
}

const CONTENT_TYPES: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", csv: "text/csv", html: "text/html", htm: "text/html", css: "text/css",
  js: "text/javascript", mjs: "text/javascript", ts: "text/typescript", tsx: "text/typescript", jsx: "text/javascript",
  json: "application/json", yaml: "text/yaml", yml: "text/yaml", xml: "application/xml", svg: "image/svg+xml",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg",
  pdf: "application/pdf",
  log: "text/plain", diff: "text/plain", patch: "text/plain", sql: "text/plain", py: "text/plain", sh: "text/plain",
};

/** The media type a path's extension says; octet-stream otherwise. */
export function mediaTypeOf(path: string): string {
  const file = path.split("/").pop() ?? "";
  const dot = file.lastIndexOf(".");
  return (dot > 0 && CONTENT_TYPES[file.slice(dot + 1).toLowerCase()]) || "application/octet-stream";
}

/** Text or bytes? A NUL byte in the first 8 KB says bytes (git's own test). */
export function isBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8192).includes(0);
}

/** A file's bytes as `run/files` returns them: UTF-8 text when it reads as
 *  text, base64 otherwise, cut at `max` bytes. */
export function fileResult(path: string, bytes: Uint8Array, max = RUN_FILE_MAX_BYTES): RunFile {
  const cut = bytes.byteLength > max;
  const head = cut ? bytes.subarray(0, max) : bytes;
  const out: RunFile = { path, mediaType: mediaTypeOf(path), bytes: bytes.byteLength };
  if (isBinary(head)) out.base64 = Buffer.from(head).toString("base64");
  else out.text = Buffer.from(head).toString("utf8");
  if (cut) out.truncated = true;
  return out;
}

type TranscriptMessage = RunTranscript["messages"][number];

/** Every string in `v` over `max` chars cut to its head and tail, with how
 *  much went; `count.n` counts the cuts. */
function cutStrings(v: unknown, max: number, count: { n: number }): unknown {
  if (typeof v === "string") {
    if (v.length <= max) return v;
    count.n++;
    const half = Math.floor(max / 2);
    return `${v.slice(0, half)}\n…[${v.length - 2 * half} chars cut]…\n${v.slice(v.length - half)}`;
  }
  if (Array.isArray(v)) return v.map((x) => cutStrings(x, max, count));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = cutStrings(x, max, count);
    return out;
  }
  return v;
}

/**
 * A transcript as `run/transcript` returns it: whole when its JSON is within
 * `max` chars; else every string over a length (64k, then 16k, then 4k
 * chars) cut to its head and tail, and — when that is not enough — messages
 * left out of the middle: the head through the first user message (the
 * system prompt, the task) stays, then as many of the newest as fit, never
 * starting on a tool result whose call was left out. `truncated` says what
 * went.
 */
export function capTranscript(messages: TranscriptMessage[], max = RUN_TRANSCRIPT_MAX_CHARS): Pick<RunTranscript, "messages" | "truncated"> {
  const chars = JSON.stringify(messages).length;
  if (chars <= max) return { messages };
  let cut: TranscriptMessage[] = messages;
  let counts: number[] = [];
  let stringMax = 0;
  for (const level of TRANSCRIPT_STRING_LEVELS) {
    counts = [];
    cut = messages.map((m) => {
      const count = { n: 0 };
      const out = cutStrings(m, level, count) as TranscriptMessage;
      counts.push(count.n);
      return out;
    });
    stringMax = level;
    if (JSON.stringify(cut).length <= max) {
      return { messages: cut, truncated: { chars, strings: counts.reduce((a, b) => a + b, 0), stringMax } };
    }
  }
  const sizes = cut.map((m) => JSON.stringify(m).length + 1);
  const firstUser = cut.findIndex((m) => m.role === "user");
  const head = firstUser < 0 ? Math.min(1, cut.length) : firstUser + 1;
  let budget = max - 2 - sizes.slice(0, head).reduce((a, b) => a + b, 0);
  let from = cut.length;
  while (from > head && budget >= sizes[from - 1]!) budget -= sizes[--from]!;
  while (from < cut.length && cut[from]!.role === "tool") from++;
  const kept = [...counts.slice(0, head), ...counts.slice(from)];
  return {
    messages: [...cut.slice(0, head), ...cut.slice(from)],
    truncated: {
      chars,
      strings: kept.reduce((a, b) => a + b, 0),
      stringMax,
      ...(from > head ? { messages: { at: head, count: from - head } } : {}),
    },
  };
}
