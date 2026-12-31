// A pull request a job made (Hive's `pullRequest.tsx` panel and row): its
// state, branches and checks as its forge has them now
// (`git/pull-request-status`, the forge's step for its host, read with the
// viewer's own token, again every 30 s while it is open), its description
// folded, and its real actions — Merge (`git/merge-pull-request`), Fix
// conflicts / Fix failing checks (the job's next turn), and Open on GitHub
// (new tab). Reused directly in both conversation threads and For you triage.
import { createContext, useEffect, useRef, useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, CircleCheck, CircleDashed, CircleMinus, CircleX, ExternalLink, GitMerge, GitPullRequest, Loader2, RefreshCw, Wrench } from "lucide-react";
import { useHost, useStrutClient } from "@strut/kit";
import { cn } from "@/lib/utils";
import { isJobRunning } from "../lib/jobs";
import { canFix, canMerge, checksLine, fixLabel, fixPrompt, mergeBlock, prExternalLabel, prFixState, prIconColor, prKey, prLive, prPill, prRefetchInterval, type PrRef, type PrStatus } from "../lib/pr";
import { modelParams, sendRefusal } from "../lib/chat";
import { jobViewQuery, useModelPick } from "../hooks";
import type { ConversationPr } from "../lib/types";
import { Markdown } from "./Markdown";
import { Notice, OpenInJamie, Pill, errorText } from "./bits";
import { useOpenInJamie } from "../viewer";

/** The cards the thread shows once (`threadCardKey`: a pull request, a
 *  Requirements card), each with the turn that shows it (its newest mention)
 *  and how many turns named it (`threadCards`). */
export const ThreadCards = createContext<ReadonlyMap<string, { runId: string; count: number }>>(new Map());

/** How often an open pull request is read again (Hive's). */
const LIVE_MS = 30_000;
/** How often an open pull request in the sidebar is refreshed in the background. */
const SIDEBAR_LIVE_MS = 120_000;

export const prQueryKey = (pr: Pick<PrRef, "url">) => ["jamie", "pr", prKey(pr)] as const;

export function usePullRequest(pr: PrRef) {
  const client = useStrutClient();
  return useQuery({
    queryKey: prQueryKey(pr),
    queryFn: () => client.run<PrStatus>("git/pull-request-status", { url: pr.url }),
    staleTime: 15_000,
    refetchInterval: (q) => prRefetchInterval(q.state, LIVE_MS),
    refetchOnWindowFocus: (q) => prRefetchInterval(q.state, LIVE_MS) !== false,
  });
}

/** Live PR statuses for a list of PRs (e.g. a sidebar row or For you list),
 *  sharing the React Query cache with `PullRequestCard`. */
export function usePullRequestStatuses(prs: readonly ConversationPr[]): ReadonlyMap<string, PrStatus | undefined> {
  const client = useStrutClient();
  const unique: ConversationPr[] = [];
  const seen = new Set<string>();
  for (const p of prs) {
    const k = prKey(p);
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(p);
  }
  const results = useQueries({
    queries: unique.map((p) => ({
      queryKey: prQueryKey(p),
      queryFn: () => client.run<PrStatus>("git/pull-request-status", { url: p.url }),
      staleTime: (q: { state: { data?: PrStatus } }) => (q.state.data && !prLive(q.state.data.state) ? Infinity : 60_000),
      refetchInterval: (q: { state: { error: unknown; data?: PrStatus } }) => prRefetchInterval(q.state, SIDEBAR_LIVE_MS),
    })),
  });
  const map = new Map<string, PrStatus | undefined>();
  for (let i = 0; i < unique.length; i++) {
    const p = unique[i]!;
    map.set(prKey(p), results[i]?.data);
  }
  return map;
}

/** A step's refusal as a person reads it: its code left out. */
const said = (err: unknown) => errorText(err).replace(/^[a-z_]+: /, "");

