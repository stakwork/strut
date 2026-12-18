// The "For you" action inbox on Jamie's empty New chat screen: shows at most
// 3 waiting items initially with a smooth "Show N more / Show less" toggle.
// Clicking any item opens the split-pane triage panel (ForYouTriagePanel) on
// the right, collapsing the chat sidebar and gliding the list to the left.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppWindow,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileText,
  Film,
  GitPullRequest,
  Globe,
  HelpCircle,
  Image as ImageIcon,
  ShieldCheck,
  Table2,
  Video,
} from "lucide-react";
import { useHost } from "@strut/kit";
import { cn } from "@/lib/utils";
import {
  FOR_YOU_INITIAL_CAP,
  buildForYouItems,
  candidateInboxPrs,
  forYouRowTag,
  nextTriageSelection,
  type ForYouItem,
} from "../lib/inbox";
import type { ConversationListItem } from "../lib/types";
import { useNow, usePendingProposals } from "../hooks";
import { usePullRequestStatuses } from "./PullRequestCard";

/** Brief visual confirmation beat on the resolved row before it collapses. */
const DONE_BEAT_MS = 300;
/** Slightly longer than `.foryou-row-wrap`'s 260ms CSS collapse. */
const ROW_EXIT_MS = 300;
/** Slightly longer than `.foryou-section-wrap`'s 360ms CSS collapse. */
const SECTION_EXIT_MS = 400;
/** How long the subtle confirmation toast stays visible. */
const TOAST_MS = 3200;

export interface SettledEntry {
  item: ForYouItem;
  phase: "done" | "exiting";
  note: string;
  orderIndex: number;
}

export interface ForYouRow {
  item: ForYouItem;
  settled?: SettledEntry;
}

