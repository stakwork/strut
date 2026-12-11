// A conversation's Concepts and deliverables, folded for its artifacts
// panel (pure; tested by src/apps/jamie.test.ts). Each run's Concepts come
// from strut, already folded off its log (`concepts` on a turn and on each
// run of `job/get`, src/run-concepts.ts): the page reads no event log.
import { carded, turnDeliverables, type FileRun, type Shown } from "./artifacts";
import { inFlight } from "./chat";
import { prKey, prOf } from "./pr";
import type { ConceptUse, ConversationTurn, JobView, RunConcept } from "./types";

const ORDER: Record<ConceptUse, number> = { proposed: 0, opened: 1, neighbors: 2, injected: 3, searched: 4 };

/** One run's use of a Concept, shown on the Concept's page. */
export interface ConceptRunUse {
  runId: string;
  turn: number;
  job?: string;
  /** "Orchestrator", or the job's title. */
  actor: string;
  uses: ConceptUse[];
  at: string;
}

/** Everything the conversation did with one Concept. */
export interface ConversationConcept {
  ref_id: string;
  name: string;
  peer?: string;
  /** Every way any run touched it, strongest first. */
  uses: ConceptUse[];
  runs: ConceptRunUse[];
}

/** The key a Concept is filed under: its ref, or `@<peer>:<ref>`. */
export function conceptKey(c: { ref_id: string; peer?: string }): string {
  return c.peer ? `@${c.peer}:${c.ref_id}` : c.ref_id;
}

/** Opened, listed the neighbours of, or edited: the Concept's page was read. */
export function isRead(use: ConceptUse): boolean {
  return use === "opened" || use === "neighbors" || use === "proposed";
}

function jobLabel(jobId: string, jobTitles?: ReadonlyMap<string, string>): string {
  return jobTitles?.get(jobId)?.trim() || `Job ${jobId.slice(0, 8)}`;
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

export interface ConversationConcepts {
  /** The Concepts each turn read or was given, by the turn's runId. */
  byTurn: Map<string, RunConcept[]>;
  /** The same for each job run, by its runId. */
  byJob: Map<string, RunConcept[]>;
  /** Every Concept the conversation read or was given, by `conceptKey`. */
  all: Map<string, ConversationConcept>;
}

/** How a run used a Concept, in a person's words. */
export const USE_WORDS: Record<ConceptUse, string> = {
  proposed: "edited",
  opened: "opened",
  neighbors: "listed its neighbours",
  injected: "given",
  searched: "in search results",
};

/** Oldest turn first, each turn then the job runs it names: each turn's and
 *  each job run's own list is every Concept it READ or was GIVEN, with how
 *  (a search hit it never opened is left out), so a turn shows on its own
 *  what it read, whatever an earlier turn read. A page is given once per
 *  thread (the conversation's, or one job's): every turn reads it again,
 *  but the thread keeps its first turn's system prompt and the prompts
 *  before, so a later turn's "given" is left off. `all` keeps every run's
 *  use for "Concepts read" and each Concept's page. A job run's Concepts
 *  are on its job's view (`job/get`). */
export function foldConversationConcepts(
  turns: readonly ConversationTurn[],
  jobsById?: ReadonlyMap<string, JobView>,
  jobTitles?: ReadonlyMap<string, string>,
): ConversationConcepts {
  const given = new Set<string>();
  const byTurn = new Map<string, RunConcept[]>();
  const byJob = new Map<string, RunConcept[]>();
  const all = new Map<string, ConversationConcept>();

  const record = (concepts: readonly RunConcept[], thread: string, run: Omit<ConceptRunUse, "uses" | "at">): RunConcept[] => {
    const own: RunConcept[] = [];
    for (const c of concepts) {
      const key = conceptKey(c);
      const once = `${thread}\n${key}`;
      const uses = given.has(once) ? c.uses.filter((u) => u !== "injected") : c.uses;
      if (c.uses.includes("injected")) given.add(once);
      if (uses.some((u) => u !== "searched")) own.push({ ...c, uses });
      const use: ConceptRunUse = { ...run, uses, at: c.at };
      const had = all.get(key);
      if (!had) {
        all.set(key, { ref_id: c.ref_id, name: c.name, ...(c.peer ? { peer: c.peer } : {}), uses: [...c.uses], runs: [use] });
      } else {
        if (had.name === had.ref_id.slice(0, 8)) had.name = c.name;
        had.uses = [...new Set([...had.uses, ...c.uses])].sort((a, b) => ORDER[a] - ORDER[b]);
        if (uses.length) had.runs.push(use);
      }
    }
    return own;
  };

  for (const turn of turns) {
    const n = turn.turn + 1;
    const own = record(turn.concepts ?? [], "", { runId: turn.runId, turn: n, actor: "Orchestrator" });
    if (own.length) byTurn.set(turn.runId, own);
    for (const j of turnJobRuns(turn)) {
      const concepts = jobsById?.get(j.job)?.runs.find((r) => r.runId === j.runId)?.concepts ?? [];
      const mine = record(concepts, `job:${j.job}`, { runId: j.runId, turn: n, job: j.job, actor: jobLabel(j.job, jobTitles) });
      if (mine.length) byJob.set(j.runId, mine);
    }
  }
  return { byTurn, byJob, all };
}

/** One line of "Concepts read": the Concept, and the turn that first read it. */
export interface ConceptRead {
  concept: ConversationConcept;
  turn: number;
}

/** The conversation's Concepts, as "Concepts read" shows them: what was
 *  read, in the order first read, and the pages every run is given. */
export function conceptsRead(all: Iterable<ConversationConcept>): { read: ConceptRead[]; given: ConversationConcept[] } {
  const read: Array<ConceptRead & { at: string }> = [];
  const given: ConversationConcept[] = [];
  for (const c of all) {
    if (!c.uses.some(isRead)) {
      if (c.uses.includes("injected")) given.push(c);
      continue;
    }
    const first = c.runs.find((r) => r.uses.some(isRead))!;
    read.push({ concept: c, turn: first.turn, at: first.at });
  }
  // Within a turn, a job's reads interleave with the Orchestrator's by time.
  read.sort((a, b) => a.turn - b.turn || a.at.localeCompare(b.at));
  return { read: read.map(({ concept, turn }) => ({ concept, turn })), given };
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