const CHECK_ICON = {
  failed: <CircleX className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />,
  running: <CircleDashed className="size-3.5 shrink-0 animate-spin text-amber-600 [animation-duration:3s]" />,
  passed: <CircleCheck className="size-3.5 shrink-0 text-emerald-600" />,
  skipped: <CircleMinus className="size-3.5 shrink-0 text-muted-foreground" />,
};

export function PullRequestCard({
  pr,
  title,
  job,
  conversation,
  onMerged,
  onFixed,
}: {
  pr: PrRef;
  title?: string;
  job?: string;
  conversation?: string;
  onMerged?: () => void;
  onFixed?: (label: string) => void;
}) {
  const host = useHost();
  const client = useStrutClient();
  const { sent: model } = useModelPick();
  const qc = useQueryClient();
  const status = usePullRequest(pr);
  const s = status.data;
  const [described, setDescribed] = useState(false);
  const [fixSent, setFixSent] = useState(false);
  const jobView = useQuery({
    ...jobViewQuery(client, job ?? ""),
    enabled: !!job,
    staleTime: 10_000,
    refetchInterval: (q) => (isJobRunning(q.state.data) || fixSent ? 5_000 : false),
  });
  const jobRunning = isJobRunning(jobView.data);
  const key = prKey(pr);
  const wasJobRunning = useRef(jobRunning);
  useEffect(() => {
    if (jobRunning && fixSent) setFixSent(false);
    if (wasJobRunning.current !== jobRunning) {
      if (!jobRunning) void qc.invalidateQueries({ queryKey: ["jamie", "pr", key] });
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
    }
    wasJobRunning.current = jobRunning;
  }, [jobRunning, fixSent, qc, key]);
  const openInJamie = useOpenInJamie();
  const merge = useMutation({
    mutationFn: () => client.run("git/merge-pull-request", { url: pr.url, ...(s?.headSha ? { sha: s.headSha } : {}) }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      onMerged?.();
    },
    onSettled: () => qc.invalidateQueries({ queryKey: prQueryKey(pr) }),
  });
  const fix = useMutation({
    mutationFn: () =>
      client.run("run/launch", {
        workflow: jobView.data?.workflow ?? "job",
        job,
        input: { prompt: fixPrompt(s!) },
        ...modelParams(model),
        ...(conversation ? { conversation } : {}),
      }),
    onSuccess: () => {
      setFixSent(true);
      if (job) void qc.invalidateQueries({ queryKey: jobViewQuery(client, job).queryKey });
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      onFixed?.(s ? fixLabel(s) : "Fix");
    },
    onError: () => {
      if (job) void qc.invalidateQueries({ queryKey: jobViewQuery(client, job).queryKey });
    },
  });
  const pill = prPill(s?.state);
  const line = s ? checksLine(s.counts) : "";
  const block = s ? mergeBlock(s) : null;
  const fixState = s ? prFixState(s, { pending: fix.isPending, sent: fixSent, jobRunning }) : null;
  const externalLabel = prExternalLabel(pr.url);
  const openExternal = (e: React.MouseEvent) => {
    e.preventDefault();
    void host.openLink(pr.url);
  };

  return (
    <div className="rounded-lg border bg-card text-card-foreground" data-testid="pr-card" data-pr={`${pr.repo}#${pr.number}`} data-state={s?.state ?? ""}>
      <div className="flex items-center gap-2 px-3 pt-2.5">
        <GitPullRequest className={cn("size-3.5 shrink-0", prIconColor(s?.state))} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={s?.title ?? title}>
          {s?.title ?? title ?? "Pull request"}
        </span>
        <a
          href={pr.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={openExternal}
          className="shrink-0 text-xs text-muted-foreground hover:text-foreground hover:underline"
          title={externalLabel}
        >
          #{pr.number}
        </a>
        {s && <Pill tone={pill.tone}>{pill.label}</Pill>}
        <button
          type="button"
          onClick={() => void status.refetch()}
          disabled={status.isFetching}
          title="Refresh pull request"
          aria-label="Refresh pull request"
          data-testid="pr-refresh"
          className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
        >
          <RefreshCw className={cn("size-3", status.isFetching && "animate-spin")} />
        </button>
      </div>
      <div className="truncate px-3 pb-2 pt-0.5 text-xs text-muted-foreground">
        {pr.repo}
        {s?.author && ` · ${s.author}`}
        {s && ` · ${s.head} → ${s.base}`}
      </div>

      {status.isPending && <p className="border-t px-3 py-2 text-xs text-muted-foreground">Reading it…</p>}
      {status.isError && (
        <div className="flex items-center justify-between gap-2 border-t px-3 py-2">
          <Notice>Can't read it: {said(status.error)}</Notice>
          <button
            type="button"
            onClick={() => void status.refetch()}
            disabled={status.isFetching}
            className="shrink-0 text-xs text-muted-foreground hover:text-foreground hover:underline disabled:opacity-50"
          >
            {status.isFetching ? "Refreshing…" : "Try again"}
          </button>
        </div>
      )}

      {s && s.checks.length > 0 && (
        <div className="border-t px-3 py-2" data-testid="pr-checks">
          <div className={cn("mb-1 text-xs", s.counts.failed ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground")}>{line}</div>
          <ul className="space-y-0.5">
            {s.checks.map((c) => (
              <li key={c.name} className="flex items-center gap-1.5 text-xs">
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
                    className="min-w-0 truncate text-left hover:underline"
                  >
                    {c.name}
                  </a>
                ) : (
                  <span className="min-w-0 truncate">{c.name}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {s?.body && (
        <div className="border-t px-3 py-1.5">
          <button type="button" onClick={() => setDescribed((d) => !d)} aria-expanded={described} className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            {described ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            Description
          </button>
          {described && <div className="pt-1 text-sm"><Markdown text={s.body} /></div>}
        </div>
      )}

      {s?.state === "open" && s.mergeable === false && <p className="border-t px-3 py-2 text-xs text-amber-700 dark:text-amber-300">It has conflicts with {s.base}.</p>}
      <div className="flex flex-wrap items-center gap-2 border-t px-3 py-2">
        {s && canMerge(s) && openInJamie && <OpenInJamie onOpen={openInJamie} />}
        {s && canMerge(s) && !openInJamie && (
          <button
            type="button"
            disabled={merge.isPending || !!block}
            onClick={() => merge.mutate()}
            title={block ?? undefined}
            data-testid="pr-merge"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium disabled:opacity-50",
              block ? "cursor-not-allowed bg-muted text-muted-foreground" : "bg-emerald-600 text-white hover:bg-emerald-700",
            )}
          >
            <GitMerge className="size-3.5" />
            {merge.isPending ? "Merging…" : block ? `Merge · ${block}` : "Merge"}
          </button>
        )}
        {s && job && canFix(s) && fixState && (
          <button
            type="button"
            disabled={fixState.disabled}
            onClick={() => fix.mutate()}
            data-testid="pr-fix"
            className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
            title={fixState.title}
          >
            {fix.isPending || jobRunning ? <Loader2 className="size-3.5 animate-spin" /> : <Wrench className="size-3.5" />}
            {fixState.label}
          </button>
        )}
        <a
          href={pr.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={openExternal}
          data-testid="pr-external-link"
          className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground no-underline transition-colors hover:bg-muted hover:text-foreground"
        >
          <span>{externalLabel}</span>
          <ExternalLink className="size-3" />
        </a>
      </div>
      {merge.isError && <div className="border-t px-3 py-2"><Notice tone="error">{said(merge.error)}</Notice></div>}
      {fix.isError && (
        <div className="border-t px-3 py-2">
          <Notice tone="error">{sendRefusal(errorText(fix.error)).kind === "busy" ? "The job is still working — try again in a minute." : said(fix.error)}</Notice>
        </div>
      )}
    </div>
  );
}
