// Pure data structures and derivation helpers for TraceTimeline.
// No React or DOM — tested directly under node:test.
import type { AccessedNode, AgentTraceModel, TraceCompaction, TraceHarnessStep, TraceRow, TraceSession, TraceStatus, TraceTurn } from "@strut/kit";

export type TimelineFilter = "all" | "errors" | "concepts" | "jobs";

export interface TraceDeliverable {
  id: string;
  kind: string;
  title: string;
  label?: string;
  summary?: string;
  url?: string;
  path?: string;
  peer?: string;
  job?: string;
}

export interface TraceClaim {
  id: string;
  text: string;
  status: "supported" | "refuted" | "unknown" | "stale";
  assertedOnly?: boolean;
  unverified?: number;
  latest?: { content?: string; observed_at?: number; mode?: string; about?: string; locator?: { url?: string; file?: string } };
  checks: Array<{ id: string; name: string; external?: true }>;
}

export interface TraceProposal {
  id: string;
  step: string;
  title: string;
  summary?: string;
  status: string;
  approver?: string;
}

/** Selection emitted by TraceTimeline when a row, Concept pill, walk, claim, or deliverable is clicked. */
export type InspectorTarget =
  | {
      kind: "span";
      id: string;
      title?: string;
      badge?: string;
      status?: TraceStatus;
      startedAt?: number | null;
      durationMs?: number | null;
      input?: unknown;
      output?: unknown;
      error?: string;
      session?: TraceSession;
      turn?: TraceTurn;
      harnessStep?: TraceHarnessStep;
      compaction?: TraceCompaction;
      runId?: string;
      workflow?: string;
    }
  | { kind: "concept"; refId: string; name: string; nodeType?: string; peer?: string; injected?: boolean; listed?: number; seeded?: boolean; seededRepo?: string }
  | { kind: "walk"; rootRefId: string; nodes: AccessedNode[] }
  | { kind: "deliverable"; artifact: TraceDeliverable; jobTitle?: string }
  | { kind: "claim"; claim: TraceClaim; jobTitle?: string };

export interface InjectedConcept {
  refId: string;
  name: string;
  peer?: string;
  listed?: number;
  seeded?: boolean;
  seededRepo?: string;
  step?: TraceHarnessStep;
}

