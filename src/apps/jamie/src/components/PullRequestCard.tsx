// A pull request a job made (Hive's `pullRequest.tsx` panel and row): its
// state, branches and checks as its forge has them now
// (`git/pull-request-status`, the forge's step for its host, read with the
// viewer's own token, again every 30 s while it is open), its description
// folded, and two buttons — Merge (`git/merge-pull-request`, a person's
// click, at the head they saw) and Fix, when checks failed or it conflicts
// with its base: the job's next turn, told which, naming this conversation so
// its end wakes it. When the forge cannot be read, the card says so over what
// the job reported.
import { createContext, useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, CircleCheck, CircleDashed, CircleMinus, CircleX, GitMerge, GitPullRequest, RefreshCw, Wrench } from "lucide-react";
import { useHost, useStrutClient } from "@strut/kit";
import { cn } from "@/lib/utils";
import { canFix, canMerge, checksLine, mergeBlock, fixPrompt, prFreshnessLabel, prIconColor, prKey, prPill, prRefetchInterval, type PrRef, type PrStatus } from "../lib/pr";
import { modelParams, sendRefusal } from "../lib/chat";
import { formatExactDateTime } from "../lib/time";
import { jobViewQuery, useModelPick, useNow } from "../hooks";
import type { ConversationPr, JobView } from "../lib/types";
import { Markdown } from "./Markdown";
import { Notice, Pill, errorText } from "./bits";

/** The cards the thread shows once (`threadCardKey`: a pull request, a
 *  Requirements card), each with the turn that shows it (its newest mention)
 *  and how many turns named it (`threadCards`). */
export const ThreadCards = createContext<ReadonlyMap<string, { runId: string; count: number }>>(new Map());

/** How often an open pull request is read again (Hive's). */
const LIVE_MS = 30_000;
/** How long a checked pull request stays fresh before hover or remount checks again. */
export const PR_STALE_MS = 15_000;

export const prQueryKey = (pr: Pick<PrRef, "url">) => ["jamie", "pr", prKey(pr)] as const;

export function usePullRequest(pr: PrRef) {
  const client = useStrutClient();
  return useQuery({
    queryKey: prQueryKey(pr),
    queryFn: () => client.run<PrStatus>("git/pull-request-status", { url: pr.url }),
    staleTime: PR_STALE_MS,
    refetchInterval: (q) => prRefetchInterval(q.state, LIVE_MS),
    refetchOnWindowFocus: (q) => (prRefetchInterval(q.state, LIVE_MS) !== false ? "always" : false),
  });
}

export interface PrStatusEntry {
  data: PrStatus | undefined;
  error: unknown;
  dataUpdatedAt: number;
  errorUpdatedAt: number;
  isFetching: boolean;
  refetch: () => Promise<unknown>;
}

/** Passive subscription to cached PR statuses for a list of PRs (e.g. a
 *  sidebar row), sharing the React Query cache with `PullRequestCard` with
 *  zero network calls on mount. Callers trigger `refetch()` on hover or
 *  explicit user action. */
