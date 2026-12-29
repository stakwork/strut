// The conversation's redesigned TRACE panel: a vertical chronological timeline
// built from the causal conversation tree (`conversationTraceTree`), with
// collapsed-by-default turns, nested Job/child containers, summary strip,
// filter pills + search, Expand/Collapse all, and one global Export (HTML/JSON).
// Zero Feedback UI; emits `InspectorTarget` selection for the Span Inspector.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { ChevronRight, Download, Loader2, Search } from "lucide-react";
import {
  createReplayClock, downloadHtml, fileName, inspectorTargetKey, RunGraph, snapshotHtml, TraceInspector, TraceTimeline,
  type InspectorTarget, type RunGraphSelection, type TimelineFilter,
} from "strut/views";
import { parseQualifiedRef, type AgentTraceModel } from "@strut/kit";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { cn } from "@/lib/utils";
import { inFlight } from "../lib/chat";
import {
  ancestorsOfRun, collectReplayRuns, conceptsReadBy, conversationTraceSummary, matchesTraceNode, pickDefaultReplayRun, runErrors,
  type ConversationTraceNode, type LoadedRunMeta,
} from "../lib/trace";

export interface ConversationTraceProps {
  tree: readonly ConversationTraceNode[];
  live: boolean;
  conversation?: string;
  /** Whether older turns exist before the currently loaded conversation window. */
  hasOlder?: boolean;
  /** True while an older page of conversation turns is loading. */
  loadingOlder?: boolean;
  /** Load the next older page of conversation turns. */
  loadOlder?: () => void | Promise<void>;
  /** Expanded View (wide split layout with docked Inspector / Graph Replay on the right). */
  expanded?: boolean;
  selectedTarget?: InspectorTarget | null;
  onSelectTarget?: (target: InspectorTarget | null) => void;
}

type SideMode = "inspector" | "replay";

interface NavEntry {
  target: InspectorTarget | null;
  sideMode: SideMode;
}

