// Vertical chronological timeline for an agent run (and its nested sub-agents,
// setup, harness steps, Concept walks, claims, proposals, and deliverables).
// Exported from `strut/views`; leaves legacy `AgentTrace` untouched.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import {
  foldAgentTrace, useRunEvents, useTranscripts,
  type AccessedNode, type AgentTraceModel, type TraceCompaction, type TraceEvent, type TraceHarnessStep, type TraceRow, type TraceSession, type TraceStatus, type TraceTranscripts, type TraceTurn,
} from "@strut/kit";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { clipName, fmtDuration, fmtTokens, toolLabel } from "../../lib/format";
import type { ReplayClock } from "../../lib/replay-clock";
import { ConceptNodeIcon } from "../ConceptNodeIcon";
import { SeededConceptIcon } from "../SeededConceptIcon";
import { useSeededConcepts } from "../../lib/graph";
import { AGENT_TRACE_INTERVAL_MS } from "./AgentTrace";
import {
  extractRunSetup, findActiveReplaySpan, findFirstCompactionSpan, findFirstErrorSpan, formatOffset, groupAgentRows, groupHarnessSteps, inspectorTargetKey, timingPercent,
  type ActiveReplaySpan, type HarnessTimelineEntry, type InjectedConcept, type InspectorTarget, type TimelineDisplayItem, type TimelineFilter, type TraceClaim, type TraceDeliverable, type TraceProposal,
} from "./timeline-model";
import { conceptTooltip, harnessStepTooltip, parsePartialJson, turnSummaryLine, turnTooltip, unwrapReplyText } from "./tooltip";

export type {
  InjectedConcept, InspectorTarget, TimelineFilter, TraceClaim, TraceDeliverable, TraceProposal,
};

