// A conversation's deliverables, folded for its artifacts panel, and each
// run's Concepts under its plan (pure; tested by src/apps/jamie.test.ts).
// Each run's Concepts come from strut, already folded off its log
// (`concepts` on a turn and on each run of `job/get`, src/run-concepts.ts):
// the page reads no event log.
import { carded, turnDeliverables, type FileRun, type Shown } from "./artifacts";
import { inFlight } from "./chat";
import { prKey, prOf } from "./pr";
import type { LiveItem } from "./jobs";
import type { ArtifactRef, ConceptUse, ConversationTurn, JobView, LedgerClaim, ProposalBrief, RunConcept } from "./types";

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

/** What the working card says while a turn runs: the newest of the page it
 *  read ("Reading Billing"), the job it started ("Started a job: Fix the
 *  login bug") and what strut says it is doing (`doing`: its newest tool
 *  call, "Searching the web", or "Writing the reply"); null before any, for
 *  the card's own words. A job whose view has not loaded yet has no start
 *  time: it has only just appeared, so it counts as the newest. */
export function workingLine(turn: Pick<ConversationTurn, "concepts" | "jobs" | "doing">, jobsById?: ReadonlyMap<string, JobView>): string | null {
  const lines: Array<{ text: string; at: number }> = [];
  const page = conceptsReadBy(turn.concepts).at(-1);
  if (page) lines.push({ text: `Reading ${page.name}`, at: Date.parse(page.at) });
  if (turn.doing?.text) lines.push({ text: turn.doing.text, at: Date.parse(turn.doing.at) });
  const started = turn.jobs.at(-1);
  if (started) {
    const view = jobsById?.get(started.job);
    const at = view?.runs.find((r) => r.runId === started.runId)?.at;
    lines.push({ text: view?.title ? `Started a job: ${view.title}` : "Started a job", at: at ? Date.parse(at) : Infinity });
  }
  // Newest wins; on a tie, the later in the list (the job, then `doing`).
  let newest: (typeof lines)[number] | undefined;
  for (const l of lines) if (!newest || !(l.at < newest.at)) newest = l;
  return newest?.text ?? null;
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

/** Distinct job ids referenced anywhere in the conversation's turns or linked
 *  on the conversation record (including child jobs spawned inside a job). */
export function conversationJobIds(turns: readonly ConversationTurn[], extraJobs?: readonly string[]): string[] {
  return [...new Set([...turns.flatMap((t) => turnJobRuns(t).map((j) => j.job)), ...(extraJobs ?? [])])];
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
export function conversationRuns(turns: readonly ConversationTurn[], jobsById?: ReadonlyMap<string, JobView>, extraJobs?: readonly string[]): TraceRun[] {
  const out: TraceRun[] = turns.map((t) => ({
    workflow: t.workflow,
    runId: t.runId,
    at: t.at,
    status: t.status,
    turn: t.turn + 1,
    ...(t.wake ? { wake: true as const } : t.prompt ? { prompt: t.prompt } : {}),
  }));
  for (const job of conversationJobIds(turns, extraJobs)) {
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

/** One node in the causal conversation trace tree: a Jamie turn at the top,
 *  spawned Job turns nested under the Jamie turn that started or continued
 *  them, and child workflow runs nested under their parent Job turn. */
export interface ConversationTraceNode {
  run: TraceRun;
  jobView?: JobView;
  turnData?: ConversationTurn;
  children: ConversationTraceNode[];
  deliverables: ArtifactRef[];
  claims: LedgerClaim[];
  proposals: ProposalBrief[];
}

export interface ConversationTraceSummary {
  turns: number;
  jobs: number;
  runs: number;
  durationMs: number;
  tokens: number;
  cost: number;
  modelCalls: number;
  errors: number;
  retries: number;
  live: boolean;
}

const byStart = (a: ConversationTraceNode, b: ConversationTraceNode) =>
  startOf(a.run) - startOf(b.run) || a.run.runId.localeCompare(b.run.runId);

function sortTree(nodes: ConversationTraceNode[]): ConversationTraceNode[] {
  nodes.sort(byStart);
  for (const n of nodes) if (n.children.length) sortTree(n.children);
  return nodes;
}

/**
 * Causal conversation trace tree: nests spawned Job runs under the Jamie turn
 * that started or continued them (`turn.jobs`), nests child workflow runs
 * (`parentRunId`) under their parent Job turn, and attaches `deliverables`,
 * `claims`, `proposals`, `jobView`, and `turnData`. Pure.
 */
export function conversationTraceTree(
  turns: readonly ConversationTurn[],
  jobsById?: ReadonlyMap<string, JobView>,
  extraJobs?: readonly string[],
): ConversationTraceNode[] {
  const orderedTurns = [...turns].sort((a, b) => a.turn - b.turn || startOf(a) - startOf(b));
  const roots: ConversationTraceNode[] = [];
  const turnNodeByRunId = new Map<string, ConversationTraceNode>();
  const jobRunOwner = new Map<string, string>();
  const deliveredByRunId = new Map<string, ArtifactRef[]>();

  for (const t of orderedTurns) {
    const node: ConversationTraceNode = {
      run: {
        workflow: t.workflow,
        runId: t.runId,
        at: t.at,
        status: t.status,
        turn: t.turn + 1,
        ...(t.wake ? { wake: true as const } : t.prompt ? { prompt: t.prompt } : {}),
      },
      turnData: t,
      children: [],
      deliverables: [...(t.artifacts ?? [])],
      claims: [],
      proposals: [...(t.proposals ?? [])],
    };
    roots.push(node);
    turnNodeByRunId.set(t.runId, node);
    for (const j of t.jobs) {
      if (!jobRunOwner.has(j.runId)) jobRunOwner.set(j.runId, t.runId);
    }
    for (const d of t.delivered ?? []) {
      if (d.artifacts?.length && !deliveredByRunId.has(d.runId)) {
        deliveredByRunId.set(d.runId, [...d.artifacts]);
      }
    }
  }

  for (const job of conversationJobIds(orderedTurns, extraJobs)) {
    const view = jobsById?.get(job);
    if (!view) {
      // Job not fetched yet: place runs named in `turn.jobs` under their spawning turn,
      // and any run seen only in `turn.delivered` at top level.
      const named = new Map<string, { workflow: string; runId: string; at: string; owner?: string }>();
      for (const t of orderedTurns) {
        for (const j of t.jobs) {
          if (j.job === job && j.workflow && !named.has(j.runId)) {
            named.set(j.runId, { workflow: j.workflow, runId: j.runId, at: t.at, owner: t.runId });
          }
        }
        for (const d of t.delivered ?? []) {
          if (d.job === job && d.workflow && !named.has(d.runId)) {
            named.set(d.runId, { workflow: d.workflow, runId: d.runId, at: t.at });
          }
        }
      }
      [...named.values()]
        .sort((a, b) => startOf(a) - startOf(b) || a.runId.localeCompare(b.runId))
        .forEach((r, i) => {
          const node: ConversationTraceNode = {
            run: { workflow: r.workflow, runId: r.runId, at: r.at, job, turn: i + 1 },
            children: [],
            deliverables: deliveredByRunId.get(r.runId) ?? [],
            claims: [],
            proposals: [],
          };
          const parent = r.owner ? turnNodeByRunId.get(r.owner) : undefined;
          if (parent) parent.children.push(node);
          else roots.push(node);
        });
      continue;
    }

    const own = view.runs
      .filter((r) => !r.parentRunId)
      .sort((a, b) => startOf(a) - startOf(b) || a.runId.localeCompare(b.runId));
    const turnOf = new Map(own.map((r, i) => [r.runId, i + 1]));
    const newestOwnRunId = own.at(-1)?.runId;
    const runIds = new Set(view.runs.map((r) => r.runId));

    const artifactsByRun = new Map<string, ArtifactRef[]>();
    for (const art of view.artifacts ?? []) {
      const targetRunId = art.runId && runIds.has(art.runId) ? art.runId : newestOwnRunId;
      if (!targetRunId) continue;
      let list = artifactsByRun.get(targetRunId);
      if (!list) artifactsByRun.set(targetRunId, (list = []));
      list.push(art);
    }

    const nodeByRunId = new Map<string, ConversationTraceNode>();
    for (const r of view.runs) {
      const turn = turnOf.get(r.runId) ?? (r.parentRunId ? turnOf.get(r.parentRunId) : undefined) ?? 1;
      const matched = artifactsByRun.get(r.runId);
      const node: ConversationTraceNode = {
        run: {
          workflow: r.workflow,
          runId: r.runId,
          ...(r.at ? { at: r.at } : {}),
          status: r.status,
          job,
          ...(view.title ? { jobTitle: view.title } : {}),
          turn,
          ...(r.parentRunId ? { child: true as const } : {}),
        },
        jobView: view,
        children: [],
        deliverables: matched?.length ? matched : (deliveredByRunId.get(r.runId) ?? []),
        claims: r.runId === newestOwnRunId && view.claims?.length ? [...view.claims] : [],
        proposals: [],
      };
      nodeByRunId.set(r.runId, node);
    }

    // Attach child workflow runs under their parent Job turn, and Job turns under
    // the Jamie turn that started/continued them (or top-level if none).
    for (const r of view.runs) {
      const node = nodeByRunId.get(r.runId)!;
      if (r.parentRunId) {
        const parentJobTurn = nodeByRunId.get(r.parentRunId);
        if (parentJobTurn) {
          parentJobTurn.children.push(node);
          continue;
        }
      }
      const ownerTurnId = jobRunOwner.get(r.runId);
      const ownerTurn = ownerTurnId ? turnNodeByRunId.get(ownerTurnId) : undefined;
      if (ownerTurn) ownerTurn.children.push(node);
      else roots.push(node);
    }
  }

  return sortTree(roots);
}

/** A trace node's run details: its turn's, or its job run's. */
function runDetails(node: ConversationTraceNode) {
  return node.turnData?.details ?? node.jobView?.runs.find((r) => r.runId === node.run.runId)?.details;
}

/** A run's failed steps and retries. A settled run's come from its details,
 *  so a card counts them before it is opened; a run still going has only
 *  what its opened timeline loaded (`meta`). A run that failed counts at
 *  least one. */
export function runErrors(node: ConversationTraceNode, meta?: LoadedRunMeta): { errors: number; retries: number } {
  const details = runDetails(node);
  const errors = details ? (details.errors ?? 0) : (meta?.errors ?? 0);
  const retries = details ? (details.retries ?? 0) : (meta?.retries ?? 0);
  const failed = node.run.status === "error" || Boolean(node.turnData?.error);
  return { errors: Math.max(errors, failed ? 1 : 0), retries };
}

/** Session-level totals derived from a causal conversation trace tree, a
 *  run still going counting what its opened timeline loaded (`metaByRun`). */
export function conversationTraceSummary(
  nodes: readonly ConversationTraceNode[],
  metaByRun: Readonly<Record<string, LoadedRunMeta>> = {},
): ConversationTraceSummary {
  const jobIds = new Set<string>();
  let turns = 0;
  let runs = 0;
  let durationMs = 0;
  let tokens = 0;
  let cost = 0;
  let modelCalls = 0;
  let errors = 0;
  let retries = 0;
  let live = false;

  const visit = (list: readonly ConversationTraceNode[]) => {
    for (const node of list) {
      runs++;
      if (!node.run.job) turns++;
      else jobIds.add(node.run.job);
      if (inFlight(node.run.status)) live = true;
      const counted = runErrors(node, metaByRun[node.run.runId]);
      errors += counted.errors;
      retries += counted.retries;

      const details = runDetails(node);
      if (details) {
        durationMs += details.durationMs;
        tokens += details.tokens ?? 0;
        cost += details.cost ?? 0;
        modelCalls += details.modelCalls ?? 0;
      } else {
        const jobRun = node.jobView?.runs.find((r) => r.runId === node.run.runId);
        if (typeof jobRun?.durationMs === "number") durationMs += jobRun.durationMs;
      }
      if (node.children.length) visit(node.children);
    }
  };
  visit(nodes);

  return { turns, jobs: jobIds.size, runs, durationMs, tokens, cost, modelCalls, errors, retries, live };
}

export type TraceFilter = "all" | "errors" | "concepts" | "jobs";

export interface LoadedRunMeta {
  errors: number;
  retries: number;
  compactions?: number;
  model?: string;
  reasoning?: string;
}

/** Check whether a trace node (or any descendant) matches the active filter pill and search query. */
export function matchesTraceNode(
  node: ConversationTraceNode,
  filter: TraceFilter,
  query: string,
  metaByRun: Readonly<Record<string, LoadedRunMeta>> = {},
): boolean {
  const q = query.trim().toLowerCase();
  const counted = runErrors(node, metaByRun[node.run.runId]);
  const hasError = counted.errors > 0 || counted.retries > 0 || node.claims.some((c) => c.status === "refuted");
  const rawConcepts = node.turnData?.concepts ?? node.jobView?.runs.find((r) => r.runId === node.run.runId)?.concepts;
  const concepts = conceptsReadBy(rawConcepts);
  const hasConcepts = concepts.length > 0;
  const isJob = Boolean(node.run.job);

  const selfMatchesFilter =
    filter === "all" ||
    (filter === "errors" && hasError) ||
    (filter === "concepts" && hasConcepts) ||
    (filter === "jobs" && isJob);

  const selfMatchesSearch =
    !q ||
    (node.run.prompt ?? "").toLowerCase().includes(q) ||
    (node.run.jobTitle ?? "").toLowerCase().includes(q) ||
    node.run.workflow.toLowerCase().includes(q) ||
    (node.turnData?.text ?? "").toLowerCase().includes(q) ||
    concepts.some((c) => c.name.toLowerCase().includes(q)) ||
    node.deliverables.some((d) => d.title.toLowerCase().includes(q)) ||
    node.claims.some((c) => c.text.toLowerCase().includes(q));

  if (selfMatchesFilter && selfMatchesSearch) return true;
  return node.children.some((ch) => matchesTraceNode(ch, filter, query, metaByRun));
}

export interface ReplayRunOption {
  runId: string;
  workflow: string;
  label: string;
  hasGraphActivity: boolean;
  live: boolean;
}

/** Flatten the conversation trace tree into ordered run options for Graph Replay. */
export function collectReplayRuns(tree: readonly ConversationTraceNode[]): ReplayRunOption[] {
  const out: ReplayRunOption[] = [];
  const seen = new Set<string>();
  const visit = (nodes: readonly ConversationTraceNode[]) => {
    for (const node of nodes) {
      if (!seen.has(node.run.runId)) {
        seen.add(node.run.runId);
        const isJob = Boolean(node.run.job);
        const rawConcepts =
          node.turnData?.concepts ?? node.jobView?.runs.find((r) => r.runId === node.run.runId)?.concepts;
        const label = isJob
          ? (node.run.child
              ? `${node.run.workflow} · turn ${node.run.turn}`
              : (node.run.jobTitle || `Job ${node.run.job!.slice(0, 8)}`))
          : `Jamie · Turn ${node.run.turn}`;
        const status = node.run.status;
        out.push({
          runId: node.run.runId,
          workflow: node.run.workflow,
          label,
          hasGraphActivity: (rawConcepts?.length ?? 0) > 0,
          live: status === "running" || status === "paused",
        });
      }
      if (node.children.length) visit(node.children);
    }
  };
  visit(tree);
  return out;
}

/**
 * Pick the active run for Graph Replay:
 * 1. Explicit manual selection from the run selector (if still present)
 * 2. The run of the currently selected span (if any)
 * 3. First run with recorded graph/Concept activity
 * 4. First run in the conversation
 */
export function pickDefaultReplayRun(
  runs: readonly ReplayRunOption[],
  selectedRunId?: string | null,
  manualRunId?: string | null,
): ReplayRunOption | null {
  if (runs.length === 0) return null;
  if (manualRunId) {
    const manual = runs.find((r) => r.runId === manualRunId);
    if (manual) return manual;
  }
  if (selectedRunId) {
    const selected = runs.find((r) => r.runId === selectedRunId);
    if (selected) return selected;
  }
  return runs.find((r) => r.hasGraphActivity) ?? runs[0] ?? null;
}

/** Ancestor runIds from root down to (not including) `targetRunId`, for auto-expanding during replay. */
export function ancestorsOfRun(tree: readonly ConversationTraceNode[], targetRunId: string): string[] {
  const path: string[] = [];
  const walk = (nodes: readonly ConversationTraceNode[]): boolean => {
    for (const node of nodes) {
      if (node.run.runId === targetRunId) return true;
      path.push(node.run.runId);
      if (node.children.length && walk(node.children)) return true;
      path.pop();
    }
    return false;
  };
  return walk(tree) ? path : [];
}