function fmtCost(usd: number): string {
  if (usd <= 0) return "$0";
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

function fmtTokens(n: number): string {
  const k = Math.round(n / 1000);
  if (k >= 1000) return `${Number((n / 1_000_000).toFixed(2))}M`;
  if (n >= 1000) return `${k}k`;
  return String(Math.round(n));
}

function downloadJson(data: unknown, filename: string): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function nodeDetails(node: ConversationTraceNode) {
  return (
    node.turnData?.details ??
    node.jobView?.runs.find((r) => r.runId === node.run.runId)?.details
  );
}

function nodeDurationMs(node: ConversationTraceNode): number {
  const d = nodeDetails(node);
  if (d) return d.durationMs;
  const r = node.jobView?.runs.find((x) => x.runId === node.run.runId);
  return typeof r?.durationMs === "number" ? r.durationMs : 0;
}

function nodePeer(node: ConversationTraceNode): string | undefined {
  const wake = node.turnData?.wake;
  if (wake && wake !== true && wake.peer) return wake.peer;
  for (const d of node.deliverables) if (d.peer) return d.peer;
  const concepts = node.turnData?.concepts ?? node.jobView?.runs.find((r) => r.runId === node.run.runId)?.concepts;
  for (const c of concepts ?? []) if (c.peer) return c.peer;
  return undefined;
}

function nodeConcepts(node: ConversationTraceNode) {
  const raw = node.turnData?.concepts ?? node.jobView?.runs.find((r) => r.runId === node.run.runId)?.concepts;
  return conceptsReadBy(raw);
}

function collectRunIds(nodes: readonly ConversationTraceNode[]): string[] {
  const out: string[] = [];
  const visit = (list: readonly ConversationTraceNode[]) => {
    for (const n of list) {
      out.push(n.run.runId);
      if (n.children.length) visit(n.children);
    }
  };
  visit(nodes);
  return out;
}

export function ConversationTrace({
  tree,
  live,
  conversation,
  hasOlder = false,
  loadingOlder = false,
  loadOlder,
  expanded = false,
  selectedTarget: controlledTarget,
  onSelectTarget,
}: ConversationTraceProps) {
  const [internalTarget, setInternalTarget] = useState<InspectorTarget | null>(null);
  const [sideMode, setSideMode] = useState<SideMode>("inspector");
  const [navHistory, setNavHistory] = useState<NavEntry[]>([]);
  const [manualReplayRunId, setManualReplayRunId] = useState<string | null>(null);
  const [replayCursor, setReplayCursor] = useState<number | null>(null);
  const replayClock = useMemo(createReplayClock, []);
  const selectedTarget = controlledTarget !== undefined ? controlledTarget : internalTarget;

  // Graph Replay is Expanded View ONLY — collapse back to Inspector when leaving Expanded View.
  useEffect(() => {
    if (!expanded) {
      setSideMode("inspector");
      setReplayCursor(null);
      replayClock.set(null);
    }
  }, [expanded, replayClock]);

  const setTarget = useCallback(
    (next: InspectorTarget | null) => {
      if (onSelectTarget) onSelectTarget(next);
      else setInternalTarget(next);
    },
    [onSelectTarget],
  );

  const handleSelect = useCallback(
    (next: InspectorTarget) => {
      const sameTarget = sideMode === "inspector" && inspectorTargetKey(selectedTarget) === inspectorTargetKey(next);
      if (!sameTarget && (selectedTarget || sideMode === "replay")) {
        setNavHistory((prev) => [...prev, { target: selectedTarget, sideMode }]);
      }
      setSideMode("inspector");
      setTarget(next);
    },
    [selectedTarget, sideMode, setTarget],
  );

  const handleReplaySelectNode = useCallback(
    (node: RunGraphSelection) => {
      const { peer, refId } = parseQualifiedRef(node.ref_id);
      const next: InspectorTarget = {
        kind: "concept",
        refId,
        name: node.name || refId,
        ...(node.node_type ? { nodeType: node.node_type } : {}),
        ...(peer ? { peer } : {}),
      };
      setNavHistory((prev) => [...prev, { target: selectedTarget, sideMode: "replay" }]);
      setSideMode("inspector");
      setTarget(next);
    },
    [selectedTarget, setTarget],
  );

  const handleBack = useCallback(() => {
    if (navHistory.length === 0) return;
    const prev = navHistory[navHistory.length - 1]!;
    setNavHistory((h) => h.slice(0, -1));
    setSideMode(expanded ? prev.sideMode : "inspector");
    setTarget(prev.target);
  }, [navHistory, expanded, setTarget]);

  const handleCloseInspector = useCallback(() => {
    setNavHistory([]);
    setTarget(null);
  }, [setTarget]);

  const replayRuns = useMemo(() => collectReplayRuns(tree), [tree]);
  const selectedSpanRunId = selectedTarget?.kind === "span" ? selectedTarget.runId : undefined;
  const activeReplayRun = useMemo(
    () => pickDefaultReplayRun(replayRuns, selectedSpanRunId, manualReplayRunId),
    [replayRuns, selectedSpanRunId, manualReplayRunId],
  );

  const handleReplayCursor = useCallback(
    (at: number | null) => {
      setReplayCursor(at);
      if (at !== null && activeReplayRun) {
        const ancestors = ancestorsOfRun(tree, activeReplayRun.runId);
        setOpenRuns((prev) => {
          if (prev.has(activeReplayRun.runId) && ancestors.every((id) => prev.has(id))) return prev;
          const next = new Set(prev);
          for (const id of ancestors) next.add(id);
          next.add(activeReplayRun.runId);
          return next;
        });
      }
    },
    [activeReplayRun, tree],
  );

  const switchSideMode = useCallback(
    (next: SideMode) => {
      setSideMode(next);
      if (next === "inspector") {
        setReplayCursor(null);
        replayClock.set(null);
      } else if (activeReplayRun) {
        const ancestors = ancestorsOfRun(tree, activeReplayRun.runId);
        setOpenRuns((prev) => {
          if (prev.has(activeReplayRun.runId) && ancestors.every((id) => prev.has(id))) return prev;
          const nextOpen = new Set(prev);
          for (const id of ancestors) nextOpen.add(id);
          nextOpen.add(activeReplayRun.runId);
          return nextOpen;
        });
      }
    },
    [activeReplayRun, replayClock, tree],
  );

  const [filter, setFilter] = useState<TimelineFilter>("all");
  const [search, setSearch] = useState("");
  // Collapsed by default: nothing in openRuns initially.
  const [openRuns, setOpenRuns] = useState<ReadonlySet<string>>(() => new Set());
  const [expandAllState, setExpandAllState] = useState<{ version: number; open: boolean }>({ version: 0, open: false });
  const [jumpSignals, setJumpSignals] = useState<Record<string, number>>({});
  const [jumpCompactionSignals, setJumpCompactionSignals] = useState<Record<string, number>>({});
  const [metaByRun, setMetaByRun] = useState<Record<string, LoadedRunMeta>>({});
  const scrollRef = useRef<HTMLDivElement>(null);

  const allRunIds = useMemo(() => collectRunIds(tree), [tree]);
  const allOpen = allRunIds.length > 0 && allRunIds.every((id) => openRuns.has(id));

  const toggleRun = useCallback((runId: string, e?: MouseEvent) => {
    e?.stopPropagation();
    setOpenRuns((prev) => {
      const next = new Set(prev);
      if (!next.delete(runId)) next.add(runId);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    const nextOpen = !allOpen;
    setOpenRuns(nextOpen ? new Set(allRunIds) : new Set());
    setExpandAllState((s) => ({ version: s.version + 1, open: nextOpen }));
  }, [allOpen, allRunIds]);

  const onModelLoaded = useCallback((runId: string, model: AgentTraceModel) => {
    const first = model.agents[0]?.session;
    const next: LoadedRunMeta = {
      errors: model.summary.errors,
      retries: model.summary.retries,
      compactions: model.summary.compactions,
      ...(first?.model ? { model: first.model } : {}),
      ...(first?.reasoning ? { reasoning: first.reasoning } : {}),
    };
    setMetaByRun((prev) => {
      const cur = prev[runId];
      if (
        cur &&
        cur.errors === next.errors &&
        cur.retries === next.retries &&
        cur.compactions === next.compactions &&
        cur.model === next.model &&
        cur.reasoning === next.reasoning
      ) {
        return prev;
      }
      return { ...prev, [runId]: next };
    });
  }, []);

  const summary = useMemo(() => conversationTraceSummary(tree, metaByRun), [tree, metaByRun]);

  const originMs = useMemo(() => {
    const first = tree[0]?.run;
    if (!first) return null;
    const parsed = first.at ? Date.parse(first.at) : Number(first.runId);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }, [tree]);

  const maxTurnMs = useMemo(() => {
    let max = 1;
    const visit = (nodes: readonly ConversationTraceNode[]) => {
      for (const n of nodes) {
        const d = nodeDurationMs(n);
        if (d > max) max = d;
        if (n.children.length) visit(n.children);
      }
    };
    visit(tree);
    return max;
  }, [tree]);

  const visibleTree = useMemo(
    () => tree.filter((n) => matchesTraceNode(n, filter, search, metaByRun)),
    [tree, filter, search, metaByRun],
  );

  const exportHtml = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const html = snapshotHtml(el, `Jamie Trace · ${conversation ?? "conversation"}`);
    downloadHtml(html, `${fileName("jamie-trace", conversation)}.html`);
  }, [conversation]);

  const exportJson = useCallback(() => {
    downloadJson({ conversation, summary, tree }, `${fileName("jamie-trace", conversation)}.json`);
  }, [conversation, summary, tree]);

  const jumpToError = useCallback((runId: string, ancestorIds: readonly string[], e: MouseEvent) => {
    e.stopPropagation();
    setOpenRuns((prev) => {
      const next = new Set(prev);
      for (const id of ancestorIds) next.add(id);
      next.add(runId);
      return next;
    });
    setJumpSignals((prev) => ({ ...prev, [runId]: (prev[runId] ?? 0) + 1 }));
  }, []);

  const jumpToCompaction = useCallback((runId: string, ancestorIds: readonly string[], e: MouseEvent) => {
    e.stopPropagation();
    setOpenRuns((prev) => {
      const next = new Set(prev);
      for (const id of ancestorIds) next.add(id);
      next.add(runId);
      return next;
    });
    setJumpCompactionSignals((prev) => ({ ...prev, [runId]: (prev[runId] ?? 0) + 1 }));
  }, []);

  if (tree.length === 0) {
    return (
      <div className="h-full overflow-y-auto overscroll-contain px-3 pb-6" data-testid="panel-trace">
        <p className="py-12 text-center text-xs text-muted-foreground">
          {live ? "Nothing ran yet: it shows here once it does." : "This conversation hasn't run anything yet."}
        </p>
      </div>
    );
  }

  const renderNode = (node: ConversationTraceNode, depth: number, ancestors: readonly string[]) => {
    const isJob = Boolean(node.run.job);
    const isOpen = openRuns.has(node.run.runId);
    const status = node.run.status ?? "running";
    const running = inFlight(status);
    const details = nodeDetails(node);
    const meta = metaByRun[node.run.runId];
    const durMs = nodeDurationMs(node);
    const modelName = details?.model ?? meta?.model;
    const effort = details?.reasoning ?? meta?.reasoning;
    const peer = nodePeer(node);
    const concepts = nodeConcepts(node);
    const { errors: errCount, retries: retryCount } = runErrors(node, meta);
    const compactionCount = Math.max(details?.compactions ?? 0, meta?.compactions ?? 0);
    const showErrChip = errCount > 0 || retryCount > 0;
    const barPct = maxTurnMs > 0 && durMs > 0 ? Math.max(4, Math.min(100, Math.round((durMs / maxTurnMs) * 100))) : 0;

    const badgeLabel = isJob ? (node.run.child ? "Workflow" : "Job") : "Jamie";
    const badgeClass = isJob
      ? "bg-indigo-500/12 text-indigo-700 dark:text-indigo-300"
      : "bg-sky-500/12 text-sky-700 dark:text-sky-300";
    const title = isJob
      ? (node.run.child ? `${node.run.workflow} · turn ${node.run.turn}` : (node.run.jobTitle || `Job ${node.run.job!.slice(0, 8)}`))
      : `Turn ${node.run.turn}`;
    const preview = !isJob
      ? (node.run.wake ? "Wake — a job finished" : node.run.prompt)
      : (node.run.turn > 1 ? `Turn ${node.run.turn}` : undefined);

    const visibleChildren = node.children.filter((ch) => matchesTraceNode(ch, filter, search, metaByRun));
    const nextAncestors = [...ancestors, node.run.runId];

    return (
      <section
        key={node.run.runId}
        data-testid={isJob ? "trace-job-card" : "trace-turn-card"}
        data-run-id={node.run.runId}
        data-workflow={node.run.workflow}
        className={cn(
          "shrink-0 rounded-xl border border-border/60 bg-background transition-colors",
          depth > 0 && "my-1.5 border-l-[3px] border-l-indigo-500/80",
        )}
      >
        <div
          role="button"
          tabIndex={0}
          aria-expanded={isOpen}
          onClick={(e) => toggleRun(node.run.runId, e)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggleRun(node.run.runId);
            }
          }}
          className="flex w-full min-w-0 cursor-pointer flex-col gap-1.5 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-muted/35"
        >
          <div className="flex w-full min-w-0 items-center gap-2">
            <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground/75 transition-transform", isOpen && "rotate-90")} />
            <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-semibold tracking-[-0.01em]", badgeClass)}>
              {badgeLabel}
            </span>
            <span
              aria-label={status}
              className={cn(
                "size-[7px] shrink-0 rounded-full",
                status === "error"
                  ? "bg-destructive"
                  : running
                    ? "bg-sky-500 motion-safe:animate-pulse"
                    : "bg-emerald-500",
              )}
            />
            <span className="min-w-0 flex-1 truncate text-[13px] font-semibold tracking-[-0.01em] text-foreground">{title}</span>
            <div className="flex shrink-0 items-center gap-2 text-[11px] tabular-nums text-muted-foreground/80">
              {barPct > 0 && (
                <span className="hidden h-[5px] w-14 overflow-hidden rounded-full bg-muted/80 sm:inline-block" aria-hidden>
                  <span
                    className={cn(
                      "block h-full rounded-full",
                      status === "error" ? "bg-destructive/80" : isJob ? "bg-indigo-500/70" : "bg-sky-500/70",
                    )}
                    style={{ width: `${barPct}%` }}
                  />
                </span>
              )}
              {durMs > 0 && <span className="font-mono">{fmtDuration(durMs)}</span>}
              {details?.tokens ? <span>{fmtTokens(details.tokens)}</span> : null}
              {details?.cost ? <span>{fmtCost(details.cost)}</span> : null}
            </div>
          </div>

          {preview && (
            <p className="truncate pl-[22px] text-[12.5px] text-muted-foreground/90">{preview}</p>
          )}

          {(modelName || node.children.length > 0 || concepts.length > 0 || peer || compactionCount > 0 || showErrChip || node.deliverables.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5 pl-[22px] pt-0.5">
              {modelName && (
                <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[10.5px] text-muted-foreground">
                  {modelName}{effort ? ` · ${effort}` : ""}
                </span>
              )}
              {node.children.length > 0 && (
                <span className="inline-flex items-center rounded-full bg-indigo-500/10 px-2 py-0.5 text-[10.5px] font-medium text-indigo-700 dark:text-indigo-300">
                  {node.children.length} {node.children.length === 1 ? "job" : "jobs"}
                </span>
              )}
              {concepts.length > 0 && (
                <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2 py-0.5 text-[10.5px] font-medium text-amber-800 dark:text-amber-200">
                  {concepts.length} {concepts.length === 1 ? "concept" : "concepts"}
                </span>
              )}
              {node.deliverables.length > 0 && (
                <span className="inline-flex items-center rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                  {node.deliverables.length} delivered
                </span>
              )}
              {peer && (
                <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[10.5px] font-medium text-foreground/80">
                  @{peer}
                </span>
              )}
              {compactionCount > 0 && (
                <button
                  type="button"
                  data-testid="trace-compaction-chip"
                  onClick={(e) => jumpToCompaction(node.run.runId, ancestors, e)}
                  className="inline-flex cursor-pointer items-center rounded-full bg-amber-500/12 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
                >
                  {compactionCount === 1 ? "Compacted" : `Compacted ×${compactionCount}`}
                </button>
              )}
              {showErrChip && (
                <button
                  type="button"
                  data-testid="trace-error-chip"
                  onClick={(e) => jumpToError(node.run.runId, ancestors, e)}
                  className="inline-flex cursor-pointer items-center rounded-full bg-destructive/12 px-2 py-0.5 text-[10.5px] font-semibold text-destructive transition-colors hover:bg-destructive/20"
                >
                  {retryCount > 0 ? `${retryCount} ${retryCount === 1 ? "retry" : "retries"}` : `${errCount} ${errCount === 1 ? "error" : "errors"}`}
                </button>
              )}
            </div>
          )}
        </div>

        {isOpen && (
          <div className="border-t border-border/70 bg-muted/15 px-2.5 py-2">
            <TraceTimeline
              workflow={node.run.workflow}
              runId={node.run.runId}
              live={running}
              tone={isJob ? "job" : "jamie"}
              setupLabel={isJob ? "Job Setup" : node.run.turn === 1 ? "Session Setup" : "Turn Setup"}
              originMs={originMs}
              maxDurationMs={maxTurnMs}
              filter={filter}
              search={search}
              expandAllVersion={expandAllState.version}
              expandAllOpen={expandAllState.open}
              selectedTarget={selectedTarget}
              onSelect={handleSelect}
              jumpToErrorSignal={jumpSignals[node.run.runId] ?? 0}
              jumpToCompactionSignal={jumpCompactionSignals[node.run.runId] ?? 0}
              onModelLoaded={(m) => onModelLoaded(node.run.runId, m)}
              cursor={expanded && sideMode === "replay" && activeReplayRun?.runId === node.run.runId ? replayCursor : null}
              {...(expanded && sideMode === "replay" && activeReplayRun?.runId === node.run.runId ? { clock: replayClock } : {})}
              proposals={node.proposals}
              {...(node.turnData?.ask ? { ask: node.turnData.ask } : {})}
              claims={node.claims}
              deliverables={node.deliverables}
              {...(node.run.jobTitle ? { jobTitle: node.run.jobTitle } : {})}
            >
              {visibleChildren.map((child) => renderNode(child, depth + 1, nextAncestors))}
            </TraceTimeline>
          </div>
        )}
      </section>
    );
  };

  const timelinePane = (
    <div
      ref={scrollRef}
      className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain px-3.5 py-3 pb-10"
      data-testid="trace-scroll"
    >
      {hasOlder && loadOlder && (
        <button
          type="button"
          data-snapshot="omit"
          data-testid="trace-load-older"
          disabled={loadingOlder}
          onClick={() => void loadOlder()}
          className="inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 self-center rounded-full border border-border/70 bg-background/80 px-3 py-1 text-[11.5px] font-medium text-muted-foreground transition-colors hover:border-border hover:bg-muted/70 hover:text-foreground disabled:cursor-default disabled:opacity-60"
        >
          {loadingOlder && <Loader2 className="size-3 animate-spin" />}
          <span>{loadingOlder ? "Loading earlier turns…" : "Earlier turns"}</span>
        </button>
      )}
      {visibleTree.length === 0 ? (
        <p className="py-10 text-center text-xs text-muted-foreground">No trace items match the current filter.</p>
      ) : (
        visibleTree.map((node) => renderNode(node, 0, []))
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="panel-trace">
      {/* Top summary strip + top-right actions (Expand/Collapse all & global Export) */}
      <div
        className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-muted/30 px-3.5 py-2 text-xs text-muted-foreground"
        data-testid="trace-summary-strip"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="inline-flex items-baseline gap-1" data-testid="trace-summary-turns">
            {hasOlder && <span>Latest</span>}
            <strong className="font-semibold tabular-nums text-foreground">{summary.turns}</strong>
            <span>{summary.turns === 1 ? "turn" : "turns"}</span>
          </span>
          {summary.jobs > 0 && (
            <>
              <span aria-hidden className="h-3 w-px bg-border/80" />
              <span className="inline-flex items-baseline gap-1">
                <strong className="font-semibold tabular-nums text-foreground">{summary.jobs}</strong>
                <span>{summary.jobs === 1 ? "job" : "jobs"}</span>
              </span>
            </>
          )}
          {summary.durationMs > 0 && (
            <>
              <span aria-hidden className="h-3 w-px bg-border/80" />
              <span className="inline-flex items-baseline gap-1 font-mono text-[11.5px]">
                <strong className="font-semibold tabular-nums text-foreground">{fmtDuration(summary.durationMs)}</strong>
              </span>
            </>
          )}
          {summary.tokens > 0 && (
            <>
              <span aria-hidden className="h-3 w-px bg-border/80" />
              <span className="inline-flex items-baseline gap-1">
                <strong className="font-semibold tabular-nums text-foreground">{fmtTokens(summary.tokens)}</strong>
                <span>tokens</span>
              </span>
            </>
          )}
          {summary.cost > 0 && (
            <>
              <span aria-hidden className="h-3 w-px bg-border/80" />
              <span className="inline-flex items-baseline gap-1">
                <strong className="font-semibold tabular-nums text-foreground">{fmtCost(summary.cost)}</strong>
              </span>
            </>
          )}
          {(summary.errors > 0 || summary.retries > 0) && (
            <span className="inline-flex items-center rounded-full bg-destructive/12 px-2 py-0.5 text-[11px] font-semibold text-destructive">
              {summary.errors > 0 ? `${summary.errors} ${summary.errors === 1 ? "error" : "errors"}` : ""}
              {summary.errors > 0 && summary.retries > 0 ? " · " : ""}
              {summary.retries > 0 ? `${summary.retries} ${summary.retries === 1 ? "retry" : "retries"}` : ""}
            </span>
          )}
        </div>

        <div data-snapshot="omit" className="ml-auto flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={toggleAll}
            data-testid="trace-toggle-all"
            className="h-7 shrink-0 cursor-pointer rounded-md border border-border/70 bg-background/80 px-2.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:border-border hover:bg-muted/70 hover:text-foreground"
          >
            {allOpen ? "Collapse all" : "Expand all"}
          </button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="trace-export-menu"
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border/70 bg-background/80 px-2.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:border-border hover:bg-muted/70 hover:text-foreground"
              >
                <Download className="size-3.5" />
                <span>Export</span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={exportHtml} data-testid="trace-export-html">
                Export HTML
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={exportJson} data-testid="trace-export-json">
                Export JSON
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Filter pills + Search cleanly below (single row in expanded modal, stacked in sidebar) */}
      <div
        data-snapshot="omit"
        className={cn(
          "flex shrink-0 border-b border-border/60 bg-background px-3.5 py-2.5",
          expanded ? "flex-row flex-wrap items-center justify-between gap-2.5" : "flex-col gap-2",
        )}
      >
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter trace">
          {(
            [
              ["all", "All"],
              ["errors", summary.errors > 0 ? `Errors (${summary.errors})` : "Errors"],
              ["concepts", "Concepts"],
              ["jobs", "Jobs"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              data-testid={`trace-filter-${id}`}
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
              className={cn(
                "cursor-pointer rounded-full px-2.5 py-1 text-[11.5px] font-medium leading-none transition-colors",
                filter === id
                  ? id === "errors"
                    ? "bg-destructive text-destructive-foreground"
                    : "bg-foreground text-background"
                  : id === "errors" && summary.errors > 0
                    ? "bg-destructive/10 text-destructive hover:bg-destructive/15"
                    : "bg-muted/75 text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <div className={cn("relative", expanded ? "w-64 sm:w-72 shrink-0" : "w-full")}>
          <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/75" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search trace…"
            aria-label="Search trace"
            data-testid="trace-search"
            className="h-8 w-full rounded-lg border border-border/60 bg-muted/25 pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground/75 outline-none transition-colors focus:border-sky-500/70 focus:bg-background"
          />
        </div>
      </div>

      {/* Timeline + Span Inspector / Graph Replay (Expanded View has resizable split with right-pane toggle; narrow sidebar is sheet-only) */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {expanded ? (
          <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1" data-testid="trace-split-group">
            <ResizablePanel id="trace-timeline" defaultSize="58%" minSize="20%" className="flex h-full min-h-0 flex-col">
              {timelinePane}
            </ResizablePanel>

            <ResizableHandle
              withHandle
              data-snapshot="omit"
              data-testid="trace-resize-handle"
              className="cursor-col-resize bg-border/60 transition-colors hover:bg-primary/40 data-[separator=active]:bg-primary/60 after:w-3"
            />

            <ResizablePanel id="trace-right" defaultSize="42%" minSize="20%" className="flex h-full min-h-0 flex-col">
              <div className="flex min-h-0 flex-1 flex-col bg-background" data-testid="trace-right-pane">
                <div
                  data-snapshot="omit"
                  data-testid="trace-side-mode-bar"
                  className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-3 py-1.5"
                >
                  <div
                    className="inline-flex rounded-full bg-muted p-0.5"
                    role="tablist"
                    aria-label="Trace right pane view"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={sideMode === "inspector"}
                      data-testid="trace-mode-inspector"
                      onClick={() => switchSideMode("inspector")}
                      className={cn(
                        "cursor-pointer rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors",
                        sideMode === "inspector"
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Inspector
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={sideMode === "replay"}
                      data-testid="trace-mode-replay"
                      onClick={() => switchSideMode("replay")}
                      className={cn(
                        "cursor-pointer rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors",
                        sideMode === "replay"
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Graph Replay
                    </button>
                  </div>

                  {sideMode === "replay" && replayRuns.length > 1 && activeReplayRun && (
                    <select
                      aria-label="Replay run"
                      data-testid="trace-replay-run-select"
                      value={activeReplayRun.runId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setManualReplayRunId(nextId);
                        setReplayCursor(null);
                        replayClock.set(null);
                        const ancestors = ancestorsOfRun(tree, nextId);
                        setOpenRuns((prev) => {
                          const next = new Set(prev);
                          for (const id of ancestors) next.add(id);
                          next.add(nextId);
                          return next;
                        });
                      }}
                      className="h-7 max-w-[200px] truncate rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-sky-500"
                    >
                      {replayRuns.map((r) => (
                        <option key={r.runId} value={r.runId}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                {sideMode === "replay" ? (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="trace-graph-replay">
                    {activeReplayRun ? (
                      <RunGraph
                        key={`${activeReplayRun.workflow}:${activeReplayRun.runId}`}
                        workflow={activeReplayRun.workflow}
                        runId={activeReplayRun.runId}
                        live={activeReplayRun.live}
                        fill
                        details={false}
                        calls={false}
                        clock={replayClock}
                        onReplay={handleReplayCursor}
                        onSelectNode={handleReplaySelectNode}
                      />
                    ) : (
                      <p className="py-12 text-center text-xs text-muted-foreground">No runs available to replay.</p>
                    )}
                  </div>
                ) : (
                  <TraceInspector
                    target={selectedTarget}
                    mode="docked"
                    className="min-h-0 flex-1 border-l-0"
                    canGoBack={navHistory.length > 0}
                    onBack={handleBack}
                    onClose={handleCloseInspector}
                    onNavigate={handleSelect}
                  />
                )}
              </div>
            </ResizablePanel>
          </ResizablePanelGroup>
        ) : (
          <>
            {timelinePane}
            <TraceInspector
              target={selectedTarget}
              mode="sheet"
              canGoBack={navHistory.length > 0}
              onBack={handleBack}
              onClose={handleCloseInspector}
              onNavigate={handleSelect}
            />
          </>
        )}
      </div>
    </div>
  );
}
