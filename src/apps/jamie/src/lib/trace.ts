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
  concepts: RunConcept[];
}

/** A job run's plan (`job/status` items, newest) with each Concept it read
 *  under the step under way then (`RunConcept.step`, folded by strut off the
 *  run's log), and the Concepts read before any plan in `before`. A step a
 *  read names that the newest plan no longer has keeps its place at the end. */
export function planConcepts(items: readonly LiveItem[], concepts: readonly RunConcept[] | undefined): { before: RunConcept[]; steps: PlanStep[] } {
  const before: RunConcept[] = [];
  const steps: PlanStep[] = items.map((i) => ({ text: i.text, state: i.state, concepts: [] }));
  for (const c of conceptsReadBy(concepts)) {
    if (!c.step) {
      before.push(c);
      continue;
    }
    let step = steps.find((s) => s.text === c.step);
    if (!step) steps.push((step = { text: c.step, concepts: [] }));
    step.concepts.push(c);
  }
  return { before, steps };
}

/** The job runs a turn names: what it started, continued or woke on. */
function turnJobRuns(turn: ConversationTurn): Array<{ job: string; runId: string }> {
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
