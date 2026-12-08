// Conversation-level trace & Concept observability folds (pure; tested by
// src/apps/jamie.test.ts). Reuses `@strut/kit/folds`'s `accessOf`, `isSearch`,
// and `DEFAULT_NODE_TYPE` so Jamie adds no parallel graph or event-log
// abstraction.
import type { RunEvent } from "@strut/kit";
import { accessOf, DEFAULT_NODE_TYPE, isSearch, type AccessedNode } from "@strut/kit/folds";
import { carded, turnDeliverables, type FileRun, type Shown } from "./artifacts";
import { inFlight } from "./chat";
import { prKey, prOf } from "./pr";
import type { ConversationTurn, JobView } from "./types";

/** How a run touched a Concept, in visual priority order. */
export type ConceptTouchKind = "proposed" | "opened" | "neighbors" | "injected" | "searched";

const KIND_PRIORITY: Record<ConceptTouchKind, number> = {
  proposed: 0,
  opened: 1,
  neighbors: 2,
  injected: 3,
  searched: 4,
};

export interface ConceptTouch {
  tool: string;
  kind: ConceptTouchKind;
  path: string;
  ts: string;
}

/** One Concept shown as a pill on a turn or job card. */
export interface ConceptPill {
  ref_id: string;
  name: string;
  peer?: string;
  /** Highest-priority way this run touched it (e.g. searched + opened → opened). */
  kind: ConceptTouchKind;
  /** Every distinct way this run touched it, in priority order. */
  kinds: ConceptTouchKind[];
  touches: ConceptTouch[];
}

/** One run's touches on a Concept, shown on its page. */
export interface ConceptRunTouch {
  workflow: string;
  runId: string;
  turn: number;
  job?: string;
  /** Human-readable actor name: "Orchestrator" or the job's title. */
  actor: string;
  kind: ConceptTouchKind;
  kinds: ConceptTouchKind[];
  touches: ConceptTouch[];
}

/** Everything the conversation did with one Concept. */
export interface ConversationConcept {
  ref_id: string;
  name: string;
  peer?: string;
  kind: ConceptTouchKind;
  kinds: ConceptTouchKind[];
  runs: ConceptRunTouch[];
}

/** A run belonging to a conversation (an orchestrator turn or one of its jobs). */
export interface ConversationRunRef {
  workflow: string;
  runId: string;
  turn: number;
  job?: string;
  /** Whether the turn itself is still in flight (for jobs, run.end decides). */
  turnLive: boolean;
}

export function runKey(workflow: string, runId: string): string {
  return `${workflow}:${runId}`;
}

/** Classify a step/tool name into how it touched a Concept. */
export function conceptTouchKind(rawTool: string): ConceptTouchKind {
  const tool = rawTool.replace(/^tool:/, "").toLowerCase();
  const norm = tool.replace(/[/-]/g, "_");
  if (norm === "knowledge_edit_page" || norm === "knowledge_add_page" || accessOf(tool) === "write") {
    return "proposed";
  }
  if (norm === "context_concept" || norm.endsWith("_concept")) {
    return "injected";
  }
  if (norm.includes("neighbor") || norm.includes("edges")) {
    return "neighbors";
  }
  if (isSearch(tool) || norm === "graph_find") {
    return "searched";
  }
  return "opened";
}

function sortKinds(kinds: Iterable<ConceptTouchKind>): ConceptTouchKind[] {
  return [...new Set(kinds)].sort((a, b) => KIND_PRIORITY[a] - KIND_PRIORITY[b]);
}

function jobLabel(jobId: string, jobTitles?: ReadonlyMap<string, string>): string {
  const title = jobTitles?.get(jobId)?.trim();
  return title || `Job ${jobId.slice(0, 8)}`;
}

interface RawNodeEvent {
  type?: string;
  path?: string;
  ts?: string;
  stepType?: string;
  nodes?: AccessedNode[];
}