export function usePullRequestStatuses(prs: readonly ConversationPr[]): ReadonlyMap<string, PrStatusEntry> {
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
      enabled: false,
      refetchInterval: false as const,
      refetchOnWindowFocus: false as const,
      refetchOnReconnect: false as const,
    })),
  });
  const map = new Map<string, PrStatusEntry>();
  for (let i = 0; i < unique.length; i++) {
    const p = unique[i]!;
    const r = results[i]!;
    map.set(prKey(p), {
      data: r.data,
      error: r.error,
      dataUpdatedAt: r.dataUpdatedAt,
      errorUpdatedAt: r.errorUpdatedAt,
      isFetching: r.isFetching,
      refetch: r.refetch,
    });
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

export function PullRequestCard({ pr, title, job, conversation }: { pr: PrRef; title?: string; job?: string; conversation?: string }) {
  const host = useHost();
  const client = useStrutClient();
  const { sent: model } = useModelPick();
  const qc = useQueryClient();
  const now = useNow();
  const status = usePullRequest(pr);
  const s = status.data;
  const [described, setDescribed] = useState(false);
  const [fixSent, setFixSent] = useState(false);
  const freshness = prFreshnessLabel(status.dataUpdatedAt, status.isFetching, now, host.timeZone);
  const checkedExact = status.dataUpdatedAt > 0
    ? formatExactDateTime(new Date(status.dataUpdatedAt).toISOString(), host.timeZone)
    : undefined;
  const jobView = useQuery({
    ...jobViewQuery(client, job ?? ""),
    enabled: !!job,
    staleTime: 10_000,
  });
  const merge = useMutation({
    mutationFn: () => client.run("git/merge-pull-request", { url: pr.url, ...(s?.headSha ? { sha: s.headSha } : {}) }),
    onSettled: () => qc.invalidateQueries({ queryKey: prQueryKey(pr) }),
  });
  const fix = useMutation({
    mutationFn: () =>
      client.run("run/launch", {
        workflow: jobView.data?.workflow ?? "job",
        job,
        input: { prompt: fixPrompt(s!) },
        // On the viewer's model, as their message would be.
        ...modelParams(model),
        // Its end wakes this conversation (plans/jamie-app.md §2.2).
        ...(conversation ? { conversation } : {}),
      }),
    onSuccess: () => {
      setFixSent(true);
      // Its job's card shows the turn the fix started.
      if (job) void qc.invalidateQueries({ queryKey: jobViewQuery(client, job).queryKey });
    },
  });
  const pill = prPill(s?.state);
  const line = s ? checksLine(s.counts) : "";

  return (
    <div className="rounded-lg border bg-card text-card-foreground" data-testid="pr-card" data-pr={`${pr.repo}#${pr.number}`} data-state={s?.state ?? ""}>
      <div className="flex items-center gap-2 px-3 pt-2.5">
        <GitPullRequest className={cn("size-3.5 shrink-0", prIconColor(s?.state))} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={s?.title ?? title}>
          {s?.title ?? title ?? "Pull request"}
        </span>
        <button type="button" onClick={() => void host.openLink(pr.url)} className="shrink-0 text-xs text-muted-foreground hover:text-foreground hover:underline" title="Open">
          #{pr.number}
        </button>
        {s && <Pill tone={pill.tone}>{pill.label}</Pill>}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 pb-2 pt-0.5 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          {pr.repo}
          {s?.author && ` · ${s.author}`}
          {s && ` · ${s.head} → ${s.base}`}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {freshness && (
            <span
              data-testid="pr-freshness"
              title={checkedExact}
              className="tabular-nums text-[11px] text-muted-foreground/80"
            >
              {freshness}
            </span>
          )}
          <button
            type="button"
            onClick={() => void status.refetch()}
            disabled={status.isFetching}
            data-testid="pr-refresh"
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={cn("size-3", status.isFetching && "animate-spin")} />
            Check again
          </button>
        </span>
      </div>

      {status.isError && (
        <div className="border-t px-3 py-2">
          <Notice>Can't read it: {said(status.error)}</Notice>
        </div>
      )}

      {s && s.checks.length > 0 && (
        <div className="border-t px-3 py-2" data-testid="pr-checks">
          <div className={cn("mb-1 text-xs", s.counts.failed ? "text-rose-700 dark:text-rose-300" : "text-muted-foreground")}>{line}</div>
          <ul className="space-y-0.5">
            {s.checks.map((c) => (
              <li key={c.name} className="flex items-center gap-1.5 text-xs">
                {CHECK_ICON[c.status]}
                {c.url ? (
                  <button type="button" onClick={() => void host.openLink(c.url!)} className="min-w-0 truncate text-left hover:underline">
                    {c.name}
                  </button>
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
      {s && (canMerge(s) || (job && canFix(s))) && (
        <div className="flex flex-wrap items-center gap-2 border-t px-3 py-2">
          {canMerge(s) && (
            <button
              type="button"
              disabled={merge.isPending || !!mergeBlock(s)}
              onClick={() => merge.mutate()}
              title={mergeBlock(s) ?? undefined}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium disabled:opacity-50",
                mergeBlock(s) ? "cursor-not-allowed bg-muted text-muted-foreground" : "bg-emerald-600 text-white hover:bg-emerald-700",
              )}
            >
              <GitMerge className="size-3.5" />
              {merge.isPending ? "Merging…" : mergeBlock(s) ? `Merge · ${mergeBlock(s)}` : "Merge"}
            </button>
          )}
          {job && canFix(s) && (
            <button
              type="button"
              disabled={fix.isPending || fixSent}
              onClick={() => fix.mutate()}
              className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
              title="Ask the job to fix it"
            >
              <Wrench className="size-3.5" />
              {fixSent ? "Asked the job to fix it" : fix.isPending ? "Asking…" : "Fix"}
            </button>
          )}
                  </div>
      )}
      {merge.isError && <div className="border-t px-3 py-2"><Notice tone="error">{said(merge.error)}</Notice></div>}
      {fix.isError && (
        <div className="border-t px-3 py-2">
          <Notice tone="error">{sendRefusal(errorText(fix.error)).kind === "busy" ? "The job is still working — try again in a minute." : said(fix.error)}</Notice>
        </div>
      )}
    </div>
  );
}
