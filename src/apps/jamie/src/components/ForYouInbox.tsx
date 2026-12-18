// The "For you" action inbox on Jamie's empty New chat screen: shows only
// items waiting on the viewer's attention — pending approvals, ready
// deliverables, open pull requests, and paused questions — never recent chats.
// Every action (confirm, row height collapse, reply expand, and final section
// collapse into the quiet Centered layout) transitions smoothly with no jumps.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, Eye, GitPullRequest, HelpCircle, Loader2, ShieldCheck } from "lucide-react";
import { useHost, useStrutClient } from "@strut/kit";
import { cn } from "@/lib/utils";
import { modelParams, turnContext } from "../lib/chat";
import { buildForYouItems, candidateInboxPrs, type ForYouItem } from "../lib/inbox";
import type { ConversationListItem, Proposal } from "../lib/types";
import { ASSISTANT, useModelPick, useNow, usePendingProposals } from "../hooks";
import { prQueryKey, usePullRequestStatuses } from "./PullRequestCard";
import { errorText } from "./bits";

/** How long a row holds its confirmation strip before gliding shut. */
const CONFIRM_HOLD_MS = 1150;
/** Slightly longer than `.foryou-row-wrap`'s 340ms CSS collapse. */
const ROW_EXIT_MS = 380;
/** Slightly longer than `.foryou-section-wrap`'s 420ms CSS collapse. */
const SECTION_EXIT_MS = 450;
/** Visible items before offering "Show more". */
const INITIAL_VISIBLE = 6;

interface SettledEntry {
  item: ForYouItem;
  phase: "confirmed" | "exiting";
  note: string;
  orderIndex: number;
}

export interface ForYouInboxProps {
  conversations: readonly ConversationListItem[];
  isAdmin: boolean;
  onOpenChat: (id: string, job?: string) => void;
  /** Synchronously reports whether the inbox is visible and whether its final
   *  collapse into Centered is running, so the surrounding stage updates
   *  without a first-load or chat-to-New-chat animation and glides padding
   *  only while collapsing. */
  onStateChange?: (state: { visible: boolean; collapsing: boolean }) => void;
}