export interface TraceTimelineProps {
  workflow: string;
  runId: string;
  live?: boolean;
  /** Pre-loaded events (skips `useRunEvents` fetch when provided). */
  events?: TraceEvent[];
  transcripts?: TraceTranscripts;
  /** Whether to fetch events when `events` is not provided (default true). */
  enabled?: boolean;
  /** Visual accent for the vertical spine: "jamie" (sky/blue) or "job" (indigo). */
  tone?: "jamie" | "job";
  /** Label for the setup container ("Session Setup" for Turn 1, "Job Setup" for jobs). */
  setupLabel?: string;
  /** Reference epoch ms for `+0.0s` elapsed offsets. Defaults to the run's own start. */
  originMs?: number | null;
  /** Max duration across sibling spans for proportional timing bars. */
  maxDurationMs?: number;
  /** Active filter pill and search text. */
  filter?: TimelineFilter;
  search?: string;
  /** Incremented by parent when Expand all / Collapse all is clicked. */
  expandAllVersion?: number;
  expandAllOpen?: boolean;
  /** Currently selected InspectorTarget (highlights the matching row). */
  selectedTarget?: InspectorTarget | null;
  /** Emitted when a user clicks a timeline row, Concept pill, walk, claim, or deliverable. */
  onSelect?: (target: InspectorTarget) => void;
  /** Incremented when the parent wants to jump to the first failing step in this run. */
  jumpToErrorSignal?: number;
  /** Incremented when the parent wants to jump to the first compaction event in this run. */
  jumpToCompactionSignal?: number;
  /** Reports the folded model back to the parent once loaded. */
  onModelLoaded?: (model: AgentTraceModel) => void;
  /** Replay cursor (epoch ms) from RunGraph: highlights the active timeline row and scrolls it into view. */
  cursor?: number | null;
  /** Frame-by-frame replay clock from RunGraph for smooth scroll/highlight sync. */
  clock?: ReplayClock;
  /** Human approval proposals emitted on this turn/run. */
  proposals?: readonly TraceProposal[];
  /** Human stop question (`ask`) emitted on this turn/run. */
  ask?: string;
  /** Verification claims on this job. */
  claims?: readonly TraceClaim[];
  /** Deliverables produced by this run/job. */
  deliverables?: readonly TraceDeliverable[];
  /** Job title (carried on deliverable/claim InspectorTargets). */
  jobTitle?: string;
  /** Nested child containers (e.g. spawned Jobs under a Jamie turn) rendered on the spine. */
  children?: ReactNode;
  className?: string;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

type MarkerKind = "system" | "prompt" | "tool" | "concept" | "harness" | "error" | "reply";

function SpineMarker({ kind, tone }: { kind: MarkerKind; tone: "jamie" | "job" }) {
  if (kind === "concept") {
    return (
      <span
        aria-hidden
        className="pointer-events-none absolute -left-[20px] top-1/2 z-[1] flex size-4 -translate-y-1/2 items-center justify-center rounded-full border border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
      >
        <ConceptNodeIcon size={10} />
      </span>
    );
  }
  const inner =
    kind === "system"
      ? "size-2 rounded-[2px] border-[1.75px] border-muted-foreground/70 bg-background"
      : kind === "prompt"
        ? "size-2 rounded-[2px] bg-foreground"
        : kind === "harness"
          ? "size-2 rotate-45 rounded-[2px] bg-amber-600 dark:bg-amber-400"
          : kind === "error"
            ? "size-2 rounded-full bg-destructive"
            : kind === "reply"
              ? cn(
                  "size-2.5 rounded-full border-2 bg-background",
                  tone === "job" ? "border-indigo-500" : "border-sky-500",
                )
              : cn("size-2 rounded-full", tone === "job" ? "bg-indigo-500" : "bg-sky-500");

  return (
    <span
      aria-hidden
      className="pointer-events-none absolute -left-[19px] top-1/2 z-[1] flex size-3.5 -translate-y-1/2 items-center justify-center bg-background"
    >
      <span className={inner} />
    </span>
  );
}

function TimingBar({ durationMs, maxMs, tone, error }: { durationMs?: number | null; maxMs: number; tone: "jamie" | "job"; error?: boolean }) {
  const pct = timingPercent(durationMs, maxMs);
  if (pct <= 0) return null;
  return (
    <span className="relative h-[5px] w-14 shrink-0 overflow-hidden rounded-full bg-muted/80" aria-hidden>
      <span
        className={cn(
          "absolute inset-y-0 left-0 rounded-full",
          error ? "bg-destructive/80" : tone === "job" ? "bg-indigo-500/70" : "bg-sky-500/70",
        )}
        style={{ width: `${pct}%` }}
      />
    </span>
  );
}

function ConceptPill({
  name,
  peer,
  injected,
  listed,
  seeded,
  seededRepo,
  selected,
  onClick,
}: {
  name: string;
  peer?: string;
  injected?: boolean;
  listed?: number;
  seeded?: boolean;
  seededRepo?: string;
  selected?: boolean;
  onClick: (e: MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={conceptTooltip({ name, peer, injected, listed, seeded, seededRepo })}
      data-testid="trace-concept-pill"
      className={cn(
        "inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[11.5px] font-medium transition-colors",
        injected
          ? "border-border bg-muted/70 text-foreground hover:bg-muted"
          : "border-amber-500/35 bg-amber-500/10 text-amber-800 hover:border-amber-600/60 hover:bg-amber-500/15 dark:text-amber-200",
        selected && "ring-1 ring-sky-500",
      )}
    >
      <ConceptNodeIcon size={11} className="shrink-0" />
      <span className="truncate">{clipName(name, 36)}</span>
      <SeededConceptIcon seeded={seeded} repository={seededRepo} size={10} className="text-current opacity-75" />
      {typeof listed === "number" && listed > 0 && (
        <span className="shrink-0 text-[10px] font-normal opacity-75">({listed} listed)</span>
      )}
      {peer && (
        <span className="shrink-0 rounded bg-background/60 px-1 text-[10px] font-normal text-muted-foreground">@{peer}</span>
      )}
    </button>
  );
}

/** Pair consecutive `call` and `result` turns inside a pill for clean display. */
interface CallEntry {
  call: TraceTurn;
  result?: TraceTurn;
  reasoning?: TraceTurn;
}

function pairPillTurns(turns: readonly TraceTurn[]): CallEntry[] {
  const entries: CallEntry[] = [];
  let pendingReasoning: TraceTurn | undefined;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    if (t.kind === "reasoning") {
      pendingReasoning = t;
      continue;
    }
    if (t.kind === "call") {
      const next = turns[i + 1];
      const result = next && next.kind === "result" && (!t.toolCallId || !next.toolCallId || next.toolCallId === t.toolCallId) ? next : undefined;
      if (result) i++;
      entries.push({ call: t, ...(result ? { result } : {}), ...(pendingReasoning ? { reasoning: pendingReasoning } : {}) });
      pendingReasoning = undefined;
      continue;
    }
    if (t.kind === "result") {
      entries.push({ call: t, result: t, ...(pendingReasoning ? { reasoning: pendingReasoning } : {}) });
      pendingReasoning = undefined;
    }
  }
  return entries;
}

export function TraceTimeline({
  workflow,
  runId,
  live = false,
  events: givenEvents,
  transcripts: givenTranscripts,
  enabled = true,
  tone = "jamie",
  setupLabel = "Session Setup",
  originMs,
  maxDurationMs,
  filter = "all",
  search = "",
  expandAllVersion = 0,
  expandAllOpen = false,
  selectedTarget,
  onSelect,
  jumpToErrorSignal = 0,
  jumpToCompactionSignal = 0,
  onModelLoaded,
  cursor = null,
  clock,
  proposals,
  ask,
  claims,
  deliverables,
  jobTitle,
  children,
  className,
}: TraceTimelineProps) {
  const q = useRunEvents(workflow, runId, {
    live,
    intervalMs: AGENT_TRACE_INTERVAL_MS,
    enabled: enabled && !givenEvents && !!workflow && !!runId,
  });
  const events = (givenEvents ?? q.data) as TraceEvent[] | undefined;

  const finishedPaths = useMemo(() => {
    if (!events || givenTranscripts) return [];
    return foldAgentTrace(events).sessions.filter((s) => s.status !== "running" && s.transcript).map((s) => s.path);
  }, [events, givenTranscripts]);
  const readTranscripts = useTranscripts(workflow, runId, finishedPaths, { enabled: enabled && finishedPaths.length > 0 });

  const model = useMemo(
    () => (events ? foldAgentTrace(events, givenTranscripts ?? readTranscripts) : null),
    [events, givenTranscripts, readTranscripts],
  );

  useEffect(() => {
    if (model && onModelLoaded) onModelLoaded(model);
  }, [model, onModelLoaded]);

  const { setup, otherHarnessSteps } = useMemo(
    () => (model ? extractRunSetup(model) : { setup: { injectedConcepts: [], startedAt: null, durationMs: null }, otherHarnessSteps: [] }),
    [model],
  );

  // For historical run logs that predate `AccessedNode.seeded`, batch-resolve
  // local Concept ref_ids once via `graph/graph-get-batched`.
  const missingConceptRefs = useMemo(() => {
    const refs: string[] = [];
    for (const c of setup.injectedConcepts) {
      if (!c.peer && !c.seeded && c.refId) refs.push(c.refId);
    }
    for (const a of model?.agents ?? []) {
      for (const r of a.rows) {
        if (r.kind === "node" && r.node.node_type === "Concept" && !r.node.peer && !r.node.seeded && r.node.ref_id) {
          refs.push(r.node.ref_id);
        }
      }
    }
    return refs;
  }, [setup.injectedConcepts, model]);
  const seededLookup = useSeededConcepts(missingConceptRefs);
  const seededOf = useCallback(
    (refId: string, seeded?: boolean, seededRepo?: string): { seeded?: boolean; seededRepo?: string } => {
      if (seeded) return { seeded: true, ...(seededRepo ? { seededRepo } : {}) };
      const hit = seededLookup.data?.get(refId);
      return hit ? { seeded: true, ...(hit.seededRepo ? { seededRepo: hit.seededRepo } : {}) } : {};
    },
    [seededLookup.data],
  );

  const effectiveOrigin = originMs ?? model?.summary.startedAt ?? setup.startedAt ?? null;
  const effectiveMaxMs = useMemo(() => {
    if (maxDurationMs && maxDurationMs > 0) return maxDurationMs;
    if (!model) return 1;
    let maxEnd: number | null = null;
    for (const s of model.sessions) {
      if (s.endedAt !== null && (maxEnd === null || s.endedAt > maxEnd)) maxEnd = s.endedAt;
    }
    const total = model.summary.startedAt !== null && maxEnd !== null
      ? Math.max(1, maxEnd - model.summary.startedAt)
      : 1;
    return total;
  }, [maxDurationMs, model]);

  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set());
  const toggleOpen = useCallback((id: string, e?: MouseEvent) => {
    e?.stopPropagation();
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  const firstAgentStart = model?.agents[0]?.session.startedAt ?? Infinity;
  const preEntries = useMemo(
    () => groupHarnessSteps(otherHarnessSteps.filter((s) => (s.startedAt ?? Infinity) < firstAgentStart), runId),
    [otherHarnessSteps, firstAgentStart, runId],
  );
  const postEntries = useMemo(
    () => groupHarnessSteps(otherHarnessSteps.filter((s) => (s.startedAt ?? Infinity) >= firstAgentStart), runId),
    [otherHarnessSteps, firstAgentStart, runId],
  );

  // Collect all expandable ids inside this timeline for Expand all / Collapse all.
  const expandableIds = useMemo(() => {
    const ids: string[] = [];
    if (setup.injectedConcepts.length || setup.systemPrompt || setup.recentWork) {
      ids.push(`${runId}:setup`);
    }
    for (const entry of preEntries) {
      if (entry.kind === "plumbing") ids.push(entry.id);
    }
    const visit = (items: readonly TimelineDisplayItem[]) => {
      for (const item of items) {
        if (item.kind === "pill") ids.push(item.id);
        else if (item.kind === "subagent") {
          ids.push(item.id);
          visit(item.children);
        }
      }
    };
    for (const a of model?.agents ?? []) {
      visit(groupAgentRows(a.rows, runId, 0, a.session.compactions, a.session.path));
    }
    for (const entry of postEntries) {
      if (entry.kind === "plumbing") ids.push(entry.id);
    }
    return ids;
  }, [model, postEntries, preEntries, runId, setup]);

  const lastExpandVersion = useRef(expandAllVersion);
  useEffect(() => {
    if (expandAllVersion === lastExpandVersion.current) return;
    lastExpandVersion.current = expandAllVersion;
    setOpenIds(expandAllOpen ? new Set(expandableIds) : new Set());
  }, [expandAllVersion, expandAllOpen, expandableIds]);

  const compactionTarget = useCallback(
    (c: TraceCompaction, idx: number, session: TraceSession): InspectorTarget => ({
      kind: "span",
      id: `${runId}:compaction:${session.path}:${idx}`,
      title: "Context Compaction",
      badge: "Step",
      status: c.error ? "error" : "success",
      startedAt: c.at,
      ...(c.durationMs !== undefined ? { durationMs: c.durationMs } : {}),
      output: c,
      compaction: c,
      ...(c.error ? { error: c.error } : {}),
      session,
      runId,
      workflow,
    }),
    [runId, workflow],
  );

  // Jump to first error when parent signals (e.g. clicking the error/retry chip).
  const rootRef = useRef<HTMLDivElement>(null);
  const lastJumpSignal = useRef(0);
  useEffect(() => {
    if (!jumpToErrorSignal || jumpToErrorSignal === lastJumpSignal.current || !model) return;
    lastJumpSignal.current = jumpToErrorSignal;
    const hit = findFirstErrorSpan(model, runId);
    if (!hit) return;
    if (hit.pillId) {
      setOpenIds((prev) => {
        const next = new Set(prev);
        next.add(hit.pillId!);
        return next;
      });
    }
    onSelect?.({ kind: "span", id: hit.id, status: "error", runId, workflow });
    setTimeout(() => {
      rootRef.current?.querySelector(`[data-span-id="${CSS.escape(hit.id)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 40);
  }, [jumpToErrorSignal, model, onSelect, runId, workflow]);

  // Jump to first compaction when parent signals (e.g. clicking the Compacted badge).
  const lastCompactionJumpSignal = useRef(0);
  useEffect(() => {
    if (!jumpToCompactionSignal || jumpToCompactionSignal === lastCompactionJumpSignal.current || !model) return;
    lastCompactionJumpSignal.current = jumpToCompactionSignal;
    const hit = findFirstCompactionSpan(model, runId);
    if (!hit) return;
    onSelect?.(compactionTarget(hit.compaction, 0, hit.session));
    setTimeout(() => {
      rootRef.current?.querySelector(`[data-span-id="${CSS.escape(hit.id)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 40);
  }, [jumpToCompactionSignal, model, onSelect, runId, compactionTarget]);

  const sessionByPath = useMemo(() => new Map((model?.sessions ?? []).map((s) => [s.path, s])), [model]);

  // Sync replay playback (`cursor` / `clock`) from RunGraph to highlight and scroll the active row.
  const [clockReplay, setClockReplay] = useState<ActiveReplaySpan | null>(() =>
    model ? findActiveReplaySpan(model, runId, cursor) : null,
  );
  useEffect(() => {
    setClockReplay(model ? findActiveReplaySpan(model, runId, cursor) : null);
  }, [model, runId, cursor]);
  useEffect(() => {
    if (!clock || !model) return;
    const sync = (at: number | null) => {
      const next = findActiveReplaySpan(model, runId, at);
      setClockReplay((prev) => {
        if (prev?.id === next?.id && prev?.turnId === next?.turnId) return prev;
        return next;
      });
    };
    const initial = clock.get();
    if (initial !== null) sync(initial);
    return clock.listen(sync);
  }, [clock, model, runId]);

  const replayActiveId = useMemo(() => {
    if (!clockReplay) return null;
    if (clockReplay.turnId && clockReplay.pillId && openIds.has(clockReplay.pillId)) {
      return clockReplay.turnId;
    }
    return clockReplay.id;
  }, [clockReplay, openIds]);

  const lastScrolledReplayId = useRef<string | null>(null);
  useEffect(() => {
    if (!replayActiveId) {
      lastScrolledReplayId.current = null;
      return;
    }
    if (replayActiveId === lastScrolledReplayId.current) return;
    lastScrolledReplayId.current = replayActiveId;
    const el = rootRef.current?.querySelector(`[data-span-id="${CSS.escape(replayActiveId)}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [replayActiveId]);

  const selectedKey = inspectorTargetKey(selectedTarget);
  const query = search.trim().toLowerCase();

  const matchesSearch = (text: string | undefined): boolean => {
    if (!query) return true;
    return (text ?? "").toLowerCase().includes(query);
  };

  if (!model) {
    if (q.isError) {
      return <p className="px-2 py-2 text-xs text-destructive">Failed to load trace events.</p>;
    }
    return (
      <div className="space-y-1.5 px-2 py-2" data-testid="trace-timeline-loading">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-5 w-64" />
      </div>
    );
  }

  const hasSetup = setup.injectedConcepts.length > 0 || Boolean(setup.systemPrompt) || Boolean(setup.recentWork);
  const setupId = `${runId}:setup`;
  const setupOpen = openIds.has(setupId);

  const renderSetup = () => {
    if (!hasSetup) return null;
    if (filter === "errors") return null;
    if (filter === "concepts" && setup.injectedConcepts.length === 0) return null;

    return (
      <div
        className="my-1 shrink-0 rounded-lg border border-border/60 bg-background"
        data-testid="trace-setup"
      >
        <button
          type="button"
          onClick={(e) => toggleOpen(setupId, e)}
          aria-expanded={setupOpen}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/40"
        >
          <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", setupOpen && "rotate-90")} />
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10.5px] font-semibold text-foreground/80">
            {setupLabel}
          </span>
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {[
              setup.injectedConcepts.length > 0 ? `${setup.injectedConcepts.length} root ${setup.injectedConcepts.length === 1 ? "Concept" : "Concepts"}` : null,
              setup.systemPrompt ? "System Prompt" : null,
              setup.recentWork ? "Recent Work" : null,
            ].filter(Boolean).join(" · ")}
          </span>
          {setup.durationMs !== null && setup.durationMs > 0 && (
            <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground">
              {fmtDuration(setup.durationMs)}
            </span>
          )}
        </button>

        {setupOpen && (
          <div className="border-t border-border/70 bg-muted/20 px-2.5 py-2">
            <div className="relative flex flex-col gap-1 pl-5 before:absolute before:bottom-2.5 before:left-[7px] before:top-2.5 before:w-[2px] before:rounded-full before:bg-border">
              {setup.injectedConcepts.length > 0 && (
                <div className="relative flex min-h-7 items-center gap-1.5 rounded-md px-1.5 py-1">
                  <SpineMarker kind="concept" tone={tone} />
                  <span className="w-10 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-muted-foreground">
                    {formatOffset(setup.startedAt, effectiveOrigin)}
                  </span>
                  <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                    Injected
                  </span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5" data-testid="trace-injected-concepts">
                    {setup.injectedConcepts.map((c) => {
                      const sm = seededOf(c.refId, c.seeded, c.seededRepo);
                      return (
                        <ConceptPill
                          key={c.refId || c.name}
                          name={c.name}
                          {...(c.peer ? { peer: c.peer } : {})}
                          injected
                          {...(c.listed !== undefined ? { listed: c.listed } : {})}
                          {...sm}
                          selected={selectedKey === `concept:${c.refId || c.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelect?.({
                              kind: "concept",
                              refId: c.refId,
                              name: c.name,
                              ...(c.peer ? { peer: c.peer } : {}),
                              injected: true,
                              ...(c.listed !== undefined ? { listed: c.listed } : {}),
                              ...sm,
                            });
                          }}
                        />
                      );
                    })}
                  </div>
                </div>
              )}

              {setup.systemPrompt && filter !== "concepts" && (
                <button
                  type="button"
                  data-span-id={`${runId}:system`}
                  onClick={() =>
                    onSelect?.({
                      kind: "span",
                      id: `${runId}:system`,
                      title: "System Prompt",
                      badge: "System",
                      status: "success",
                      startedAt: setup.startedAt,
                      output: { systemPrompt: setup.systemPrompt },
                      runId,
                      workflow,
                    })
                  }
                  title={`System Prompt\n${cut(oneLine(setup.systemPrompt), 320)}`}
                  className={cn(
                    "relative flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-left transition-colors hover:border-border/80 hover:bg-background",
                    selectedKey === `${runId}:system` && "border-sky-500/40 bg-sky-500/10",
                  )}
                >
                  <SpineMarker kind="system" tone={tone} />
                  <span className="w-10 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-muted-foreground">
                    {formatOffset(setup.startedAt, effectiveOrigin)}
                  </span>
                  <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-foreground/80">
                    System Prompt
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                    {cut(oneLine(setup.systemPrompt), 100)}
                  </span>
                </button>
              )}

              {setup.recentWork && filter !== "concepts" && (
                <button
                  type="button"
                  data-span-id={`${runId}:harness:${setup.recentWork.path}`}
                  onClick={() =>
                    onSelect?.({
                      kind: "span",
                      id: `${runId}:harness:${setup.recentWork!.path}`,
                      title: "Recent Work",
                      badge: "Step",
                      status: setup.recentWork!.status,
                      startedAt: setup.recentWork!.startedAt,
                      durationMs: setup.recentWork!.durationMs,
                      input: setup.recentWork!.input,
                      output: setup.recentWork!.output,
                      ...(setup.recentWork!.error ? { error: setup.recentWork!.error } : {}),
                      harnessStep: setup.recentWork!,
                      runId,
                      workflow,
                    })
                  }
                  title={harnessStepTooltip(setup.recentWork)}
                  className={cn(
                    "relative flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-left transition-colors hover:border-border/80 hover:bg-background",
                    selectedKey === `${runId}:harness:${setup.recentWork.path}` && "border-sky-500/40 bg-sky-500/10",
                  )}
                >
                  <SpineMarker kind="harness" tone={tone} />
                  <span className="w-10 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-muted-foreground">
                    {formatOffset(setup.recentWork.startedAt, effectiveOrigin)}
                  </span>
                  <span className="shrink-0 rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                    Recent Work
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                    Injected recent apps, jobs, packages &amp; workspaces
                  </span>
                  {setup.recentWork.durationMs !== null && (
                    <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground">
                      {fmtDuration(setup.recentWork.durationMs)}
                    </span>
                  )}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderHarnessRow = (step: TraceHarnessStep) => {
    const isErr = step.status === "error" || Boolean(step.error);
    if (filter === "errors" && !isErr) return null;
    if (filter === "concepts" && !step.nodes?.some((n) => n.node_type === "Concept")) return null;
    if (query && !matchesSearch(step.stepType) && !matchesSearch(step.error) && !matchesSearch(step.path)) return null;

    const id = `${runId}:harness:${step.path}`;
    const isReplayActive = replayActiveId === id;
    return (
      <div key={id} className="relative flex shrink-0 flex-col">
        <button
          type="button"
          data-span-id={id}
          data-replay-active={isReplayActive ? "true" : undefined}
          onClick={() =>
            onSelect?.({
              kind: "span",
              id,
              title: step.stepType,
              badge: "Step",
              status: step.status,
              startedAt: step.startedAt,
              durationMs: step.durationMs,
              input: step.input,
              output: step.output,
              ...(step.error ? { error: step.error } : {}),
              harnessStep: step,
              runId,
              workflow,
            })
          }
          title={harnessStepTooltip(step)}
          className={cn(
            "relative flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-left transition-colors hover:border-border/80 hover:bg-background",
            isErr && "border-destructive/30 bg-destructive/5",
            selectedKey === id && "border-sky-500/40 bg-sky-500/10",
            isReplayActive && "border-amber-500/60 bg-amber-500/10 ring-1 ring-amber-500/40",
          )}
        >
          <SpineMarker kind={isErr ? "error" : "harness"} tone={tone} />
          <span className="w-10 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-muted-foreground">
            {formatOffset(step.startedAt, effectiveOrigin)}
          </span>
          <span className="shrink-0 rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
            Step
          </span>
          <span className={cn("min-w-0 flex-1 truncate text-xs", isErr ? "font-medium text-destructive" : "text-foreground")}>
            {step.stepType}
            {step.error ? ` — ${cut(oneLine(step.error), 80)}` : ""}
          </span>
          <TimingBar durationMs={step.durationMs} maxMs={effectiveMaxMs} tone={tone} error={isErr} />
          {step.durationMs !== null && (
            <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground">
              {fmtDuration(step.durationMs)}
            </span>
          )}
        </button>
      </div>
    );
  };

  const renderHarnessEntry = (entry: HarnessTimelineEntry) => {
    if (entry.kind === "step") return renderHarnessRow(entry.step);

    if (filter === "errors") return null;
    if (filter === "concepts" && !entry.steps.some((s) => s.nodes?.some((n) => n.node_type === "Concept"))) return null;
    if (query && !entry.steps.some((s) => matchesSearch(s.stepType) || matchesSearch(s.path))) return null;

    const hasReplayStep = entry.steps.some((s) => replayActiveId === `${runId}:harness:${s.path}`);
    const isOpen = openIds.has(entry.id) || Boolean(query) || hasReplayStep;

    return (
      <div key={entry.id} className="relative flex shrink-0 flex-col" data-testid="trace-plumbing-group">
        <button
          type="button"
          data-span-id={entry.id}
          aria-expanded={isOpen}
          onClick={(e) => toggleOpen(entry.id, e)}
          title={`${entry.summary}\nClick to ${isOpen ? "collapse" : "expand"} structural workflow steps`}
          className="relative flex min-h-6 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-0.5 text-left text-muted-foreground transition-colors hover:border-border/60 hover:bg-muted/40 hover:text-foreground"
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -left-[18px] top-1/2 size-2 -translate-y-1/2 rounded-full border border-border bg-background"
          />
          <span className="w-10 shrink-0 text-right font-mono text-[10px] tabular-nums text-muted-foreground/80">
            {formatOffset(entry.startedAt, effectiveOrigin)}
          </span>
          <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-muted/70 px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground">
            <ChevronRight className={cn("size-3 shrink-0 transition-transform", isOpen && "rotate-90")} />
            <span className="truncate">{entry.summary}</span>
          </span>
          <span className="flex-1" />
          {entry.durationMs !== null && entry.durationMs > 0 && (
            <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground/80">
              {fmtDuration(entry.durationMs)}
            </span>
          )}
        </button>
        {isOpen && (
          <div className="ml-4 mt-0.5 flex flex-col gap-0.5 border-l border-border/60 pl-3">
            {entry.steps.map(renderHarnessRow)}
          </div>
        )}
      </div>
    );
  };

  const renderCompactionRow = (c: TraceCompaction, idx: number, session: TraceSession) => {
    const isErr = Boolean(c.error);
    if (filter === "errors" && !isErr) return null;
    if (filter === "concepts") return null;
    if (query && !matchesSearch(`compaction ${c.where} ${c.summary ?? ""} ${c.error ?? ""}`)) return null;

    const id = `${runId}:compaction:${session.path}:${idx}`;
    const isReplayActive = replayActiveId === id;
    return (
      <div key={id} className="relative flex shrink-0 flex-col">
        <button
          type="button"
          data-span-id={id}
          data-testid="trace-compaction-row"
          data-replay-active={isReplayActive ? "true" : undefined}
          onClick={() => onSelect?.(compactionTarget(c, idx, session))}
          title={`Context compaction (${c.where})\n${c.messages} messages · ${fmtTokens(c.tokens)} tokens`}
          className={cn(
            "relative flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-left transition-colors hover:border-border/80 hover:bg-background",
            isErr && "border-destructive/30 bg-destructive/5",
            selectedKey === id && "border-sky-500/40 bg-sky-500/10",
            isReplayActive && "border-amber-500/60 bg-amber-500/10 ring-1 ring-amber-500/40",
          )}
        >
          <SpineMarker kind={isErr ? "error" : "harness"} tone={tone} />
          <span className="w-10 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-muted-foreground">
            {formatOffset(c.at, effectiveOrigin)}
          </span>
          <span className="shrink-0 rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
            Compacted
          </span>
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {c.messages} messages · {fmtTokens(c.tokens)} tokens
          </span>
          {c.durationMs !== undefined && (
            <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground">
              {fmtDuration(c.durationMs)}
            </span>
          )}
        </button>
      </div>
    );
  };

  const renderDisplayItem = (item: TimelineDisplayItem, parentSession: TraceSession): ReactNode => {
    if (item.kind === "compaction") {
      return renderCompactionRow(item.compaction, item.index, parentSession);
    }
    if (item.kind === "prompt") {
      if (filter === "errors" || filter === "concepts") return null;
      if (query && !matchesSearch(item.row.text)) return null;
      const isReplayActive = replayActiveId === item.id;
      return (
        <div key={item.id} className="relative flex shrink-0 flex-col">
          <button
            type="button"
            data-span-id={item.id}
            data-replay-active={isReplayActive ? "true" : undefined}
            onClick={() =>
              onSelect?.({
                kind: "span",
                id: item.id,
                title: "Prompt",
                badge: tone === "job" ? "Job" : "Jamie",
                status: "success",
                startedAt: item.row.at,
                input: { prompt: item.row.text },
                session: parentSession,
                runId,
                workflow,
              })
            }
            title={`Prompt\n${cut(oneLine(item.row.text), 300)}`}
            className={cn(
              "relative flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-left transition-colors hover:border-border/80 hover:bg-background",
              selectedKey === item.id && "border-sky-500/40 bg-sky-500/10",
              isReplayActive && "border-amber-500/60 bg-amber-500/10 ring-1 ring-amber-500/40",
            )}
          >
            <SpineMarker kind="prompt" tone={tone} />
            <span className="w-10 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-muted-foreground">
              {formatOffset(item.row.at, effectiveOrigin)}
            </span>
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-foreground">
              Prompt
            </span>
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              {cut(oneLine(item.row.text), 110)}
            </span>
          </button>
        </div>
      );
    }

    if (item.kind === "response") {
      const isErr = item.row.error;
      if (filter === "errors" && !isErr) return null;
      if (filter === "concepts") return null;
      const displayText = isErr ? item.row.text : unwrapReplyText(item.row.text);
      if (query && !matchesSearch(displayText) && !matchesSearch(item.row.text)) return null;
      const label = item.row.merge ? "Returned" : isErr ? "Error" : "Reply";
      const parsedReply = !isErr ? parsePartialJson(item.row.text)?.value : undefined;
      const isReplayActive = replayActiveId === item.id;
      return (
        <div key={item.id} className="relative flex shrink-0 flex-col">
          <button
            type="button"
            data-span-id={item.id}
            data-replay-active={isReplayActive ? "true" : undefined}
            onClick={() =>
              onSelect?.({
                kind: "span",
                id: item.id,
                title: label,
                badge: tone === "job" ? "Job" : "Jamie",
                status: isErr ? "error" : "success",
                startedAt: item.row.at,
                output: isErr ? undefined : (parsedReply ?? { reply: displayText }),
                ...(isErr ? { error: item.row.text } : {}),
                session: parentSession,
                runId,
                workflow,
              })
            }
            title={`${label}\n${cut(oneLine(displayText), 300)}`}
            className={cn(
              "relative flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-left transition-colors hover:border-border/80 hover:bg-background",
              isErr && "border-destructive/30 bg-destructive/5",
              selectedKey === item.id && "border-sky-500/40 bg-sky-500/10",
              isReplayActive && "border-amber-500/60 bg-amber-500/10 ring-1 ring-amber-500/40",
            )}
          >
            <SpineMarker kind={isErr ? "error" : "reply"} tone={tone} />
            <span className="w-10 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-muted-foreground">
              {formatOffset(item.row.at, effectiveOrigin)}
            </span>
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-xs font-medium",
                isErr ? "text-destructive" : tone === "job" ? "text-indigo-600 dark:text-indigo-300" : "text-sky-600 dark:text-sky-300",
              )}
            >
              {label}: {cut(oneLine(displayText), 110)}
            </span>
          </button>
        </div>
      );
    }

    if (item.kind === "walk") {
      if (filter === "errors") return null;
      const nodes: AccessedNode[] = [];
      const seen = new Set<string>();
      for (const r of item.rows) {
        const key = r.node.ref_id || r.node.name || "";
        if (seen.has(key)) continue;
        seen.add(key);
        nodes.push(r.node);
      }
      if (query && !nodes.some((n) => matchesSearch(n.name) || matchesSearch(n.node_type))) return null;

      const rootRefId = nodes[0]?.ref_id ?? nodes[0]?.name ?? item.id;
      const walkKey = `walk:${rootRefId}`;
      const label = nodes.length > 1 ? "Walked" : "Concept";
      const isReplayActive = replayActiveId === item.id;

      return (
        <div key={item.id} className="relative flex shrink-0 flex-col">
          <div
            role="button"
            tabIndex={0}
            data-span-id={item.id}
            data-replay-active={isReplayActive ? "true" : undefined}
            onClick={() => onSelect?.({ kind: "walk", rootRefId, nodes })}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect?.({ kind: "walk", rootRefId, nodes });
              }
            }}
            className={cn(
              "relative flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-left transition-colors hover:border-border/80 hover:bg-background",
              selectedKey === walkKey && "border-sky-500/40 bg-sky-500/10",
              isReplayActive && "border-amber-500/60 bg-amber-500/10 ring-1 ring-amber-500/40",
            )}
          >
            <SpineMarker kind="concept" tone={tone} />
            <span className="w-10 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-muted-foreground">
              {formatOffset(item.at, effectiveOrigin)}
            </span>
            <span className="shrink-0 rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
              {label}
            </span>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
              {nodes.map((n) => {
                const sm = seededOf(n.ref_id, n.seeded, n.seededRepo);
                return (
                  <ConceptPill
                    key={n.ref_id || n.name}
                    name={n.name || n.ref_id}
                    {...(n.peer ? { peer: n.peer } : {})}
                    {...sm}
                    selected={selectedKey === `concept:${n.ref_id || n.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect?.({
                        kind: "concept",
                        refId: n.ref_id,
                        name: n.name || n.ref_id,
                        ...(n.peer ? { peer: n.peer } : {}),
                        ...sm,
                      });
                    }}
                  />
                );
              })}
            </div>
          </div>
        </div>
      );
    }

    if (item.kind === "pill") {
      const row = item.row;
      const hasErr = row.errors > 0;
      if (filter === "errors" && !hasErr) return null;
      if (filter === "concepts") return null;

      const entries = pairPillTurns(row.turns);
      if (query) {
        const anyMatch =
          row.mix.some((m) => matchesSearch(m.tool)) ||
          entries.some((e) => matchesSearch(e.call.tool) || matchesSearch(e.call.text) || matchesSearch(e.result?.text));
        if (!anyMatch) return null;
      }

      const open = openIds.has(item.id);
      const isPillReplayActive = replayActiveId === item.id;
      const mixSummary = row.mix
        .slice(0, 3)
        .map((m) => `${toolLabel(m.tool)}${m.count > 1 ? ` ×${m.count}` : ""}`)
        .join(", ");

      return (
        <div key={item.id} className="relative flex shrink-0 flex-col" data-testid="trace-tool-group">
          <div
            data-span-id={item.id}
            data-replay-active={isPillReplayActive ? "true" : undefined}
            className={cn(
              "relative flex min-h-7 items-center gap-1.5 rounded-md border border-transparent px-1.5 py-0.5 transition-colors",
              isPillReplayActive && "border-amber-500/60 bg-amber-500/10 ring-1 ring-amber-500/40",
            )}
          >
            <SpineMarker kind={hasErr ? "error" : "tool"} tone={tone} />
            <span className="w-10 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-muted-foreground">
              {formatOffset(row.at, effectiveOrigin)}
            </span>
            <button
              type="button"
              onClick={(e) => toggleOpen(item.id, e)}
              aria-expanded={open}
              data-testid="trace-tool-group-toggle"
              className={cn(
                "inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition-colors",
                hasErr
                  ? "border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15"
                  : "border-border bg-background text-muted-foreground hover:border-foreground/30 hover:text-foreground",
              )}
            >
              <ChevronRight className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
              <span className="shrink-0 font-semibold text-foreground">
                {row.calls} {row.calls === 1 ? "tool call" : "tool calls"}
              </span>
              {mixSummary && <span className="truncate opacity-80">· {mixSummary}</span>}
              {hasErr && (
                <span className="shrink-0 rounded-full bg-destructive/15 px-1.5 text-[10px] font-semibold text-destructive">
                  {row.errors} {row.errors === 1 ? "err" : "errs"}
                </span>
              )}
            </button>
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              <TimingBar durationMs={row.durationMs} maxMs={effectiveMaxMs} tone={tone} error={hasErr} />
              {row.durationMs !== null && (
                <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                  {fmtDuration(row.durationMs)}
                </span>
              )}
            </div>
          </div>

          {open && (
            <div className="my-1 ml-6 flex flex-col gap-0.5 border-l border-dashed border-border pl-2.5" data-testid="trace-tool-group-list">
              {entries.map((entry) => {
                const call = entry.call;
                const res = entry.result;
                const isErr = Boolean(call.error || res?.error);
                if (filter === "errors" && !isErr) return null;
                const name = toolLabel(call.tool ?? "tool");
                const fullName = call.via ? `${call.tool} (via ${call.via})` : (call.tool ?? "tool");
                const callHeader = `${fullName} · ${isErr ? "error" : "call"}`;
                const resHeader = `${fullName} · ${res?.error ? "error" : "result"}`;
                const tip = res ? `${turnTooltip(call, callHeader)}\n\n${turnTooltip(res, resHeader)}` : turnTooltip(call, callHeader);
                const preview = turnSummaryLine(call) || (res ? turnSummaryLine(res) : "");
                const spanId = `${runId}:turn:${row.session}:${(res?.error ? res.order : call.order)}`;
                const isTurnReplayActive =
                  replayActiveId === spanId ||
                  (res !== undefined && replayActiveId === `${runId}:turn:${row.session}:${res.order}`) ||
                  replayActiveId === `${runId}:turn:${row.session}:${call.order}`;

                return (
                  <button
                    key={spanId}
                    type="button"
                    data-span-id={spanId}
                    data-replay-active={isTurnReplayActive ? "true" : undefined}
                    data-testid="trace-tool-call-row"
                    title={tip}
                    onClick={() =>
                      onSelect?.({
                        kind: "span",
                        id: spanId,
                        title: fullName,
                        badge: "Tool",
                        status: isErr ? "error" : "success",
                        startedAt: call.at,
                        durationMs: call.at !== null && res?.at !== null && res?.at !== undefined ? Math.max(0, res.at - call.at) : null,
                        input: call.text,
                        output: res?.text,
                        ...(isErr ? { error: res?.text ?? call.text } : {}),
                        turn: call,
                        session: parentSession,
                        runId,
                        workflow,
                      })
                    }
                    className={cn(
                      "flex min-h-6 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-0.5 text-left text-xs transition-colors hover:border-border/80 hover:bg-background",
                      isErr && "border-destructive/30 bg-destructive/5",
                      selectedKey === spanId && "border-sky-500/40 bg-sky-500/10",
                      isTurnReplayActive && "border-amber-500/60 bg-amber-500/10 ring-1 ring-amber-500/40",
                    )}
                  >
                    <span className="w-10 shrink-0 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
                      {formatOffset(call.at, effectiveOrigin)}
                    </span>
                    <span className={cn("shrink-0 font-mono text-[11px] font-semibold", isErr ? "text-destructive" : "text-foreground")}>
                      {name}
                    </span>
                    <span className={cn("min-w-0 flex-1 truncate text-[11.5px]", isErr ? "text-destructive" : "text-muted-foreground")}>
                      {preview}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      );
    }

    if (item.kind === "subagent") {
      const subSession = sessionByPath.get(item.row.session);
      const isErr = item.row.status === "error" || (subSession?.errors ?? 0) > 0;
      if (filter === "errors" && !isErr) return null;
      const open = openIds.has(item.id);
      const subDur = subSession?.startedAt !== null && subSession?.endedAt !== null && subSession?.startedAt !== undefined && subSession?.endedAt !== undefined
        ? Math.max(0, subSession.endedAt - subSession.startedAt)
        : null;

      return (
        <div
          key={item.id}
          className="my-1.5 shrink-0 rounded-lg border border-border/80 border-l-[3px] border-l-teal-500 bg-background"
          data-testid="trace-subagent"
        >
          <button
            type="button"
            onClick={(e) => toggleOpen(item.id, e)}
            aria-expanded={open}
            className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left transition-colors hover:bg-muted/50"
          >
            <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
            <span className="shrink-0 rounded-full bg-teal-500/12 px-2 py-0.5 text-[10.5px] font-semibold text-teal-700 dark:text-teal-300">
              Sub-agent
            </span>
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              {cut(oneLine(item.row.prompt || item.row.label), 90)}
            </span>
            {subSession?.model && (
              <span className="hidden shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline">
                {subSession.model}
              </span>
            )}
            {subDur !== null && (
              <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground">
                {fmtDuration(subDur)}
              </span>
            )}
          </button>

          {open && (
            <div className="border-t border-border/70 bg-muted/15 px-2.5 py-2">
              <div className="relative flex flex-col gap-0.5 pl-5 before:absolute before:bottom-2.5 before:left-[7px] before:top-2.5 before:w-[2px] before:rounded-full before:bg-teal-500/35">
                {item.children.map((ch) => renderDisplayItem(ch, subSession ?? parentSession))}
              </div>
            </div>
          )}
        </div>
      );
    }

    return null;
  };

  return (
    <div ref={rootRef} className={cn("flex flex-col gap-1", className)} data-testid="trace-timeline" data-run-id={runId}>
      {renderSetup()}

      <div
        className={cn(
          "relative flex flex-col gap-0.5 pl-5 before:absolute before:bottom-3 before:left-[7px] before:top-3 before:w-[2px] before:rounded-full",
          tone === "job" ? "before:bg-indigo-500/35" : "before:bg-sky-500/35",
        )}
      >
        {preEntries.map(renderHarnessEntry)}

        {model.agents.map((agent) => {
          const items = groupAgentRows(agent.rows, runId, 0, agent.session.compactions, agent.session.path);
          // Separate final response so nested Jobs (children) appear causally before the turn's Reply.
          const last = items[items.length - 1];
          const hasTrailingReply = last?.kind === "response" && !last.row.merge;
          const bodyItems = hasTrailingReply ? items.slice(0, -1) : items;
          const replyItem = hasTrailingReply ? last : null;
          const isLastAgent = agent === model.agents[model.agents.length - 1];

          return (
            <div key={agent.session.path} className="flex flex-col gap-0.5">
              {bodyItems.map((it) => renderDisplayItem(it, agent.session))}
              {isLastAgent && children}
              {replyItem && renderDisplayItem(replyItem, agent.session)}
            </div>
          );
        })}

        {model.agents.length === 0 && children}

        {postEntries.map(renderHarnessEntry)}

        {/* Human stop / approval card markers */}
        {filter !== "concepts" &&
          (proposals ?? []).map((p) => {
            const isErr = p.status === "rejected" || p.status === "failed";
            if (filter === "errors" && !isErr) return null;
            if (query && !matchesSearch(p.title) && !matchesSearch(p.step)) return null;
            const id = `${runId}:proposal:${p.id}`;
            return (
              <div key={id} className="relative flex shrink-0 flex-col">
                <button
                  type="button"
                  data-span-id={id}
                  onClick={() =>
                    onSelect?.({
                      kind: "span",
                      id,
                      title: p.title,
                      badge: "Approval",
                      status: isErr ? "error" : "success",
                      output: { step: p.step, status: p.status, summary: p.summary, approver: p.approver },
                      runId,
                      workflow,
                    })
                  }
                  className={cn(
                    "relative flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-left transition-colors hover:border-border/80 hover:bg-background",
                    selectedKey === id && "border-sky-500/40 bg-sky-500/10",
                  )}
                >
                  <SpineMarker kind={isErr ? "error" : "harness"} tone={tone} />
                  <span className="w-10 shrink-0" />
                  <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-200">
                    Approval · {p.status}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-foreground">{p.title}</span>
                </button>
              </div>
            );
          })}

        {ask && filter !== "errors" && filter !== "concepts" && matchesSearch(ask) && (
          <div className="relative flex shrink-0 flex-col">
            <button
              type="button"
              data-span-id={`${runId}:ask`}
              onClick={() =>
                onSelect?.({
                  kind: "span",
                  id: `${runId}:ask`,
                  title: "Asked user",
                  badge: "Human stop",
                  status: "success",
                  output: { question: ask },
                  runId,
                  workflow,
                })
              }
              className={cn(
                "relative flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-left transition-colors hover:border-border/80 hover:bg-background",
                selectedKey === `${runId}:ask` && "border-sky-500/40 bg-sky-500/10",
              )}
            >
              <SpineMarker kind="prompt" tone={tone} />
              <span className="w-10 shrink-0" />
              <span className="shrink-0 rounded-full bg-sky-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-sky-700 dark:text-sky-300">
                Asked user
              </span>
              <span className="min-w-0 flex-1 truncate text-xs text-foreground">{cut(oneLine(ask), 110)}</span>
            </button>
          </div>
        )}

        {/* Claims status rows */}
        {filter !== "concepts" &&
          (claims ?? []).map((claim) => {
            const isErr = claim.status === "refuted";
            if (filter === "errors" && !isErr) return null;
            if (query && !matchesSearch(claim.text) && !matchesSearch(claim.status)) return null;
            const claimKey = `claim:${claim.id}`;
            const statusClass =
              claim.status === "supported"
                ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                : claim.status === "refuted"
                  ? "bg-destructive/12 text-destructive"
                  : "bg-muted text-muted-foreground";
            return (
              <div key={claim.id} className="relative flex shrink-0 flex-col">
                <button
                  type="button"
                  data-span-id={claimKey}
                  data-testid="trace-claim-row"
                  onClick={() => onSelect?.({ kind: "claim", claim, ...(jobTitle ? { jobTitle } : {}) })}
                  className={cn(
                    "relative flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-left transition-colors hover:border-border/80 hover:bg-background",
                    isErr && "border-destructive/30 bg-destructive/5",
                    selectedKey === claimKey && "border-sky-500/40 bg-sky-500/10",
                  )}
                >
                  <SpineMarker kind={isErr ? "error" : "harness"} tone={tone} />
                  <span className="w-10 shrink-0" />
                  <span className={cn("shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold capitalize", statusClass)}>
                    {claim.status}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-foreground">{claim.text}</span>
                </button>
              </div>
            );
          })}

        {/* Delivered artifacts row */}
        {filter !== "errors" && filter !== "concepts" && (deliverables ?? []).length > 0 && (
          <div className="relative flex min-h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 py-1" data-testid="trace-delivered-row">
            <SpineMarker kind="reply" tone={tone} />
            <span className="w-10 shrink-0" />
            <span className="shrink-0 rounded-full bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
              Delivered
            </span>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              {(deliverables ?? []).map((art) => {
                const key = `deliverable:${art.id}`;
                return (
                  <button
                    key={art.id}
                    type="button"
                    data-testid="trace-deliverable-pill"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect?.({ kind: "deliverable", artifact: art, ...(jobTitle ? { jobTitle } : {}) });
                    }}
                    title={`${art.title}${art.summary ? `\n${art.summary}` : ""}`}
                    className={cn(
                      "inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[11.5px] font-medium text-emerald-800 transition-colors hover:border-emerald-600/60 hover:bg-emerald-500/15 dark:text-emerald-200",
                      selectedKey === key && "ring-1 ring-sky-500",
                    )}
                  >
                    <span className="truncate">{clipName(art.title, 40)}</span>
                    {art.peer && (
                      <span className="shrink-0 rounded bg-background/60 px-1 text-[10px] font-normal text-muted-foreground">
                        @{art.peer}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
