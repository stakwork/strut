// Thin split-pane triage wrapper for Jamie's "For you" inbox: directly renders
// Jamie's existing PullRequestCard, ProposalCard, and ArtifactCard (in preview
// mode), plus a compact QuestionTriageCard for paused questions.
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronUp, Clock, HelpCircle, Loader2, MessageSquare, X } from "lucide-react";
import { useHost, useStrutClient } from "@strut/kit";
import { cn } from "@/lib/utils";
import { modelParams, turnContext } from "../lib/chat";
import { forYouSourceLabel, type ForYouDeliverable, type ForYouItem, type ForYouQuestion } from "../lib/inbox";
import type { ArtifactRef, ConversationListItem } from "../lib/types";
import { ASSISTANT, useModelPick, useNow } from "../hooks";
import { ArtifactCard, EMPTY_RUNS } from "./ArtifactCard";
import { ProposalCard } from "./ProposalCard";
import { PullRequestCard } from "./PullRequestCard";
import { Notice, Pill, errorText } from "./bits";

export interface ForYouTriagePanelProps {
  item: ForYouItem;
  conversations: readonly ConversationListItem[];
  isAdmin: boolean;
  position: number;
  pendingCount: number;
  switching?: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onOpenChat: (id: string, job?: string) => void;
  onResolved: (item: ForYouItem, note: string) => void;
}

export function ForYouTriagePanel({
  item,
  conversations,
  isAdmin,
  position,
  pendingCount,
  switching = false,
  onPrev,
  onNext,
  onClose,
  onOpenChat,
  onResolved,
}: ForYouTriagePanelProps) {
  const host = useHost();
  const now = useNow();
  const sourceLabel = forYouSourceLabel(item, conversations, now, host.timeZone);
  const navBtn = "inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35";

  return (
    <div className="jamie-triage-panel-inner" data-testid="for-you-triage-panel" data-item-id={item.id} data-kind={item.kind}>
      <div className="mb-2.5 flex min-h-7 items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Clock className="size-3.5 shrink-0" />
          <span className="truncate">{sourceLabel}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {item.session && (
            <button
              type="button"
              onClick={() => onOpenChat(item.session!, item.job)}
              className="rounded-md px-1.5 py-0.5 text-xs text-muted-foreground underline underline-offset-3 transition-colors hover:text-foreground"
              data-testid="triage-open-chat"
            >
              Open chat
            </button>
          )}
          <button type="button" disabled={pendingCount <= 1} onClick={onPrev} title="Previous item (↑)" aria-label="Previous item" data-testid="triage-prev" className={navBtn}>
            <ChevronUp className="size-4" />
          </button>
          <button type="button" disabled={pendingCount <= 1} onClick={onNext} title="Next item (↓)" aria-label="Next item" data-testid="triage-next" className={navBtn}>
            <ChevronDown className="size-4" />
          </button>
          <button type="button" onClick={onClose} title="Close panel (Esc)" aria-label="Close panel" data-testid="triage-close" className={navBtn}>
            <X className="size-4" />
          </button>
        </div>
      </div>

      <div className={cn("transition-opacity duration-150", switching && "opacity-40")} data-testid="triage-card">
        {item.kind === "pr" && (
          <PullRequestCard
            key={item.id}
            pr={item.pr}
            title={item.title}
            job={item.job}
            conversation={item.session}
            onMerged={() => onResolved(item, `Merged ${item.repoRef}`)}
            onFixed={(label) => onResolved(item, `Asked Jamie to ${label.toLowerCase()} on ${item.repoRef}`)}
          />
        )}
        {item.kind === "approval" && (
          <ProposalCard
            key={item.id}
            brief={item.proposal}
            isAdmin={isAdmin}
            defaultOpen
            onDecided={(action) => onResolved(item, `${action === "accept" ? "Approved" : "Rejected"} — ${item.title}`)}
          />
        )}
        {item.kind === "deliverable" && (
          <DeliverableTriageCard key={item.id} item={item} conversations={conversations} onResolved={onResolved} />
        )}
        {item.kind === "question" && (
          <QuestionTriageCard key={item.id} item={item} conversations={conversations} onOpenChat={onOpenChat} onResolved={onResolved} />
        )}
      </div>

      {position >= 0 && pendingCount > 0 && (
        <div className="mt-2 px-1 text-[11.5px] text-muted-foreground/80 tabular-nums" data-testid="triage-position">
          {position + 1} of {pendingCount} waiting
        </div>
      )}
    </div>
  );
}