export function ForYouInbox({ conversations, isAdmin, onOpenChat, onStateChange }: ForYouInboxProps) {
  const host = useHost();
  const client = useStrutClient();
  const qc = useQueryClient();
  const now = useNow();
  const { sent: model } = useModelPick();
  const proposals = usePendingProposals(true);
  const candidatePrs = useMemo(() => candidateInboxPrs(conversations), [conversations]);
  const prStatuses = usePullRequestStatuses(candidatePrs);

  const liveItems = useMemo(
    () =>
      buildForYouItems({
        proposals: proposals.data?.proposals,
        conversations,
        prStatuses,
        now,
        timeZone: host.timeZone,
      }),
    [proposals.data?.proposals, conversations, prStatuses, now, host.timeZone],
  );

  const [settled, setSettled] = useState<Record<string, SettledEntry>>({});
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [replyOpen, setReplyOpen] = useState<Record<string, boolean>>({});
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [expandedAll, setExpandedAll] = useState(false);

  const timers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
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
    },
    [],
  );

  // Merge live pending items with settled items kept in their original slots
  // while confirming/exiting so server refetches never snap rows away early.
  const allRows = useMemo(() => {
    const active = liveItems.filter((it) => !dismissed.has(it.id) && !settled[it.id]);
    const merged: Array<{ item: ForYouItem; settled?: SettledEntry }> = active.map((item) => ({ item }));
    const kept = Object.values(settled).sort((a, b) => a.orderIndex - b.orderIndex);
    for (const s of kept) {
      const idx = Math.max(0, Math.min(s.orderIndex, merged.length));
      merged.splice(idx, 0, { item: s.item, settled: s });
    }
    return merged;
  }, [liveItems, dismissed, settled]);

  const displayRows = expandedAll ? allRows : allRows.slice(0, INITIAL_VISIBLE);
  const hiddenCount = Math.max(0, allRows.length - displayRows.length);
  const pendingCount = allRows.filter((r) => !r.settled).length;
  // When every visible row is exiting, collapse the whole section smoothly at once
  // instead of collapsing the last row and then snapping the header/border away.
  const sectionCollapsing = allRows.length > 0 && allRows.every((r) => r.settled?.phase === "exiting");
  const hasVisible = allRows.length > 0 && !sectionCollapsing;

  const prevState = useRef<{ visible: boolean; collapsing: boolean } | null>(null);
  useLayoutEffect(() => {
    if (
      prevState.current?.visible !== hasVisible ||
      prevState.current?.collapsing !== sectionCollapsing
    ) {
      prevState.current = { visible: hasVisible, collapsing: sectionCollapsing };
      onStateChange?.({ visible: hasVisible, collapsing: sectionCollapsing });
    }
  }, [hasVisible, sectionCollapsing, onStateChange]);

  const rowsRef = useRef(allRows);
  rowsRef.current = allRows;

  const confirmAndDismiss = useCallback(
    (item: ForYouItem, note: string) => {
      const orderIndex = Math.max(
        0,
        rowsRef.current.findIndex((r) => r.item.id === item.id),
      );
      setReplyOpen((prev) => (prev[item.id] ? { ...prev, [item.id]: false } : prev));
      setErrors((prev) => {
        if (!prev[item.id]) return prev;
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setSettled((prev) => ({
        ...prev,
        [item.id]: { item, phase: "confirmed", note, orderIndex },
      }));

      schedule(() => {
        // Determine at exit start whether this is the last remaining visible item
        // so we know whether the section-level or row-level duration applies.
        const closingWholeSection = rowsRef.current.every(
          (r) => r.item.id === item.id || r.settled?.phase === "exiting",
        );
        setSettled((prev) => {
          const cur = prev[item.id];
          if (!cur) return prev;
          return { ...prev, [item.id]: { ...cur, phase: "exiting" as const } };
        });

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
      }, CONFIRM_HOLD_MS);
    },
    [schedule],
  );

  const runAction = useCallback(
    async (id: string, label: string, fn: () => Promise<void>) => {
      setBusy((prev) => ({ ...prev, [id]: label }));
      setErrors((prev) => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      try {
        await fn();
      } catch (err) {
        setErrors((prev) => ({ ...prev, [id]: errorText(err) }));
      } finally {
        setBusy((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    },
    [],
  );

  const onDecideProposal = (item: Extract<ForYouItem, { kind: "approval" }>, action: "accept" | "reject") =>
    runAction(item.id, action === "accept" ? "Approving" : "Rejecting", async () => {
      const out = await client.run<Proposal>("proposal/decide", { id: item.proposal.id, action });
      qc.setQueryData(["assistant", "proposal", item.proposal.id], out);
      void qc.invalidateQueries({ queryKey: ["assistant", "proposals"] });
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      if (item.proposal.step.startsWith("knowledge/") || item.proposal.step === "graph/create-triplet") {
        void qc.invalidateQueries({ queryKey: ["strut", "concept-tree"] });
      }
      if (action === "accept" && out.status === "failed") {
        throw new Error(out.result?.error ?? "Failed to apply proposal.");
      }
      const note =
        action === "accept"
          ? `Approved — ${item.title}`
          : `Rejected — ${item.title}`;
      confirmAndDismiss(item, note);
    });

  const onOpenDeliverable = (item: Extract<ForYouItem, { kind: "deliverable" }>) => {
    if (!item.openHref) {
      onOpenChat(item.session, item.job);
      return;
    }
    void host.openLink(item.openHref).catch(() => undefined);
    void client
      .run("conversation/update", { session: item.session, seen: true })
      .then(() => qc.invalidateQueries({ queryKey: ["assistant", "list"] }))
      .catch(() => undefined);
    confirmAndDismiss(item, `Opened ${item.title}`);
  };

  const onMergePr = (item: Extract<ForYouItem, { kind: "pr" }>) =>
    runAction(item.id, "Merging", async () => {
      await client.run("git/merge-pull-request", {
        url: item.pr.url,
        ...(item.status?.headSha ? { sha: item.status.headSha } : {}),
      });
      void qc.invalidateQueries({ queryKey: prQueryKey(item.pr) });
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      confirmAndDismiss(item, `Merged ${item.repoRef}`);
    });

  const onSubmitReply = (item: Extract<ForYouItem, { kind: "question" }>) => {
    const answer = (replyDrafts[item.id] ?? "").trim();
    if (!answer) return;
    const conv = conversations.find((c) => c.id === item.session);
    void runAction(item.id, "Sending", async () => {
      await client.run("run/launch", {
        workflow: ASSISTANT,
        input: {
          prompt: answer,
          session: item.session,
          context: turnContext(new Date(), host.timeZone),
        },
        ...modelParams(conv?.agent ? "" : model),
      });
      void client.run("conversation/update", { session: item.session, seen: true }).catch(() => undefined);
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      setReplyDrafts((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      confirmAndDismiss(item, `Replied “${answer}”`);
    });
  };

  if (allRows.length === 0) return null;

  return (
    <div
      className="foryou-section-wrap"
      data-collapsing={sectionCollapsing ? "true" : undefined}
      data-testid="for-you-section"
    >
      <div className="foryou-section-inner">
        <section aria-label="For you" className="w-full">
          <div className="mb-2 flex items-center justify-between px-0.5">
            <span className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <span>For you</span>
              <span
                className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-muted px-1.5 text-[11px] font-medium tabular-nums text-foreground transition-opacity duration-200"
                data-testid="for-you-count"
              >
                {pendingCount}
              </span>
            </span>
          </div>

          <div className="overflow-hidden rounded-[14px] border border-border bg-muted/30 dark:bg-white/[0.03]">
            {displayRows.map(({ item, settled: s }) => {
              const isConfirmed = !!s;
              const isExiting = s?.phase === "exiting" && !sectionCollapsing;
              const rowBusy = busy[item.id];
              const rowErr = errors[item.id];
              const isReplying = !!replyOpen[item.id] && !isConfirmed;
              const canOpenRow = !!item.session;

              return (
                <div
                  key={item.id}
                  className={cn("foryou-row-wrap", !isConfirmed && "hover:bg-muted/50 dark:hover:bg-white/[0.05]")}
                  data-exiting={isExiting ? "true" : undefined}
                  data-testid="for-you-row"
                  data-kind={item.kind}
                  data-state={s ? s.phase : "pending"}
                >
                  <div className="foryou-row-inner">
                    <div className="foryou-row-layers" data-confirmed={isConfirmed ? "true" : undefined}>
                      {/* Pending layer */}
                      <div className="foryou-layer-pending">
                        <div className="flex items-center gap-2.5 px-3.5 py-2.5">
                          <KindBadge kind={item.kind} />
                          {canOpenRow ? (
                            <button
                              type="button"
                              onClick={() => onOpenChat(item.session!, item.job)}
                              className="min-w-0 flex-1 text-left outline-none focus-visible:underline"
                            >
                              <RowText item={item} />
                            </button>
                          ) : (
                            <div className="min-w-0 flex-1 text-left">
                              <RowText item={item} />
                            </div>
                          )}

                          <div className="flex shrink-0 items-center gap-1.5">
                            {item.kind === "approval" && (
                              <>
                                <button
                                  type="button"
                                  disabled={!!rowBusy}
                                  onClick={() => void onDecideProposal(item, "reject")}
                                  className="inline-flex h-[27px] items-center gap-1 rounded-[7px] px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                                >
                                  {rowBusy === "Rejecting" && <Loader2 className="size-3 animate-spin" />}
                                  Reject
                                </button>
                                {item.proposal.approver === "admin" && !isAdmin ? (
                                  <span className="px-1.5 text-[11.5px] text-muted-foreground">Admin required</span>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={!!rowBusy}
                                    onClick={() => void onDecideProposal(item, "accept")}
                                    className="inline-flex h-[27px] items-center gap-1 rounded-[7px] bg-foreground px-2.5 text-xs font-medium text-background transition-opacity hover:opacity-88 disabled:opacity-50"
                                  >
                                    {rowBusy === "Approving" && <Loader2 className="size-3 animate-spin" />}
                                    Approve
                                  </button>
                                )}
                              </>
                            )}

                            {item.kind === "deliverable" && (
                              <button
                                type="button"
                                onClick={() => onOpenDeliverable(item)}
                                className="inline-flex h-[27px] items-center gap-1 rounded-[7px] border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                              >
                                Open
                              </button>
                            )}

                            {item.kind === "pr" && (
                              <>
                                {item.mergeable ? (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => void host.openLink(item.pr.url)}
                                      title="Open pull request"
                                      aria-label={`Open ${item.repoRef}`}
                                      className="inline-flex size-[27px] items-center justify-center rounded-[7px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                                    >
                                      <ExternalLink className="size-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={!!rowBusy}
                                      onClick={() => void onMergePr(item)}
                                      className="inline-flex h-[27px] items-center gap-1 rounded-[7px] border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                                    >
                                      {rowBusy === "Merging" && <Loader2 className="size-3 animate-spin" />}
                                      Merge
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => void host.openLink(item.pr.url)}
                                    className="inline-flex h-[27px] items-center gap-1 rounded-[7px] border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                                  >
                                    Open
                                  </button>
                                )}
                              </>
                            )}

                            {item.kind === "question" &&
                              (item.secret ? (
                                <button
                                  type="button"
                                  onClick={() => onOpenChat(item.session, item.job)}
                                  className="inline-flex h-[27px] items-center gap-1 rounded-[7px] border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                                >
                                  Open
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={!!rowBusy}
                                  onClick={() => setReplyOpen((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                                  className="inline-flex h-[27px] items-center gap-1 rounded-[7px] border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                                >
                                  {isReplying ? "Cancel" : "Reply"}
                                </button>
                              ))}
                          </div>
                        </div>

                        {item.kind === "question" && !item.secret && (
                          <InlineReplyBox
                            open={isReplying}
                            busy={rowBusy === "Sending"}
                            value={replyDrafts[item.id] ?? ""}
                            onChange={(v) => setReplyDrafts((prev) => ({ ...prev, [item.id]: v }))}
                            onCancel={() => setReplyOpen((prev) => ({ ...prev, [item.id]: false }))}
                            onSubmit={() => onSubmitReply(item)}
                          />
                        )}

                        {rowErr && (
                          <p className="px-3.5 pb-2.5 pl-[52px] text-xs text-amber-700 dark:text-amber-300" role="status">
                            {rowErr}
                          </p>
                        )}
                      </div>

                      {/* Confirmed layer — shares exact grid cell with pending layer so row height stays steady before collapsing */}
                      <div className="foryou-layer-confirmed flex items-center px-3.5 py-2.5" aria-hidden={!isConfirmed}>
                        <span className="inline-flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground">
                          <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400">
                            <Check className="size-3" />
                          </span>
                          <span className="truncate">{s?.note ?? ""}</span>
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {hiddenCount > 0 && (
            <div className="mt-2 flex justify-center">
              <button
                type="button"
                onClick={() => setExpandedAll(true)}
                className="text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                Show {hiddenCount} more
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function KindBadge({ kind }: { kind: ForYouItem["kind"] }) {
  switch (kind) {
    case "approval":
      return (
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-amber-500/12 text-amber-700 dark:text-amber-300">
          <ShieldCheck className="size-3.5" />
        </span>
      );
    case "deliverable":
      return (
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-sky-500/10 text-sky-600 dark:text-sky-400">
          <Eye className="size-3.5" />
        </span>
      );
    case "pr":
      return (
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
          <GitPullRequest className="size-3.5" />
        </span>
      );
    case "question":
      return (
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-amber-500/12 text-amber-700 dark:text-amber-300">
          <HelpCircle className="size-3.5" />
        </span>
      );
  }
}

function RowText({ item }: { item: ForYouItem }) {
  return (
    <>
      <div className="truncate text-[13.5px] font-medium text-foreground" title={item.title}>
        {item.title}
      </div>
      <div className="mt-0.5 truncate text-xs text-muted-foreground">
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
    </>
  );
}

function InlineReplyBox({
  open,
  busy,
  value,
  onChange,
  onCancel,
  onSubmit,
}: {
  open: boolean;
  busy: boolean;
  value: string;
  onChange: (v: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  return (
    <div className="foryou-reply-wrap" data-open={open ? "true" : undefined} aria-hidden={!open}>
      <div className="foryou-reply-inner">
        <div className="flex items-center gap-2 pb-3 pl-[52px] pr-3.5">
          <input
            ref={inputRef}
            type="text"
            tabIndex={open ? 0 : -1}
            disabled={busy || !open}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onSubmit();
              } else if (e.key === "Escape") {
                e.preventDefault();
                onCancel();
              }
            }}
            placeholder="Type your answer and press Enter"
            aria-label="Reply to Jamie"
            className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-[13px] text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-foreground/30"
          />
          <button
            type="button"
            tabIndex={open ? 0 : -1}
            disabled={busy || !open || !value.trim()}
            onClick={onSubmit}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-88 disabled:opacity-40"
          >
            {busy && <Loader2 className="size-3 animate-spin" />}
            Send
          </button>
        </div>
      </div>
    </div>
  );
}
