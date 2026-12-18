// Right-hand split-pane triage detail panel for Jamie's "For you" inbox:
// renders real pull requests, proposals/approvals, inline artifact previews
// (HTML documents, screenshots, playable walkthroughs, videos, tables, apps),
// and paused questions with explicit, real actions — no fake snooze/dismiss.
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AppWindow,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  Clock,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  Loader2,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
  Wrench,
  X,
} from "lucide-react";
import { useHost, useStrutClient } from "@strut/kit";
import { ArtifactView, SheetView, WalkthroughPlayer } from "strut/views";
import { cn } from "@/lib/utils";
import { servedFile } from "../lib/artifacts";
import { modelParams, sendRefusal, turnContext } from "../lib/chat";
import {
  deliverableTabHref,
  forYouSourceLabel,
  isUnifiedDiffText,
  prExternalLabel,
  type ForYouApproval,
  type ForYouDeliverable,
  type ForYouItem,
  type ForYouPr,
  type ForYouQuestion,
} from "../lib/inbox";
import { canFix, canMerge, checksLine, fixPrompt, mergeBlock, prPill } from "../lib/pr";
import { ADMIN_MUST_APPROVE, acceptLook, conceptProposalTarget, stepLabel, waitingFor } from "../lib/proposals";
import type { CardField, ConversationListItem, Proposal } from "../lib/types";
import { ASSISTANT, jobViewQuery, useModelPick, useNow } from "../hooks";
import { useJobRun } from "./ArtifactCard";
import { CaptchaCard } from "./CaptchaCard";
import { ConceptTreePreview } from "./ConceptTreePreview";
import { Markdown } from "./Markdown";
import { prQueryKey, usePullRequest } from "./PullRequestCard";
import { RequirementsCard } from "./RequirementsCard";
import { Notice, errorText } from "./bits";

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

const CHECK_ICON = {
  failed: <CircleX className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />,
  running: <CircleDashed className="size-3.5 shrink-0 animate-spin text-amber-600 [animation-duration:3s]" />,
  passed: <CircleCheck className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />,
  skipped: <CircleMinus className="size-3.5 shrink-0 text-muted-foreground" />,
};

