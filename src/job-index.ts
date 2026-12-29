/**
 * The job INDEX (plans/job-index.md §2–§3): a job read back as one view —
 * its record (`jobs.ts`: title, who started it, one line per run, holds,
 * repositories), its runs' status from the run store, its threads from the
 * session store, its files, and its CURRENT deliverables folded from its
 * runs' outputs. The record stays the store of record; this is the read
 * side, one policy layer behind both doors: `GET /jobs[/:id]` and the
 * `job/list` / `job/get` / `job/read` steps an agent is granted. Every read
 * works on the filesystem backend with no graph at all; the graph's
 * `StrutJob` node (projector.ts) is built from `get`.
 *
 * The fold is where "the same `id` on a later run is a newer version of
 * the same thing" (plans/jobs.md §3) becomes real: the job's top-level
 * successful runs, newest first, the first occurrence of each id winning,
 * resolved to links the way a run's own `…/artifacts` are. Nothing is
 * stored; a file a later turn overwrote serves the later bytes behind the
 * same link. A child run's artifacts are never folded — a turn names what
 * it wants shown. A turn that ran on a peer (the `builder`'s `remote`
 * branch) folds its deliverables tagged with that peer, as they came: never
 * a link here, never `not found` (artifact-refs.ts).
 */

import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { RunArchiveError } from "./run-archive.js";
import type { RunStore } from "./store.js";
import type { SessionInfo, SessionStore } from "./session-store.js";
import { idProblem, sessionInfo } from "./session-store.js";
import { artifactEntriesOf, artifactIdOf, artifactKind, resolveArtifactRefs, type ArtifactRef } from "./artifact-refs.js";
import { aboutNodes, liveLinks, type AboutLink } from "./about.js";
import { isTrialJob, jobBudgetOf, jobFileExists, jobFilePath, jobHolder, jobRoot, jobsAbout, jobsByUse, jobSpentUsd, listJobFiles, noteJobSessions, openJobFiles, readJobRecord, turnOf, type JobBudget, type JobHold, type JobRecord, type JobRun } from "./jobs.js";
import { pastCut } from "./job-case.js";
import { foldJobThreads, type JobThread, type ThreadRun } from "./job-threads.js";
import { enrichRunConcepts, runConcepts, type RunConcept } from "./run-concepts.js";
import type { ConceptSources } from "./concept-sources.js";
import { turnDetails, type TurnDetails } from "./run-details.js";
import type { RunEvent, RunSummary } from "./core.js";
import { searchWorkflows } from "./search.js";

export interface JobIndexDeps {
  dataDir: string;
  /** Summaries for the run list and the artifact fold; logs for the threads. */
  store: Pick<RunStore, "getRunSummary" | "getRunEvents">;
  /** `turns` reads a job's threads (`JobRecord.sessions`) — their turn
   *  lines, the context after each turn — for the view and the thread fold.
   *  `list` is read once per server, to fill in the records from before
   *  `sessions` was kept (`sessionsIndexed`). */
  sessions?: Pick<SessionStore, "list" | "turns">;
  /** Whether a run is executing in this process (a run controller). A run
   *  with no summary that is not is `stale` — cut off by a restart and not
   *  resumed. Absent, such a run reads `running`. */
  isLive?: (workflow: string, runId: string) => boolean;
  /** Which run holds a thread now (`SessionsCapability.holder`), for `busy`. */
  sessionHolder?: (id: string) => unknown;
  /** A workflow the meta surface may not read the runs of (`Flow.sealed`,
   *  src/sealed.ts): its runs are listed with their status and nothing
   *  more, and their artifacts are not folded — `job/get` is that surface
   *  from inside a run. */
  sealed?: (workflow: string) => Promise<boolean>;
  /** A published app's version — the active one, or the one named — with
   *  its build, for a `{ kind: "app", app: <name> }` deliverable (the
   *  builder's); null for no such app. Absent, such an entry is an error. */
  appVersion?: (name: string, version?: string) => Promise<{ version: string; hash?: string; builtAt?: string } | null>;
  /** How long a search (`list` with `q`) may read, in ms (default
   *  `JOB_SEARCH_BUDGET_MS`). */
  searchBudgetMs?: number;
  /** Enriches `runs[].concepts` with seeded status for historical logs. */
  conceptSources?: Pick<ConceptSources, "fromGitByRefs">;
}

