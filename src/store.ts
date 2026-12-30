import { mkdir, writeFile, appendFile, readdir, readFile, open, rename, rm, stat } from "node:fs/promises";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { withPart, type ArchivedPart, type McpServer, type ModelUsage, type RunEvent, type RunOrigin, type RunSummary, type StepCounts } from "./core.js";
import { addUsage, emptyUsage } from "./pricing.js";
import { RunArchiveError, downloadLog, errorText, firstLineOf, forgetLogs, logKey, uploadLog, type RunArchive } from "./run-archive.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A run is terminal once its log records a `run.end`, `run.error`, or
 *  `run.cancelled` — though a later `run.resumed` REOPENS it (§5.2: a
 *  resumed run appends to the same log past its old terminal event). */
function isTerminal(event: RunEvent): boolean {
  return (
    event.type === "run.end" ||
    event.type === "run.error" ||
    event.type === "run.cancelled"
  );
}

/** A `run.resumed` marker reopens a log whose previous event was terminal. */
function reopensRun(event: RunEvent): boolean {
  return event.type === "run.resumed";
}

/** A run's event log exists but could not be read (too big, I/O error, ...).
 *  Never the same as "no events": callers must not treat it as an unknown run. */
export class RunLogUnreadableError extends Error {
  constructor(
    readonly workflow: string,
    readonly runId: string,
    readonly file: string,
    readonly bytes: number | undefined,
    readonly cause: unknown,
  ) {
    super(`run log ${file} could not be read (${bytes ?? "unknown"} bytes): ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "RunLogUnreadableError";
  }
}

/** Parse one JSONL line, or `undefined` (with a warning) when it is not
 *  valid JSON. A corrupt line — a torn tail from a crash mid-append, or a
 *  line another append got glued onto — belongs to no completed unit, so
 *  readers skip it rather than failing: a run's log must never become
 *  unreadable, or the run is stuck (unresumable, untailable) for good. */
function parseJsonlLine<T>(line: string, file: string): T | undefined {
  try {
    return JSON.parse(line) as T;
  } catch {
    console.warn(`[store] skipping corrupt line in ${file} (${line.length} bytes)`);
    return undefined;
  }
}

/**
 * Generic tail of an append-only JSONL file: yield every parsed line from the
 * start of the file (history), then follow appends (live) until `isTerminal`
 * returns true for a line, at which point the generator returns. This is the
 * shared engine behind `FileRunStore.tailEvents` (runs) and `FileChatStore`
 * (chat turns) — the background-job reattach model (docs/engine.md, "Runs
 * launch detached").
 *
 * The append-only log is the ordered source of truth, so the history→live
 * join is race-free: read from a byte offset to EOF, then keep re-reading
 * from the new offset. Partial trailing lines (a write caught mid-flush) are
 * buffered until their newline arrives. One code path serves completed *and*
 * in-flight producers — a completed file drains and returns immediately; a
 * live one polls (`intervalMs`) for appends. Pass an `AbortSignal` (e.g. on
 * client disconnect) to stop early. A file that doesn't exist yet is polled
 * until it appears (race-free with a producer that hasn't written line 1).
 */
export async function* tailJsonl<T>(
  file: string,
  isTerminal: (event: T) => boolean,
  opts: {
    intervalMs?: number;
    signal?: AbortSignal;
    /** A later event that REOPENS a log whose previous event was terminal
     *  (a resumed run's `run.resumed`, RUN_CONTROL_SPEC §5.2). When set, a
     *  terminal event doesn't end the tail immediately: the tail scans
     *  ahead for a reopening event, and only closes at EOF (or, if
     *  `stillLive` says the producer is live again, keeps following). */
    reopens?: (event: T) => boolean;
    /** Consulted at EOF after a terminal event when `reopens` is set: a live
     *  producer (a registered run controller) means a resume is in flight —
     *  keep following instead of closing. Default: close at EOF. */
    stillLive?: () => boolean;
    /** Consulted at EOF BEFORE any terminal event: when given and false, the
     *  log has no live producer — a run cut off by a crash and not resumed —
     *  and the tail closes instead of following a stale log forever.
     *  Default: keep following (the producer is assumed live). */
    live?: () => boolean;
    /** Events the caller already has: the first `skip` are read (terminality
     *  tracked) but not yielded. */
    skip?: number;
  } = {},
): AsyncGenerator<T> {
  const intervalMs = opts.intervalMs ?? 250;
  const signal = opts.signal;
  let toSkip = opts.skip ?? 0;
  let offset = 0;
  let leftover = "";
  // Deferred-close mode (opts.reopens set): saw a terminal event, close at
  // EOF unless a reopening event arrives first.
  let sawTerminal = false;

  while (true) {
    if (signal?.aborted) return;

    let chunk = "";
    try {
      const fh = await open(file, "r");
      try {
        const { size } = await fh.stat();
        if (size > offset) {
          const buf = Buffer.alloc(size - offset);
          await fh.read(buf, 0, buf.length, offset);
          chunk = buf.toString("utf-8");
          offset = size;
        }
      } finally {
        await fh.close();
      }
    } catch {
      // File not created yet — poll until it appears.
    }

    if (chunk) {
      leftover += chunk;
      const nl = leftover.lastIndexOf("\n");
      if (nl >= 0) {
        const complete = leftover.slice(0, nl);
        leftover = leftover.slice(nl + 1);
        for (const line of complete.split("\n")) {
          if (!line) continue;
          const event = parseJsonlLine<T>(line, file);
          if (event === undefined) continue; // corrupt line — skip, keep tailing
          if (toSkip > 0) toSkip--;
          else yield event;
          if (isTerminal(event)) {
            if (!opts.reopens) return;
            sawTerminal = true;
          } else if (sawTerminal && opts.reopens?.(event)) {
            sawTerminal = false;
          }
        }
      }
    }

    // After a terminal event: re-check for appended bytes immediately (no
    // poll delay for the common completed-run tail); at EOF, close — unless
    // the producer is live again (a resume re-attached), then keep following.
    if (sawTerminal) {
      if (chunk) continue;
      if (!(opts.stillLive?.() ?? false)) return;
    } else if (opts.live && !opts.live()) {
      // No terminal event and nobody producing: a stale log. Drain what was
      // read, then close — a reader must not wait forever on a run that
      // died with its process (a peer's tail would).
      if (chunk) continue;
      return;
    }

    await sleepOrWake(file, intervalMs, signal);
  }
}

// ── Live tail wake-up ──────────────────────────────────────────────────────
// A tail polls its log every `intervalMs` as the fallback; `append` also
// signals the tails waiting on that log (keyed by file path or `wf/runId`),
// so a live reader hears an event within milliseconds, not at the next poll.
const tailWaiters = new Map<string, Set<() => void>>();

function wakeTails(key: string): void {
  const set = tailWaiters.get(key);
  if (!set) return;
  tailWaiters.delete(key);
  for (const wake of set) wake();
}

/** `names` newest first by when `fileOf(name)` was last written (a name
 *  whose file is gone sorts last): how a listing of the newest N reads only
 *  N records — it stats every name, and reads none. */
export async function newestWritten(names: readonly string[], fileOf: (name: string) => string): Promise<string[]> {
  const at = await Promise.all(names.map((n) => stat(fileOf(n)).then((s) => s.mtimeMs, () => -1)));
  return names
    .map((name, i) => ({ name, at: at[i]! }))
    .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name))
    .map((x) => x.name);
}

// ── One write at a time per file ───────────────────────────────────────────
// `appendFile` writes a large string in 512 KiB chunks, one `write` each, so
// two appends to one log at once — parallel branches, a foreach, an agent's
// parallel tool calls, each `step.end` carrying a transcript — interleave
// their chunks into lines nothing can parse, and readers drop them. Writes
// keyed by the same file run one after another, in the order they were
// asked for. In process only: one process writes a file.
const fileWrites = new Map<string, Promise<void>>();

export function serially<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const result = (fileWrites.get(key) ?? Promise.resolve()).then(fn);
  const done = result.then(
    () => {},
    () => {},
  );
  fileWrites.set(key, done);
  void done.then(() => {
    if (fileWrites.get(key) === done) fileWrites.delete(key);
  });
  return result;
}

/** Sleep up to `ms`, or until `wakeTails(key)` (or `signal` aborts). */
function sleepOrWake(key: string, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let set = tailWaiters.get(key);
    if (!set) tailWaiters.set(key, (set = new Set()));
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      const cur = tailWaiters.get(key);
      cur?.delete(done);
      if (cur && cur.size === 0) tailWaiters.delete(key);
      resolve();
    };
    const timer = setTimeout(done, ms);
    set.add(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

// ── Interface ──────────────────────────────────────────────────────────────

/** Options for `RunStore.tailEvents`. */
export interface TailOpts {
  /** Poll interval while following a live log (default 250ms). */
  intervalMs?: number;
  /** Stop the tail early (e.g. on client disconnect). */
  signal?: AbortSignal;
  /** Consulted at EOF after a terminal event: a live producer (the server's
   *  registered run controller) means a resume is in flight — keep following
   *  instead of closing. Default: close at EOF. */
  stillLive?: () => boolean;
  /** Consulted at EOF BEFORE any terminal event: when given and false, the
   *  log has no live producer (no run controller in this process) — a run
   *  cut off by a crash and not resumed, "stale" — and the tail closes
   *  instead of following forever. The stream route passes it so a reader
   *  (a peer's `strut/run-workflow`, the UI) gets `done { status: "stale" }`
   *  rather than a hang. Default: keep following. */
  live?: () => boolean;
  /** Events the caller already has (it read `getRunEvents` first): the first
   *  `skip` are consumed — terminality tracked through them — but not
   *  yielded. The log is append-only, so a count is a race-free cursor: a
   *  skip past the end of a finished log yields nothing and closes. */
  skip?: number;
}

/**
 * The persistence boundary for runs — the full contract, writes AND reads.
 * Every backend (filesystem, memory, a database) implements all of it; the
 * server capability-gates on nothing else. `tailEvents` has a generic
 * polling implementation (`tailFromPolling`) built on `getRunEvents`, so a
 * backend without a native tail implements the five data methods and
 * delegates.
 *
 * Tail contract (RUN_CONTROL_SPEC §5.2): yield the run's history from event
 * 0, then follow appends until a terminal event (`run.end` / `run.error` /
 * `run.cancelled`). A terminal event doesn't close the tail immediately — a
 * later `run.resumed` REOPENS the log (durable resume appends past the old
 * terminal event), so the tail scans ahead and only closes at EOF, or keeps
 * following if `opts.stillLive()` reports a resume in flight.
 */
export interface RunStore {
  append(workflow: string, runId: string, event: RunEvent): Promise<void>;
  finalize(workflow: string, runId: string, summary: RunSummary): Promise<void>;
  /** Run ids for a workflow, newest first. */
  listRuns(workflow: string): Promise<string[]>;
  /** The finalized summary, or null while the run is in flight / if it never
   *  finalized (crash) — callers fall back to `summarizeFromEvents`. */
  getRunSummary(workflow: string, runId: string): Promise<RunSummary | null>;
  /** Drop a run's summary: a durable resume does, before the run goes on,
   *  so a summary always means the latest attempt FINISHED — a resumed run
   *  reads as live, never as the outcome it is being resumed from. The log
   *  keeps the old terminal event. Nothing to drop is not an error. A store
   *  with an archive first brings back a log that is in the bucket and not
   *  on this disk (the summary is the one pointer to it), and rejects,
   *  leaving the summary, when it cannot. */
  clearRunSummary(workflow: string, runId: string): Promise<void>;
  /** The full event log (empty for an unknown run). */
  getRunEvents(workflow: string, runId: string): Promise<RunEvent[]>;
  /** The size of the event log in bytes — what `getRunEvents` would read —
   *  without reading it: a resume refuses a log the process cannot hold
   *  (`STRUT_RESUME_MAX_LOG_BYTES`). An archived log's size is the one its
   *  summary recorded: asking never restores it. 0 for an unknown run. */
  logSize(workflow: string, runId: string): Promise<number>;
  /** When the event log was last written (epoch ms), without reading it —
   *  never before its last event's `ts`: the boot scan skips a run nothing
   *  wrote to since the previous boot by this alone. Null for an unknown run,
   *  and for one whose log is not on this disk (evicted, archived or not). */
  logWrittenAt(workflow: string, runId: string): Promise<number | null>;
  /** The run's `run.start` event (its first line), reading only the head of
   *  the log: who launched it, for what, under which app — what a listing
   *  needs of a run with no summary yet, whose log may be megabytes. Null
   *  when the run never started (an input that failed validation). */
  getRunStart(workflow: string, runId: string): Promise<RunEvent | null>;
  /** History → live tail; see the interface doc for terminality. */
  tailEvents(workflow: string, runId: string, opts?: TailOpts): AsyncGenerator<RunEvent>;
  /** Start time (epoch ms) of the most recent run, or null if never run. */
  lastRunAt(workflow: string): Promise<number | null>;
  /** Remove every run record of a workflow (a deleted workflow's history).
   *  Nothing to remove is not an error. */
  deleteRuns(workflow: string): Promise<void>;
  /** Remove ONE run's record, log and steps (a load test's person's run,
   *  src/test-cleanup.ts). Nothing to remove is not an error. */
  deleteRun(workflow: string, runId: string): Promise<void>;
  /** Every run of `from` made a run of `to`, a workflow that took its place
   *  (src/packages/publish-app.ts): listed there from now on, and still found
   *  under the name it ran as, which its job and its log hold. Optional: a
   *  store without it keeps the runs where they are. */
  moveRuns?(from: string, to: string): Promise<void>;
  /** Where the run's result is POSTed when it settles (`POST …/run
   *  { callback }`): the host's credential, kept HERE and never in the log
   *  — the events and the summary carry its origin only, and no endpoint
   *  reads this — so a durable resume can post `run.end` the way the
   *  launch would have. Null for a run launched without one. */
  setRunCallback(workflow: string, runId: string, url: string): Promise<void>;
  getRunCallback(workflow: string, runId: string): Promise<string | null>;
  /** The caller's MCP servers (`POST …/run { mcp }`), credentials included:
   *  kept here for the same reason and on the same terms as the callback —
   *  the log records names and origins only, no endpoint reads this — so a
   *  durable resume reconnects the agent the way the launch did. Null for a
   *  run launched without. */
  setRunMcp(workflow: string, runId: string, servers: McpServer[]): Promise<void>;
  getRunMcp(workflow: string, runId: string): Promise<McpServer[] | null>;
  /** Where the JOBS this run starts post their live updates (`POST …/run
   *  { jobCallback }` on the launch, plans/live-artifacts.md §1): the URL
   *  the jobs a turn starts through `job/start` / `job/continue` INHERIT
   *  (CALLBACKS.md §5). Kept here on the callback's terms — a credential,
   *  served by nothing, read by the launcher of a child job and so kept
   *  through a durable resume. Null for a run launched without one. */
  setRunJobCallback(workflow: string, runId: string, url: string): Promise<void>;
  getRunJobCallback(workflow: string, runId: string): Promise<string | null>;
  /** A step's own records, kept beside the log while the step runs and
   *  served by nothing: what it needs to go on when the process dies under
   *  it (the agent step banks its turn here, docs/agent-step.md "A turn a
   *  restart cut off"). One list per step path, in the order appended; the
   *  step drops it when it ends, so nothing here outlives the step's own
   *  `step.end`. Optional, the three of them: a store without them hands a
   *  step none (`ctx.records`), and the step starts over after a restart. */
  appendStepRecord?(workflow: string, runId: string, path: string, record: unknown): Promise<void>;
  stepRecords?(workflow: string, runId: string, path: string): Promise<unknown[]>;
  dropStepRecords?(workflow: string, runId: string, path: string): Promise<void>;
  /** The run's recorded MODEL CALLS (`RunTrial.record`, src/model-calls.ts):
   *  one record per agent loop, under the loop's own name, written whole at
   *  each call, kept with the run (deleted and evicted with it; the archive
   *  holds the log alone). Optional, the two of them: a store without them
   *  records nothing. `modelCalls` reads every one, in name order. */
  putModelCalls?(workflow: string, runId: string, name: string, record: unknown): Promise<void>;
  modelCalls?(workflow: string, runId: string): Promise<Array<{ name: string; record: unknown }>>;
  /** Heal a log left torn by a crash mid-append (a truncated final line with
   *  no newline) so the next append starts on a fresh line instead of being
   *  glued onto the fragment. Called before a durable resume; returns true
   *  when something was repaired. Optional — backends whose appends are
   *  atomic (in-memory, a database row) have nothing to heal. */
  repairLog?(workflow: string, runId: string): Promise<boolean>;
  /** Retention (`src/retention.ts`): drop a run's event log and everything
   *  else in its directory but the summary, which is rewritten with
   *  `parts.log.evictedAt`. A run with no summary (it died with
   *  its process) gets `fallback` as its summary; without one, nothing to do.
   *  A store with an archive drops only a log the bucket holds (the
   *  summary's `parts.log.archive` is at least as long as it). True when
   *  the log went. */
  evictRun(workflow: string, runId: string, evictedAt: string, fallback?: RunSummary): Promise<boolean>;
  /** Give the store its archive (plans/run-archive.md): from then on
   *  `archiveRun` uploads, and a read of a log that is in the bucket and
   *  not on this disk restores it first. Optional, with the two below: a
   *  store that keeps no files has no archive. */
  useArchive?(archive: RunArchive): void;
  /** Upload the run's log unless the bucket holds this very log (asked
   *  again each call, so a recorded upload the bucket lost is made again),
   *  and record it on the summary (`parts.log.archive`). Resolves to what
   *  the summary now carries: `{ archive }`, or `{}` for a run with no log
   *  on this disk.
   *  A run with no summary (it died with its process) is uploaded and
   *  nothing is recorded: the caller puts the answer on the summary it
   *  writes. Null when the run went on while its log was uploaded. Rejects
   *  when the bucket fails. */
  archiveRun?(workflow: string, runId: string, at: string): Promise<{ archive?: ArchivedPart } | null>;
  /** This store reading only what is on this disk: an archived log is not
   *  restored and reads as an evicted one. See `localRuns`. */
  local?(): RunStore;
  /** The last events of the log, read from at most its last `maxBytes`
   *  (complete lines only, oldest first) — never the whole log, which a
   *  crashed run may have grown to a gigabyte. Empty for an unknown run. */
  readLogTail(workflow: string, runId: string, maxBytes: number): Promise<RunEvent[]>;
  /** When the run was last written (epoch ms): its log's mtime, else its
   *  directory's. Null for an unknown run. */
  runWrittenAt(workflow: string, runId: string): Promise<number | null>;
}

/** The store for a scan over MANY runs (a backfill, a count, a listing):
 *  what is on this disk, so the scan cannot page the whole archive back in.
 *  A read of one run someone asked for uses the store itself. */
export function localRuns<S extends object>(store: S): S {
  return ((store as { local?: () => unknown }).local?.() as S | undefined) ?? store;
}

/**
 * Generic `tailEvents` for backends without a native append-following
 * primitive: re-read the run's events on each poll and yield past the index
 * cursor. Same terminal / reopen / `stillLive` semantics as the file tail
 * (`tailJsonl`), which `FileRunStore` keeps because a byte-offset read is
 * cheaper than a full re-read per poll.
 */
export async function* tailFromPolling(
  store: Pick<RunStore, "getRunEvents">,
  workflow: string,
  runId: string,
  opts: TailOpts = {},
): AsyncGenerator<RunEvent> {
  const intervalMs = opts.intervalMs ?? 250;
  let toSkip = opts.skip ?? 0;
  let cursor = 0;
  let sawTerminal = false;
  while (true) {
    if (opts.signal?.aborted) return;
    const events = await store.getRunEvents(workflow, runId);
    const fresh = events.slice(cursor);
    cursor = events.length;
    for (const event of fresh) {
      if (toSkip > 0) toSkip--;
      else yield event;
      if (isTerminal(event)) sawTerminal = true;
      else if (sawTerminal && reopensRun(event)) sawTerminal = false;
    }
    if (sawTerminal) {
      if (fresh.length > 0) continue; // drain immediately, no poll delay
      if (!(opts.stillLive?.() ?? false)) return;
    } else if (opts.live && !opts.live()) {
      if (fresh.length > 0) continue;
      return; // a stale log: nobody producing, nothing terminal
    }
    await sleepOrWake(`${workflow}/${runId}`, intervalMs, opts.signal);
  }
}

/** Newest run's start time from the run-id list — run ids are millisecond
 *  timestamps (`generateRunId`), so the max parseable id is the latest.
 *  Shared by backends whose ids follow that convention. */
export function lastRunAtFromIds(runIds: string[]): number | null {
  let max: number | null = null;
  for (const id of runIds) {
    const t = parseInt(id, 10);
    if (!isNaN(t) && (max == null || t > max)) max = t;
  }
  return max;
}

// ── Partial summary (reconstructed from events) ────────────────────────────

/**
 * A best-effort summary for a run with no `run.json` — in-flight, or
 * orphaned by a crash/restart before `finalize` ran. Everything here is
 * derived from the append-only event log, which IS durable per-step: the
 * run's input from `run.start`, the latest output of every top-level step,
 * and the last error seen anywhere in the tree. `partial: true` is the
 * discriminator — a consumer that needs a terminal result must not treat
 * this as one.
 */
export interface PartialRunSummary {
  runId: string;
  workflow: string;
  partial: true;
  /** Live state when the caller knows it ("running" / "paused"), else
   *  "stale" (no controller — the process that ran it is gone; resumable). */
  status: string;
  startedAt?: string;
  lastEventAt?: string;
  eventCount: number;
  input?: unknown;
  /** Who launched it, as `run.start` says (a summary's `origin`). */
  origin?: RunOrigin;
  /** A public run a visitor's page launched: the visit's hash, as on
   *  `run.start` — what lets that visit read the run while it is in flight. */
  visitor?: string;
  /** Who launched it, as `run.start` says — what lets a signed-in visitor
   *  read its own run while it is in flight (plans/app-repos.md §5.1). */
  actor?: string;
  /** Latest completed output per TOP-LEVEL step (path `<wf>/<stepId>` with
   *  no deeper segment and no `#iteration`), in completion order. */
  steps: Record<string, unknown>;
  /** The last `step.error` seen at any depth — where a dead run stopped. */
  lastError?: { path: string; message: string; ts: string };
  /** The last event of any kind — how far the log got. */
  lastEvent?: { type: string; path: string; ts: string };
}

/**
 * Reconstruct a `PartialRunSummary` from a run's event log. Pure over the
 * events array so it is equally usable on a live tail, a stale run's log,
 * or in tests. Returns null for an empty log (no such run).
 */
/** Add one event to a `StepCounts` tally (a no-op for anything but an
 *  executed step's end or error). */
export function tallyStep(counts: StepCounts, event: RunEvent): void {
  if (event.type !== "step.end" && event.type !== "step.error") return;
  const type = event.stepType;
  if (!type) return;
  const c = (counts[type] ??= { success: 0, error: 0, lastAt: event.ts });
  if (event.type === "step.end") c.success++;
  else c.error++;
  if (event.ts > c.lastAt) c.lastAt = event.ts;
}

/** `RunSummary.stepCounts` for a whole log. */
export function countSteps(events: RunEvent[]): StepCounts {
  const counts: StepCounts = {};
  for (const e of events) tallyStep(counts, e);
  return counts;
}

/** Add one event's spend to `RunSummary.totals`: a `step.end` carrying the
 *  fields `withUsage` puts there (core.ts), or a `step.error` carrying what
 *  the step spent before it failed. */
export function tallyUsage(totals: ModelUsage, event: RunEvent): void {
  if (event.type !== "step.end" && event.type !== "step.error") return;
  if (event.modelCalls === undefined && event.cost === undefined && event.usage === undefined) return;
  totals.modelCalls += event.modelCalls ?? 0;
  totals.cost += event.cost ?? 0;
  if (event.usage) totals.usage = addUsage(totals.usage, event.usage);
}

/** `RunSummary.totals` for a whole log. */
export function countUsage(events: RunEvent[]): ModelUsage {
  const totals: ModelUsage = { modelCalls: 0, usage: emptyUsage(), cost: 0 };
  for (const e of events) tallyUsage(totals, e);
  return totals;
}

export function summarizeFromEvents(
  workflow: string,
  runId: string,
  events: RunEvent[],
  status = "stale",
): PartialRunSummary | null {
  if (events.length === 0) return null;

  const prefix = `${workflow}/`;
  const isTopLevelStep = (path: string): boolean => {
    if (!path.startsWith(prefix)) return false;
    const rest = path.slice(prefix.length);
    return rest.length > 0 && !rest.includes("/") && !rest.includes("#");
  };

  const summary: PartialRunSummary = {
    runId,
    workflow,
    partial: true,
    status,
    eventCount: events.length,
    steps: {},
  };

  for (const e of events) {
    if (e.type === "run.start") {
      summary.startedAt ??= e.ts;
      if (e.input !== undefined) summary.input = e.input;
      if (e.origin) summary.origin = e.origin;
      if (e.visitor) summary.visitor = e.visitor;
      if (e.actor) summary.actor = e.actor;
    }
    if ((e.type === "step.end" || e.type === "step.replayed") && isTopLevelStep(e.path)) {
      const stepId = e.path.slice(prefix.length);
      delete summary.steps[stepId]; // re-insert so key order tracks completion order
      summary.steps[stepId] = e.output;
    }
    if (e.type === "step.error") {
      summary.lastError = { path: e.path, message: e.error?.message ?? "unknown", ts: e.ts };
    }
  }

  const last = events[events.length - 1]!;
  summary.lastEventAt = last.ts;
  summary.lastEvent = { type: last.type, path: last.path, ts: last.ts };
  return summary;
}

// ── Run buckets that are not workflows ──────────────────────────────────────

/**
 * Every `RunStore` read takes ONE key and there is no global run list, so a
 * run kept under a key that is not a workflow name is invisible to every
 * workflow listing by construction (plans/claims.md §3, §4.1):
 *
 *   - `step:<type>`  — a single-step run (`run_step`) worth keeping;
 *   - `check:<id>`   — a check run the verify pass kept because it cost money.
 *
 * The prefix is a STORE KEY only: `FileRunStore` parses it into a sibling
 * directory (`steps/<type>/runs/`, `checks/<id>/runs/`) and never writes it
 * to disk. Workflow and step names cannot contain `:`, so keys never collide.
 */
const RUN_BUCKETS = [
  { prefix: "step:", dir: "steps" },
  { prefix: "check:", dir: "checks" },
] as const;

export function stepRunKey(stepType: string): string {
  return `step:${stepType}`;
}

export function checkRunKey(checkId: string): string {
  return `check:${checkId}`;
}

/** The step type behind a `step:<type>` key, else null. */
export function stepTypeOfRunKey(key: string): string | null {
  return key.startsWith("step:") && key.length > 5 ? key.slice(5) : null;
}

/** A summary as an older strut wrote it, in today's shape: retention's
 *  first build (#693) flagged an evicted log `logEvicted: true` +
 *  `evictedAt`, which is `parts.log.evictedAt` now (plans/retention.md). */
export function upgradeSummary(summary: RunSummary): RunSummary {
  const old = summary as RunSummary & { logEvicted?: boolean; evictedAt?: string };
  if (!("logEvicted" in old) && !("evictedAt" in old)) return summary;
  const { logEvicted: gone, evictedAt, ...rest } = old;
  return gone ? withPart(rest, "log", { ...rest.parts?.log, evictedAt: evictedAt ?? rest.finishedAt }) : rest;
}

// ── Filesystem implementation ──────────────────────────────────────────────

/** Under the store's root: the workflows whose runs moved, old name → new. */
const RUN_MOVES_FILE = "run-moves.json";

/**
 * Stores runs under `<workspaceRoot>/workflows/<workflow>/runs/<runId>/` —
 * and the two non-workflow buckets (above) under `steps/<type>/runs/` and
 * `checks/<id>/runs/`. runId is a millisecond timestamp, giving natural sort
 * order and easy pagination.
 */
export class FileRunStore implements RunStore {
  private workspaceRoot: string;
  private archive: RunArchive | undefined;
  /** False on the `local()` view: nothing is restored. */
  private restores = true;

  /** A workflow whose runs moved (`moveRuns`) → where they are. */
  private moved: Map<string, string>;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
    const file = join(workspaceRoot, RUN_MOVES_FILE);
    this.moved = new Map(existsSync(file) ? Object.entries(JSON.parse(readFileSync(file, "utf-8")) as Record<string, string>) : []);
  }

  useArchive(archive: RunArchive): void {
    this.archive = archive;
  }

  local(): RunStore {
    if (!this.archive) return this;
    const view = new FileRunStore(this.workspaceRoot);
    view.archive = this.archive;
    view.moved = this.moved;
    view.restores = false;
    return view;
  }

  private runsDir(key: string): string {
    const bucket = RUN_BUCKETS.find((b) => key.startsWith(b.prefix));
    // A namespaced step type nests (`clip/compute-times`); no key may escape the root.
    const segments = (bucket ? key.slice(bucket.prefix.length) : key).split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.includes("\\"))) {
      throw new Error(`Invalid run store key "${key}"`);
    }
    return join(this.workspaceRoot, bucket?.dir ?? "workflows", ...segments, "runs");
  }

  async deleteRuns(workflow: string): Promise<void> {
    // The records go, so their logs in the bucket go too: read the keys first.
    const keys: string[] = [];
    if (this.archive) {
      for (const id of await this.listRuns(workflow)) {
        const key = (await this.getRunSummary(workflow, id))?.parts?.log?.archive?.key;
        if (key) keys.push(key);
      }
    }
    await rm(this.runsDir(workflow), { recursive: true, force: true });
    if (this.archive && keys.length) void forgetLogs(this.archive, keys);
  }

  async deleteRun(workflow: string, runId: string): Promise<void> {
    if (!runId || runId.includes("/") || runId.includes("\\") || runId === "." || runId === "..") throw new Error(`Invalid run id "${runId}"`);
    const key = this.archive ? (await this.getRunSummary(workflow, runId))?.parts?.log?.archive?.key : undefined;
    await this.oneAtATime(workflow, runId, () => rm(this.runDir(workflow, runId), { recursive: true, force: true }));
    if (this.archive && key) void forgetLogs(this.archive, [key]);
  }

  /** A run's folder; one that moved (`moveRuns`) is where it is now. A new
   *  run of the old name is that name's own. */
  private runDir(workflow: string, runId: string): string {
    const own = join(this.runsDir(workflow), runId);
    const to = this.moved.get(workflow);
    if (!to || existsSync(own)) return own;
    const there = join(this.runsDir(to), runId);
    return existsSync(there) ? there : own;
  }

  async moveRuns(from: string, to: string): Promise<void> {
    const [src, dst] = [this.runsDir(from), this.runsDir(to)];
    const ids = await readdir(src).catch(() => [] as string[]);
    if (!ids.length) return;
    // The name first: a run is found under it whichever side of the move it is on.
    for (const [old, at] of this.moved) if (at === from) this.moved.set(old, to);
    this.moved.set(from, to);
    const file = join(this.workspaceRoot, RUN_MOVES_FILE);
    await writeFile(`${file}.tmp`, JSON.stringify(Object.fromEntries(this.moved), null, 2), "utf-8");
    await rename(`${file}.tmp`, file);
    await mkdir(dst, { recursive: true });
    for (const id of ids) if (!existsSync(join(dst, id))) await rename(join(src, id), join(dst, id));
  }

  private logFile(workflow: string, runId: string): string {
    return join(this.runDir(workflow, runId), "events.jsonl");
  }

  /** The log's size on this disk, or null when it is not here. */
  private async localLogSize(workflow: string, runId: string): Promise<number | null> {
    try {
      return (await stat(this.logFile(workflow, runId))).size;
    } catch {
      return null;
    }
  }

  /** One change at a time to a run's summary and whether its log is here:
   *  an eviction, a restore, the record of an upload and a resume's clear
   *  each read the summary and act on it, and must not cross. */
  private oneAtATime<T>(workflow: string, runId: string, fn: () => Promise<T>): Promise<T> {
    return serially(this.runDir(workflow, runId), fn);
  }

  /** Before a read of the log: bring it back when the bucket has it and
   *  this disk does not. One restore at a time per run; the readers that
   *  waited find the file. The summary says "not evicted" before the
   *  download, so a process that dies between the two leaves a run the next
   *  read restores, and never a log the sweep cannot see. */
  private async ensureLog(workflow: string, runId: string): Promise<void> {
    const archive = this.archive;
    if (!archive || !this.restores) return;
    if ((await this.localLogSize(workflow, runId)) !== null) return;
    await this.oneAtATime(workflow, runId, async () => {
      const summary = await this.getRunSummary(workflow, runId);
      const held = summary?.parts?.log?.archive;
      if (!summary || !held || (await this.localLogSize(workflow, runId)) !== null) return;
      await this.finalize(workflow, runId, withPart(summary, "log", { archive: held, restoredAt: new Date().toISOString() }));
      try {
        await this.download(archive, workflow, runId, held);
      } catch (err) {
        // The summary as it was, unless the run's records went meanwhile.
        if (await this.getRunSummary(workflow, runId)) await this.finalize(workflow, runId, summary);
        throw err;
      }
    });
  }

  /** The archived log back in its place. The caller holds the run's lock. */
  private async download(archive: RunArchive, workflow: string, runId: string, log: ArchivedPart): Promise<void> {
    try {
      await downloadLog(archive.objects, log, this.logFile(workflow, runId));
    } catch (err) {
      throw this.unreadable(archive, workflow, runId, err);
    }
    console.log(`[archive] restored the log of ${workflow}/${runId} from ${archive.label}`);
  }

  private unreadable(archive: RunArchive, workflow: string, runId: string, err: unknown): RunArchiveError {
    return new RunArchiveError(`The log of run ${runId} of "${workflow}" is archived in ${archive.label} and could not be restored: ${errorText(err)}`);
  }

  async archiveRun(workflow: string, runId: string, at: string): Promise<{ archive?: ArchivedPart } | null> {
    const archive = this.archive;
    if (!archive) throw new Error("this run store has no archive");
    const before = await this.getRunSummary(workflow, runId);
    const recorded = before?.parts?.log?.archive;
    const local = await this.localLogSize(workflow, runId);
    if (local === null) return {};
    // A log only grows, so the bucket's copy holds this one while it is at
    // least as long. A shorter local log (a torn tail cut off, a file a
    // crash left short) is never uploaded over it.
    if (recorded && local <= recorded.bytes) {
      // Recorded on an earlier sweep, and the caller is about to evict on
      // this answer: ask the bucket again. An object a lifecycle rule
      // expired, or one written over, is uploaded again. A HEAD that fails
      // is "not held" too: without `s3:ListBucket` a missing key is a 403.
      const held = await archive.objects.head(recorded.key).catch(() => null);
      if (held?.size === recorded.size) return { archive: recorded };
    }
    const key = logKey(archive, workflow, runId);
    const log: ArchivedPart = { key, ...(await uploadLog(archive.objects, key, this.logFile(workflow, runId))), at };
    // A resume may have cleared the summary and gone on while the log was
    // uploaded: record only an upload of the log as it still is, on the
    // summary of the same finish.
    return this.oneAtATime(workflow, runId, async () => {
      if ((await this.localLogSize(workflow, runId)) !== log.bytes) return null;
      const now = await this.getRunSummary(workflow, runId);
      if (!now !== !before || now?.finishedAt !== before?.finishedAt) return null;
      if (now) await this.finalize(workflow, runId, withPart(now, "log", { ...now.parts?.log, archive: log }));
      return { archive: log };
    });
  }

  async setRunCallback(workflow: string, runId: string, url: string): Promise<void> {
    const dir = this.runDir(workflow, runId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "callback.json"), JSON.stringify({ url }), "utf-8");
  }

  async getRunCallback(workflow: string, runId: string): Promise<string | null> {
    try {
      const { url } = JSON.parse(await readFile(join(this.runDir(workflow, runId), "callback.json"), "utf-8")) as { url?: unknown };
      return typeof url === "string" ? url : null;
    } catch {
      return null;
    }
  }

  async setRunMcp(workflow: string, runId: string, servers: McpServer[]): Promise<void> {
    const dir = this.runDir(workflow, runId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "mcp.json"), JSON.stringify({ servers }), { encoding: "utf-8", mode: 0o600 });
  }

  async getRunMcp(workflow: string, runId: string): Promise<McpServer[] | null> {
    try {
      const { servers } = JSON.parse(await readFile(join(this.runDir(workflow, runId), "mcp.json"), "utf-8")) as { servers?: unknown };
      return Array.isArray(servers) ? (servers as McpServer[]) : null;
    } catch {
      return null;
    }
  }

  async setRunJobCallback(workflow: string, runId: string, url: string): Promise<void> {
    const dir = this.runDir(workflow, runId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "job-callback.json"), JSON.stringify({ url }), { encoding: "utf-8", mode: 0o600 });
  }

  async getRunJobCallback(workflow: string, runId: string): Promise<string | null> {
    try {
      const { url } = JSON.parse(await readFile(join(this.runDir(workflow, runId), "job-callback.json"), "utf-8")) as { url?: unknown };
      return typeof url === "string" ? url : null;
    } catch {
      return null;
    }
  }

  /** `<run>/steps/<encoded path>.jsonl`: one line a record. */
  private stepRecordsFile(workflow: string, runId: string, path: string): string {
    return join(this.runDir(workflow, runId), "steps", `${encodeURIComponent(path)}.jsonl`);
  }

  async appendStepRecord(workflow: string, runId: string, path: string, record: unknown): Promise<void> {
    const file = this.stepRecordsFile(workflow, runId, path);
    await serially(file, async () => {
      await mkdir(join(this.runDir(workflow, runId), "steps"), { recursive: true });
      await appendFile(file, JSON.stringify(record) + "\n", "utf-8");
    });
  }

  async stepRecords(workflow: string, runId: string, path: string): Promise<unknown[]> {
    let text: string;
    try {
      text = await readFile(this.stepRecordsFile(workflow, runId, path), "utf-8");
    } catch {
      return [];
    }
    // A line the process died writing is the last, and is not a record.
    const out: unknown[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        break;
      }
    }
    return out;
  }

  async dropStepRecords(workflow: string, runId: string, path: string): Promise<void> {
    const file = this.stepRecordsFile(workflow, runId, path);
    await serially(file, () => rm(file, { force: true }));
  }

  /** `<run>/calls/<encoded name>.json`, written beside and renamed into place. */
  async putModelCalls(workflow: string, runId: string, name: string, record: unknown): Promise<void> {
    const dir = join(this.runDir(workflow, runId), "calls");
    const file = join(dir, `${encodeURIComponent(name)}.json`);
    await serially(file, async () => {
      await mkdir(dir, { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(record), "utf-8");
      await rename(`${file}.tmp`, file);
    });
  }

  async modelCalls(workflow: string, runId: string): Promise<Array<{ name: string; record: unknown }>> {
    const dir = join(this.runDir(workflow, runId), "calls");
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
    const out: Array<{ name: string; record: unknown }> = [];
    for (const f of files) {
      try {
        out.push({ name: decodeURIComponent(f.slice(0, -5)), record: JSON.parse(await readFile(join(dir, f), "utf-8")) });
      } catch {
        // One the process died writing is left out: its last whole copy was renamed in place.
      }
    }
    return out;
  }

  async append(workflow: string, runId: string, event: RunEvent): Promise<void> {
    const dir = this.runDir(workflow, runId);
    const line = JSON.stringify(event) + "\n";
    const file = join(dir, "events.jsonl");
    await serially(file, async () => {
      await mkdir(dir, { recursive: true });
      await appendFile(file, line, "utf-8");
    });
    wakeTails(file);
  }

  async finalize(workflow: string, runId: string, summary: RunSummary): Promise<void> {
    const dir = this.runDir(workflow, runId);
    await mkdir(dir, { recursive: true });
    // Written beside and renamed into place: a plain writeFile truncates
    // first, and a reader polling `getRunSummary` in that window saw an
    // empty file. rename is atomic, so a reader sees no summary or the whole
    // one. (A resume clears the old one first, `clearRunSummary`.)
    const tmp = join(dir, "run.json.tmp");
    await writeFile(tmp, JSON.stringify(summary, null, 2), "utf-8");
    await rename(tmp, join(dir, "run.json"));
  }

  /** List runs for a workflow, sorted newest first. Returns dir names (timestamps). */
  async listRuns(workflow: string): Promise<string[]> {
    const runsDir = this.runsDir(workflow);
    try {
      const entries = await readdir(runsDir);
      // Sort descending (newest first) — timestamps sort lexicographically
      return entries.sort((a, b) => b.localeCompare(a));
    } catch {
      return [];
    }
  }

  /** Read run.json for a specific run. */
  async getRunSummary(workflow: string, runId: string): Promise<RunSummary | null> {
    try {
      const raw = await readFile(
        join(this.runDir(workflow, runId), "run.json"),
        "utf-8",
      );
      return upgradeSummary(JSON.parse(raw) as RunSummary);
    } catch {
      return null;
    }
  }

  async clearRunSummary(workflow: string, runId: string): Promise<void> {
    await this.oneAtATime(workflow, runId, async () => {
      // The summary is the one pointer to an archived log. A resume read the
      // log before it got here; had the sweep evicted it since, the run
      // would go on from an empty log and its next upload would replace the
      // whole one in the bucket. So the log comes back first.
      if (this.archive && (await this.localLogSize(workflow, runId)) === null) {
        const held = (await this.getRunSummary(workflow, runId))?.parts?.log?.archive;
        if (held) await this.download(this.archive, workflow, runId, held);
      }
      await rm(join(this.runDir(workflow, runId), "run.json"), { force: true });
    });
  }

  async readLogTail(workflow: string, runId: string, maxBytes: number): Promise<RunEvent[]> {
    await this.ensureLog(workflow, runId);
    let fh;
    try {
      fh = await open(join(this.runDir(workflow, runId), "events.jsonl"), "r");
    } catch {
      return [];
    }
    try {
      const { size } = await fh.stat();
      const start = Math.max(0, size - maxBytes);
      const buf = Buffer.alloc(size - start);
      await fh.read(buf, 0, buf.length, start);
      const lines = buf.toString("utf-8").split("\n");
      if (start > 0) lines.shift(); // begins mid-line
      const events: RunEvent[] = [];
      for (const line of lines) {
        try {
          if (line.trim()) events.push(JSON.parse(line) as RunEvent);
        } catch {
          // a torn final line
        }
      }
      return events;
    } finally {
      await fh.close();
    }
  }

  async runWrittenAt(workflow: string, runId: string): Promise<number | null> {
    const at = await this.logWrittenAt(workflow, runId);
    if (at !== null) return at;
    try {
      return (await stat(this.runDir(workflow, runId))).mtimeMs;
    } catch {
      return null;
    }
  }

  async evictRun(workflow: string, runId: string, evictedAt: string, fallback?: RunSummary): Promise<boolean> {
    return this.oneAtATime(workflow, runId, async () => {
      const summary = (await this.getRunSummary(workflow, runId)) ?? fallback;
      if (!summary) return false;
      if (this.archive) {
        // The log goes only when the bucket holds it: all of it, or more.
        const local = await this.localLogSize(workflow, runId);
        const held = summary.parts?.log?.archive;
        if (local !== null && !(held && local <= held.bytes)) return false;
      }
      const dir = this.runDir(workflow, runId);
      await mkdir(dir, { recursive: true });
      for (const entry of await readdir(dir)) if (entry !== "run.json") await rm(join(dir, entry), { recursive: true, force: true });
      await this.finalize(workflow, runId, withPart(summary, "log", { ...summary.parts?.log, evictedAt }));
      return true;
    });
  }

  /**
   * Tail a run's event log: yield every event from the start of the file
   * (history), then follow appends (live) until a terminal event
   * (`run.end` / `run.error`) is seen, at which point the generator returns.
   *
   * The append-only log is the ordered source of truth, so the history→live
   * join is naturally race-free: we read from a byte offset to EOF, then
   * keep re-reading from the new offset. Partial trailing lines (a write
   * caught mid-flush) are buffered until their newline arrives. One code path
   * serves completed *and* in-flight runs — a completed run drains the file
   * and returns immediately; a live run polls (`intervalMs`) for appends.
   *
   * The only "polling" is the server noticing appends — invisible to clients.
   * Pass an `AbortSignal` (e.g. on client disconnect) to stop early.
   */
  async *tailEvents(
    workflow: string,
    runId: string,
    opts: TailOpts = {},
  ): AsyncGenerator<RunEvent> {
    await this.ensureLog(workflow, runId);
    const file = join(this.runDir(workflow, runId), "events.jsonl");
    // `run.error`/`run.cancelled` are no longer unconditionally terminal: a
    // later `run.resumed` reopens the stream (historical tails scan ahead;
    // live tails consult `opts.stillLive` — the server's controllers map).
    yield* tailJsonl<RunEvent>(file, isTerminal, { ...opts, reopens: reopensRun });
  }

  /** Truncate a torn tail (§5.1): a process killed mid-append — `appendFile`
   *  writes large outputs in several chunks — leaves a partial final line
   *  with no newline. Left alone, the resumed run's first append would be
   *  glued onto it, silently losing that event and making the merged line
   *  unparseable. Drop everything after the last newline; the fragment
   *  belongs to an incomplete unit by definition. */
  async repairLog(workflow: string, runId: string): Promise<boolean> {
    await this.ensureLog(workflow, runId);
    const file = join(this.runDir(workflow, runId), "events.jsonl");
    let fh;
    try {
      fh = await open(file, "r+");
    } catch {
      return false; // no log yet — nothing to heal
    }
    try {
      const { size } = await fh.stat();
      if (size === 0) return false;
      const tail = Buffer.alloc(1);
      await fh.read(tail, 0, 1, size - 1);
      if (tail[0] === 0x0a) return false; // ends in "\n" — intact
      // Walk back to the last newline (reading in blocks from the end).
      const block = 64 * 1024;
      let end = size;
      let cut = 0;
      while (end > 0) {
        const start = Math.max(0, end - block);
        const buf = Buffer.alloc(end - start);
        await fh.read(buf, 0, buf.length, start);
        const nl = buf.lastIndexOf(0x0a);
        if (nl >= 0) {
          cut = start + nl + 1;
          break;
        }
        end = start;
      }
      await fh.truncate(cut);
      console.warn(
        `[store] repaired torn tail of ${workflow}/${runId}: dropped ${size - cut} bytes after the last complete event`,
      );
      return true;
    } finally {
      await fh.close();
    }
  }

  /** Read events.jsonl for a specific run. Tolerates corrupt lines — a
   *  torn tail from a crash mid-append (§5.1), or any line that failed to
   *  parse — by skipping them with a warning: an unreadable log would leave
   *  the run stuck (unresumable, unlistable), and a corrupt line never
   *  belongs to a completed unit. */
  async getRunEvents(workflow: string, runId: string): Promise<RunEvent[]> {
    await this.ensureLog(workflow, runId);
    const file = join(this.runDir(workflow, runId), "events.jsonl");
    const events: RunEvent[] = [];
    try {
      const rl = createInterface({ input: createReadStream(file, { encoding: "utf-8" }), crlfDelay: Infinity });
      for await (const line of rl) {
        if (!line.trim()) continue;
        const event = parseJsonlLine<RunEvent>(line, file);
        if (event !== undefined) events.push(event);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      const bytes = await stat(file).then((st) => st.size, () => undefined);
      throw new RunLogUnreadableError(workflow, runId, file, bytes, err);
    }
    return events;
  }

  async logSize(workflow: string, runId: string): Promise<number> {
    const local = await this.localLogSize(workflow, runId);
    if (local !== null || !this.archive || !this.restores) return local ?? 0;
    return (await this.getRunSummary(workflow, runId))?.parts?.log?.archive?.bytes ?? 0;
  }

  async logWrittenAt(workflow: string, runId: string): Promise<number | null> {
    try {
      return (await stat(join(this.runDir(workflow, runId), "events.jsonl"))).mtimeMs;
    } catch {
      return null;
    }
  }

  /** The first line, read in blocks up to its newline. The runner writes
   *  `run.start` first; a log that begins otherwise is read whole. An
   *  archived log's is read from the bucket and the log stays there: a pass
   *  over a day's runs asks each who started it. */
  async getRunStart(workflow: string, runId: string): Promise<RunEvent | null> {
    const line = (await this.localFirstLine(workflow, runId)) ?? (await this.archivedFirstLine(workflow, runId));
    if (!line?.trim()) return null;
    const first = parseJsonlLine<RunEvent>(line, this.logFile(workflow, runId));
    if (first?.type === "run.start") return first;
    return (await this.getRunEvents(workflow, runId)).find((e) => e.type === "run.start") ?? null;
  }

  /** Null when the log is not on this disk. */
  private async localFirstLine(workflow: string, runId: string): Promise<string | null> {
    let fh;
    try {
      fh = await open(this.logFile(workflow, runId), "r");
    } catch {
      return null;
    }
    const chunks: Buffer[] = [];
    try {
      const block = Buffer.alloc(64 * 1024);
      for (let at = 0; ; ) {
        const { bytesRead } = await fh.read(block, 0, block.length, at);
        if (bytesRead === 0) break;
        const nl = block.subarray(0, bytesRead).indexOf(0x0a);
        chunks.push(Buffer.from(block.subarray(0, nl === -1 ? bytesRead : nl)));
        if (nl !== -1) break;
        at += bytesRead;
      }
    } finally {
      await fh.close();
    }
    return Buffer.concat(chunks).toString("utf-8");
  }

  /** Null when the bucket has no log of the run's, or this store reads
   *  only its disk. */
  private async archivedFirstLine(workflow: string, runId: string): Promise<string | null> {
    const archive = this.archive;
    if (!archive || !this.restores) return null;
    const held = (await this.getRunSummary(workflow, runId))?.parts?.log?.archive;
    if (!held) return null;
    try {
      return await firstLineOf(archive.objects, held);
    } catch (err) {
      throw this.unreadable(archive, workflow, runId, err);
    }
  }

  async lastRunAt(workflow: string): Promise<number | null> {
    return lastRunAtFromIds(await this.listRuns(workflow));
  }
}

// ── In-memory implementation ───────────────────────────────────────────────

/**
 * A complete ephemeral backend (not just a write-only test stub): run
 * history, SSE reattach, durable resume, and promotions all work over it —
 * the records just don't survive the process.
 */
export class MemoryRunStore implements RunStore {
  events: Map<string, RunEvent[]> = new Map();
  summaries: Map<string, RunSummary> = new Map();
  callbacks: Map<string, string> = new Map();
  mcp: Map<string, McpServer[]> = new Map();
  jobCallbacks: Map<string, string> = new Map();
  /** A step's own records, by `<workflow>/<runId>` then path. */
  steps: Map<string, Map<string, unknown[]>> = new Map();
  /** Recorded model calls, by `<workflow>/<runId>` then name. */
  calls: Map<string, Map<string, unknown>> = new Map();

  private key(workflow: string, runId: string): string {
    return `${workflow}/${runId}`;
  }

  async putModelCalls(workflow: string, runId: string, name: string, record: unknown): Promise<void> {
    const k = this.key(workflow, runId);
    const run = this.calls.get(k) ?? new Map<string, unknown>();
    this.calls.set(k, run);
    run.set(name, JSON.parse(JSON.stringify(record ?? null)));
  }

  async modelCalls(workflow: string, runId: string): Promise<Array<{ name: string; record: unknown }>> {
    const run = this.calls.get(this.key(workflow, runId));
    return run ? [...run.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, record]) => ({ name, record })) : [];
  }

  async appendStepRecord(workflow: string, runId: string, path: string, record: unknown): Promise<void> {
    const k = this.key(workflow, runId);
    const run = this.steps.get(k) ?? new Map<string, unknown[]>();
    this.steps.set(k, run);
    // Through JSON, like the file store: what is read back is what a file would hold.
    run.set(path, [...(run.get(path) ?? []), JSON.parse(JSON.stringify(record ?? null))]);
  }

  async stepRecords(workflow: string, runId: string, path: string): Promise<unknown[]> {
    return [...(this.steps.get(this.key(workflow, runId))?.get(path) ?? [])];
  }

  async dropStepRecords(workflow: string, runId: string, path: string): Promise<void> {
    this.steps.get(this.key(workflow, runId))?.delete(path);
  }

  async listRuns(workflow: string): Promise<string[]> {
    const prefix = `${workflow}/`;
    const ids = new Set<string>();
    // A run id has no `/`: `step:clip` must not list `step:clip/trim`'s runs.
    const idOf = (k: string) => (k.startsWith(prefix) && !k.slice(prefix.length).includes("/") ? k.slice(prefix.length) : null);
    for (const k of [...this.events.keys(), ...this.summaries.keys()]) {
      const id = idOf(k);
      if (id) ids.add(id);
    }
    return [...ids].sort((a, b) => b.localeCompare(a));
  }

  async getRunSummary(workflow: string, runId: string): Promise<RunSummary | null> {
    return this.summaries.get(this.key(workflow, runId)) ?? null;
  }

  async clearRunSummary(workflow: string, runId: string): Promise<void> {
    this.summaries.delete(this.key(workflow, runId));
  }

  async readLogTail(workflow: string, runId: string, maxBytes: number): Promise<RunEvent[]> {
    const out: RunEvent[] = [];
    let bytes = 0;
    for (const e of [...(this.events.get(this.key(workflow, runId)) ?? [])].reverse()) {
      bytes += Buffer.byteLength(JSON.stringify(e)) + 1;
      if (bytes > maxBytes) break;
      out.unshift(e);
    }
    return out;
  }

  async runWrittenAt(workflow: string, runId: string): Promise<number | null> {
    return this.logWrittenAt(workflow, runId);
  }

  async evictRun(workflow: string, runId: string, evictedAt: string, fallback?: RunSummary): Promise<boolean> {
    const k = this.key(workflow, runId);
    const summary = this.summaries.get(k) ?? fallback;
    if (!summary) return false;
    this.events.delete(k);
    this.callbacks.delete(k);
    this.mcp.delete(k);
    this.jobCallbacks.delete(k);
    this.steps.delete(k);
    this.calls.delete(k);
    this.summaries.set(k, withPart(summary, "log", { ...summary.parts?.log, evictedAt }));
    return true;
  }

  async deleteRuns(workflow: string): Promise<void> {
    for (const id of await this.listRuns(workflow)) {
      this.events.delete(this.key(workflow, id));
      this.summaries.delete(this.key(workflow, id));
      this.callbacks.delete(this.key(workflow, id));
      this.mcp.delete(this.key(workflow, id));
      this.jobCallbacks.delete(this.key(workflow, id));
    }
    // Every record of the workflow's runs, as the file store's directory goes.
    for (const map of [this.steps, this.calls]) {
      for (const k of [...map.keys()]) {
        if (k.startsWith(`${workflow}/`) && !k.slice(workflow.length + 1).includes("/")) map.delete(k);
      }
    }
  }

  async deleteRun(workflow: string, runId: string): Promise<void> {
    const k = this.key(workflow, runId);
    this.events.delete(k);
    this.summaries.delete(k);
    this.callbacks.delete(k);
    this.mcp.delete(k);
    this.jobCallbacks.delete(k);
    this.steps.delete(k);
    this.calls.delete(k);
  }

  async setRunCallback(workflow: string, runId: string, url: string): Promise<void> {
    this.callbacks.set(this.key(workflow, runId), url);
  }

  async getRunCallback(workflow: string, runId: string): Promise<string | null> {
    return this.callbacks.get(this.key(workflow, runId)) ?? null;
  }

  async setRunMcp(workflow: string, runId: string, servers: McpServer[]): Promise<void> {
    this.mcp.set(this.key(workflow, runId), servers);
  }

  async getRunMcp(workflow: string, runId: string): Promise<McpServer[] | null> {
    return this.mcp.get(this.key(workflow, runId)) ?? null;
  }

  async setRunJobCallback(workflow: string, runId: string, url: string): Promise<void> {
    this.jobCallbacks.set(this.key(workflow, runId), url);
  }

  async getRunJobCallback(workflow: string, runId: string): Promise<string | null> {
    return this.jobCallbacks.get(this.key(workflow, runId)) ?? null;
  }

  async getRunEvents(workflow: string, runId: string): Promise<RunEvent[]> {
    return [...(this.events.get(this.key(workflow, runId)) ?? [])];
  }

  /** The bytes the events would take as JSON lines — the file store's measure. */
  async logSize(workflow: string, runId: string): Promise<number> {
    let size = 0;
    for (const e of this.events.get(this.key(workflow, runId)) ?? []) size += Buffer.byteLength(JSON.stringify(e)) + 1;
    return size;
  }

  async logWrittenAt(workflow: string, runId: string): Promise<number | null> {
    const last = this.events.get(this.key(workflow, runId))?.at(-1);
    const t = last ? Date.parse(last.ts) : NaN;
    return Number.isFinite(t) ? t : null;
  }

  async getRunStart(workflow: string, runId: string): Promise<RunEvent | null> {
    return (this.events.get(this.key(workflow, runId)) ?? []).find((e) => e.type === "run.start") ?? null;
  }

  tailEvents(workflow: string, runId: string, opts: TailOpts = {}): AsyncGenerator<RunEvent> {
    return tailFromPolling(this, workflow, runId, opts);
  }

  async lastRunAt(workflow: string): Promise<number | null> {
    return lastRunAtFromIds(await this.listRuns(workflow));
  }

  async append(workflow: string, runId: string, event: RunEvent): Promise<void> {
    const k = this.key(workflow, runId);
    if (!this.events.has(k)) {
      this.events.set(k, []);
    }
    this.events.get(k)!.push(event);
    wakeTails(`${workflow}/${runId}`);
  }

  async finalize(workflow: string, runId: string, summary: RunSummary): Promise<void> {
    this.summaries.set(this.key(workflow, runId), summary);
  }

  /** Helper for tests: get events by workflow + runId. */
  getEvents(workflow: string, runId: string): RunEvent[] {
    return this.events.get(this.key(workflow, runId)) ?? [];
  }

  /** Helper for tests: get summary by workflow + runId. */
  getSummary(workflow: string, runId: string): RunSummary | undefined {
    return this.summaries.get(this.key(workflow, runId));
  }
}

let lastRunId = 0;

/** A run id: the launch time in ms, which sorts naturally and reads as a
 *  timestamp. Unique within this process — two launches in the same
 *  millisecond would otherwise share a run directory, an events log, and
 *  (for the git/* steps) a worktree dir. */
export function generateRunId(): string {
  const now = Date.now();
  lastRunId = now > lastRunId ? now : lastRunId + 1;
  return lastRunId.toString();
}
