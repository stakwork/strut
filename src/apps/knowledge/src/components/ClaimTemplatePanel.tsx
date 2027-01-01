// Detail panel for ClaimTemplate nodes in strut/knowledge:
// - Associated claim type(s) & target subject kinds
// - Linked collector workflow(s) (`USES_WORKFLOW -> StrutWorkflow`)
// - Live execution telemetry (run count, last run, recent results, and cost)
//   derived from the collector workflow's `StrutRun` nodes rather than
//   denormalized counters on the template node.
import { CheckCircle2, Circle, Clock, DollarSign, Loader2, Play, Workflow, XCircle } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import {
  formatDuration,
  formatRelativeTime,
  formatUsd,
  parseClaimTypes,
  parseSubjectKinds,
  type RunStatusBucket,
  type TemplateRunRow,
} from "../lib/claim-template";
import { useClaimTemplateTelemetry } from "../lib/read";
import { Chip, SectionLabel, type Picked } from "./bits";

export interface ClaimTemplatePanelProps {
  id: string;
  properties: Record<string, unknown> | undefined;
  onSelect: (n: Picked) => void;
  wide: boolean;
}

function StatusIcon({ bucket }: { bucket: RunStatusBucket }) {
  if (bucket === "succeeded") return <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />;
  if (bucket === "failed") return <XCircle className="size-3.5 shrink-0 text-destructive" aria-hidden />;
  if (bucket === "running") return <Loader2 className="size-3.5 shrink-0 animate-spin text-amber-600 dark:text-amber-400" aria-hidden />;
  return <Circle className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
}

function statusPillClass(bucket: RunStatusBucket): string {
  if (bucket === "succeeded") return "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  if (bucket === "failed") return "bg-destructive/10 text-destructive";
  if (bucket === "running") return "bg-amber-500/10 text-amber-700 dark:text-amber-300";
  return "bg-muted text-muted-foreground";
}

function RecentRunRow({ run, wide }: { run: TemplateRunRow; wide: boolean }) {
  const detail = run.errorMessage ?? run.summary;
  const iso = run.startedAt ? new Date(run.startedAt).toISOString() : undefined;
  const title = run.startedAt ? new Date(run.startedAt).toLocaleString() : undefined;
  return (
    <li className="flex flex-col gap-0.5 rounded-md border bg-background/60 px-2.5 py-1.5 text-xs" data-testid="claim-template-run-row">
      <div className="flex items-center gap-2">
        <StatusIcon bucket={run.bucket} />
        <span className={cn("rounded-full px-1.5 py-0.5 text-[10.5px] font-medium capitalize", statusPillClass(run.bucket))}>
          {run.status}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={title}>
          {iso ? <time dateTime={iso}>{formatRelativeTime(run.startedAt)}</time> : "—"}
        </span>
        {run.durationMs !== null && (
          <span className="shrink-0 tabular-nums text-muted-foreground">{formatDuration(run.durationMs)}</span>
        )}
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-foreground/80">
          {formatUsd(run.costUsd)}
        </span>
      </div>
      {detail && (
        <p className={cn("pl-5 text-[11.5px] text-muted-foreground", wide ? "line-clamp-2" : "truncate")} title={detail}>
          {detail}
        </p>
      )}
    </li>
  );
}