/** How long a search reads before it answers with what it found. A search
 *  reads every job's deliverables until it has `limit` matches, so a word
 *  few jobs carry read every job on the server: 65–106 s on a box of a few
 *  thousand jobs, and once 18 minutes, which held a Jamie turn that long
 *  (2026-12-09). */
export const JOB_SEARCH_BUDGET_MS = 5_000;
/** The most a listing with `count` reads for: past it, it says no total. */
export const JOB_COUNT_BUDGET_MS = 1_000;

/** How many jobs' search text the index keeps (`searchText`). */
const SEARCH_TEXT_CACHE_MAX = 20_000;

/** `GET /jobs`. */
export interface JobList {
  jobs: JobListing[];
  /** A search that stopped on its time limit: the `usedAt` of the oldest
   *  job it read. Jobs used before it were not searched. */
  searchedSince?: string;
  /** With `count`: how many match in all. Absent when counting them took too long. */
  total?: number;
}

/** One row of `GET /jobs`. */
export interface JobListing {
  job: string;
  title?: string;
  createdBy?: string;
  /** Everyone who launched a run under the job, first seen first. */
  actors?: string[];
  createdAt?: string;
  usedAt: string;
  /** The run holding the directory now. */
  busy?: string;
  /** The repositories its working copies are of, as `host/owner/name`
   *  (`github.com/stakwork/strut`). Absent with none. */
  repos?: string[];
  /** The workflow the job's newest TURN ran — `job` or `builder`
   *  (`turnOf`, `JOB_WORKFLOWS`): what the job is, what `job/continue`
   *  launches next. Absent before the first turn. */
  workflow?: string;
  runs: number;
  holds: number;
  /** What the job's model calls cost so far, in dollars (`jobSpentUsd`: its
   *  `spent` ledger, every run that spends its budget). Absent before a run
   *  that called a model settled. */
  spentUsd?: number;
  /** The job's budget (src/jobs.ts `budgetUsd`): its cap in dollars, what
   *  it has spent and what is left. Absent with none. */
  budget?: JobBudget;
  /** What it delivered, the newest run's first: only when `list` was
   *  asked for them (`artifacts: true`). */
  artifacts?: JobArtifact[];
  /** The nodes it is about, by ref_id (src/about.ts). */
  about?: string[];
}

export interface JobRunView extends JobRun {
  /** From the run's summary; without one, `running` while it executes and
   *  `stale` when a restart cut it off and it was not resumed. */
  status: "running" | "success" | "error" | "cancelled" | "waiting" | "stale";
  durationMs?: number;
  error?: string;
  /** A sealed workflow's run: nothing of it is read past its status. */
  sealed?: true;
  /** The Concepts it read or was given (`runConcepts`): with the threads,
   *  or with `concepts: true` alone; for the newest `limit` runs. */
  concepts?: RunConcept[];
  /** What it took once it settled (`turnDetails`: model, effort, time,
   *  tokens, cost, calls per tool), off the same log read as `concepts`. */
  details?: TurnDetails;
}

/** One current deliverable: a resolved ref, and the run that last reported it. */
export interface JobArtifact extends ArtifactRef {
  runId: string;
  /** Relative to the job's directory, as declared — what `job/read` takes.
   *  With `peer`: relative to that peer's `job` directory, unread here. */
  path?: string;
}

/** `GET /jobs/:id`. */
export interface JobView extends Omit<JobListing, "runs" | "holds" | "about"> {
  /** Its live links (src/about.ts): `job/get` names each node. */
  about?: AboutLink[];
  holds: JobHold[];
  /** The address of what the job holds, by kind: the first hold of each
   *  kind that has a `url` (`{ pod: "https://…" }`), then each hold's named
   *  `links` by name (`{ pod, admin }`). A job with two pods names them by
   *  id in `holds`. */
  urls: Record<string, string>;
  /** The repositories checked out into the directory, relative to it. */
  repos: string[];
  /** Every file in the directory, repositories skipped. */
  files: string[];
  /** Newest first. */
  runs: JobRunView[];
  /** The threads made under the job (a turn line's `job`), or named after
   *  it — the job id, or `<job>/…` — for threads committed before the line
   *  carried the field. Read from the record's `sessions`, newest first. */
  sessions: Array<SessionInfo & { busy?: true }>;
  /** The current deliverables (the fold). */
  artifacts: JobArtifact[];
  /** The latest reply: `output.text` of the newest successful top-level
   *  run, when its output carries one. */
  text?: string;
  /** The job's agent threads (plans/jobs-sidebar.md §1, `src/job-threads.ts`):
   *  every agent execution in its runs' logs grouped by session, each turn
   *  with its run, usage, cost, tool calls and the artifacts that run
   *  declared, and under it what it spawned. Chronological. Absent when
   *  not asked for (`threads: false`). */
  threads?: JobThread[];
  /** Runs past `limit` (newest first) that the thread fold left out. */
  omittedRuns?: number;
}

