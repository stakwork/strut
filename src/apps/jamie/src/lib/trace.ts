// A conversation's deliverables, folded for its artifacts panel, and each
// run's Concepts under its plan (pure; tested by src/apps/jamie.test.ts).
// Each run's Concepts come from strut, already folded off its log
// (`concepts` on a turn and on each run of `job/get`, src/run-concepts.ts):
// the page reads no event log.
import { carded, turnDeliverables, type FileRun, type Shown } from "./artifacts";
import { inFlight } from "./chat";
import { prKey, prOf } from "./pr";
import type { LiveItem } from "./jobs";
import type { ConceptUse, ConversationTurn, JobView, RunConcept } from "./types";

/** Opened, listed the neighbours of, or edited: the Concept's page was read. */
export function isRead(use: ConceptUse): boolean {
  return use === "opened" || use === "neighbors" || use === "proposed";
}

/** What a run READ, in the order it first did: a page it was only given
 *  (every turn is handed Orchestrator's or Job's) or saw in a search is not
 *  a read. */
export function conceptsReadBy(concepts: readonly RunConcept[] | undefined): RunConcept[] {
  return (concepts ?? []).filter((c) => c.uses.some(isRead));
}

/** One step of a job run's plan, and the Concepts read while it was under way. */
export interface PlanStep {
  text: string;
  /** Where it stands in the newest plan; absent for a step only a read names. */
  state?: LiveItem["state"];
  /** An earlier turn's step, carried over (`LiveItem.earlier`). */
  earlier?: boolean;
  concepts: RunConcept[];
}

/** A job run's plan (`job/status` items, newest) with each Concept it read
 *  under the step under way then (`RunConcept.step`, folded by strut off the
 *  run's log), and the Concepts read before any plan in `before`. A step a
 *  read names that the newest plan no longer has keeps its place at the end. */
export function planConcepts(items: readonly LiveItem[], concepts: readonly RunConcept[] | undefined): { before: RunConcept[]; steps: PlanStep[] } {
  const before: RunConcept[] = [];
  const steps: PlanStep[] = items.map((i) => ({ text: i.text, state: i.state, ...(i.earlier ? { earlier: true } : {}), concepts: [] }));
  for (const c of conceptsReadBy(concepts)) {
    if (!c.step) {
      before.push(c);
      continue;
    }
    let step = steps.find((s) => s.text === c.step && !s.earlier) ?? steps.find((s) => s.text === c.step);
    if (!step) steps.push((step = { text: c.step, concepts: [] }));
    step.concepts.push(c);
  }
  return { before, steps };
}

/** A plan's steps with an earlier turn's in front (`earlier`, its leading
 *  steps marked so) set apart to fold into one row: only when every one of
 *  them is done. One left undone (a turn stopped short) keeps them all in
 *  the list, so nothing unfinished hides. */
export function foldEarlier(steps: readonly PlanStep[]): { earlier: PlanStep[]; steps: PlanStep[] } {
  let n = 0;
  while (n < steps.length && steps[n]!.earlier) n++;
  if (n === 0 || n === steps.length || steps.slice(0, n).some((s) => s.state !== "done")) return { earlier: [], steps: [...steps] };
  return { earlier: steps.slice(0, n), steps: steps.slice(n) };
}

/** The job runs a turn names: what it started, continued or woke on. */
function turnJobRuns(turn: ConversationTurn): Array<{ job: string; runId: string; workflow?: string }> {
  const seen = new Set<string>();
  return [...turn.jobs, ...(turn.delivered ?? [])].filter((j) => !seen.has(j.runId) && !!seen.add(j.runId));
}

/** Distinct job ids referenced anywhere in the conversation's turns. */
export function conversationJobIds(turns: readonly ConversationTurn[]): string[] {
  return [...new Set(turns.flatMap((t) => turnJobRuns(t).map((j) => j.job)))];
}

