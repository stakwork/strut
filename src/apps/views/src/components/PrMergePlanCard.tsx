import { useState, type MouseEvent } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  ExternalLink,
  FileCode2,
  GitMerge,
  GitPullRequest,
  RefreshCw,
  Wrench,
} from "lucide-react";
import { cn } from "@/lib/utils";

export interface PrMergePlanCheck {
  name: string;
  status: "failed" | "running" | "passed" | "skipped";
  url?: string;
}

export interface PrMergePlanCounts {
  passed: number;
  failed: number;
  running: number;
  skipped: number;
  total: number;
}

export interface PrMergePlanBlocker {
  number: number;
  title: string;
  url: string;
  wave: number;
  files: string[];
}

export interface PrMergePlanItem {
  url: string;
  repo: string;
  number: number;
  title: string;
  state: "open" | "draft";
  author?: string;
  head: string;
  base: string;
  headSha: string;
  mergeable: boolean | null;
  mergeableState?: string;
  checks: PrMergePlanCheck[];
  counts: PrMergePlanCounts;
  filesCount: number;
  filesTruncated?: boolean;
  dirty: boolean;
  ready: boolean;
  job?: string;
  wave: number;
  blockedBy: PrMergePlanBlocker[];
}

export interface PrMergePlanWave {
  wave: number;
  label: string;
  prs: PrMergePlanItem[];
}

export interface PrMergePlanOverlap {
  prs: [number, number];
  files: string[];
}

export interface PrMergePlanGroup {
  repo: string;
  totalOpen: number;
  waves: PrMergePlanWave[];
  overlaps: PrMergePlanOverlap[];
  overlappingFiles: string[];
  hasConflicts: boolean;
  filesTruncated?: boolean;
}

export interface PrMergePlanError {
  url: string;
  repo: string;
  number: number;
  error: string;
}

export interface PrMergePlanCardProps {
  groups: readonly PrMergePlanGroup[];
  errors?: readonly PrMergePlanError[];
  refreshing?: boolean;
  onRefresh?: () => void;
  onOpenUrl?: (url: string) => void;
  onAskJamie?: (prompt: string) => void;
  busy?: boolean;
  className?: string;
}

export function updatePrPrompt(pr: Pick<PrMergePlanItem, "repo" | "number" | "title" | "head" | "base" | "dirty" | "blockedBy">): string {
  const conflictPart = pr.dirty ? " resolve its merge conflicts," : "";
  const overlapPart =
    pr.blockedBy.length > 0
      ? ` (after ${pr.blockedBy.map((b) => `#${b.number}`).join(", ")} merges)`
      : "";
  return `Update ${pr.repo}#${pr.number} ("${pr.title}") from ${pr.base}${overlapPart},${conflictPart} and push to ${pr.head} — the same pull request.`;
}

export function updateWavePrompt(repo: string, wave: PrMergePlanWave): string {
  const nums = wave.prs.map((p) => `#${p.number}`).join(", ");
  return `Update Wave ${wave.wave} pull requests in ${repo} (${nums}) from their base branch, resolve any merge conflicts, and push to their existing branches.`;
}

function cleanError(raw: string): string {
  return raw.replace(/^[a-z_]+:\s*/i, "").trim() || "Could not read pull request details.";
}

function isAuthError(raw: string): boolean {
  return /(?:github_unauthorized|github_not_found|401|403|token|permission|unauthorized)/i.test(raw);
}

function CiBadge({ pr }: { pr: PrMergePlanItem }) {
  if (pr.counts.failed > 0) {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-700 dark:text-rose-300"
        data-testid={`pr-ci-${pr.number}`}
      >
        <CircleX className="size-3 shrink-0" />
        {pr.counts.failed} failed
      </span>
    );
  }
  if (pr.counts.running > 0) {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
        data-testid={`pr-ci-${pr.number}`}
      >
        <CircleDashed className="size-3 shrink-0 animate-spin [animation-duration:3s]" />
        Checks running
      </span>
    );
  }
  if (pr.counts.total > 0) {
    return (
      <span
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
        data-testid={`pr-ci-${pr.number}`}
      >
        <CircleCheck className="size-3 shrink-0" />
        Checks passed
      </span>
    );
  }
  if (pr.state === "draft") {
    return (
      <span
        className="inline-flex shrink-0 items-center rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
        data-testid={`pr-ci-${pr.number}`}
      >
        Draft
      </span>
    );
  }
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
      data-testid={`pr-ci-${pr.number}`}
    >
      No checks
    </span>
  );
}