export interface GetJobOptions {
  /** Fold the threads (default true). */
  threads?: boolean;
  /** Include each turn's touched graph nodes (default: a count only). */
  nodes?: boolean;
  /** How many runs, newest first, the thread fold reads (default 100). */
  limit?: number;
  /** Each run's Concepts (`runs[].concepts`) and a settled run's
   *  `details` without the threads: the newest `limit` runs' logs read for
   *  them alone, a settled run's once. */
  concepts?: boolean;
}

/** How many settled runs' log folds the index keeps, so a page polling a
 *  job reads again only the log of a run still going. */
const CONCEPTS_CACHE_MAX = 2_000;
const SETTLED = new Set(["success", "error", "cancelled"]);

/** What a run's log gives a page: the Concepts it read and, once it
 *  settled, its details. */
interface RunLogFold {
  concepts: RunConcept[];
  details?: TurnDetails;
}

async function foldRunLog(
  summary: RunSummary | null | undefined,
  events: readonly RunEvent[],
  conceptSources?: Pick<ConceptSources, "fromGitByRefs">,
): Promise<RunLogFold> {
  const concepts = await enrichRunConcepts(runConcepts(events), conceptSources);
  return { concepts, ...(summary && SETTLED.has(summary.status) ? { details: turnDetails(summary, events) } : {}) };
}

/** The thread fold reads this many runs unless told otherwise. */
export const THREADS_RUN_LIMIT = 100;

/** One file of a job's directory, for the agent's door (`job/read`). */
export interface JobFile {
  path: string;
  /** The renderer kind, by extension (`artifactKind`). */
  kind: string;
  /** A text file's content, cut to the cap keeping head and tail. */
  text?: string;
  truncated?: true;
  /** An image, for a caller that can show one (`withMedia`). */
  image?: { mediaType: string; data: Uint8Array };
  /** Why neither: a binary kind this door does not read. */
  error?: string;
}

export interface JobIndex {
  /** Every job, newest-used first, at most `limit`. Records are read
   *  newest first and the reading stops once `limit` rows are found
   *  (`jobsByUse`), so a listing never reads every record on the server;
   *  a filter reads further back to fill it. `q` is the one matcher behind
   *  every search box (src/search.ts): every word must hit the title (the
   *  id without one) or a current artifact's title or summary. With
   *  `limit`, it answers the newest `limit` matches, title hits first.
   *  `workflow` keeps the jobs with a recorded run of that workflow (the
   *  sidebar's filter when one is selected); `actor` the jobs that actor
   *  launched a run of (`GET /jobs?mine=1`); `prefix` the jobs whose id
   *  starts with it (an app's own, `app/<name>/`, plans/apps.md §12),
   *  decided before a record is read. `about` the jobs linked to that node
   *  (src/about.ts), read off its marks (`jobsAbout`) and never every
   *  record. `artifacts` adds each row's current
   *  deliverables (the fold `q` reads). A search stops reading after
   *  `searchBudgetMs` and says how far back it got (`searchedSince`); a
   *  job whose runs have all settled keeps its search text, so the next
   *  search reads further. `asOf` keeps the jobs made before `cut`, and
   *  `own` (a past job's case, src/job-case.ts `jobsAsOf`), decided before
   *  a job counts toward `limit`. `count` reads on past `limit` to say
   *  how many match (`total`), for a second at most; not with `q`. A
   *  trial's own jobs (`isTrialJob`: one sample of a case each, src/trials.ts)
   *  are no work done here, and a listing leaves them out but for `trials`
   *  (an admin looking at a trial's samples) and the past job a case replays
   *  as (`asOf.own`). */
  list(opts?: { q?: string; workflow?: string; actor?: string; prefix?: string; about?: string; limit?: number; count?: boolean; artifacts?: boolean; asOf?: { cut: string; own?: string }; trials?: boolean }): Promise<JobList>;
  /** One job; `null` when there is neither a record nor a directory. */
  get(job: string, opts?: GetJobOptions): Promise<JobView | null>;
  /** The job's runs as its record lists them, newest first — no status,
   *  nothing read past the record: what a claims read needs (the active
   *  turn, whether a run is one of the job's). `null` when `get` is. */
  runs(job: string): Promise<JobRun[] | null>;
  /** One file of a job's directory; `null` when it is not there. */
  read(job: string, path: string, opts?: { maxChars?: number }): Promise<JobFile | null>;
}