const said = (err: unknown) => errorText(err).replace(/^[a-z_]+: /, "");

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
  const [detailsOpen, setDetailsOpen] = useState(false);

  // Reset folded sections whenever the selected item changes.
  useEffect(() => {
    setDetailsOpen(false);
  }, [item.id]);

  const sourceLabel = forYouSourceLabel(item, conversations, now, host.timeZone);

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
          <button
            type="button"
            disabled={pendingCount <= 1}
            onClick={onPrev}
            title="Previous item (↑)"
            aria-label="Previous item"
            data-testid="triage-prev"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
          >
            <ChevronUp className="size-4" />
          </button>
          <button
            type="button"
            disabled={pendingCount <= 1}
            onClick={onNext}
            title="Next item (↓)"
            aria-label="Next item"
            data-testid="triage-next"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
          >
            <ChevronDown className="size-4" />
          </button>
          <button
            type="button"
            onClick={onClose}
            title="Close panel (Esc)"
            aria-label="Close panel"
            data-testid="triage-close"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
      </div>

      <div className={cn("jamie-triage-card", switching && "opacity-40")} data-testid="triage-card">
        {item.kind === "pr" && (
          <PrTriageBody
            item={item}
            detailsOpen={detailsOpen}
            onToggleDetails={() => setDetailsOpen((o) => !o)}
            onResolved={onResolved}
          />
        )}
        {item.kind === "approval" && (
          <ApprovalTriageBody
            item={item}
            isAdmin={isAdmin}
            detailsOpen={detailsOpen}
            onToggleDetails={() => setDetailsOpen((o) => !o)}
            onResolved={onResolved}
          />
        )}
        {item.kind === "deliverable" && (
          <DeliverableTriageBody
            item={item}
            conversations={conversations}
            detailsOpen={detailsOpen}
            onToggleDetails={() => setDetailsOpen((o) => !o)}
            onOpenChat={onOpenChat}
            onResolved={onResolved}
          />
        )}
        {item.kind === "question" && (
          <QuestionTriageBody
            item={item}
            conversations={conversations}
            detailsOpen={detailsOpen}
            onToggleDetails={() => setDetailsOpen((o) => !o)}
            onOpenChat={onOpenChat}
            onResolved={onResolved}
          />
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

// ── Shared chrome inside the triage card ────────────────────────────────────

function TriageHead({ title, pill, urgent = false }: { title: string; pill: string; urgent?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <h2 className="m-0 text-[18px] font-semibold leading-[1.3] tracking-[-0.02em] text-foreground break-words">
        {title}
      </h2>
      <span
        className={cn(
          "inline-flex h-6 shrink-0 items-center rounded-full border px-2.5 text-[11.5px] font-medium whitespace-nowrap",
          urgent
            ? "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300"
            : "border-border bg-muted/50 text-muted-foreground",
        )}
      >
        {pill}
      </span>
    </div>
  );
}

function DetailsSection({
  open,
  onToggle,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="mt-4 border-t border-border/70 pt-3.5">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        data-testid="triage-details-toggle"
        className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <ChevronRight className={cn("size-3.5 transition-transform duration-150", open && "rotate-90")} />
        <span>Details</span>
      </button>
      <div className="triage-details-wrap" data-open={open ? "true" : undefined}>
        <div className="triage-details-inner">
          <div className="pt-2.5 text-xs leading-relaxed text-muted-foreground" data-testid="triage-details-body">
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

// ── 1. Pull Request triage body ─────────────────────────────────────────────

function PrTriageBody({
  item,
  detailsOpen,
  onToggleDetails,
  onResolved,
}: {
  item: ForYouPr;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onResolved: (item: ForYouItem, note: string) => void;
}) {
  const host = useHost();
  const client = useStrutClient();
  const qc = useQueryClient();
  const { sent: model } = useModelPick();
  const status = usePullRequest(item.pr);
  const s = status.data ?? item.status;
  const [fixSent, setFixSent] = useState(false);

  const jobView = useQuery({
    ...jobViewQuery(client, item.job),
    enabled: !!item.job,
    staleTime: 10_000,
  });

  const merge = useMutation({
    mutationFn: () =>
      client.run("git/merge-pull-request", {
        url: item.pr.url,
        ...(s?.headSha ? { sha: s.headSha } : {}),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: prQueryKey(item.pr) });
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      onResolved(item, `Merged ${item.repoRef}`);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: prQueryKey(item.pr) });
    },
  });

  const fix = useMutation({
    mutationFn: () =>
      client.run("run/launch", {
        workflow: jobView.data?.workflow ?? "job",
        job: item.job,
        input: { prompt: fixPrompt(s!) },
        ...modelParams(model),
        ...(item.session ? { conversation: item.session } : {}),
      }),
    onSuccess: () => {
      setFixSent(true);
      void qc.invalidateQueries({ queryKey: jobViewQuery(client, item.job).queryKey });
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
    },
  });

  const title = s?.title ?? item.title;
  const pill = prPill(s?.state);
  const block = s ? mergeBlock(s) : null;
  const mergeReady = !!s && canMerge(s) && !block;
  const checkSummary = s ? checksLine(s.counts) : "";
  const externalLabel = prExternalLabel(item.pr.url);

  return (
    <>
      <TriageHead title={title} pill={pill.label} urgent={s?.counts.failed ? true : s?.mergeable === false} />
      <p className="mt-2 mb-4 text-[13.5px] leading-relaxed text-muted-foreground">
        {s?.state === "open" && s.mergeable === false
          ? `Has conflicts with ${s.base}.`
          : checkSummary
            ? `${item.repoRef} · ${checkSummary}.`
            : `${item.repoRef} · ${item.detail}.`}
      </p>

      <div className="jamie-triage-embed p-3.5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <GitPullRequest className="size-3.5 shrink-0 text-emerald-500" />
            <span className="truncate font-mono">{item.repoRef}</span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className="inline-flex h-[22px] items-center rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
              {pill.label}
            </span>
            <button
              type="button"
              onClick={() => void status.refetch()}
              disabled={status.isFetching}
              title="Refresh pull request"
              aria-label="Refresh pull request"
              className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              <RefreshCw className={cn("size-3", status.isFetching && "animate-spin")} />
            </button>
          </div>
        </div>

        <p className="m-0 mb-2.5 text-[13.5px] font-medium leading-snug text-foreground">{title}</p>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {s && (
            <span className="inline-flex items-center gap-1.5">
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  s.counts.failed ? "bg-amber-500" : s.counts.running ? "bg-sky-500" : "bg-emerald-500",
                )}
              />
              <span>{checkSummary || "No checks reported"}</span>
            </span>
          )}
          {s?.author && <span>{s.author}</span>}
          {s?.head && s?.base && (
            <span className="font-mono text-[11px]">
              {s.head} → {s.base}
            </span>
          )}
          {!s && status.isPending && <span>Reading pull request status…</span>}
        </div>

        {status.isError && !s && (
          <div className="mt-2.5 border-t border-border/60 pt-2.5">
            <Notice>{said(status.error)}</Notice>
          </div>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {s && canMerge(s) && (
          <button
            type="button"
            disabled={merge.isPending || !!block}
            onClick={() => merge.mutate()}
            title={block ?? undefined}
            data-testid="triage-pr-merge"
            className={cn(
              "inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] px-4 text-[13.5px] font-medium transition-opacity disabled:opacity-50",
              mergeReady
                ? "bg-foreground text-background hover:opacity-90"
                : "cursor-not-allowed border border-border bg-muted text-muted-foreground",
            )}
          >
            {merge.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <GitMerge className="size-3.5" />}
            {merge.isPending ? "Merging…" : block ? `Merge · ${block}` : "Merge pull request"}
          </button>
        )}

        <a
          href={item.pr.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            e.preventDefault();
            void host.openLink(item.pr.url);
          }}
          data-testid="triage-pr-external-link"
          className={cn(
            "inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] px-3.5 text-[13.5px] font-medium no-underline transition-colors",
            mergeReady
              ? "border border-border bg-transparent text-foreground hover:bg-muted"
              : "bg-foreground text-background hover:opacity-90",
          )}
        >
          <ExternalLink className="size-3.5" />
          {externalLabel}
        </a>

        {s && item.job && canFix(s) && (
          <button
            type="button"
            disabled={fix.isPending || fixSent}
            onClick={() => fix.mutate()}
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-border px-3.5 text-[13.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            <Wrench className="size-3.5" />
            {fixSent ? "Asked Jamie to fix" : fix.isPending ? "Asking…" : "Ask Jamie to fix"}
          </button>
        )}
      </div>

      {merge.isError && (
        <div className="mt-3">
          <Notice tone="error">{said(merge.error)}</Notice>
        </div>
      )}
      {fix.isError && (
        <div className="mt-3">
          <Notice tone="error">
            {sendRefusal(errorText(fix.error)).kind === "busy" ? "The job is still working — try again in a minute." : said(fix.error)}
          </Notice>
        </div>
      )}

      <DetailsSection open={detailsOpen} onToggle={onToggleDetails}>
        <div className="space-y-3">
          {s && s.checks.length > 0 && (
            <div>
              <div className="mb-1.5 font-medium text-foreground">Checks ({checkSummary})</div>
              <ul className="space-y-1">
                {s.checks.map((c) => (
                  <li key={c.name} className="flex items-center gap-1.5">
                    {CHECK_ICON[c.status]}
                    {c.url ? (
                      <a
                        href={c.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => {
                          e.preventDefault();
                          void host.openLink(c.url!);
                        }}
                        className="min-w-0 truncate text-foreground/90 hover:underline"
                      >
                        {c.name}
                      </a>
                    ) : (
                      <span className="min-w-0 truncate text-foreground/90">{c.name}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {s?.body && (
            <div>
              <div className="mb-1 font-medium text-foreground">Description</div>
              <Markdown text={s.body} className="text-xs" />
            </div>
          )}
          {!s?.checks.length && !s?.body && <div>Pull request URL: {item.pr.url}</div>}
        </div>
      </DetailsSection>
    </>
  );
}

// ── 2. Approval / Proposal triage body ──────────────────────────────────────

function DiffBlock({ text }: { text: string }) {
  return (
    <div className="max-h-60 overflow-auto py-2 font-mono text-[11.5px] leading-relaxed">
      {text.split("\n").map((line, i) => {
        const tone = line.startsWith("+") && !line.startsWith("+++")
          ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
          : line.startsWith("-") && !line.startsWith("---")
            ? "bg-rose-500/12 text-rose-700 dark:text-rose-300"
            : line.startsWith("@@")
              ? "text-sky-700 dark:text-sky-300"
              : "text-muted-foreground";
        return (
          <div key={i} className={cn("whitespace-pre-wrap break-words px-3.5 py-px", tone)}>
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

function ProposalFields({ fields }: { fields: readonly CardField[] }) {
  const diffFields = fields.filter((f) => f.kind === "code" && isUnifiedDiffText(f.value));
  const regularFields = fields.filter((f) => !(f.kind === "code" && isUnifiedDiffText(f.value)));
  return (
    <div className="space-y-3">
      {regularFields.length > 0 && (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-3.5 gap-y-1.5 p-3.5 text-xs">
          {regularFields.map((f, i) => (
            <div key={i} className="contents">
              <dt className={cn("font-medium text-muted-foreground", f.danger && "text-rose-600 dark:text-rose-400")}>
                {f.label}
              </dt>
              <dd className="min-w-0 whitespace-pre-wrap break-words text-foreground">
                {f.kind === "markdown" ? (
                  <Markdown text={f.value} className="text-xs" />
                ) : f.kind === "code" ? (
                  <code className="whitespace-pre-wrap font-mono text-[11px]">{f.value}</code>
                ) : (
                  f.value
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {diffFields.map((f, i) => (
        <div key={i} className={cn(regularFields.length > 0 && "border-t border-border/70")}>
          <div className="flex items-center justify-between border-b border-border/60 bg-muted/35 px-3.5 py-1.5 text-[11px] text-muted-foreground">
            <span className="font-medium">{f.label}</span>
            <span>Unified diff</span>
          </div>
          <DiffBlock text={f.value} />
        </div>
      ))}
    </div>
  );
}

function ApprovalTriageBody({
  item,
  isAdmin,
  detailsOpen,
  onToggleDetails,
  onResolved,
}: {
  item: ForYouApproval;
  isAdmin: boolean;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onResolved: (item: ForYouItem, note: string) => void;
}) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const key = ["assistant", "proposal", item.proposal.id];
  const live = useQuery({
    queryKey: key,
    queryFn: () => client.run<Proposal>("proposal/get", { id: item.proposal.id }),
    staleTime: 10_000,
    retry: false,
  });
  const [deciding, setDeciding] = useState<"accept" | "reject" | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const p = live.data;
  const card = p?.card ?? item.proposal.card;
  const title = card?.title ?? p?.title ?? item.title;
  const summary = card?.summary ?? p?.summary ?? item.proposal.summary;
  const rationale = p?.rationale ?? item.proposal.rationale;
  const step = p?.step ?? item.proposal.step;
  const fields = card?.fields ?? [];
  const accept = acceptLook(p?.approver ?? item.proposal.approver, p?.viewer ?? (isAdmin ? { decides: true, admin: true } : undefined));
  const others = p?.viewer?.decides === false;
  const conceptTarget = conceptProposalTarget(step, p?.input, { resultOutput: p?.result?.output, edits: p?.decision?.edits });

  const decide = async (action: "accept" | "reject") => {
    setDeciding(action);
    setErr(null);
    try {
      const out = await client.run<Proposal>("proposal/decide", { id: item.proposal.id, action });
      qc.setQueryData(key, out);
      void qc.invalidateQueries({ queryKey: ["assistant", "proposals"] });
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      if (step.startsWith("knowledge/") || step === "graph/create-triplet") {
        void qc.invalidateQueries({ queryKey: ["strut", "concept-tree"] });
      }
      if (action === "accept" && out.status === "failed") {
        setErr(out.result?.error ?? "Failed to apply proposal.");
        return;
      }
      onResolved(item, action === "accept" ? `Approved — ${title}` : `Rejected — ${title}`);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setDeciding(null);
    }
  };

  return (
    <>
      <TriageHead title={title} pill={accept === "admin" ? "Admin required" : "Approval"} urgent />
      {summary && <p className="mt-2 mb-4 text-[13.5px] leading-relaxed text-muted-foreground">{summary}</p>}

      {(fields.length > 0 || conceptTarget || live.isPending) && (
        <div className="jamie-triage-embed">
          {conceptTarget && (
            <div className="border-b border-border/60 p-3">
              <ConceptTreePreview target={conceptTarget} status={p?.status ?? item.proposal.status} />
            </div>
          )}
          {fields.length > 0 ? (
            <ProposalFields fields={fields} />
          ) : live.isPending ? (
            <div className="p-3.5 text-xs text-muted-foreground">Loading proposal details…</div>
          ) : null}
        </div>
      )}

      {others ? (
        <p className="mt-4 flex items-center gap-1.5 text-xs text-muted-foreground">
          <ShieldCheck className="size-3.5" />
          {accept === "admin" ? ADMIN_MUST_APPROVE : waitingFor(p?.by?.actor)}
        </p>
      ) : (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {accept === "admin" ? (
            <span className="inline-flex h-9 items-center gap-1.5 rounded-[9px] border border-border bg-muted/50 px-3 text-xs text-muted-foreground">
              <ShieldCheck className="size-3.5" />
              {ADMIN_MUST_APPROVE}
            </span>
          ) : (
            <button
              type="button"
              disabled={deciding !== null}
              onClick={() => void decide("accept")}
              data-testid="triage-approve"
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] bg-foreground px-4 text-[13.5px] font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {deciding === "accept" && <Loader2 className="size-3.5 animate-spin" />}
              {card?.actions.accept ?? "Approve"}
            </button>
          )}
          <button
            type="button"
            disabled={deciding !== null}
            onClick={() => void decide("reject")}
            data-testid="triage-reject"
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-border px-4 text-[13.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            {deciding === "reject" && <Loader2 className="size-3.5 animate-spin" />}
            {card?.actions.reject ?? "Reject"}
          </button>
        </div>
      )}

      {err && (
        <div className="mt-3">
          <Notice tone="error">{err}</Notice>
        </div>
      )}

      <DetailsSection open={detailsOpen} onToggle={onToggleDetails}>
        <div className="space-y-2">
          {rationale && (
            <div>
              <span className="font-medium text-foreground">Why: </span>
              {rationale}
            </div>
          )}
          <div>
            <span className="font-medium text-foreground">Action: </span>
            {stepLabel(step)} <span className="font-mono text-[11px]">({step})</span>
          </div>
          {p?.input != null && typeof p.input === "object" && Object.keys(p.input as Record<string, unknown>).length > 0 ? (
            <pre className="max-h-40 overflow-auto rounded-md border border-border/70 bg-muted/35 p-2.5 font-mono text-[11px] text-foreground/90">
              {JSON.stringify(p.input, null, 2)}
            </pre>
          ) : null}
        </div>
      </DetailsSection>
    </>
  );
}

// ── 3. Deliverable / Artifact triage body ───────────────────────────────────

function DeliverablePreview({ item }: { item: ForYouDeliverable }) {
  const d = item.deliverable;
  const host = useHost();
  const served = d.url ? servedFile(d.url) : null;
  const jobId = d.job ?? (served && "job" in served ? served.job : undefined);
  const foundRun = useJobRun(jobId, d.url);
  const relPath =
    d.kind === "walkthrough" && served && !served.rel.endsWith("walkthrough.json")
      ? `${served.rel.replace(/\/+$/, "")}/walkthrough.json`
      : (served?.rel ?? d.path);

  // Published app deliverable
  if (d.app?.name || d.kind === "app") {
    return (
      <div className="jamie-triage-embed flex items-center gap-3 p-4">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-sky-500/12 text-sky-600 dark:text-sky-400">
          <AppWindow className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-foreground">{d.title}</div>
          <div className="truncate text-xs text-muted-foreground">{d.app?.name ?? "Published app"}</div>
        </div>
        {item.openHref && (
          <button
            type="button"
            onClick={() => void host.openLink(item.openHref!)}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-medium text-foreground hover:bg-muted"
          >
            Open app
          </button>
        )}
      </div>
    );
  }

  // Requirements card or Captcha
  if (d.kind === "prd" && jobId && relPath) {
    return (
      <div className="jamie-triage-embed p-3">
        <RequirementsCard
          artifact={{ id: d.id, kind: d.kind, title: d.title, ...(d.url ? { url: d.url } : {}) }}
          job={jobId}
          path={relPath}
          {...(foundRun.data ? { run: foundRun.data } : {})}
          conversation={item.session}
        />
      </div>
    );
  }
  if (d.kind === "captcha" && jobId && relPath) {
    return (
      <div className="jamie-triage-embed p-3">
        <CaptchaCard
          title={d.title}
          job={jobId}
          path={relPath}
          {...(foundRun.data ? { run: foundRun.data } : {})}
          conversation={item.session}
        />
      </div>
    );
  }

  // Served file preview inline through `strut/views` (`ArtifactView` / `SheetView`)
  if (served && relPath) {
    const run = foundRun.data;
    const tabHref = deliverableTabHref(item.openHref, item.external);
    return (
      <div className="jamie-triage-embed" data-testid="triage-artifact-preview" data-visual-kind={item.visualKind}>
        <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/35 px-3 py-2 text-[11.5px] text-muted-foreground">
          <span className="min-w-0 truncate">
            {item.kindLabel}
            <span className="mx-1.5 opacity-50">·</span>
            <span className="font-mono text-[11px]">{relPath}</span>
          </span>
          <div className="flex shrink-0 items-center gap-2">
            {item.openHref && (
              <button
                type="button"
                onClick={() => void host.openLink(item.openHref!)}
                className="text-[11.5px] font-medium text-muted-foreground hover:text-foreground hover:underline"
              >
                Open full
              </button>
            )}
            {tabHref && (
              <button
                type="button"
                onClick={() => void host.openLink(tabHref)}
                title="Open in a new tab"
                aria-label={`Open ${d.title} in a new tab`}
                className="inline-flex items-center gap-1 text-[11.5px] font-medium text-muted-foreground hover:text-foreground hover:underline"
              >
                <ExternalLink className="size-3" />
                New tab
              </button>
            )}
          </div>
        </div>
        <div className={cn("p-3", (item.visualKind === "html" || item.visualKind === "document") && "max-h-[44vh] overflow-y-auto")}>
          {!run ? (
            foundRun.isPending ? (
              <div className="py-6 text-center text-xs text-muted-foreground">Loading preview…</div>
            ) : (
              <Notice>Preview unavailable inline — open the full deliverable to view it.</Notice>
            )
          ) : item.visualKind === "walkthrough" ? (
            <WalkthroughPlayer workflow={run.workflow} runId={run.runId} path={relPath} mode="compact" />
          ) : item.visualKind === "table" ? (
            <SheetView workflow={run.workflow} runId={run.runId} path={relPath} maxHeight="44vh" />
          ) : (
            <ArtifactView
              workflow={run.workflow}
              runId={run.runId}
              path={relPath}
              title={d.title}
            />
          )}
        </div>
      </div>
    );
  }

  return null;
}

function DeliverableTriageBody({
  item,
  conversations,
  detailsOpen,
  onToggleDetails,
  onOpenChat,
  onResolved,
}: {
  item: ForYouDeliverable;
  conversations: readonly ConversationListItem[];
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onOpenChat: (id: string, job?: string) => void;
  onResolved: (item: ForYouItem, note: string) => void;
}) {
  const host = useHost();
  const client = useStrutClient();
  const qc = useQueryClient();
  const { sent: model } = useModelPick();
  const [busy, setBusy] = useState<"review" | "reply" | null>(null);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const replyRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setReplyOpen(false);
    setReplyText("");
    setErr(null);
  }, [item.id]);

  useEffect(() => {
    if (!replyOpen) return;
    const frame = requestAnimationFrame(() => replyRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [replyOpen]);

  const markReviewed = async () => {
    setBusy("review");
    setErr(null);
    try {
      await client.run("conversation/update", { session: item.session, seen: true });
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      onResolved(item, `Reviewed — ${item.title}`);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const sendFollowUp = async () => {
    const prompt = replyText.trim();
    if (!prompt) return;
    const conv = conversations.find((c) => c.id === item.session);
    setBusy("reply");
    setErr(null);
    try {
      await client.run("run/launch", {
        workflow: ASSISTANT,
        input: {
          prompt,
          session: item.session,
          context: turnContext(new Date(), host.timeZone),
        },
        ...modelParams(conv?.agent ? "" : model),
      });
      await client.run("conversation/update", { session: item.session, seen: true }).catch(() => undefined);
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      setReplyText("");
      setReplyOpen(false);
      onResolved(item, `Sent follow-up — “${prompt}”`);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const tabHref = deliverableTabHref(item.openHref, item.external);

  return (
    <>
      <TriageHead title={item.title} pill={item.kindLabel} />
      {item.deliverable.summary && (
        <p className="mt-2 mb-4 text-[13.5px] leading-relaxed text-muted-foreground">{item.deliverable.summary}</p>
      )}
      {!item.deliverable.summary && <div className="mb-3" />}

      <DeliverablePreview item={item} />

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void markReviewed()}
          data-testid="triage-mark-reviewed"
          className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] bg-foreground px-4 text-[13.5px] font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {busy === "review" ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
          Mark reviewed
        </button>
        {item.openHref ? (
          <button
            type="button"
            onClick={() => void host.openLink(item.openHref!)}
            data-testid="triage-open-full"
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-border px-3.5 text-[13.5px] font-medium text-foreground transition-colors hover:bg-muted"
          >
            <ExternalLink className="size-3.5" />
            Open full
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onOpenChat(item.session, item.job)}
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-border px-3.5 text-[13.5px] font-medium text-foreground transition-colors hover:bg-muted"
          >
            Open chat
          </button>
        )}
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => setReplyOpen((o) => !o)}
          className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] border border-border px-3.5 text-[13.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
        >
          <MessageSquare className="size-3.5" />
          {replyOpen ? "Cancel" : "Reply"}
        </button>
      </div>

      {replyOpen && (
        <div className="mt-3 flex items-center gap-2 border-t border-border/60 pt-3">
          <input
            ref={replyRef}
            type="text"
            value={replyText}
            disabled={busy === "reply"}
            onChange={(e) => setReplyText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void sendFollowUp();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setReplyOpen(false);
              }
            }}
            placeholder="Send a follow-up to Jamie and press Enter"
            aria-label="Follow-up reply"
            className="h-9 min-w-0 flex-1 rounded-[9px] border border-border bg-background px-3 text-[13px] text-foreground outline-none placeholder:text-muted-foreground/70 focus:border-foreground/30"
          />
          <button
            type="button"
            disabled={busy === "reply" || !replyText.trim()}
            onClick={() => void sendFollowUp()}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[9px] bg-foreground px-3.5 text-[13px] font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {busy === "reply" && <Loader2 className="size-3.5 animate-spin" />}
            Send
          </button>
        </div>
      )}

      {err && (
        <div className="mt-3">
          <Notice tone="error">{err}</Notice>
        </div>
      )}

      <DetailsSection open={detailsOpen} onToggle={onToggleDetails}>
        <div className="space-y-1.5">
          {item.deliverable.path && (
            <div>
              <span className="font-medium text-foreground">File: </span>
              <span className="font-mono text-[11px]">{item.deliverable.path}</span>
            </div>
          )}
          <div>
            <span className="font-medium text-foreground">Type: </span>
            {item.kindLabel}
          </div>
          {tabHref && (
            <div>
              <button
                type="button"
                onClick={() => void host.openLink(tabHref)}
                className="text-foreground underline underline-offset-2 hover:opacity-80"
              >
                Open in a new tab
              </button>
            </div>
          )}
        </div>
      </DetailsSection>
    </>
  );
}

// ── 4. Paused Question triage body ──────────────────────────────────────────

function QuestionTriageBody({
  item,
  conversations,
  detailsOpen,
  onToggleDetails,
  onOpenChat,
  onResolved,
}: {
  item: ForYouQuestion;
  conversations: readonly ConversationListItem[];
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onOpenChat: (id: string, job?: string) => void;
  onResolved: (item: ForYouItem, note: string) => void;
}) {
  const host = useHost();
  const client = useStrutClient();
  const qc = useQueryClient();
  const { sent: model } = useModelPick();
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setAnswer("");
    setErr(null);
  }, [item.id]);

  const sendAnswer = async () => {
    const text = answer.trim();
    if (!text) return;
    const conv = conversations.find((c) => c.id === item.session);
    setBusy(true);
    setErr(null);
    try {
      await client.run("run/launch", {
        workflow: ASSISTANT,
        input: {
          prompt: text,
          session: item.session,
          context: turnContext(new Date(), host.timeZone),
        },
        ...modelParams(conv?.agent ? "" : model),
      });
      await client.run("conversation/update", { session: item.session, seen: true }).catch(() => undefined);
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      setAnswer("");
      onResolved(item, `Replied “${text}”`);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <TriageHead title={item.title} pill="Waiting on you" urgent />
      <p className="mt-2 mb-4 text-[13.5px] leading-relaxed text-muted-foreground">{item.source}</p>

      <div className="jamie-triage-embed p-4">
        {item.secret ? (
          <div className="space-y-3">
            <p className="m-0 text-[13px] leading-relaxed text-muted-foreground">
              Jamie needs the secret <code className="font-mono text-foreground">{item.secret}</code> before this run can continue. Open the chat to store it securely.
            </p>
            <button
              type="button"
              onClick={() => onOpenChat(item.session, item.job)}
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] bg-foreground px-4 text-[13.5px] font-medium text-background transition-opacity hover:opacity-90"
            >
              Open chat to add secret
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <input
              ref={inputRef}
              type="text"
              value={answer}
              disabled={busy}
              onChange={(e) => setAnswer(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void sendAnswer();
                }
              }}
              placeholder="Type your answer and press Enter"
              aria-label="Answer Jamie"
              data-testid="triage-question-input"
              className="h-9 min-w-0 flex-1 rounded-[9px] border border-border bg-background px-3 text-[13.5px] text-foreground outline-none placeholder:text-muted-foreground/70 focus:border-foreground/30"
            />
            <button
              type="button"
              disabled={busy || !answer.trim()}
              onClick={() => void sendAnswer()}
              data-testid="triage-question-send"
              className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-[9px] bg-foreground px-4 text-[13.5px] font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              Send answer
            </button>
          </div>
        )}
      </div>

      {err && (
        <div className="mt-3">
          <Notice tone="error">{err}</Notice>
        </div>
      )}

      <DetailsSection open={detailsOpen} onToggle={onToggleDetails}>
        <div className="space-y-1.5">
          <div>
            <span className="font-medium text-foreground">From: </span>
            {item.source}
          </div>
          <div>
            <button
              type="button"
              onClick={() => onOpenChat(item.session, item.job)}
              className="text-foreground underline underline-offset-2 hover:opacity-80"
            >
              Open full conversation
            </button>
          </div>
        </div>
      </DetailsSection>
    </>
  );
}
