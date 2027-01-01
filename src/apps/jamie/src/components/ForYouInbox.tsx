// The "For you" action inbox on Jamie's New chat screen: capped at 3 items
// with a smooth "Show N more / Show less" toggle. Clicking any row opens the
// split-pane triage panel (ForYouTriagePanel) on the right.
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AppWindow, Check, ChevronDown, ChevronRight, ChevronUp, FileText, Film, GitPullRequest, Globe, HelpCircle, Image as ImageIcon, ShieldCheck, Table2, Video } from "lucide-react";
import { useHost, useStrutClient } from "@strut/kit";
import { cn } from "@/lib/utils";
import { FOR_YOU_INITIAL_CAP, approvalForYouItem, buildForYouItems, candidateInboxPrs, forYouRowTag, nextTriageSelection, proposalBriefFromRecord, pruneSuppressed, type DeliverableVisualKind, type ForYouItem } from "../lib/inbox";
import { prKey } from "../lib/pr";
import type { ConversationListItem, ConversationPr, Proposal } from "../lib/types";
import { useNow, usePendingProposals } from "../hooks";
import { useViewer } from "../viewer";
import { errorText } from "./bits";
import { prQueryKey, usePullRequestStatuses } from "./PullRequestCard";

const DONE_BEAT_MS = 300;
const ROW_EXIT_MS = 300;
const SECTION_EXIT_MS = 400;
const SUPPRESS_MAX_MS = 10_000;
const TOAST_MS = 3200;

interface SettledEntry {
  item: ForYouItem;
  phase: "done" | "exiting";
  orderIndex: number;
}

export interface ForYouRow {
  item: ForYouItem;
  settled?: SettledEntry;
}