/** Shared inline reply input wired to `run/launch` + `conversation/update { seen: true }`. */
function InlineThreadReply({
  session,
  conversations,
  placeholder,
  label,
  submitLabel,
  autoFocus,
  inputTestId,
  buttonTestId,
  onEscape,
  onSent,
}: {
  session: string;
  conversations: readonly ConversationListItem[];
  placeholder: string;
  label: string;
  submitLabel: string;
  autoFocus?: boolean;
  inputTestId?: string;
  buttonTestId?: string;
  onEscape?: () => void;
  onSent: (text: string) => void;
}) {
  const host = useHost();
  const client = useStrutClient();
  const qc = useQueryClient();
  const { sent: model } = useModelPick();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!autoFocus) return;
    const frame = requestAnimationFrame(() => ref.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [autoFocus]);

  const send = async () => {
    const prompt = text.trim();
    if (!prompt || busy) return;
    const conv = conversations.find((c) => c.id === session);
    setBusy(true);
    setErr(null);
    try {
      await client.run("run/launch", {
        workflow: ASSISTANT,
        input: { prompt, session, context: turnContext(new Date(), host.timeZone) },
        ...modelParams(conv?.agent ? "" : model),
      });
      await client.run("conversation/update", { session, seen: true }).catch(() => undefined);
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      setText("");
      onSent(prompt);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <input
          ref={ref}
          type="text"
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            } else if (e.key === "Escape" && onEscape) {
              e.preventDefault();
              onEscape();
            }
          }}
          placeholder={placeholder}
          aria-label={label}
          data-testid={inputTestId}
          className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none placeholder:text-muted-foreground/70 focus:border-foreground/30"
        />
        <button
          type="button"
          disabled={busy || !text.trim()}
          onClick={() => void send()}
          data-testid={buttonTestId}
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {busy && <Loader2 className="size-3 animate-spin" />}
          {submitLabel}
        </button>
      </div>
      {err && <Notice tone="error">{err}</Notice>}
    </div>
  );
}

function DeliverableTriageCard({
  item,
  conversations,
  onResolved,
}: {
  item: ForYouDeliverable;
  conversations: readonly ConversationListItem[];
  onResolved: (item: ForYouItem, note: string) => void;
}) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = item.deliverable;
  const artifact: ArtifactRef = {
    id: d.id,
    kind: d.kind,
    title: d.title,
    ...(d.label ? { label: d.label } : {}),
    ...(d.summary ? { summary: d.summary } : {}),
    ...(d.url ? { url: d.url } : {}),
    ...(d.app ? { app: d.app } : {}),
    ...(d.peer ? { peer: d.peer } : {}),
    ...(d.via ? { via: d.via } : {}),
    ...(d.job ? { job: d.job } : {}),
    ...(d.path ? { path: d.path } : {}),
  };

  const markReviewed = async () => {
    setBusy(true);
    setErr(null);
    try {
      await client.run("conversation/update", { session: item.session, seen: true });
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      onResolved(item, `Reviewed — ${item.title}`);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2.5">
      <ArtifactCard artifact={artifact} runs={EMPTY_RUNS} {...(item.job ? { job: item.job } : {})} conversation={item.session} preview />
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void markReviewed()}
          data-testid="triage-mark-reviewed"
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
          Mark reviewed
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setReplyOpen((o) => !o)}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
        >
          <MessageSquare className="size-3.5" />
          {replyOpen ? "Cancel" : "Reply"}
        </button>
      </div>
      {replyOpen && (
        <InlineThreadReply
          session={item.session}
          conversations={conversations}
          placeholder="Send a follow-up to Jamie and press Enter"
          label="Follow-up reply"
          submitLabel="Send"
          autoFocus
          onEscape={() => setReplyOpen(false)}
          onSent={(prompt) => {
            setReplyOpen(false);
            onResolved(item, `Sent follow-up — “${prompt}”`);
          }}
        />
      )}
      {err && <Notice tone="error">{err}</Notice>}
    </div>
  );
}

function QuestionTriageCard({
  item,
  conversations,
  onOpenChat,
  onResolved,
}: {
  item: ForYouQuestion;
  conversations: readonly ConversationListItem[];
  onOpenChat: (id: string, job?: string) => void;
  onResolved: (item: ForYouItem, note: string) => void;
}) {
  return (
    <div className="rounded-lg border bg-card text-card-foreground" data-testid="question-card">
      <div className="flex items-center gap-2 px-3 py-2.5">
        <HelpCircle className="size-3.5 shrink-0 text-amber-500" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{item.source}</span>
        <Pill tone="attention">Waiting on you</Pill>
      </div>
      <div className="border-t px-3 py-2.5 text-sm text-foreground">{item.title}</div>
      <div className="border-t px-3 py-2.5">
        {item.secret ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              Jamie needs secret <code className="font-mono text-foreground">{item.secret}</code> before continuing.
            </span>
            <button
              type="button"
              onClick={() => onOpenChat(item.session, item.job)}
              className="inline-flex h-8 items-center rounded-md bg-foreground px-3 text-xs font-medium text-background hover:opacity-90"
            >
              Open chat to add secret
            </button>
          </div>
        ) : (
          <InlineThreadReply
            session={item.session}
            conversations={conversations}
            placeholder="Type your answer and press Enter"
            label="Answer Jamie"
            submitLabel="Send answer"
            inputTestId="triage-question-input"
            buttonTestId="triage-question-send"
            onSent={(prompt) => onResolved(item, `Replied “${prompt}”`)}
          />
        )}
      </div>
    </div>
  );
}
