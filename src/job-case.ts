/**
 * A PAST JOB AS A TEST CASE: the job's first turn (the `job` or `builder`
 * workflow, and the input that turn was launched with) and `cut`, when it
 * was asked. A trial of the case runs that turn again on today's pages (or
 * a test's changed ones) and sees the server as it was at the cut
 * (`RunTrial.cut`): its job lookups, its Recent Work, its checkouts, the
 * graph (src/graph/cut.ts) and the conversations. Like
 * any trial it is one turn and starts nothing, so a Plan job ends where it
 * asks the person for their go, with its plan and Requirements card written.
 *
 * `pages`: the pages that turn read, so a test of a page change runs it only
 * when it read a changed page.
 *
 * Not carried: the files the person sent with the request.
 */
import type { Case } from "./claims-schemas.js";
import type { ConversationsCapability } from "./conversations.js";
import type { RunEvent } from "./core.js";
import type { JobIndex } from "./job-index.js";
import { JOB_WORKFLOWS, jobRoot, readJobRecord } from "./jobs.js";
import { runConcepts } from "./run-concepts.js";

/** What a turn's launch carries that ties it to that job, not to the
 *  request: its thread (the job's own, with the job's whole history) and a
 *  host's own folder. */
const NOT_THE_REQUEST = new Set(["session", "cwd"]);

/** The case `job` makes, or why it makes none. */
export async function caseFromJob(
  deps: { dataDir: string; getRunEvents(workflow: string, runId: string): Promise<RunEvent[]> },
  job: string,
): Promise<Case | { error: string }> {
  const rec = await readJobRecord(jobRoot(deps.dataDir, job)).catch(() => null);
  if (!rec) return { error: `no job "${job}"` };
  const first = rec.runs?.find((r) => !r.parentRunId && (JOB_WORKFLOWS as readonly string[]).includes(r.workflow));
  if (!first) return { error: `job "${job}" has no turn to test` };
  const events = await deps.getRunEvents(first.workflow, first.runId).catch(() => [] as RunEvent[]);
  const start = events.find((e) => e.type === "run.start");
  const launched = start?.input as Record<string, unknown> | undefined;
  if (!launched || typeof launched !== "object" || Array.isArray(launched) || typeof launched["prompt"] !== "string" || !launched["prompt"]) {
    return { error: `the first turn of job "${job}" has no request to test` };
  }
  // The earliest of the job's record and its first turn: nothing the job did comes before it.
  const times = [rec.createdAt, start?.ts, first.at].map((t) => (t ? Date.parse(t) : NaN)).filter(Number.isFinite);
  if (!times.length) return { error: `job "${job}" does not say when it was asked` };
  // The pages that turn read: a change to another page cannot change it.
  const pages = [...new Set(runConcepts(events).filter((c) => !c.peer).map((c) => c.name))];
  return {
    workflow: first.workflow,
    input: Object.fromEntries(Object.entries(launched).filter(([k]) => !NOT_THE_REQUEST.has(k))),
    cut: new Date(Math.min(...times)).toISOString(),
    ...(pages.length ? { pages } : {}),
  };
}

/** Whether something made at `createdAt` is past a run's cut: made then or
 *  later. Something with no time is from before times were kept. */
export function pastCut(cut: string | undefined, createdAt: string | undefined): boolean {
  if (!cut || !createdAt) return false;
  const at = Date.parse(createdAt);
  const c = Date.parse(cut);
  return Number.isFinite(at) && Number.isFinite(c) && at >= c;
}

/**
 * The job lookups (job/list, job/get, job/read, Recent Work's jobs) of a run
 * with a cut: a job made at the cut or later is not there, as it was not
 * then (the job being tested, other tests' jobs, anything since), except the
 * run's own job, `own`. A list leaves it out; a get, its runs and its files
 * answer "not found". The bag's own object is never changed.
 */
export function jobsAsOf<J extends Partial<JobIndex>>(jobs: J, cut: string, own?: string): J {
  const gone = (j: { job: string; createdAt?: string } | null | undefined) => !!j && j.job !== own && pastCut(cut, j.createdAt);
  const seen = async (job: string) => {
    const view = await jobs.get?.(job);
    return !!view && !gone(view);
  };
  const view: Partial<JobIndex> = {
    // The list itself leaves them out, before its `limit`: cut afterwards, a
    // page of the newest would be all later jobs, and the older ones missed.
    ...(jobs.list ? { list: (opts) => jobs.list!({ ...opts, asOf: { cut, ...(own ? { own } : {}) } }) } : {}),
    ...(jobs.get ? { get: async (job, opts) => {
      const v = await jobs.get!(job, opts);
      return gone(v) ? null : v;
    } } : {}),
    ...(jobs.runs ? { runs: async (job) => ((await seen(job)) ? jobs.runs!(job) : null) } : {}),
    ...(jobs.read ? { read: async (job, path, opts) => ((await seen(job)) ? jobs.read!(job, path, opts) : null) } : {}),
  };
  // Whatever else it offers (launch, budget, …) stays: a plain object is
  // copied (so a later spread of it keeps every method), anything else is
  // seen through.
  return Object.getPrototypeOf(jobs) === Object.prototype ? { ...jobs, ...view } : Object.assign(Object.create(jobs) as J, view);
}

/** Why a read is off in a run with a cut, for one that cannot be held to it. */
export const pastTestRefusal = (what: string, instead = "") =>
  `${what} is off in a test on a past job: the run sees this server as it was when that job began, and this would show what came after${instead ? ` — ${instead}` : ""}`;

/**
 * The conversations of a run with a cut: one begun at the cut or later is not
 * there, nor is a turn begun then or later, and a row says what it said
 * before them (`asOf`, src/conversations.ts). What changes one is off: a
 * fork would copy every turn, and a test changes no one's conversation.
 */
export function conversationsAsOf(conversations: ConversationsCapability, cut: string): ConversationsCapability {
  const off = async () => {
    throw new Error("a test on a past job changes no conversation: it reads them as they were when that job began");
  };
  return {
    ...(conversations.start ? { start: (q) => conversations.start!(q) } : {}),
    list: (q, by) => conversations.list({ ...q, asOf: cut }, by),
    get: (q, by) => conversations.get({ ...q, asOf: cut }, by),
    changed: (since) => conversations.changed(since, cut),
    update: off,
    fork: off,
    link: off,
  };
}