function BlockerFiles({ blocker }: { blocker: PrMergePlanBlocker }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? blocker.files : blocker.files.slice(0, 3);
  const hiddenCount = blocker.files.length - visible.length;

  return (
    <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
      <FileCode2 className="size-3 shrink-0 text-amber-600 dark:text-amber-400" />
      <span>
        Overlaps <span className="font-medium text-foreground">#{blocker.number}</span> on
      </span>
      {visible.map((file) => (
        <code key={file} className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-foreground">
          {file}
        </code>
      ))}
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="text-[11px] font-medium text-muted-foreground hover:text-foreground hover:underline"
        >
          +{hiddenCount} more
        </button>
      )}
      {expanded && blocker.files.length > 3 && (
        <button
          type="button"
          onClick={() => setExpanded(false)}
          className="text-[11px] font-medium text-muted-foreground hover:text-foreground hover:underline"
        >
          Show less
        </button>
      )}
    </div>
  );
}

function RepoMergePlanCard({
  group,
  refreshing,
  onRefresh,
  onOpenUrl,
  onAskJamie,
  busy,
}: {
  group: PrMergePlanGroup;
  refreshing?: boolean;
  onRefresh?: () => void;
  onOpenUrl?: (url: string) => void;
  onAskJamie?: (prompt: string) => void;
  busy?: boolean;
}) {
  const [open, setOpen] = useState(true);

  const openExternal = (url: string) => (e: MouseEvent) => {
    if (!onOpenUrl) return;
    e.preventDefault();
    onOpenUrl(url);
  };

  const summaryBadge =
    group.overlaps.length > 0
      ? `${group.totalOpen} open PRs · ${group.waves.length} waves`
      : group.hasConflicts
        ? `${group.totalOpen} open PRs · Conflicts`
        : `${group.totalOpen} open PRs · Parallel`;

  return (
    <div
      className="rounded-lg border bg-card text-card-foreground"
      data-testid="pr-merge-plan-card"
      data-repo={group.repo}
      data-waves={group.waves.length}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          data-testid="pr-merge-plan-toggle"
        >
          {open ? (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <GitMerge
            className={cn(
              "size-3.5 shrink-0",
              group.hasConflicts ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400",
            )}
          />
          <span className="truncate text-sm font-medium">PR Merge Plan</span>
          <span className="truncate text-xs text-muted-foreground">{group.repo}</span>
        </button>

        <span
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium",
            group.hasConflicts
              ? "bg-amber-500/10 text-amber-700 dark:text-amber-300"
              : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
          )}
          data-testid="pr-merge-plan-summary"
        >
          {summaryBadge}
        </span>

        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            title="Refresh PR merge plan"
            aria-label="Refresh PR merge plan"
            data-testid="pr-merge-plan-refresh"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={cn("size-3", refreshing && "animate-spin")} />
          </button>
        )}
      </div>

      {open && (
        <div className="divide-y border-t">
          {group.waves.map((wave) => {
            const waveNeedsUpdate = wave.wave > 1 || wave.prs.some((p) => p.dirty);
            return (
              <div key={wave.wave} className="px-3 py-2" data-testid={`pr-merge-wave-${wave.wave}`}>
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-semibold text-foreground">
                      Wave {wave.wave}
                    </span>
                    <span className="text-xs text-muted-foreground">{wave.label}</span>
                  </div>
                  {onAskJamie && waveNeedsUpdate && wave.prs.length > 1 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onAskJamie(updateWavePrompt(group.repo, wave))}
                      data-testid={`pr-merge-update-wave-${wave.wave}`}
                      className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                    >
                      <Wrench className="size-3" />
                      Update Wave {wave.wave}
                    </button>
                  )}
                </div>

                <ul className="space-y-1.5">
                  {wave.prs.map((pr) => (
                    <li
                      key={pr.url}
                      className="rounded-md border bg-background/60 px-2.5 py-1.5"
                      data-testid={`pr-merge-item-${pr.number}`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <GitPullRequest
                          className={cn(
                            "size-3.5 shrink-0",
                            pr.state === "draft" ? "text-muted-foreground" : "text-emerald-600 dark:text-emerald-400",
                          )}
                        />
                        <a
                          href={pr.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={openExternal(pr.url)}
                          className="inline-flex min-w-0 flex-1 items-center gap-1 text-xs font-medium text-foreground hover:underline"
                          title={`Open ${group.repo}#${pr.number} in a new tab`}
                        >
                          <span className="shrink-0 font-mono text-muted-foreground">#{pr.number}</span>
                          <span className="truncate">{pr.title}</span>
                          <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
                        </a>

                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <CiBadge pr={pr} />
                          {pr.dirty && (
                            <span
                              className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
                              data-testid={`pr-dirty-${pr.number}`}
                            >
                              <AlertTriangle className="size-3 shrink-0" />
                              Has conflicts
                            </span>
                          )}
                          {onAskJamie && (pr.dirty || pr.wave > 1) && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => onAskJamie(updatePrPrompt(pr))}
                              data-testid={`pr-merge-update-${pr.number}`}
                              className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                            >
                              <Wrench className="size-3" />
                              {pr.dirty ? "Fix conflicts" : "Update"}
                            </button>
                          )}
                        </div>
                      </div>

                      {pr.blockedBy.length > 0 && (
                        <div className="mt-1 space-y-0.5 pl-5">
                          {pr.blockedBy.map((b) => (
                            <BlockerFiles key={b.number} blocker={b} />
                          ))}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}

          {group.filesTruncated && (
            <p className="px-3 py-1.5 text-[11px] text-muted-foreground">
              Note: At least one PR touches more than 300 files; overlap detection uses the first 300 changed files.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function PrMergePlanWarnings({
  errors,
  refreshing,
  onRefresh,
  onAskJamie,
  busy,
}: {
  errors: readonly PrMergePlanError[];
  refreshing?: boolean;
  onRefresh?: () => void;
  onAskJamie?: (prompt: string) => void;
  busy?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  if (errors.length === 0) return null;

  const allAuth = errors.every((e) => isAuthError(e.error));
  const summary = allAuth
    ? `Warning: Could not read ${errors.length} pull request${errors.length === 1 ? "" : "s"} — check that your GitHub account is connected with repository read access.`
    : `Warning: Could not check ${errors.length} pull request${errors.length === 1 ? "" : "s"} for merge conflicts.`;

  const fixPrompt = `The PR Merge Plan failed to read ${errors.map((e) => `${e.repo}#${e.number} (${cleanError(e.error)})`).join(", ")}. Please check why and help resolve it.`;

  return (
    <div
      className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-foreground"
      data-testid="pr-merge-plan-warnings"
    >
      <div className="flex flex-wrap items-center gap-2">
        <AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
        <span className="min-w-0 flex-1">{summary}</span>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-xs text-muted-foreground hover:text-foreground hover:underline"
          >
            {expanded ? "Hide details" : "Details"}
          </button>
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              className="font-medium text-foreground hover:underline disabled:opacity-50"
            >
              {refreshing ? "Refreshing…" : "Try again"}
            </button>
          )}
          {!allAuth && onAskJamie && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onAskJamie(fixPrompt)}
              className="rounded-md border bg-background px-2 py-0.5 font-medium hover:bg-muted disabled:opacity-50"
            >
              Ask Jamie to fix
            </button>
          )}
        </div>
      </div>
      {expanded && (
        <ul className="mt-1.5 space-y-0.5 border-t border-amber-500/20 pt-1.5 text-[11px] text-muted-foreground">
          {errors.map((e) => (
            <li key={e.url}>
              <span className="font-medium text-foreground">
                {e.repo}#{e.number}
              </span>
              : {cleanError(e.error)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Compact PR Merge Plan card for Jamie chats: groups multiple open PRs in the
 * same repository into minimum-rerun merge waves based on file overlap.
 * Renders nothing when no repository has 2+ open PRs and there are no errors.
 */
export function PrMergePlanCard({
  groups,
  errors,
  refreshing,
  onRefresh,
  onOpenUrl,
  onAskJamie,
  busy,
  className,
}: PrMergePlanCardProps) {
  const errs = errors ?? [];
  if (groups.length === 0 && errs.length === 0) return null;

  return (
    <div className={cn("space-y-2", className)} data-testid="pr-merge-plan">
      {groups.map((group) => (
        <RepoMergePlanCard
          key={group.repo.toLowerCase()}
          group={group}
          refreshing={refreshing}
          onRefresh={onRefresh}
          onOpenUrl={onOpenUrl}
          onAskJamie={onAskJamie}
          busy={busy}
        />
      ))}
      <PrMergePlanWarnings
        errors={errs}
        refreshing={refreshing}
        onRefresh={onRefresh}
        onAskJamie={onAskJamie}
        busy={busy}
      />
    </div>
  );
}