/** All Concept nodes touched in a single run's event log, in first-touch order. */
export function conceptsFromEvents(events: readonly RunEvent[] | undefined): ConceptPill[] {
  if (!events?.length) return [];
  const byRef = new Map<string, { ref_id: string; name: string; peer?: string; touches: ConceptTouch[] }>();
  for (const raw of events as readonly RawNodeEvent[]) {
    if (raw.type !== "step.end" || !Array.isArray(raw.nodes) || !raw.nodes.length) continue;
    const tool = (raw.stepType ?? "").replace(/^tool:/, "");
    const kind = conceptTouchKind(tool);
    for (const n of raw.nodes) {
      if (!n || typeof n.ref_id !== "string" || !n.ref_id) continue;
      if (n.node_type !== DEFAULT_NODE_TYPE) continue;
      const key = n.peer ? `@${n.peer}:${n.ref_id}` : n.ref_id;
      let entry = byRef.get(key);
      if (!entry) {
        entry = {
          ref_id: n.ref_id,
          name: n.name?.trim() || n.ref_id.slice(0, 8),
          ...(n.peer ? { peer: n.peer } : {}),
          touches: [],
        };
        byRef.set(key, entry);
      } else if (n.name?.trim()) {
        entry.name = n.name.trim();
      }
      entry.touches.push({ tool, kind, path: raw.path ?? "", ts: raw.ts ?? "" });
    }
  }
  const out: ConceptPill[] = [];
  for (const entry of byRef.values()) {
    const kinds = sortKinds(entry.touches.map((t) => t.kind));
    out.push({
      ref_id: entry.ref_id,
      name: entry.name,
      ...(entry.peer ? { peer: entry.peer } : {}),
      kind: kinds[0]!,
      kinds,
      touches: entry.touches,
    });
  }
  return out;
}

/** Unique runs in a conversation (oldest turn first): each turn's orchestrator
 *  run followed by any job runs it started, continued, or woke on. */
export function conversationRuns(turns: readonly ConversationTurn[]): ConversationRunRef[] {
  const seen = new Set<string>();
  const out: ConversationRunRef[] = [];
  for (const turn of turns) {
    const tk = runKey(turn.workflow, turn.runId);
    if (!seen.has(tk)) {
      seen.add(tk);
      out.push({
        workflow: turn.workflow,
        runId: turn.runId,
        turn: turn.turn + 1,
        turnLive: inFlight(turn.status),
      });
    }
    for (const j of [...turn.jobs, ...(turn.delivered ?? [])]) {
      const wf = j.workflow ?? "job";
      const jk = runKey(wf, j.runId);
      if (seen.has(jk)) continue;
      seen.add(jk);
      out.push({
        workflow: wf,
        runId: j.runId,
        turn: turn.turn + 1,
        job: j.job,
        turnLive: false,
      });
    }
  }
  return out;
}

/** Distinct job ids referenced anywhere in the conversation's turns. */
export function conversationJobIds(turns: readonly ConversationTurn[]): string[] {
  const ids = new Set<string>();
  for (const turn of turns) {
    for (const j of [...turn.jobs, ...(turn.delivered ?? [])]) ids.add(j.job);
  }
  return [...ids];
}

export interface ConversationConcepts {
  /** New Concepts first touched on each turn (keyed by turn.runId). */
  byTurn: Map<string, ConceptPill[]>;
  /** New Concepts first touched on each job run (keyed by job runId). */
  byJob: Map<string, ConceptPill[]>;
  /** Every Concept touched in the conversation, aggregated across all turns & jobs. */
  all: Map<string, ConversationConcept>;
}

/** Deduplicate Concepts across turns & jobs oldest-first so each turn/job card
 *  shows only the NEW Concepts introduced there, while `all` keeps every touch
 *  for "Concepts read" and each Concept's page. */