export function useForYouState({
  conversations,
  enabled,
  focusProposal,
  onFocusProposalClear,
}: {
  conversations: readonly ConversationListItem[];
  enabled: boolean;
  focusProposal?: string | null;
  onFocusProposalClear?: () => void;
}) {
  const host = useHost();
  const client = useStrutClient();
  const qc = useQueryClient();
  const viewer = useViewer();
  const now = useNow();
  const proposals = usePendingProposals(enabled);
  const candidatePrs = useMemo(() => (enabled ? candidateInboxPrs(conversations, viewer) : []), [conversations, viewer, enabled]);
  const prStatuses = usePullRequestStatuses(candidatePrs);

  const liveItems = useMemo(
    () => (enabled ? buildForYouItems({ proposals: proposals.data?.proposals, conversations, prStatuses, viewer, now, timeZone: host.timeZone }) : []),
    [enabled, proposals.data?.proposals, conversations, prStatuses, viewer, now, host.timeZone],
  );

  const focusApprovalId = focusProposal ? `approval:${focusProposal}` : null;
  const focusInLive = !!focusApprovalId && liveItems.some((it) => it.id === focusApprovalId);
  const focusedProposalQuery = useQuery({
    queryKey: ["assistant", "proposal", focusProposal ?? ""] as const,
    queryFn: () => client.run<Proposal>("proposal/get", { id: focusProposal! }),
    enabled: enabled && !!focusProposal && !focusInLive,
    staleTime: 10_000,
    retry: false,
  });
  const focusedItem = useMemo(
    () => (focusProposal && !focusInLive && focusedProposalQuery.data ? approvalForYouItem(proposalBriefFromRecord(focusedProposalQuery.data), now, host.timeZone) : null),
    [focusProposal, focusInLive, focusedProposalQuery.data, now, host.timeZone],
  );

  const [settled, setSettled] = useState<Record<string, SettledEntry>>({});
  const [suppressed, setSuppressed] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedAll, setExpandedAll] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const lastSelectedRef = useRef<ForYouItem | null>(null);
  const timers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  // Server-backed IDs currently still present. While `enabled`, this is
  // `liveItems`; while viewing a chat (`!enabled`), `conversations` still polls
  // so we still clear temporary suppression once a PR's job starts running or a
  // chat resolves, letting it reappear cleanly when the user returns to New chat.
  const presentIds = useMemo<ReadonlySet<string>>(() => {
    if (enabled) return new Set(liveItems.map((it) => it.id));
    const ids = new Set(buildForYouItems({ conversations, viewer, now, timeZone: host.timeZone }).map((it) => it.id));
    for (const p of candidateInboxPrs(conversations, viewer)) ids.add(`pr:${prKey(p)}`);
    return ids;
  }, [enabled, liveItems, conversations, viewer, now, host.timeZone]);
  const presentIdsRef = useRef(presentIds);
  presentIdsRef.current = presentIds;

  useEffect(() => {
    if (suppressed.size === 0) return;
    setSuppressed((prev) => {
      if (enabled) return pruneSuppressed(prev, presentIds);
      const keep = new Set(presentIds);
      for (const id of prev) if (id.startsWith("approval:")) keep.add(id);
      return pruneSuppressed(prev, keep);
    });
  }, [enabled, presentIds, suppressed.size]);

  // Refresh a job's PR statuses as soon as it stops running so a reappearing PR
  // picks up its new commit/checks without waiting for React Query's staleTime.
  const runningJobsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const nowRunning = new Set<string>();
    const finishedPrs: ConversationPr[] = [];
    for (const c of conversations) {
      for (const j of c.jobs ?? []) {
        if (j.running) nowRunning.add(j.job);
        else if (runningJobsRef.current.has(j.job) && j.prs?.length) finishedPrs.push(...j.prs);
      }
    }
    runningJobsRef.current = nowRunning;
    for (const p of finishedPrs) void qc.invalidateQueries({ queryKey: prQueryKey(p) });
  }, [conversations, qc]);

  const schedule = useCallback((fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.current.delete(t);
      fn();
    }, ms);
    timers.current.add(t);
  }, []);

  useEffect(
    () => () => {
      for (const t of timers.current) clearTimeout(t);
      timers.current.clear();
      if (toastTimer.current) clearTimeout(toastTimer.current);
    },
    [],
  );

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => {
      setToast(null);
      toastTimer.current = null;
    }, TOAST_MS);
  }, []);

  const allRows = useMemo<ForYouRow[]>(() => {
    const merged: ForYouRow[] = liveItems.filter((it) => !suppressed.has(it.id) && !settled[it.id]).map((item) => ({ item }));
    for (const s of Object.values(settled).sort((a, b) => a.orderIndex - b.orderIndex)) {
      merged.splice(Math.max(0, Math.min(s.orderIndex, merged.length)), 0, { item: s.item, settled: s });
    }
    return merged;
  }, [liveItems, suppressed, settled]);

  const pendingRows = useMemo(() => allRows.filter((r) => !r.settled), [allRows]);
  const sectionCollapsing = allRows.length > 0 && allRows.every((r) => r.settled?.phase === "exiting");
  const rowsRef = useRef(allRows);
  rowsRef.current = allRows;

  const selectedItem = selectedId
    ? (allRows.find((r) => r.item.id === selectedId)?.item ?? (selectedId === focusApprovalId ? focusedItem : null))
    : null;
  if (selectedItem) lastSelectedRef.current = selectedItem;

  const appliedFocusRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || !focusProposal || !focusApprovalId) {
      if (!focusProposal) appliedFocusRef.current = null;
      return;
    }
    const rowIdx = allRows.findIndex((r) => r.item.id === focusApprovalId);
    if (rowIdx >= 0) {
      if (appliedFocusRef.current !== focusProposal) {
        appliedFocusRef.current = focusProposal;
        if (rowIdx >= FOR_YOU_INITIAL_CAP) setExpandedAll(true);
        setSelectedId(focusApprovalId);
      }
      return;
    }
    if (focusedItem && appliedFocusRef.current !== focusProposal) {
      appliedFocusRef.current = focusProposal;
      setSelectedId(focusApprovalId);
    }
  }, [enabled, focusProposal, focusApprovalId, allRows, focusedItem]);

  useEffect(() => {
    if (!enabled || !focusProposal || focusInLive || !focusedProposalQuery.isError) return;
    showToast(errorText(focusedProposalQuery.error));
    onFocusProposalClear?.();
  }, [enabled, focusProposal, focusInLive, focusedProposalQuery.isError, focusedProposalQuery.error, showToast, onFocusProposalClear]);

  useEffect(() => {
    if (!enabled) {
      setSelectedId(null);
      setSwitching(false);
      return;
    }
    if (selectedId && !allRows.some((r) => r.item.id === selectedId)) {
      if (selectedId === focusApprovalId && (focusedItem || focusedProposalQuery.isPending)) return;
      setSelectedId(pendingRows[0]?.item.id ?? null);
    }
  }, [enabled, selectedId, allRows, pendingRows, focusApprovalId, focusedItem, focusedProposalQuery.isPending]);

  const selectItem = useCallback((id: string) => {
    if (rowsRef.current.findIndex((r) => r.item.id === id) >= FOR_YOU_INITIAL_CAP) setExpandedAll(true);
    setSelectedId((prev) => {
      if (prev && prev !== id) {
        setSwitching(true);
        requestAnimationFrame(() => setSwitching(false));
      }
      return id;
    });
  }, []);

  const closeTriage = useCallback(() => {
    setSelectedId(null);
    setSwitching(false);
    onFocusProposalClear?.();
  }, [onFocusProposalClear]);

  const stepSelection = useCallback(
    (delta: -1 | 1) => {
      const pending = rowsRef.current.filter((r) => !r.settled);
      if (!pending.length) return;
      const cur = pending.findIndex((r) => r.item.id === selectedId);
      const target = pending[cur < 0 ? 0 : (cur + delta + pending.length) % pending.length]?.item.id;
      if (target) selectItem(target);
    },
    [selectedId, selectItem],
  );

  const resolveAndAdvance = useCallback(
    (item: ForYouItem, note: string) => {
      const current = rowsRef.current;
      const foundIndex = current.findIndex((r) => r.item.id === item.id);
      if (foundIndex < 0) {
        showToast(note);
        onFocusProposalClear?.();
        const next = current.find((r) => !r.settled)?.item.id;
        if (next) selectItem(next);
        else {
          setSelectedId(null);
          setSwitching(false);
        }
        return;
      }
      const orderIndex = foundIndex;
      const nextId = nextTriageSelection(current.filter((r) => !r.settled).map((r) => r.item.id), item.id);
      showToast(note);
      setSettled((prev) => ({ ...prev, [item.id]: { item, phase: "done", orderIndex } }));

      schedule(() => {
        const closingAll = rowsRef.current.every((r) => r.item.id === item.id || r.settled?.phase === "exiting");
        setSettled((prev) => (prev[item.id] ? { ...prev, [item.id]: { ...prev[item.id]!, phase: "exiting" } } : prev));
        if (enabledRef.current) {
          if (nextId) selectItem(nextId);
          else closeTriage();
        }

        schedule(() => {
          if (presentIdsRef.current.has(item.id) || (!enabledRef.current && item.kind === "approval")) {
            setSuppressed((prev) => (prev.has(item.id) ? prev : new Set(prev).add(item.id)));
            schedule(() => {
              setSuppressed((prev) => {
                if (!prev.has(item.id)) return prev;
                const next = new Set(prev);
                next.delete(item.id);
                return next;
              });
            }, SUPPRESS_MAX_MS);
          }
          setSettled((prev) => {
            if (!prev[item.id]) return prev;
            const next = { ...prev };
            delete next[item.id];
            return next;
          });
        }, closingAll ? SECTION_EXIT_MS : ROW_EXIT_MS);
      }, DONE_BEAT_MS);
    },
    [schedule, selectItem, closeTriage, showToast, onFocusProposalClear],
  );

  return {
    allRows,
    pendingCount: pendingRows.length,
    expandedAll,
    setExpandedAll,
    selectedId,
    renderedItem: selectedItem ?? lastSelectedRef.current,
    selectedPosition: selectedId ? pendingRows.findIndex((r) => r.item.id === selectedId) : -1,
    triageOpen: !!selectedItem,
    switching,
    sectionCollapsing,
    hasVisible: allRows.length > 0 && !sectionCollapsing,
    toast,
    selectItem,
    closeTriage,
    stepSelection,
    resolveAndAdvance,
  };
}