export interface RunSetup {
  injectedConcepts: InjectedConcept[];
  recentWork?: TraceHarnessStep;
  systemPrompt?: string;
  startedAt: number | null;
  durationMs: number | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Deterministic selection key for highlighting the active row in TraceTimeline. */
export function inspectorTargetKey(target: InspectorTarget | null | undefined): string | null {
  if (!target) return null;
  switch (target.kind) {
    case "span":
      return target.id;
    case "concept":
      return `concept:${target.refId || target.name}`;
    case "walk":
      return `walk:${target.rootRefId}`;
    case "deliverable":
      return `deliverable:${target.artifact.id}`;
    case "claim":
      return `claim:${target.claim.id}`;
  }
}

/** Format an elapsed offset relative to `origin` (e.g. "+0.0s", "+12.4s", "+1m04s"). */
export function formatOffset(at: number | null | undefined, origin: number | null | undefined): string {
  if (at == null || origin == null || !Number.isFinite(at) || !Number.isFinite(origin)) return "";
  const delta = Math.max(0, at - origin);
  if (delta < 60_000) return `+${(delta / 1000).toFixed(1)}s`;
  const totalSec = Math.floor(delta / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `+${m}m${String(s).padStart(2, "0")}s`;
}

/** Proportional timing bar width (0–100%). */
export function timingPercent(durationMs: number | null | undefined, maxMs: number): number {
  if (!durationMs || durationMs <= 0 || !maxMs || maxMs <= 0) return 0;
  return Math.max(4, Math.min(100, Math.round((durationMs / maxMs) * 100)));
}

/**
 * True when a `context/recent` step actually produced non-empty `text` that was
 * sent to the model. When `context/recent` returns `text: ""` (skipped because
 * nothing changed since the last turn), the Recent Work row is omitted.
 */
export function hasRecentWorkText(step: Pick<TraceHarnessStep, "output">): boolean {
  const out = step.output;
  if (isRecord(out)) {
    return typeof out.text === "string" && out.text.trim().length > 0;
  }
  if (typeof out === "string") {
    const trimmed = out.trim();
    if (!trimmed) return false;
    try {
      const parsed = JSON.parse(trimmed);
      if (isRecord(parsed)) return typeof parsed.text === "string" && parsed.text.trim().length > 0;
    } catch {
      const m = /"text"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(trimmed);
      if (m) return m[1]!.trim().length > 0;
    }
    return true;
  }
  return false;
}

/** A step that puts Concepts in the turn's own prompt, those the session has not. */
const isTurnSection = (step: Pick<TraceHarnessStep, "stepType">) => step.stepType === "context/memory" || step.stepType === "context/pages";

/** A step that hands the agent Concepts. */
const isConceptStep = (step: Pick<TraceHarnessStep, "stepType">) => step.stepType === "context/concept" || isTurnSection(step);

/** Whether this turn carried what the step rendered: `context/concept` goes in
 *  the system prompt, which a continued session keeps from its first turn;
 *  `context/memory` and `context/pages` in the turn's own, "" while the session already has it. */
const injectsConcept = (step: Pick<TraceHarnessStep, "stepType" | "output">, keptSystem: boolean) =>
  isTurnSection(step) ? hasRecentWorkText(step) : !keptSystem;

/** The Concepts whose text a `context/memory` or `context/pages` step put in this
 *  turn's prompt (its `sent`): the root on a turn that got it, a picked one.
 *  It opened others too, which the session already has. Undefined when the
 *  output does not say (a preview cut short). */
const sentConcepts = (step: Pick<TraceHarnessStep, "stepType" | "output">): string[] | undefined =>
  isTurnSection(step) && isRecord(step.output) && Array.isArray(step.output.sent) ? step.output.sent.filter((r): r is string => typeof r === "string") : undefined;

/** One of those that put only picked lines in the prompt, no
 *  Concept's text: a step of the run like any other. */
const onlyLines = (step: Pick<TraceHarnessStep, "stepType" | "output">) => sentConcepts(step)?.length === 0 && hasRecentWorkText(step);

/**
 * Pure structural / control-flow / data-plumbing step types that fold into a
 * quiet expandable pill on the timeline (strictly by step type, never by duration).
 */
export const PLUMBING_STEP_TYPES: ReadonlySet<string> = new Set([
  "if",
  "pack",
  "transform",
  "job/dir",
  "set",
  "merge",
  "noop",
  "foreach",
  "loop",
  "log",
]);

/** Whether a workflow step is a non-failing structural/plumbing step eligible for folding. */
export function isPlumbingStep(step: Pick<TraceHarnessStep, "stepType" | "status" | "error">): boolean {
  if (step.status === "error" || Boolean(step.error)) return false;
  return PLUMBING_STEP_TYPES.has(step.stepType);
}

export type HarnessTimelineEntry =
  | { kind: "step"; step: TraceHarnessStep; id: string }
  | {
      kind: "plumbing";
      steps: TraceHarnessStep[];
      id: string;
      summary: string;
      startedAt: number | null;
      durationMs: number | null;
    };

/**
 * Group consecutive non-failing structural/plumbing workflow steps into a
 * single quiet expandable entry (e.g. `2 steps · if, pack`), keeping real
 * action steps and any failing step visible as their own rows.
 */
export function groupHarnessSteps(steps: readonly TraceHarnessStep[], runId: string): HarnessTimelineEntry[] {
  const entries: HarnessTimelineEntry[] = [];
  let buf: TraceHarnessStep[] = [];

  const flush = () => {
    if (buf.length === 0) return;
    const first = buf[0]!;
    const uniqueTypes: string[] = [];
    let totalMs = 0;
    let hasMs = false;
    for (const s of buf) {
      if (!uniqueTypes.includes(s.stepType)) uniqueTypes.push(s.stepType);
      if (s.durationMs !== null) {
        totalMs += s.durationMs;
        hasMs = true;
      }
    }
    const label = `${buf.length} ${buf.length === 1 ? "step" : "steps"} · ${uniqueTypes.join(", ")}`;
    entries.push({
      kind: "plumbing",
      steps: buf,
      id: `${runId}:plumbing:${first.path}`,
      summary: label,
      startedAt: first.startedAt,
      durationMs: hasMs ? totalMs : null,
    });
    buf = [];
  };

  for (const step of steps) {
    if (isPlumbingStep(step)) {
      buf.push(step);
    } else {
      flush();
      entries.push({ kind: "step", step, id: `${runId}:harness:${step.path}` });
    }
  }
  flush();
  return entries;
}

/**
 * Extract Session Setup / Turn Setup / Job Setup from a folded `AgentTraceModel`:
 * - `context/concept` steps → injected root Concepts (with `listed` TOC count),
 *   omitted on Turn 2+ when the session kept Turn 1's saved system prompt (`keptSystem`)
 * - `context/memory` and `context/pages` steps → the Concepts whose text they put in the prompt (`sent`);
 *   one that put only picked lines there stays among the other steps
 * - `context/recent` step → `recentWork` ONLY when it produced non-empty `text`
 * - First root agent session's `system` → `systemPrompt` (omitted when `keptSystem`)
 * Remaining workflow steps are returned chronologically in `otherHarnessSteps`.
 */
export function extractRunSetup(model: AgentTraceModel): { setup: RunSetup; otherHarnessSteps: TraceHarnessStep[] } {
  const keptSystem = model.agents.length > 0 && model.agents.every((a) => a.session.keptSystem === true);
  const injectedConcepts: InjectedConcept[] = [];
  const seenRef = new Set<string>();
  let recentWork: TraceHarnessStep | undefined;
  const otherHarnessSteps: TraceHarnessStep[] = [];
  let minStart: number | null = null;
  let maxEnd: number | null = null;

  const trackTime = (step: TraceHarnessStep) => {
    if (step.startedAt !== null && (minStart === null || step.startedAt < minStart)) minStart = step.startedAt;
    if (step.endedAt !== null && (maxEnd === null || step.endedAt > maxEnd)) maxEnd = step.endedAt;
  };

  for (const step of model.harnessSteps ?? []) {
    if (isConceptStep(step)) {
      if (!injectsConcept(step, keptSystem)) continue;
      if (onlyLines(step)) {
        otherHarnessSteps.push(step);
        continue;
      }
      trackTime(step);
      const out = isRecord(step.output) ? step.output : undefined;
      const inp = isRecord(step.input) ? step.input : undefined;
      const listed = typeof out?.listed === "number" ? out.listed : undefined;
      const sent = sentConcepts(step);
      const nodes = (step.nodes ?? []).filter((n) => !sent || sent.includes(n.ref_id));
      if (nodes.length > 0) {
        for (const n of nodes) {
          const key = n.ref_id || n.name || "";
          if (seenRef.has(key)) continue;
          seenRef.add(key);
          injectedConcepts.push({
            refId: n.ref_id,
            name: n.name || n.ref_id,
            ...(n.peer ? { peer: n.peer } : {}),
            ...(listed !== undefined ? { listed } : {}),
            ...(n.seeded ? { seeded: true } : {}),
            ...(n.seededRepo ? { seededRepo: n.seededRepo } : {}),
            step,
          });
        }
      } else if (typeof inp?.name === "string" && inp.name.trim()) {
        const name = inp.name.trim();
        if (!seenRef.has(name)) {
          seenRef.add(name);
          injectedConcepts.push({
            refId: name,
            name,
            ...(listed !== undefined ? { listed } : {}),
            step,
          });
        }
      }
      continue;
    }

    if (step.stepType === "context/recent") {
      if (step.status === "error" || Boolean(step.error)) {
        otherHarnessSteps.push(step);
        continue;
      }
      if (!hasRecentWorkText(step)) continue;
      trackTime(step);
      if (!recentWork) recentWork = step;
      continue;
    }

    otherHarnessSteps.push(step);
  }

  otherHarnessSteps.sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity));
  const systemPrompt = keptSystem ? undefined : model.agents.find((a) => a.session.system)?.session.system;
  const durationMs = minStart !== null && maxEnd !== null ? Math.max(0, maxEnd - minStart) : null;