/** Is anything in the conversation still running: a turn, or a run of one of its jobs? */
export function conversationLive(turns: readonly ConversationTurn[], jobsById?: ReadonlyMap<string, JobView>): boolean {
  return turns.some((t) => inFlight(t.status)) || [...(jobsById?.values() ?? [])].some((v) => v.runs.some((r) => inFlight(r.status)));
}

export interface ConversationDeliverable {
  item: Shown;
  turn: number;
  runId: string;
  /** Human-readable source label: "Turn N" or the job's title. */
  source?: string;
  /** The title of the job that made it, when a job did. */
  jobTitle?: string;
}

export interface DeliverableGroup {
  key: string;
  label: string;
  items: ConversationDeliverable[];
}

/** The artifacts index's sections (Hive's `groupIndex`): one per job, under
 *  its title, and one for what Jamie made itself — each in the order given
 *  (newest first), the sections ordered by their newest artifact. */
export function groupDeliverables(newestFirst: readonly ConversationDeliverable[]): DeliverableGroup[] {
  const groups = new Map<string, DeliverableGroup>();
  for (const d of newestFirst) {
    const job = d.item.job;
    const key = job ? `job:${job}` : "jamie";
    let group = groups.get(key);
    if (!group) {
      group = { key, label: job ? (d.jobTitle || `Job ${job.slice(0, 8)}`) : "From Jamie", items: [] };
      groups.set(key, group);
    }
    group.items.push(d);
  }
  return [...groups.values()];
}

/** All deliverables produced across the conversation (both orchestrator turns
 *  and every child job's own artifacts), newest first, deduplicated so each PR
 *  or artifact appears once with its newest version, plus the combined run map
 *  for opening any served file. */
export function conversationDeliverables(
  turns: readonly ConversationTurn[],
  jobsById?: ReadonlyMap<string, JobView>,
): {
  items: ConversationDeliverable[];
  runs: { byJob: Map<string, FileRun>; byRun: Map<string, FileRun> };
} {
  const byJob = new Map<string, FileRun>();
  const byRun = new Map<string, FileRun>();
  const byKey = new Map<string, ConversationDeliverable>();
  const jobTurn = new Map<string, number>();

  for (const turn of turns) {
    const turnNum = turn.turn + 1;
    byRun.set(turn.runId, { workflow: turn.workflow, runId: turn.runId });
    for (const j of [...(turn.delivered ?? []), ...turn.jobs]) {
      jobTurn.set(j.job, turnNum);
      if (!j.workflow) continue;
      const r = { workflow: j.workflow, runId: j.runId };
      byJob.set(j.job, r);
      byRun.set(j.runId, r);
    }
    const prJob = turn.wake && turn.wake !== true ? turn.wake.job : turn.jobs.length === 1 ? turn.jobs[0]!.job : undefined;
    const { delivered, own } = turnDeliverables(turn);
    for (const item of [...delivered, ...own]) {
      const pr = prOf(item.artifact);
      const job = item.job ?? prJob;
      const key = pr ? `pr:${prKey(pr)}` : `${job ?? ""}:${item.artifact.id}`;
      const jobTitle = job ? jobsById?.get(job)?.title : undefined;
      byKey.set(key, {
        item: job && !item.job ? { ...item, job } : item,
        turn: turnNum,
        runId: turn.runId,
        source: jobTitle ? `${jobTitle} · Turn ${turnNum}` : `Turn ${turnNum}`,
        ...(jobTitle ? { jobTitle } : {}),
      });
    }
  }

  // Also include every child job's own artifacts from `job/get` (e.g. a job
  // that finished without a wake turn copying its artifacts into `delivered`).
  if (jobsById) {
    for (const [jobId, view] of jobsById) {
      const newestRun = view.runs.find((r) => !r.parentRunId) ?? view.runs[0];
      if (newestRun) {
        if (!byJob.has(jobId)) byJob.set(jobId, { workflow: newestRun.workflow, runId: newestRun.runId });
        for (const r of view.runs) {
          if (!byRun.has(r.runId)) byRun.set(r.runId, { workflow: r.workflow, runId: r.runId });
        }
      }
      const turnNum = jobTurn.get(jobId) ?? 1;
      for (const art of (view.artifacts ?? []).filter(carded)) {
        const pr = prOf(art);
        const key = pr ? `pr:${prKey(pr)}` : `${jobId}:${art.id}`;
        if (byKey.has(key)) continue;
        byKey.set(key, {
          item: { artifact: art, job: jobId },
          turn: turnNum,
          runId: art.runId ?? newestRun?.runId ?? "",
          source: view.title ? `${view.title} · Turn ${turnNum}` : `Turn ${turnNum}`,
          ...(view.title ? { jobTitle: view.title } : {}),
        });
      }
    }
  }

  return {
    items: [...byKey.values()].reverse(),
    runs: { byJob, byRun },
  };
}