export function useForYouState({
  conversations,
  enabled,
}: {
  conversations: readonly ConversationListItem[];
  enabled: boolean;
}) {
  const host = useHost();
  const now = useNow();
  const proposals = usePendingProposals(enabled);
  const candidatePrs = useMemo(() => (enabled ? candidateInboxPrs(conversations) : []), [conversations, enabled]);
  const prStatuses = usePullRequestStatuses(candidatePrs);

  const liveItems = useMemo(
    () =>
      enabled
        ? buildForYouItems({
            proposals: proposals.data?.proposals,
            conversations,
            prStatuses,
            now,
            timeZone: host.timeZone,
          })
        : [],
    [enabled, proposals.data?.proposals, conversations, prStatuses, now, host.timeZone],
  );

  const [settled, setSettled] = useState<Record<string, SettledEntry>>({});
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedAll, setExpandedAll] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  /** Keeps the last selected item rendered briefly while the triage panel fades out on close. */
  const lastSelectedRef = useRef<ForYouItem | null>(null);

  const timers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const schedule = useCallback((fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.current.delete(t);
      fn();
    }, ms);
    timers.current.add(t);
    return t;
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

  // Merge live waiting items with settled items kept in their original slots
  // while crossing off / collapsing so refetches never snap rows away early.
  const allRows = useMemo<ForYouRow[]>(() => {
    const active = liveItems.filter((it) => !dismissed.has(it.id) && !settled[it.id]);
    const merged: ForYouRow[] = active.map((item) => ({ item }));
    const kept = Object.values(settled).sort((a, b) => a.orderIndex - b.orderIndex);
    for (const s of kept) {
      const idx = Math.max(0, Math.min(s.orderIndex, merged.length));
      merged.splice(idx, 0, { item: s.item, settled: s });
    }
    return merged;
  }, [liveItems, dismissed, settled]);

  const pendingRows = useMemo(() => allRows.filter((r) => !r.settled), [allRows]);
  const pendingCount = pendingRows.length;
  const sectionCollapsing = allRows.length > 0 && allRows.every((r) => r.settled?.phase === "exiting");
  const hasVisible = allRows.length > 0 && !sectionCollapsing;

  const rowsRef = useRef(allRows);
  rowsRef.current = allRows;

  const selectedRow = selectedId ? allRows.find((r) => r.item.id === selectedId) : undefined;
  const selectedItem = selectedRow?.item ?? null;
  if (selectedItem) lastSelectedRef.current = selectedItem;

  // If the selected item disappears externally (e.g. merged or approved in another tab),
  // gracefully move to the next waiting item or close triage.
  useEffect(() => {
    if (!enabled) {
      setSelectedId(null);
      setSwitching(false);
      return;
    }
    if (selectedId && !allRows.some((r) => r.item.id === selectedId)) {
      const fallback = pendingRows[0]?.item.id ?? null;
      setSelectedId(fallback);
    }
  }, [enabled, selectedId, allRows, pendingRows]);

  const selectItem = useCallback((id: string) => {
    const idx = rowsRef.current.findIndex((r) => r.item.id === id);
    if (idx >= FOR_YOU_INITIAL_CAP) setExpandedAll(true);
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
  }, []);

  const stepSelection = useCallback(
    (delta: -1 | 1) => {
      const pending = rowsRef.current.filter((r) => !r.settled);
      if (pending.length === 0) return;
      const curIdx = pending.findIndex((r) => r.item.id === selectedId);
      const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + pending.length) % pending.length;
      const target = pending[nextIdx]?.item.id;
      if (target) selectItem(target);
    },
    [selectedId, selectItem],
  );

  const resolveAndAdvance = useCallback(
    (item: ForYouItem, note: string) => {
      const currentRows = rowsRef.current;
      const orderIndex = Math.max(
        0,
        currentRows.findIndex((r) => r.item.id === item.id),
      );
      const pendingBefore = currentRows.filter((r) => !r.settled).map((r) => r.item.id);
      const nextId = nextTriageSelection(pendingBefore, item.id);

      showToast(note);
      setSettled((prev) => ({
        ...prev,
        [item.id]: { item, phase: "done", note, orderIndex },
      }));

      schedule(() => {
        const closingWholeSection = rowsRef.current.every(
          (r) => r.item.id === item.id || r.settled?.phase === "exiting",
        );
        setSettled((prev) => {
          const cur = prev[item.id];
          if (!cur) return prev;
          return { ...prev, [item.id]: { ...cur, phase: "exiting" as const } };
        });

        if (nextId) {
          selectItem(nextId);
        } else {
          setSelectedId(null);
          setSwitching(false);
        }

        schedule(
          () => {
            setDismissed((prev) => {
              const next = new Set(prev);
              next.add(item.id);
              return next;
            });
            setSettled((prev) => {
              if (!prev[item.id]) return prev;
              const next = { ...prev };
              delete next[item.id];
              return next;
            });
          },
          closingWholeSection ? SECTION_EXIT_MS : ROW_EXIT_MS,
        );
      }, DONE_BEAT_MS);
    },
    [schedule, selectItem, showToast],
  );

  const selectedPosition = selectedId ? pendingRows.findIndex((r) => r.item.id === selectedId) : -1;

  return {
    allRows,
    pendingCount,
    expandedAll,
    setExpandedAll,
    selectedId,
    selectedItem,
    renderedItem: selectedItem ?? lastSelectedRef.current,
    selectedPosition,
    triageOpen: !!selectedItem,
    switching,
    sectionCollapsing,
    hasVisible,
    toast,
    selectItem,
    closeTriage,
    stepSelection,
    resolveAndAdvance,
  };
}

// ── Left-hand "For you" list (max 3 initially + smooth Show N more) ─────────