  return {
    setup: {
      injectedConcepts,
      ...(recentWork ? { recentWork } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      startedAt: minStart,
      durationMs,
    },
    otherHarnessSteps,
  };
}

/**
 * Group an agent's top-level rows (at a given `depth`) into structured display items:
 * - Consecutive `node` rows (Concept reads) collapse into one `walk` item
 * - `agent` rows collect their nested sub-agent rows (`depth > parentDepth`) until the merge `response`
 * - `pill`, `prompt`, and `response` rows stay in chronological order
 */
export type TimelineDisplayItem =
  | { kind: "prompt"; row: Extract<TraceRow, { kind: "prompt" }>; id: string }
  | { kind: "response"; row: Extract<TraceRow, { kind: "response" }>; id: string }
  | { kind: "pill"; row: Extract<TraceRow, { kind: "pill" }>; id: string }
  | { kind: "walk"; rows: Array<Extract<TraceRow, { kind: "node" }>>; id: string; at: number | null }
  | { kind: "compaction"; compaction: TraceCompaction; index: number; id: string }
  | { kind: "subagent"; row: Extract<TraceRow, { kind: "agent" }>; children: TimelineDisplayItem[]; id: string };

function buildSplitPill(
  turns: TraceTurn[],
  base: Extract<TraceRow, { kind: "pill" }>,
  runId: string,
  open: boolean,
): Extract<TimelineDisplayItem, { kind: "pill" }> {
  const tally = new Map<string, number>();
  let calls = 0;
  let reasoning = 0;
  let errors = 0;
  for (const t of turns) {
    if (t.kind === "call") {
      calls++;
      tally.set(t.tool ?? "unknown", (tally.get(t.tool ?? "unknown") ?? 0) + 1);
    } else if (t.kind === "reasoning") reasoning++;
    else if (t.kind === "result" && t.error) errors++;
  }
  const stamps = turns.map((t) => t.at).filter((x): x is number => x !== null);
  const row: Extract<TraceRow, { kind: "pill" }> = {
    kind: "pill",
    depth: base.depth,
    session: base.session,
    at: turns[0]!.at,
    from: turns[0]!.order,
    to: turns[turns.length - 1]!.order,
    calls,
    reasoning,
    mix: [...tally].map(([tool, count]) => ({ tool, count })).sort((a, b) => b.count - a.count),
    durationMs: stamps.length >= 2 ? Math.max(...stamps) - Math.min(...stamps) : null,
    errors,
    turns,
    open,
  };
  return { kind: "pill", row, id: `${runId}:pill:${base.session}:${row.from}` };
}

function turnIsBeforeCompaction(t: TraceTurn, c: TraceCompaction): boolean {
  if (c.afterCalls !== undefined) return t.order <= 3 * c.afterCalls;
  if (c.at !== null && t.at !== null) return t.at <= c.at;
  return true;
}

function itemIsBeforeCompaction(item: TimelineDisplayItem, c: TraceCompaction): boolean {
  if (item.kind === "prompt" || item.kind === "compaction") return true;
  if (item.kind === "response") return false;
  if (item.kind === "walk") {
    if (c.afterCalls !== undefined) {
      const maxOrder = Math.max(...item.rows.map((r) => r.order));
      return maxOrder <= 3 * c.afterCalls;
    }
    if (c.at !== null && item.at !== null) return item.at <= c.at;
    return true;
  }
  if (item.kind === "subagent") {
    if (c.at !== null && item.row.at !== null) return item.row.at <= c.at;
    return true;
  }
  return true;
}

/**
 * Interleave a session's compactions chronologically into its display items:
 * - `where: "open"` compactions sit at the start of the turn before the prompt
 * - `where: "step"` compactions sit at their exact chronological point (by call
 *   order `afterCalls` or timestamp `at`), splitting any straddling tool pill.
 */
export function interleaveCompactions(
  items: readonly TimelineDisplayItem[],
  compactions: readonly TraceCompaction[] | undefined,
  sessionPath: string,
  runId: string,
): TimelineDisplayItem[] {
  if (!compactions?.length) return [...items];
  const result: TimelineDisplayItem[] = [...items];
  let openInserted = 0;

  compactions.forEach((c, index) => {
    const compItem: TimelineDisplayItem = {
      kind: "compaction",
      compaction: c,
      index,
      id: `${runId}:compaction:${sessionPath}:${index}`,
    };

    if (c.where === "open") {
      result.splice(openInserted, 0, compItem);
      openInserted++;
      return;
    }

    let placed = false;
    for (let i = 0; i < result.length; i++) {
      const cur = result[i]!;
      if (cur.kind === "pill") {
        const before: TraceTurn[] = [];
        const after: TraceTurn[] = [];
        for (const t of cur.row.turns) {
          if (turnIsBeforeCompaction(t, c)) before.push(t);
          else after.push(t);
        }
        if (before.length === 0) {
          result.splice(i, 0, compItem);
          placed = true;
          break;
        }
        if (after.length > 0) {
          const beforePill = buildSplitPill(before, cur.row, runId, false);
          const afterPill = buildSplitPill(after, cur.row, runId, cur.row.open);
          result.splice(i, 1, beforePill, compItem, afterPill);
          placed = true;
          break;
        }
        continue;
      }

      if (!itemIsBeforeCompaction(cur, c)) {
        result.splice(i, 0, compItem);
        placed = true;
        break;
      }
    }

    if (!placed) result.push(compItem);
  });

  return result;
}

export function groupAgentRows(
  rows: readonly TraceRow[],
  runId: string,
  baseDepth = 0,
  compactions?: readonly TraceCompaction[],
  sessionPath?: string,
): TimelineDisplayItem[] {
  const items: TimelineDisplayItem[] = [];
  let i = 0;

  while (i < rows.length) {
    const r = rows[i]!;
    if (r.depth < baseDepth) break;

    if (r.kind === "agent" && r.depth === baseDepth + 1) {
      // Collect all nested rows belonging to this sub-agent until depth drops back to <= baseDepth.
      const subRows: TraceRow[] = [];
      let j = i + 1;
      while (j < rows.length && rows[j]!.depth >= baseDepth + 1) {
        if (rows[j]!.kind === "agent" && rows[j]!.depth === baseDepth + 1) break;
        subRows.push(rows[j]!);
        j++;
      }
      items.push({
        kind: "subagent",
        row: r,
        children: groupAgentRows(subRows, runId, baseDepth + 1),
        id: `${runId}:subagent:${r.session}`,
      });
      i = j;
      continue;
    }

    if (r.kind === "node" && r.depth === baseDepth) {
      const group: Array<Extract<TraceRow, { kind: "node" }>> = [r];
      let j = i + 1;
      while (j < rows.length && rows[j]!.kind === "node" && rows[j]!.depth === baseDepth) {
        group.push(rows[j] as Extract<TraceRow, { kind: "node" }>);
        j++;
      }
      const first = group[0]!;
      items.push({
        kind: "walk",
        rows: group,
        id: `${runId}:walk:${first.session}:${first.order}`,
        at: first.at,
      });
      i = j;
      continue;
    }

    if (r.kind === "prompt") {
      items.push({ kind: "prompt", row: r, id: `${runId}:prompt:${r.session}` });
    } else if (r.kind === "response") {
      items.push({ kind: "response", row: r, id: `${runId}:response:${r.session}` });
    } else if (r.kind === "pill") {
      items.push({ kind: "pill", row: r, id: `${runId}:pill:${r.session}:${r.from}` });
    }
    i++;
  }

  if (compactions?.length) {
    const resolvedSession = sessionPath ?? rows[0]?.session ?? "";
    return interleaveCompactions(items, compactions, resolvedSession, runId);
  }
  return items;
}

/** Find the first compaction span in a folded model so a Compacted badge can jump straight to it. */
export function findFirstCompactionSpan(
  model: AgentTraceModel,
  runId: string,
): { id: string; compaction: TraceCompaction; session: TraceSession } | null {
  for (const agent of model.agents) {
    const comps = agent.session.compactions ?? [];
    if (comps.length > 0) {
      return {
        id: `${runId}:compaction:${agent.session.path}:0`,
        compaction: comps[0]!,
        session: agent.session,
      };
    }
  }
  for (const session of model.sessions) {
    const comps = session.compactions ?? [];
    if (comps.length > 0) {
      return {
        id: `${runId}:compaction:${session.path}:0`,
        compaction: comps[0]!,
        session,
      };
    }
  }
  return null;
}

/** Find the first failing step/turn/harness id in a folded model so an error/retry pill can jump straight to it. */
export function findFirstErrorSpan(model: AgentTraceModel, runId: string): { id: string; pillId?: string } | null {
  for (const step of model.harnessSteps ?? []) {
    if (step.status === "error" || step.error) {
      return { id: `${runId}:harness:${step.path}` };
    }
  }
  for (const agent of model.agents) {
    for (const row of agent.rows) {
      if (row.kind === "pill" && row.errors > 0) {
        const errTurn = row.turns.find((t) => t.error);
        const pillId = `${runId}:pill:${row.session}:${row.from}`;
        if (errTurn) return { id: `${runId}:turn:${row.session}:${errTurn.order}`, pillId };
        return { id: pillId, pillId };
      }
      if (row.kind === "response" && row.error) {
        return { id: `${runId}:response:${row.session}` };
      }
    }
  }
  return null;
}

/** Whether a folded run has any Concept interactions (injected on Turn 1 or read/walked). */
export function modelHasConcepts(model: AgentTraceModel): boolean {
  const keptSystem = model.agents.length > 0 && model.agents.every((a) => a.session.keptSystem === true);
  for (const step of model.harnessSteps ?? []) {
    if (isConceptStep(step)) {
      if (injectsConcept(step, keptSystem)) return true;
      continue;
    }
    if (step.nodes?.some((n) => n.node_type === "Concept")) return true;
  }
  for (const agent of model.agents) {
    if (agent.rows.some((r) => r.kind === "node" && r.node.node_type === "Concept")) return true;
  }
  return false;
}

export interface ActiveReplaySpan {
  /** Primary span id matching `data-span-id` on the timeline row (or pill). */
  id: string;
  /** Enclosing tool-group pill id when the active item is a tool turn inside a pill. */
  pillId?: string;
  /** Specific tool-call row id when the active item is inside a pill (used if the pill is open). */
  turnId?: string;
  /** Timestamp (epoch ms) of the matched span. */
  at: number;
}

/**
 * Find the timeline span that a replay cursor (epoch ms) is currently on:
 * the latest timestamped row (harness step, compaction, prompt, walk, tool
 * call/pill, or response) whose time is `<= cursor`. Pure, no DOM.
 */
export function findActiveReplaySpan(
  model: AgentTraceModel,
  runId: string,
  cursor: number | null | undefined,
): ActiveReplaySpan | null {
  if (cursor == null || !Number.isFinite(cursor)) return null;
  let best: ActiveReplaySpan | null = null;
  const consider = (candidate: ActiveReplaySpan) => {
    if (candidate.at <= cursor && (best === null || candidate.at >= best.at)) {
      best = candidate;
    }
  };

  for (const step of model.harnessSteps ?? []) {
    if (isConceptStep(step) && !onlyLines(step)) continue;
    if (step.stepType === "context/recent" && step.status !== "error" && !step.error && !hasRecentWorkText(step)) continue;
    if (step.startedAt !== null) {
      consider({ id: `${runId}:harness:${step.path}`, at: step.startedAt });
    }
  }

  for (const agent of model.agents) {
    const comps = agent.session.compactions ?? [];
    for (let i = 0; i < comps.length; i++) {
      const c = comps[i]!;
      if (c.at !== null) {
        consider({ id: `${runId}:compaction:${agent.session.path}:${i}`, at: c.at });
      }
    }

    const visitItems = (items: readonly TimelineDisplayItem[]) => {
      for (const item of items) {
        if (item.kind === "prompt" || item.kind === "response") {
          if (item.row.at !== null) consider({ id: item.id, at: item.row.at });
        } else if (item.kind === "walk") {
          let walkAt = item.at;
          for (const r of item.rows) {
            if (r.at !== null && r.at <= cursor && (walkAt === null || r.at > walkAt)) {
              walkAt = r.at;
            }
          }
          if (walkAt !== null) consider({ id: item.id, at: walkAt });
        } else if (item.kind === "pill") {
          if (item.row.at !== null) {
            consider({ id: item.id, pillId: item.id, at: item.row.at });
          }
          for (const t of item.row.turns) {
            if (t.kind !== "call" && t.kind !== "result") continue;
            if (t.at !== null) {
              consider({
                id: item.id,
                pillId: item.id,
                turnId: `${runId}:turn:${item.row.session}:${t.order}`,
                at: t.at,
              });
            }
          }
        } else if (item.kind === "subagent") {
          visitItems(item.children);
        }
      }
    };

    visitItems(groupAgentRows(agent.rows, runId));
  }

  return best;
}