export function ForYouList({
  rows,
  pendingCount,
  selectedId,
  triageOpen,
  expandedAll,
  sectionCollapsing,
  onToggleExpand,
  onSelect,
}: {
  rows: readonly ForYouRow[];
  pendingCount: number;
  selectedId: string | null;
  triageOpen: boolean;
  expandedAll: boolean;
  sectionCollapsing: boolean;
  onToggleExpand: () => void;
  onSelect: (id: string) => void;
}) {
  if (rows.length === 0) return null;
  const primaryRows = rows.slice(0, FOR_YOU_INITIAL_CAP);
  const extraRows = rows.slice(FOR_YOU_INITIAL_CAP);

  return (
    <div className="foryou-section-wrap" data-collapsing={sectionCollapsing ? "true" : undefined} data-testid="for-you-section">
      <div className="foryou-section-inner">
        <section aria-label="For you" className="w-full">
          <div className="mb-2 flex items-center justify-between px-1">
            <span className="inline-flex items-center gap-2 text-[12.5px] font-medium text-muted-foreground">
              <span>For you</span>
              <span
                className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-muted px-1.5 text-[11px] font-medium tabular-nums text-foreground"
                data-testid="for-you-count"
              >
                {pendingCount}
              </span>
            </span>
          </div>

          <div className="flex flex-col gap-0.5" data-testid="for-you-list">
            {primaryRows.map((row) => (
              <ForYouItemRow key={row.item.id} row={row} selected={selectedId === row.item.id} triageOpen={triageOpen} sectionCollapsing={sectionCollapsing} onSelect={onSelect} />
            ))}
            {extraRows.length > 0 && (
              <div className="foryou-more-wrap" data-open={expandedAll ? "true" : undefined} aria-hidden={!expandedAll} data-testid="for-you-more-list">
                <div className="foryou-more-inner">
                  {extraRows.map((row) => (
                    <ForYouItemRow key={row.item.id} row={row} selected={selectedId === row.item.id} triageOpen={triageOpen} sectionCollapsing={sectionCollapsing} tabIndex={expandedAll ? 0 : -1} onSelect={onSelect} />
                  ))}
                </div>
              </div>
            )}
          </div>

          {extraRows.length > 0 && (
            <button
              type="button"
              onClick={onToggleExpand}
              aria-expanded={expandedAll}
              data-testid="for-you-show-more"
              className="mt-1.5 inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            >
              {expandedAll ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
              <span>{expandedAll ? "Show less" : `Show ${extraRows.length} more`}</span>
            </button>
          )}
        </section>
      </div>
    </div>
  );
}

const DELIVERABLE_BADGE: Record<DeliverableVisualKind, { Icon: ComponentType<{ className?: string }>; cls: string }> = {
  walkthrough: { Icon: Film, cls: "bg-violet-500/14 text-violet-600 dark:text-violet-400" },
  video: { Icon: Video, cls: "bg-violet-500/14 text-violet-600 dark:text-violet-400" },
  image: { Icon: ImageIcon, cls: "bg-sky-500/12 text-sky-600 dark:text-sky-400" },
  html: { Icon: Globe, cls: "bg-sky-500/12 text-sky-600 dark:text-sky-400" },
  app: { Icon: AppWindow, cls: "bg-sky-500/12 text-sky-600 dark:text-sky-400" },
  table: { Icon: Table2, cls: "bg-sky-500/12 text-sky-600 dark:text-sky-400" },
  audio: { Icon: FileText, cls: "bg-sky-500/12 text-sky-600 dark:text-sky-400" },
  document: { Icon: FileText, cls: "bg-sky-500/12 text-sky-600 dark:text-sky-400" },
};

function rowBadge(item: ForYouItem, done: boolean): { Icon: ComponentType<{ className?: string }>; cls: string } {
  if (done) return { Icon: Check, cls: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" };
  if (item.kind === "approval") return { Icon: ShieldCheck, cls: "bg-amber-500/12 text-amber-700 dark:text-amber-300" };
  if (item.kind === "pr") return { Icon: GitPullRequest, cls: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400" };
  if (item.kind === "question") return { Icon: HelpCircle, cls: "bg-amber-500/12 text-amber-700 dark:text-amber-300" };
  return DELIVERABLE_BADGE[item.visualKind];
}

function ForYouItemRow({
  row,
  selected,
  triageOpen,
  sectionCollapsing,
  tabIndex,
  onSelect,
}: {
  row: ForYouRow;
  selected: boolean;
  triageOpen: boolean;
  sectionCollapsing: boolean;
  tabIndex?: number;
  onSelect: (id: string) => void;
}) {
  const { item, settled } = row;
  const isDone = !!settled;
  const isExiting = settled?.phase === "exiting" && !sectionCollapsing;
  const { Icon, cls } = rowBadge(item, isDone);

  return (
    <div
      className="foryou-row-wrap"
      data-exiting={isExiting ? "true" : undefined}
      data-testid="for-you-row"
      data-kind={item.kind}
      data-state={settled ? settled.phase : "pending"}
      data-selected={selected ? "true" : undefined}
    >
      <div className="foryou-row-inner">
        <button
          type="button"
          tabIndex={tabIndex}
          disabled={isDone}
          onClick={() => onSelect(item.id)}
          aria-current={selected ? "true" : undefined}
          className={cn(
            "group/row flex w-full items-center gap-2.5 rounded-[11px] border border-transparent px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
            selected ? "border-border bg-muted/75 dark:bg-white/[0.08]" : "hover:bg-muted/55 dark:hover:bg-white/[0.05]",
          )}
        >
          <span className={cn("flex size-[26px] shrink-0 items-center justify-center rounded-[7px]", cls)}>
            <Icon className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className={cn("truncate text-[13.5px] font-medium leading-[1.35] text-foreground", isDone && "text-muted-foreground line-through")} title={item.title}>
              {item.title}
            </div>
            <div className={cn("mt-0.5 truncate text-xs text-muted-foreground", isDone && "opacity-55")}>
              {item.kind === "pr" ? (
                <>
                  <span className="font-mono text-[11.5px]">{item.repoRef}</span>
                  {" · "}
                  {item.detail}
                </>
              ) : (
                item.subtitle
              )}
            </div>
          </div>
          {!triageOpen && !isDone && (
            <span className="shrink-0 whitespace-nowrap rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              {forYouRowTag(item)}
            </span>
          )}
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground/50 transition-all duration-150",
              selected ? "translate-x-0.5 text-foreground opacity-100" : "group-hover/row:translate-x-0.5 group-hover/row:text-foreground group-hover/row:opacity-100",
            )}
          />
        </button>
      </div>
    </div>
  );
}