/** Marks the one pass that filled `JobRecord.sessions` in (`sessionsIndexed`). */
export const SESSIONS_INDEXED = ".sessions-indexed";

/** The cap on what `read` hands back of a text file. */
export const JOB_READ_MAX_CHARS = 50_000;

const IMAGE_MEDIA: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const BINARY_KINDS = new Set(["image", "video", "audio", "pdf"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `s` within `max` chars: its head and tail, the middle marked. */
export function headTail(s: string, max: number): { text: string; truncated?: true } {
  if (s.length <= max) return { text: s };
  const half = Math.max(0, Math.floor(max / 2));
  return { text: `${s.slice(0, half)}\n[... ${s.length - 2 * half} chars truncated ...]\n${s.slice(s.length - half)}`, truncated: true };
}

/** `urls` (plans/job-claims.md §3): a fold over the holds by kind, the
 *  first with a url winning, then each hold's named `links` by name. A name
 *  never takes a kind's place: `urls.pod` stays the pod's own address. */
export function holdUrls(holds: readonly JobHold[]): Record<string, string> {
  const urls: Record<string, string> = {};
  for (const h of holds) if (h.url && !(h.kind in urls)) urls[h.kind] = h.url;
  for (const h of holds) {
    for (const [name, url] of Object.entries(h.links ?? {})) if (name && typeof url === "string" && url && !(name in urls)) urls[name] = url;
  }
  return urls;
}

/** A job's working copies as `host/owner/name`, from the cache each is a
 *  worktree of (`<dataDir>/repos/<host>/<owner>/<name>.git`, git/_shared.ts). */
const reposOf = (rec: JobRecord): string[] => [
  ...new Set(
    Object.values(rec.repos ?? {})
      .map((r) => /[\\/]repos[\\/]([^\\/]+)[\\/]([^\\/]+)[\\/]([^\\/]+?)\.git$/.exec(r.cache))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => `${m[1]}/${m[2]}/${m[3]}`),
  ),
];

/** A job's deliverables as a search reads them: each one's title and summary. */
const deliverablesText = (artifacts: readonly JobArtifact[]): string =>
  artifacts.map((a) => [a.title, a.summary].filter(Boolean).join(" — ")).join(" ");

/** A record from before `actors` was kept has only its first actor. */
const actorsOf = (rec: JobRecord): string[] => rec.actors ?? (rec.createdBy ? [rec.createdBy] : []);

export function createJobIndex(deps: JobIndexDeps): JobIndex {
  const rootOf = (job: string) => jobRoot(deps.dataDir, job);

  const listing = (rec: JobRecord): JobListing => {
    const busy = jobHolder(rootOf(rec.name));
    const turn = turnOf(rec.runs);
    const spentUsd = jobSpentUsd(rec);
    const budget = jobBudgetOf(rec);
    return {
      job: rec.name,
      ...(rec.title ? { title: rec.title } : {}),
      ...(rec.createdBy ? { createdBy: rec.createdBy } : {}),
      ...(actorsOf(rec).length ? { actors: actorsOf(rec) } : {}),
      ...(rec.createdAt ? { createdAt: rec.createdAt } : {}),
      usedAt: rec.usedAt,
      ...(busy ? { busy } : {}),
      ...(reposOf(rec).length ? { repos: reposOf(rec) } : {}),
      ...(turn ? { workflow: turn.workflow } : {}),
      runs: rec.runs?.length ?? 0,
      holds: rec.holds?.length ?? 0,
      ...(spentUsd > 0 ? { spentUsd } : {}),
      ...(budget ? { budget } : {}),
      ...(aboutNodes(rec.about).length ? { about: aboutNodes(rec.about) } : {}),
    };
  };

  /** The job's runs that may be read past their status — asked once per
   *  workflow per read, since a job's hundred turns are one workflow. */
  const readableOnce = (): ((workflow: string) => Promise<boolean>) => {
    const seen = new Map<string, Promise<boolean>>();
    return (workflow) => {
      let readable = seen.get(workflow);
      if (!readable) seen.set(workflow, (readable = (async () => !(await deps.sealed?.(workflow)))()));
      return readable;
    };
  };

  const appsAt = deps.appVersion ? { appVersion: deps.appVersion } : {};

  /** Does a `/jobs/<id>/files/…` link point at a file of the job at `root`
   *  — on this disk, or among those the archive took? (Any other url is
   *  taken as given.) */
  const existsIn = (root: string, rec: JobRecord) => async (url: string): Promise<boolean> => {
    const m = /^\/jobs\/[^/]+\/files\/(.+)$/.exec(url);
    if (!m) return true;
    try {
      return await jobFileExists(root, rec, decodeURIComponent(m[1]!));
    } catch {
      return false;
    }
  };


  /** §1 of plans/jobs-sidebar.md: the newest `limit` readable runs, their
   *  logs and resolved deliverables, folded with the sessions' turn lines;
   *  and each run's Concepts and details, off the same logs. */
  const threadsOf = async (
    rec: JobRecord,
    sessions: SessionInfo[],
    opts: GetJobOptions,
    readable: (workflow: string) => Promise<boolean>,
  ): Promise<{ threads: JobThread[]; omittedRuns?: number; logs: Map<string, RunLogFold> }> => {
    const lines = [...(rec.runs ?? [])].reverse();
    const limit = opts.limit && opts.limit > 0 ? opts.limit : THREADS_RUN_LIMIT;
    const exists = existsIn(rootOf(rec.name), rec);
    // What the job holds at an address: a deliverable link there is left out.
    const held = async () => (rec.holds ?? []).flatMap((h) => (h.url ? [h.url] : []));
    const runs: ThreadRun[] = [];
    for (const line of lines.slice(0, limit)) {
      if (!(await readable(line.workflow))) continue;
      const summary = await deps.store.getRunSummary(line.workflow, line.runId);
      // An archived log is restored by this read. One the bucket cannot
      // give back reads as an evicted one: the job still opens.
      const events = await deps.store.getRunEvents(line.workflow, line.runId).catch((err) => {
        if (err instanceof RunArchiveError) return [];
        throw err;
      });
      const artifacts = summary?.status === "success" ? await resolveArtifactRefs(summary.output, { runId: line.runId, job: rec.name, exists, held, ...appsAt }) : undefined;
      const stale = !summary && deps.isLive && !deps.isLive(line.workflow, line.runId);
      runs.push({ ...line, summary, ...(stale ? { stale: true as const } : {}), events, ...(artifacts?.length ? { artifacts } : {}) });
    }
    // The turn lines alone: a thread's messages are not what the fold reads.
    const turnLines = (await Promise.all(sessions.map((s) => deps.sessions?.turns(s.id).catch(() => [])))).flatMap((t) => t ?? []);
    const omitted = lines.length - Math.min(lines.length, limit);
    const logs = new Map(await Promise.all(runs.map(async (r) => [r.runId, await foldRunLog(r.summary, r.events, deps.conceptSources)] as const)));
    return { threads: foldJobThreads(runs, turnLines, { nodes: !!opts.nodes }), ...(omitted > 0 ? { omittedRuns: omitted } : {}), logs };
  };

  /** Each run's Concepts and details, off its log (`foldRunLog`): the
   *  newest `limit` readable runs, a settled one's read once and kept. */
  const settledLogs = new Map<string, RunLogFold>();
  const logsOf = async (runs: JobRunView[], summaries: ReadonlyMap<string, RunSummary | null>, opts: GetJobOptions): Promise<Map<string, RunLogFold>> => {
    const limit = opts.limit && opts.limit > 0 ? opts.limit : THREADS_RUN_LIMIT;
    const out = new Map<string, RunLogFold>();
    for (const run of runs.slice(0, limit)) {
      if (run.sealed) continue;
      const key = `${run.workflow}/${run.runId}`;
      const kept = settledLogs.get(key);
      if (kept) {
        out.set(run.runId, kept);
        continue;
      }
      const events = await deps.store.getRunEvents(run.workflow, run.runId).catch((err) => {
        if (err instanceof RunArchiveError) return [];
        throw err;
      });
      const fold = await foldRunLog(summaries.get(run.runId), events, deps.conceptSources);
      out.set(run.runId, fold);
      if (SETTLED.has(run.status)) {
        if (settledLogs.size >= CONCEPTS_CACHE_MAX) settledLogs.delete(settledLogs.keys().next().value!);
        settledLogs.set(key, fold);
      }
    }
    return out;
  };

  /** §3: the current deliverables, and the latest reply. `settled`: every
   *  top-level run it read has ended, so only a new run changes them. */
  const fold = async (rec: JobRecord, readable: (workflow: string) => Promise<boolean>): Promise<{ artifacts: JobArtifact[]; text?: string; settled: boolean }> => {
    const seen = new Set<string>();
    const kept: Array<{ raw: Record<string, unknown>; runId: string }> = [];
    let text: string | undefined;
    let settled = true;
    for (const run of [...(rec.runs ?? [])].reverse()) {
      if (run.parentRunId || !(await readable(run.workflow))) continue;
      const summary = await deps.store.getRunSummary(run.workflow, run.runId);
      if (!summary || !SETTLED.has(summary.status)) settled = false;
      if (summary?.status !== "success") continue;
      const output = summary.output;
      if (text === undefined && isRecord(output) && typeof output["text"] === "string") text = output["text"];
      for (const raw of artifactEntriesOf(output) ?? []) {
        if (!isRecord(raw) || typeof raw["title"] !== "string") continue;
        // An entry with no id is keyed by its path, url, app or title, as
        // resolveArtifactRefs keys it.
        const id = artifactIdOf(raw);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        kept.push({ raw, runId: run.runId });
      }
    }
    const exists = existsIn(rootOf(rec.name), rec);
    // What the job holds at an address: a deliverable link there is left out.
    const held = async () => (rec.holds ?? []).flatMap((h) => (h.url ? [h.url] : []));
    const artifacts: JobArtifact[] = [];
    for (const { raw, runId } of kept) {
      const [ref] = (await resolveArtifactRefs({ artifacts: [raw] }, { runId, job: rec.name, exists, held, ...appsAt })) ?? [];
      if (!ref) continue;
      // The file the entry resolved to (a recording's directory resolves to
      // its manifest), relative to the job's directory: what job/read takes.
      const prefix = `/jobs/${encodeURIComponent(rec.name)}/files/`;
      const path = typeof raw["path"] === "string" && ref.url ? (ref.url.startsWith(prefix) ? ref.url.slice(prefix.length) : raw["path"].replace(/^\/+/, "")) : undefined;
      artifacts.push({ ...ref, runId, ...(path ? { path } : {}) });
    }
    return { artifacts, ...(text !== undefined ? { text } : {}), settled };
  };

  /** What a search matches a job's deliverables by (`deliverablesText`).
   *  Kept for a job whose runs have all ended, until a run is added, its
   *  holds change or one of its workflows is sealed or unsealed, so the
   *  next search reads that job's record and nothing else. */
  const searchTexts = new Map<string, { key: string; text: string }>();
  const searchText = async (rec: JobRecord, readable: (workflow: string) => Promise<boolean>): Promise<string> => {
    const runs = rec.runs ?? [];
    const sealed: string[] = [];
    for (const w of new Set(runs.map((r) => r.workflow))) if (!(await readable(w))) sealed.push(w);
    const key = JSON.stringify([runs.length, runs[runs.length - 1]?.runId, (rec.holds ?? []).map((h) => h.url ?? ""), sealed]);
    const kept = searchTexts.get(rec.name);
    if (kept?.key === key) return kept.text;
    const { artifacts, settled } = await fold(rec, readable);
    const text = deliverablesText(artifacts);
    searchTexts.delete(rec.name);
    if (settled) {
      if (searchTexts.size >= SEARCH_TEXT_CACHE_MAX) searchTexts.delete(searchTexts.keys().next().value!);
      searchTexts.set(rec.name, { key, text });
    }
    return text;
  };

  /** The job's record; a directory with no record beside it (the record
   *  was removed by hand) is still a job, with files and nothing else.
   *  `null` for neither. */
  const recordOf = async (job: string): Promise<JobRecord | null> => {
    if (idProblem(job)) return null;
    const root = rootOf(job);
    const rec = await readJobRecord(root);
    if (rec) return rec;
    try {
      await access(root);
      return { name: job, usedAt: "", repos: {} };
    } catch {
      return null;
    }
  };

  /** The job's threads, newest first: the sessions its record lists, each
   *  read on its own — never every session on the server. */
  const sessionsOf = async (rec: JobRecord): Promise<SessionInfo[]> => {
    const store = deps.sessions;
    if (!store || !rec.sessions?.length) return [];
    const infos = await Promise.all(rec.sessions.map(async (id) => sessionInfo(id, await store.turns(id).catch(() => []))));
    return infos.filter((s): s is SessionInfo => s !== null).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  };

  /**
   * `JobRecord.sessions` filled in on the records from before it was kept:
   * ONE pass over the session store per server, the first time a job is
   * read, marked done in `jobs/.sessions-indexed` (no job id starts with a
   * dot). A thread counts as before — a turn line's `job`, or named after
   * the job (`<job>` or `<job>/…`). From then on a commit notes its thread
   * itself (`recordingJobSessions`). A pass that fails is logged and not
   * tried again until a restart: the records keep what they have.
   */
  let indexing: Promise<void> | undefined;
  const sessionsIndexed = (): Promise<void> =>
    (indexing ??= (async () => {
      const store = deps.sessions;
      if (!store) return;
      const base = join(deps.dataDir, "jobs");
      const marker = join(base, SESSIONS_INDEXED);
      try {
        await access(marker);
        return;
      } catch {
        // not yet
      }
      const jobs = new Set<string>();
      for (const f of await readdir(base).catch(() => [] as string[])) {
        if (!f.endsWith(".json")) continue;
        try {
          jobs.add(decodeURIComponent(f.slice(0, -".json".length)));
        } catch {
          // not a name strut wrote
        }
      }
      const byJob = new Map<string, string[]>();
      for (const s of await store.list()) {
        const of = new Set(s.jobs ?? []);
        const segments = s.id.split("/");
        for (let i = 1; i <= segments.length; i++) of.add(segments.slice(0, i).join("/"));
        for (const job of of) if (jobs.has(job)) byJob.set(job, [...(byJob.get(job) ?? []), s.id]);
      }
      // Oldest first, as a commit would have noted them.
      for (const [job, ids] of byJob) await noteJobSessions(rootOf(job), ids.reverse());
      await mkdir(base, { recursive: true });
      await writeFile(marker, `${new Date().toISOString()}\n`, "utf-8");
    })().catch((err) => console.warn("[job-index] threads not indexed — records keep what they have:", err)));

  return {
    // Newest-used first through `jobsByUse`, one record at a time, stopping
    // at `limit`: a listing reads what it returns, plus the jobs its
    // filters pass over on the way. A search also stops at its time limit,
    // and says how far back it read.
    async list(opts = {}) {
      const q = opts.q?.trim();
      const readable = readableOnce();
      const budget = deps.searchBudgetMs ?? JOB_SEARCH_BUDGET_MS;
      const started = Date.now();
      let oldest: string | undefined;
      let searchedSince: string | undefined;
      const found: Array<{ name: string; description?: string; row: JobListing }> = [];
      // Decided on the id, before a record is read: an app's own, and no trial's sample.
      const keep = (job: string) => (!opts.prefix || job.startsWith(opts.prefix)) && (!!opts.trials || !isTrialJob(job) || job === opts.asOf?.own);
      const count = !!opts.count && !q;
      let total: number | undefined = count ? 0 : undefined;
      const records = opts.about ? (await jobsAbout(deps.dataDir, opts.about)).filter((r) => keep(r.name)) : jobsByUse(deps.dataDir, keep);
      for await (const rec of records) {
        if (q && oldest !== undefined && Date.now() - started >= budget) {
          searchedSince = oldest;
          break;
        }
        oldest = rec.usedAt;
        if (count && opts.limit && found.length >= opts.limit && Date.now() - started >= Math.min(budget, JOB_COUNT_BUDGET_MS)) {
          total = undefined;
          break;
        }
        if (opts.asOf && rec.name !== opts.asOf.own && pastCut(opts.asOf.cut, rec.createdAt)) continue;
        if (opts.workflow && !rec.runs?.some((r) => r.workflow === opts.workflow)) continue;
        if (opts.actor && !actorsOf(rec).includes(opts.actor)) continue;
        if (total !== undefined) total++;
        if (opts.limit && found.length >= opts.limit) continue; // only counted
        const entry = { name: rec.title ?? rec.name, row: listing(rec) };
        if (opts.artifacts) entry.row.artifacts = (await fold(rec, readable)).artifacts;
        if (q) {
          const text = entry.row.artifacts ? deliverablesText(entry.row.artifacts) : await searchText(rec, readable);
          const description = text ? `${rec.name} ${text}` : rec.name;
          if (!searchWorkflows([{ ...entry, description }], q).length) continue;
          found.push({ ...entry, description });
        } else found.push(entry);
        if (opts.limit && found.length >= opts.limit && !count) break;
      }
      // With `q`, the newest `limit` matches, title hits first.
      const jobs = (q ? searchWorkflows(found, q) : found).map((f) => f.row);
      return { jobs, ...(searchedSince ? { searchedSince } : {}), ...(total !== undefined ? { total } : {}) };
    },

    async get(job, opts = {}) {
      await sessionsIndexed();
      const rec = await recordOf(job);
      if (!rec) return null;
      const root = rootOf(job);
      const readable = readableOnce();
      const runs: JobRunView[] = [];
      const summaries = new Map<string, RunSummary | null>();
      for (const line of [...(rec.runs ?? [])].reverse()) {
        const summary = await deps.store.getRunSummary(line.workflow, line.runId);
        summaries.set(line.runId, summary);
        const view: JobRunView = {
          ...line,
          status: summary?.status ?? (deps.isLive && !deps.isLive(line.workflow, line.runId) ? "stale" : "running"),
        };
        if (!(await readable(line.workflow))) view.sealed = true;
        else {
          if (summary?.durationMs != null) view.durationMs = summary.durationMs;
          if (summary?.error?.message) view.error = summary.error.message;
        }
        runs.push(view);
      }
      const sessions = (await sessionsOf(rec)).map((s) => ({ ...s, ...(deps.sessionHolder?.(s.id) ? { busy: true as const } : {}) }));
      const { runs: _n, holds: _h, about: _a, ...head } = listing(rec);
      const about = liveLinks(rec.about);
      const { settled: _s, ...folded } = await fold(rec, readable);
      const read = opts.threads === false ? undefined : await threadsOf(rec, sessions, opts, readable);
      // Off the logs the threads were folded from, else read for them alone.
      const logs = read?.logs ?? (opts.concepts ? await logsOf(runs, summaries, opts) : undefined);
      for (const r of runs) {
        const own = logs?.get(r.runId);
        if (own?.concepts.length) r.concepts = own.concepts;
        if (own?.details) r.details = own.details;
      }
      return {
        ...head,
        ...(about.length ? { about } : {}),
        holds: rec.holds ?? [],
        urls: holdUrls(rec.holds ?? []),
        repos: Object.keys(rec.repos).map((dir) => relative(root, dir)),
        files: await listJobFiles(root, rec),
        runs,
        sessions,
        ...folded,
        ...(read ? { threads: read.threads, ...(read.omittedRuns ? { omittedRuns: read.omittedRuns } : {}) } : {}),
      };
    },

    async runs(job) {
      const rec = await recordOf(job);
      return rec ? [...(rec.runs ?? [])].reverse() : null;
    },

    async read(job, path, opts = {}) {
      if (idProblem(job)) return null;
      // Its files may be in the archive bucket: brought back first.
      await openJobFiles(rootOf(job));
      const abs = jobFilePath(rootOf(job), path);
      let bytes: Buffer;
      try {
        bytes = await readFile(abs);
      } catch (err: any) {
        if (err?.code === "ENOENT" || err?.code === "EISDIR" || err?.code === "ENOTDIR") return null;
        throw err;
      }
      const kind = artifactKind(path);
      const ext = path.split(".").pop()?.toLowerCase() ?? "";
      const mediaType = IMAGE_MEDIA[ext];
      if (mediaType) return { path, kind, image: { mediaType, data: new Uint8Array(bytes) } };
      if (BINARY_KINDS.has(kind) && ext !== "svg") {
        return { path, kind, error: `a ${kind} file: open it at /jobs/${encodeURIComponent(job)}/files/${path}` };
      }
      return { path, kind, ...headTail(bytes.toString("utf8"), opts.maxChars ?? JOB_READ_MAX_CHARS) };
    },
  };
}
