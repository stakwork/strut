/**
 * A PAST JOB AS A TEST CASE (plans/job-evals.md item 3): the first person
 * message of the conversation that started the job, with its attachments,
 * replayed as that conversation's workflow (`orchestrator`), and what the
 * case records beside it (`CaseSource`):
 *
 * - **The cut**: when that message arrived. A replay sees the box as it was
 *   then (src/sample.ts).
 * - **Each repository** the job checked out, with its default branch's
 *   commit at the cut.
 * - **The original's cost and time**: its runs' `totals.cost`, and from the
 *   message to the job's last run's end.
 * - **The marks**: what names the original, for the leak check — the job's
 *   id and the jobs it led to, the branches it pushed, its pull requests,
 *   its deliverables' links and paths. Read off the job's record and its
 *   runs' logs, never off the request: the request came before them all.
 * - **The original's deliverables**, shown to the person ("this is what
 *   happened the first time"), never handed to a replay or the judge.
 */
import { join } from "node:path";
import type { RunAttachment, RunEvent, RunSummary } from "./core.js";
import type { CaseSource } from "./claims-schemas.js";
import { jobRoot, readJobRecord, type JobRecord } from "./jobs.js";
import { marksOf } from "./sample.js";
import { runProcess } from "./shell.js";
import { parseSymref } from "./steps/lib/git/_shared.js";
import { deliveredOf } from "./work.js";

/** git in `cwd`, through strut's one door for a child (src/shell.ts): its stdout, or a throw on a non-zero exit. */
const run = async (cmd: string, args: string[], o: { cwd: string; timeout?: number }): Promise<{ stdout: string }> => {
  const r = await runProcess({ cmd, args, cwd: o.cwd, timeoutMs: o.timeout ?? 60_000 });
  if (r.code !== 0) throw new Error(`${cmd} ${args[0]}: ${r.stderr.trim() || `exit ${r.code}`}`);
  return { stdout: r.stdout };
};

/** A case made from a past job: the conversation's workflow, its first message, and its source. */
export interface JobCase {
  workflow: string;
  input: Record<string, unknown>;
  source: CaseSource;
}

/** The first turn of a conversation, as the conversation reads it. */
export interface FirstTurn {
  workflow: string;
  runId: string;
  at: string;
}

export interface JobCaseDeps {
  dataDir: string;
  store: {
    getRunEvents(workflow: string, runId: string): Promise<RunEvent[]>;
    getRunSummary(workflow: string, runId: string): Promise<RunSummary | null>;
  };
  /** The conversation's first turn (its turn 0), or null. */
  firstTurn(session: string): Promise<FirstTurn | null>;
  /** The commit `cache`'s default branch was at, at `cut` ("" when none);
   *  `ref`, what the job checked out, names it when the remote cannot be
   *  asked. Default: git in the cache. */
  commitAt?(cache: string, cut: string, ref?: string): Promise<string>;
  /** The remote `cache` was cloned from. Default: git in the cache. */
  urlOf?(cache: string): Promise<string>;
}

/** What a turn's launch carried that is the launch's, not the person's message. */
const NOT_THE_MESSAGE = new Set(["session", "conversation", "job", "title"]);

/** At most this many jobs followed from the original (its follow-ups' follow-ups included). */
const LED_MAX = 50;