export function foldConversationConcepts(
  turns: readonly ConversationTurn[],
  eventsByRun: ReadonlyMap<string, readonly RunEvent[]>,
  jobTitles?: ReadonlyMap<string, string>,
): ConversationConcepts {
  const seen = new Set<string>();
  const byTurn = new Map<string, ConceptPill[]>();
  const byJob = new Map<string, ConceptPill[]>();
  const all = new Map<string, ConversationConcept>();

  const record = (
    pills: ConceptPill[],
    meta: { workflow: string; runId: string; turn: number; job?: string; actor: string },
  ): ConceptPill[] => {
    const fresh: ConceptPill[] = [];
    for (const p of pills) {
      const key = p.peer ? `@${p.peer}:${p.ref_id}` : p.ref_id;
      // A turn's line names what it READ. Injected alone is what every run
      // is handed (the Orchestrator and Job pages), and a search hit was
      // only listed: `all` keeps both, and a later run that opens one is
      // the first to name it.
      if (isRead(p.kind) && !seen.has(key)) {
        seen.add(key);
        fresh.push(p);
      }
      const runTouch: ConceptRunTouch = {
        workflow: meta.workflow,
        runId: meta.runId,
        turn: meta.turn,
        ...(meta.job ? { job: meta.job } : {}),
        actor: meta.actor,
        kind: p.kind,
        kinds: p.kinds,
        touches: p.touches,
      };
      const existing = all.get(key);
      if (!existing) {
        all.set(key, {
          ref_id: p.ref_id,
          name: p.name,
          ...(p.peer ? { peer: p.peer } : {}),
          kind: p.kind,
          kinds: [...p.kinds],
          runs: [runTouch],
        });
      } else {
        if (p.name && existing.name === existing.ref_id.slice(0, 8)) existing.name = p.name;
        existing.kinds = sortKinds([...existing.kinds, ...p.kinds]);
        existing.kind = existing.kinds[0]!;
        existing.runs.push(runTouch);
      }
    }
    return fresh;
  };

  for (const turn of turns) {
    const turnNum = turn.turn + 1;
    const turnEvents = eventsByRun.get(runKey(turn.workflow, turn.runId));
    const turnPills = conceptsFromEvents(turnEvents);
    const freshTurn = record(turnPills, {
      workflow: turn.workflow,
      runId: turn.runId,
      turn: turnNum,
      actor: "Orchestrator",
    });
    if (freshTurn.length) byTurn.set(turn.runId, freshTurn);

    const seenJobRuns = new Set<string>();
    for (const j of [...turn.jobs, ...(turn.delivered ?? [])]) {
      if (seenJobRuns.has(j.runId)) continue;
      seenJobRuns.add(j.runId);
      const wf = j.workflow ?? "job";
      const jobEvents = eventsByRun.get(runKey(wf, j.runId));
      const jobPills = conceptsFromEvents(jobEvents);
      const title = jobLabel(j.job, jobTitles);
      const freshJob = record(jobPills, {
        workflow: wf,
        runId: j.runId,
        turn: turnNum,
        job: j.job,
        actor: title,
      });
      if (freshJob.length) byJob.set(j.runId, freshJob);
    }
  }

  return { byTurn, byJob, all };
}

/** Opened, listed the neighbours of, or edited: the Concept's page was read. */
export function isRead(kind: ConceptTouchKind): boolean {
  return kind === "opened" || kind === "neighbors" || kind === "proposed";
}

/** One line of "Concepts read": the Concept, and the turn that first read it. */
export interface ConceptRead {
  concept: ConversationConcept;
  turn: number;
}

/** The conversation's Concepts, as "Concepts read" shows them: what was read,
 *  in the order first read, and the pages every run is handed. A search hit
 *  alone is left out: it was shown, not read. */
export function conceptsRead(all: Iterable<ConversationConcept>): { read: ConceptRead[]; given: ConversationConcept[] } {
  const read: Array<ConceptRead & { ts: string }> = [];
  const given: ConversationConcept[] = [];
  for (const c of all) {
    if (c.kind === "injected") given.push(c);
    if (!isRead(c.kind)) continue;
    const first = c.runs.find((r) => r.kinds.some(isRead))!;
    const ts = first.touches.find((t) => isRead(t.kind))?.ts ?? "";
    read.push({ concept: c, turn: first.turn, ts });
  }
  // Within a turn, a job's reads interleave with the Orchestrator's by time.
  read.sort((a, b) => a.turn - b.turn || a.ts.localeCompare(b.ts));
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