export function ClaimTemplatePanel({ id, properties, onSelect, wide }: ClaimTemplatePanelProps) {
  const claimTypes = parseClaimTypes(properties?.["claim_type"]);
  const subjectKinds = parseSubjectKinds(properties?.["subject_kinds"]);
  const { workflows, derivedClaimsCount, neighborsLoading, runs } = useClaimTemplateTelemetry(id, true);
  const summary = runs.data;

  return (
    <div className="space-y-4 rounded-lg border bg-muted/20 p-3.5" data-testid="claim-template-panel">
      {/* Claim type(s) & target subject kinds */}
      <section className="space-y-2" data-testid="claim-template-types">
        <SectionLabel>Claim Type &amp; Scope</SectionLabel>
        <div className="flex flex-wrap items-center gap-1.5">
          {claimTypes.length > 0 ? (
            claimTypes.map((ct) => (
              <span
                key={ct.key}
                className="inline-flex items-center rounded-md border bg-background px-2 py-0.5 text-xs font-medium text-foreground"
                title={`claim_type: ${ct.key}`}
                data-testid="claim-template-type-badge"
              >
                {ct.label}
              </span>
            ))
          ) : (
            <span className="text-xs text-muted-foreground">No claim type set</span>
          )}
          {derivedClaimsCount > 0 && (
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground" data-testid="claim-template-derived-count">
              {derivedClaimsCount} {derivedClaimsCount === 1 ? "derived claim" : "derived claims"}
            </span>
          )}
        </div>
        {subjectKinds.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="claim-template-subject-kinds">
            <span className="text-[11px] text-muted-foreground">Applies to:</span>
            {subjectKinds.map((kind) => (
              <span key={kind} className="rounded bg-muted/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground/80">
                {kind}
              </span>
            ))}
          </div>
        )}
      </section>

      {/* Linked collector workflow(s) */}
      <section className="space-y-1.5 border-t pt-3" data-testid="claim-template-workflow">
        <SectionLabel>
          <span className="inline-flex items-center gap-1">
            <Workflow className="size-3" aria-hidden />
            Collector Workflow
          </span>
        </SectionLabel>
        {neighborsLoading ? (
          <Skeleton className="h-6 w-40" />
        ) : workflows.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {workflows.map((wf) => (
              <Chip key={wf.ref_id} node={wf} onSelect={onSelect} />
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">No collector workflow linked via USES_WORKFLOW.</p>
        )}
      </section>

      {/* Live execution telemetry derived from collector StrutRun nodes */}
      <section className="space-y-2.5 border-t pt-3" data-testid="claim-template-telemetry">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <SectionLabel>Run History &amp; Cost</SectionLabel>
          <span className="text-[11px] text-muted-foreground">Live from workflow runs</span>
        </div>

        {neighborsLoading || runs.isLoading ? (
          <Skeleton className="h-14 w-full" />
        ) : workflows.length === 0 ? (
          <p className="text-xs text-muted-foreground">Link a collector workflow to see run history and cost.</p>
        ) : !summary || summary.totalRuns === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="claim-template-no-runs">
            No runs recorded yet for {workflows.map((w) => w.name).join(", ")}.
          </p>
        ) : (
          <>
            <div className={cn("grid gap-2", wide ? "grid-cols-3" : "grid-cols-3")}>
              <div className="rounded-md border bg-background/60 px-2.5 py-2" data-testid="claim-template-run-count">
                <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <Play className="size-3" aria-hidden />
                  Runs
                </div>
                <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">{summary.totalRuns}</div>
                <div className="mt-0.5 text-[10.5px] tabular-nums text-muted-foreground">
                  {summary.succeeded} passed · {summary.failed} failed
                  {summary.running > 0 ? ` · ${summary.running} running` : ""}
                </div>
              </div>

              <div className="rounded-md border bg-background/60 px-2.5 py-2" data-testid="claim-template-last-run">
                <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <Clock className="size-3" aria-hidden />
                  Last run
                </div>
                <div
                  className="mt-0.5 truncate text-sm font-semibold text-foreground"
                  title={summary.lastRun?.startedAt ? new Date(summary.lastRun.startedAt).toLocaleString() : undefined}
                >
                  {formatRelativeTime(summary.lastRun?.startedAt ?? null)}
                </div>
                <div className="mt-0.5 truncate text-[10.5px] capitalize text-muted-foreground">
                  {summary.lastRun?.status ?? "—"}
                </div>
              </div>

              <div className="rounded-md border bg-background/60 px-2.5 py-2" data-testid="claim-template-cost">
                <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <DollarSign className="size-3" aria-hidden />
                  Total cost
                </div>
                <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-foreground">
                  {formatUsd(summary.totalCostUsd)}
                </div>
                <div className="mt-0.5 truncate text-[10.5px] tabular-nums text-muted-foreground">
                  {summary.avgCostUsd !== null ? `avg ${formatUsd(summary.avgCostUsd)}/run` : "—"}
                  {summary.truncated ? ` (last ${summary.sampledRuns})` : ""}
                </div>
              </div>
            </div>

            {summary.recentRuns.length > 0 && (
              <div className="space-y-1.5" data-testid="claim-template-recent-runs">
                <p className="text-[11px] font-medium text-muted-foreground">Recent runs</p>
                <ul className="space-y-1">
                  {summary.recentRuns.map((r) => (
                    <RecentRunRow key={r.refId} run={r} wide={wide} />
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