/** The case `job` makes, or why it makes none. */
export async function caseFromJob(deps: JobCaseDeps, job: string): Promise<JobCase | { error: string }> {
  const rec = await readJobRecord(jobRoot(deps.dataDir, job)).catch(() => null);
  if (!rec) return { error: `no job "${job}"` };
  const runs = rec.runs ?? [];
  if (!runs.length) return { error: `job "${job}" never ran` };

  // The conversation that started it: the turn that launched its first run
  // (job/start), or the conversation a host's launch named.
  let session: string | undefined;
  for (const r of runs) {
    session = r.startedBy?.session;
    if (!session) {
      const start = (await deps.store.getRunEvents(r.workflow, r.runId).catch(() => [] as RunEvent[])).find((e) => e.type === "run.start");
      session = (start?.startedBy?.session ?? start?.conversation) as string | undefined;
    }
    if (session) break;
  }
  if (!session) return { error: `job "${job}" was not started from a conversation, so it has no first message to replay` };
  const first = await deps.firstTurn(session);
  if (!first) return { error: `the conversation that started job "${job}" has no turns` };
  const firstEvents = await deps.store.getRunEvents(first.workflow, first.runId).catch(() => [] as RunEvent[]);
  const start = firstEvents.find((e) => e.type === "run.start");
  const launched = (start?.input ?? {}) as Record<string, unknown>;
  if (typeof launched["prompt"] !== "string" || !launched["prompt"]) return { error: `the conversation that started job "${job}" does not open with a person's message` };
  const input = Object.fromEntries(Object.entries(launched).filter(([k]) => !NOT_THE_MESSAGE.has(k)));
  const cut = start?.ts ?? first.at;
  // The files stay where the first turn's run keeps them: a replay is handed them from there.
  const attachments = ((start?.["attachments" as keyof RunEvent] as RunAttachment[] | undefined) ?? []).map((a) => ({ ...a, runId: a.runId ?? first.runId }));

  // The job and every job it led to, read off their records and runs.
  const jobs: Array<{ id: string; rec: JobRecord }> = [{ id: job, rec }];
  const branches = new Set<string>();
  const pullRequests = new Set<string>();
  const links = new Set<string>();
  const deliverables: string[] = [];
  let cost = 0;
  let end = 0;
  for (let i = 0; i < jobs.length; i++) {
    const { id, rec: r } = jobs[i]!;
    for (const pr of Object.keys(r.prFixes ?? {})) pullRequests.add(pr);
    for (const ran of r.runs ?? []) {
      const [events, summary] = await Promise.all([
        deps.store.getRunEvents(ran.workflow, ran.runId).catch(() => [] as RunEvent[]),
        deps.store.getRunSummary(ran.workflow, ran.runId).catch(() => null),
      ]);
      for (const e of events) {
        if (e.type !== "step.end" || !e.output || typeof e.output !== "object") continue;
        const out = e.output as Record<string, unknown>;
        const str = (k: string) => (typeof out[k] === "string" && out[k] ? (out[k] as string) : undefined);
        if (out["held"] === true) continue;
        if (e.stepType === "git/push" && str("branch")) branches.add(str("branch")!);
        if (e.stepType === "git/pull-request" && str("url")) pullRequests.add(str("url")!);
        if ((e.stepType === "job/start" || e.stepType === "job/continue") && str("job") && str("job") !== id && !jobs.some((j) => j.id === str("job")) && jobs.length < LED_MAX) {
          const led = await readJobRecord(jobRoot(deps.dataDir, str("job")!)).catch(() => null);
          if (led) jobs.push({ id: str("job")!, rec: led });
        }
      }
      // A child run's cost is in the run that waited on it.
      if (summary && !ran.parentRunId) {
        cost += summary.totals?.cost ?? 0;
        const ended = Date.parse(summary.finishedAt);
        if (Number.isFinite(ended)) end = Math.max(end, ended);
      }
      for (const a of (summary && deliveredOf(summary.output)) ?? []) {
        if (a.url) (a.kind === "pull_request" || /\/pull\/\d+/.test(a.url) ? pullRequests : links).add(a.url);
        if (a.path) links.add(join(jobRoot(deps.dataDir, id), a.path));
        if (id === job) deliverables.push(a.url ?? a.path ?? a.title ?? "");
      }
    }
  }

  // Each repository the job checked out, at its default branch as of the cut.
  const urlOf = deps.urlOf ?? gitUrlOf;
  const commitAt = deps.commitAt ?? gitCommitAt;
  const repos = new Map<string, string>();
  for (const { cache, ref } of Object.values(rec.repos ?? {})) {
    const url = await urlOf(cache).catch(() => "");
    if (!url || repos.has(url)) continue;
    const commit = await commitAt(cache, cut, ref).catch(() => "");
    if (commit) repos.set(url, commit);
  }

  const ms = end ? end - Date.parse(cut) : undefined;
  return {
    workflow: first.workflow,
    input,
    source: {
      job,
      cut,
      repos: [...repos].map(([url, commit]) => ({ url, commit })),
      marks: [...new Set([...marksOf({ job, branches: [...branches], pullRequests: [...pullRequests], links: [...links] }), ...jobs.slice(1).map((j) => j.id)])],
      ...(attachments.length ? { attachments } : {}),
      original: {
        costUsd: Math.round(cost * 1e6) / 1e6,
        ...(ms !== undefined && ms >= 0 ? { ms } : {}),
        deliverables: [...new Set(deliverables.filter(Boolean))],
      },
    },
  };
}

async function gitUrlOf(cache: string): Promise<string> {
  return (await run("git", ["config", "--get", "remote.origin.url"], { cwd: cache })).stdout.trim();
}

/** The remote's default branch as the cache has fetched it, before `cut`.
 *  The branch is asked of the remote (as git/checkout asks it); when it
 *  cannot be, the one the job checked out. */
async function gitCommitAt(cache: string, cut: string, ref?: string): Promise<string> {
  const ls = await run("git", ["ls-remote", "--symref", "origin", "HEAD"], { cwd: cache, timeout: 30_000 }).then((r) => r.stdout, () => "");
  const branch = parseSymref(ls).branch ?? ref;
  if (!branch || branch.startsWith("-")) return "";
  return run("git", ["rev-list", "-1", `--before=${cut}`, `refs/remotes/origin/${branch}`], { cwd: cache }).then((r) => r.stdout.trim(), () => "");
}