export interface ForYouListProps {
  rows: readonly ForYouRow[];
  pendingCount: number;
  selectedId: string | null;
  triageOpen: boolean;
  expandedAll: boolean;
  sectionCollapsing: boolean;
  onToggleExpand: () => void;
  onSelect: (id: string) => void;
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
}: ForYouListProps) {
  if (rows.length === 0) return null;

  const primaryRows = rows.slice(0, FOR_YOU_INITIAL_CAP);
  const extraRows = rows.slice(FOR_YOU_INITIAL_CAP);

  return (
    <div
      className="foryou-section-wrap"
      data-collapsing={sectionCollapsing ? "true" : undefined}
      data-testid="for-you-section"
    >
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
            {!triageOpen && (
              <span className="text-[11.5px] text-muted-foreground/75">Click an item to review</span>
            )}
          </div>

          <div className="flex flex-col gap-0.5" data-testid="for-you-list">
            {primaryRows.map((row) => (
              <ForYouItemRow
                key={row.item.id}
                row={row}
                selected={selectedId === row.item.id}
                triageOpen={triageOpen}
                sectionCollapsing={sectionCollapsing}
                onSelect={onSelect}
              />
            ))}

            {extraRows.length > 0 && (
              <div
                className="foryou-more-wrap"
                data-open={expandedAll ? "true" : undefined}
                aria-hidden={!expandedAll}
                data-testid="for-you-more-list"
              >
                <div className="foryou-more-inner">
                  {extraRows.map((row) => (
                    <ForYouItemRow
                      key={row.item.id}
                      row={row}
                      selected={selectedId === row.item.id}
                      triageOpen={triageOpen}
                      sectionCollapsing={sectionCollapsing}
                      tabIndex={expandedAll ? 0 : -1}
                      onSelect={onSelect}
                    />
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
              {expandedAll ? (
                <>
                  <ChevronUp className="size-3.5" />
                  <span>Show less</span>
                </>
              ) : (
                <>
                  <ChevronDown className="size-3.5" />
                  <span>Show {extraRows.length} more</span>
                </>
              )}
            </button>
          )}
        </section>
      </div>
    </div>
  );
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
  const tag = forYouRowTag(item);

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
            "foryou-row group/row flex w-full items-center gap-2.5 rounded-[11px] border border-transparent px-3 py-2.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring",
            selected
              ? "border-border bg-muted/75 dark:bg-white/[0.08]"
              : "hover:bg-muted/55 dark:hover:bg-white/[0.05]",
          )}
        >
          <RowKindIcon item={item} done={isDone} />
          <div className="min-w-0 flex-1">
            <div
              className={cn(
                "truncate text-[13.5px] font-medium leading-[1.35] text-foreground",
                isDone && "text-muted-foreground line-through",
              )}
              title={item.title}
            >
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
              {tag}
            </span>
          )}
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground/50 transition-all duration-150",
              selected
                ? "translate-x-0.5 text-foreground opacity-100"
                : "group-hover/row:translate-x-0.5 group-hover/row:text-foreground group-hover/row:opacity-100",
            )}
          />
        </button>
      </div>
    </div>
  );
}

function RowKindIcon({ item, done }: { item: ForYouItem; done: boolean }) {
  if (done) {
    return (
      <span className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
        <Check className="size-3.5" />
      </span>
    );
  }
  switch (item.kind) {
    case "approval":
      return (
        <span className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-amber-500/12 text-amber-700 dark:text-amber-300">
          <ShieldCheck className="size-3.5" />
        </span>
      );
    case "pr":
      return (
        <span className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-emerald-500/12 text-emerald-600 dark:text-emerald-400">
          <GitPullRequest className="size-3.5" />
        </span>
      );
    case "question":
      return (
        <span className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-amber-500/12 text-amber-700 dark:text-amber-300">
          <HelpCircle className="size-3.5" />
        </span>
      );
    case "deliverable": {
      switch (item.visualKind) {
        case "walkthrough":
          return (
            <span className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-violet-500/14 text-violet-600 dark:text-violet-400">
              <Film className="size-3.5" />
            </span>
          );
        case "video":
          return (
            <span className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-violet-500/14 text-violet-600 dark:text-violet-400">
              <Video className="size-3.5" />
            </span>
          );
        case "image":
          return (
            <span className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-sky-500/12 text-sky-600 dark:text-sky-400">
              <ImageIcon className="size-3.5" />
            </span>
          );
        case "html":
          return (
            <span className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-sky-500/12 text-sky-600 dark:text-sky-400">
              <Globe className="size-3.5" />
            </span>
          );
        case "app":
          return (
            <span className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-sky-500/12 text-sky-600 dark:text-sky-400">
              <AppWindow className="size-3.5" />
            </span>
          );
        case "table":
          return (
            <span className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-sky-500/12 text-sky-600 dark:text-sky-400">
              <Table2 className="size-3.5" />
            </span>
          );
        default:
          return (
            <span className="flex size-[26px] shrink-0 items-center justify-center rounded-[7px] bg-sky-500/12 text-sky-600 dark:text-sky-400">
              <FileText className="size-3.5" />
            </span>
          );
      }
    }
  }
}