/** One run of the conversation's trace: a turn of Jamie's, a turn of one of
 *  its jobs, or a run a job's turn started (`child`). */
export interface TraceRun {
  workflow: string;
  runId: string;
  /** When it started (ISO), as its turn or `job/get` says. */
  at?: string;
  /** Unknown until its job is read. */
  status?: string;
  /** The job it is a run of; none: Jamie's own turn. */
  job?: string;
  /** The job's title, once its job is read. */
  jobTitle?: string;
  /** Jamie's turn number, or the job's own (1-based); a child run's is its job turn's. */
  turn: number;
  /** A run a job's turn launched (`parentRunId`), not a turn of its own. */
  child?: true;
  /** Jamie's turn: the person's words. */
  prompt?: string;
  /** Jamie's turn: a wake (a job it started ended), not the person's words. */
  wake?: true;
}

/** When a run started, for ordering: its `at`, else its id (strut's run ids are millisecond timestamps). */
const startOf = (r: Pick<TraceRun, "at" | "runId">) => (r.at ? Date.parse(r.at) : NaN) || Number(r.runId) || 0;

/**
 * Every run the conversation made, oldest first, for its trace: each of
 * Jamie's turns, and every run of every job it started or continued — the
 * job's own turns, numbered, and the runs a turn of it launched, under that
 * turn's number. A job not read yet (`job/get`) has the runs the turns name,
 * each at the turn that first names it.
 */
export function conversationRuns(turns: readonly ConversationTurn[], jobsById?: ReadonlyMap<string, JobView>): TraceRun[] {
  const out: TraceRun[] = turns.map((t) => ({
    workflow: t.workflow,
    runId: t.runId,
    at: t.at,
    status: t.status,
    turn: t.turn + 1,
    ...(t.wake ? { wake: true as const } : t.prompt ? { prompt: t.prompt } : {}),
  }));
  for (const job of conversationJobIds(turns)) {
    const view = jobsById?.get(job);
    if (!view) {
      // Each run when the first turn naming it began: no later than it did.
      const named = new Map<string, { workflow: string; runId: string; at: string }>();
      for (const t of turns) for (const j of turnJobRuns(t)) if (j.job === job && j.workflow && !named.has(j.runId)) named.set(j.runId, { workflow: j.workflow, runId: j.runId, at: t.at });
      [...named.values()]
        .sort((a, b) => startOf(a) - startOf(b))
        .forEach((r, i) => out.push({ ...r, job, turn: i + 1 }));
      continue;
    }
    const own = view.runs.filter((r) => !r.parentRunId).sort((a, b) => startOf(a) - startOf(b));
    const turnOf = new Map(own.map((r, i) => [r.runId, i + 1]));
    for (const r of view.runs) {
      const turn = turnOf.get(r.runId) ?? (r.parentRunId ? turnOf.get(r.parentRunId) : undefined) ?? 1;
      out.push({
        workflow: r.workflow,
        runId: r.runId,
        ...(r.at ? { at: r.at } : {}),
        status: r.status,
        job,
        ...(view.title ? { jobTitle: view.title } : {}),
        turn,
        ...(r.parentRunId ? { child: true as const } : {}),
      });
    }
  }
  return out.sort((a, b) => startOf(a) - startOf(b) || a.runId.localeCompare(b.runId));
}
