// A pull request's card, its pure parts — tested by src/apps/jamie.test.ts:
// which artifact is a pull request, its state as a pill, its checks in a
// line, and the job turn Fix sends.
import type { Tone } from "./jobs";
import type { ArtifactRef } from "./types";

/** A pull request's address. */
export interface PrRef {
  repo: string;
  number: number;
  url: string;
}

/** As `git/pull-request-status` answers. */
export interface PrStatus {
  url: string;
  repo: string;
  number: number;
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  author?: string;
  head: string;
  base: string;
  headSha: string;
  body?: string;
  mergeable: boolean | null;
  mergeableState?: string;
  checks: Array<{ name: string; status: "failed" | "running" | "passed" | "skipped"; url?: string; finishedAt?: string }>;
  counts: { passed: number; failed: number; running: number; skipped: number; total: number };
}

/** Hosts a pull request may be read on over plain http: this machine. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A pull request as its page's URL names it, on any forge, as the server
 *  reads one (src/git-hosts.ts `pullRequestAt`): the path's last all-digit
 *  segment its number, the word before it the forge's, what comes before
 *  the word its repository (GitLab's `-` left out); a tab after the number
 *  (`/files`) dropped. */
function pullRequestAt(text: string): PrRef | null {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.has(u.hostname))) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  for (let i = parts.length - 1; i >= 3; i--) {
    if (!/^\d+$/.test(parts[i]!)) continue;
    const repo = parts.slice(0, parts[i - 2] === "-" ? i - 2 : i - 1);
    if (repo.length < 2) return null;
    return { repo: repo.join("/"), number: Number(parts[i]), url: `${u.origin}/${parts.slice(0, i + 1).join("/")}` };
  }
  return null;
}

/** The pull request an artifact is: `kind: "pull_request"` with a pull
 *  request's link on any forge (its `url`, or a `url` in its content), else
 *  null. */
export function prOf(ref: Pick<ArtifactRef, "kind" | "url" | "content">): PrRef | null {
  if (ref.kind !== "pull_request") return null;
  let content = ref.content;
  if (typeof content === "string") {
    try {
      content = JSON.parse(content);
    } catch {
      // a bare link, or words
    }
  }
  const inContent = (content as { url?: unknown } | null | undefined)?.url;
  const url = ref.url ?? (typeof inContent === "string" ? inContent : typeof ref.content === "string" ? ref.content : "");
  return pullRequestAt(url);
}

/** One card per pull request in a thread: the key two mentions share — its
 *  page (`prOf`'s `url`), whatever the case, so one repository's #5 on two
 *  forges is two. */
export const prKey = (p: Pick<PrRef, "url">) => p.url.toLowerCase();

export function prPill(state: PrStatus["state"] | string | undefined): { label: string; tone: Tone } {
  switch (state) {
    case "merged":
      return { label: "Merged", tone: "merged" };
    case "closed":
      return { label: "Closed", tone: "failed" };
    case "draft":
      return { label: "Draft", tone: "muted" };
    case "open":
      return { label: "Open", tone: "ok" };
    default:
      return { label: "Pull request", tone: "muted" };
  }
}

/** Tailwind text color class for a PR icon:
 *  open = green, merged = purple, closed / draft / unknown = grey. */
export function prIconColor(state: PrStatus["state"] | string | undefined): string {
  switch (state) {
    case "open":
      return "text-emerald-600 dark:text-emerald-400";
    case "merged":
      return "text-violet-600 dark:text-violet-400";
    case "closed":
    case "draft":
    default:
      return "text-muted-foreground";
  }
}

const PR_STATE_RANK: Record<string, number> = { open: 4, draft: 3, merged: 2, closed: 1 };

/** Representative state for a list of PRs (e.g. a sidebar row with several):
 *  open > draft > merged > closed; undefined when none has a known state. */
export function prSummaryState(states: readonly (PrStatus["state"] | string | undefined)[]): PrStatus["state"] | undefined {
  let best: PrStatus["state"] | undefined;
  let bestRank = 0;
  for (const s of states) {
    const r = s ? (PR_STATE_RANK[s] ?? 0) : 0;
    if (r > bestRank) {
      bestRank = r;
      best = s as PrStatus["state"];
    }
  }
  return best;
}

export interface PrHoverItem {
  url: string;
  repo: string;
  number: number;
  title: string;
  state?: string;
}

/** Resolve sidebar PRs with live status when available, falling back to
 *  the job's reported title and state. Deduplicates by `prKey`. */
export function prHoverItems(
  prs: readonly { url: string; repo: string; number: number; title?: string; state?: string }[],
  statuses: ReadonlyMap<string, Pick<PrStatus, "title" | "state"> | undefined>,
): PrHoverItem[] {
  const out: PrHoverItem[] = [];
  const seen = new Set<string>();
  for (const p of prs) {
    const k = prKey(p);
    if (seen.has(k)) continue;
    seen.add(k);
    const live = statuses.get(k);
    out.push({
      url: p.url,
      repo: p.repo,
      number: p.number,
      title: live?.title || p.title || "Pull request",
      state: live?.state ?? p.state,
    });
  }
  return out;
}

/** "2 of 3 checks passed", "1 failed", "running"; "" with none. */
export function checksLine(c: PrStatus["counts"]): string {
  if (!c.total) return "";
  const parts = [`${c.passed} of ${c.total} checks passed`];
  if (c.failed) parts.push(`${c.failed} failed`);
  if (c.running) parts.push(`${c.running} running`);
  return parts.join(" · ");
}

/** Merge is offered on an open PR its forge has not found a conflict in. */
export const canMerge = (s: Pick<PrStatus, "state" | "mergeable">) => s.state === "open" && s.mergeable !== false;

/** Why an open PR cannot be merged yet, or null when it can: checks done and
 *  passing, no conflict, and GitHub's mergeable_state (branch protection,
 *  required reviews) clean. */
export function mergeBlock(s: Pick<PrStatus, "state" | "mergeable" | "mergeableState" | "counts">): string | null {
  if (s.state !== "open") return null;
  if (s.mergeable === false || s.mergeableState === "dirty") return "Has conflicts";
  if (s.counts.running) return "Checks running";
  if (s.counts.failed) return "Checks failed";
  switch (s.mergeableState) {
    case "blocked": return "Blocked: required review or branch protection";
    case "behind": return "Branch is behind its base";
    case "draft": return "Draft";
    case "unstable": return "Checks not passing";
  }
  if (s.mergeable === null || s.mergeableState === "unknown") return "Checking mergeability…";
  return null;
}

/** Fix is offered on an open PR whose checks failed or that conflicts with
 *  its base. A conflicted PR has no checks to fail: GitHub runs no
 *  `pull_request` workflow it cannot make the merge commit for. */
export const canFix = (s: Pick<PrStatus, "state" | "mergeable" | "checks">) =>
  s.state === "open" && (s.mergeable === false || s.checks.some((c) => c.status === "failed"));

/** Context-specific label for the Fix action: "Fix conflicts", "Fix failing checks",
 *  or "Fix conflicts & checks". Shared by PullRequestCard and ForYouTriagePanel. */
export function fixLabel(s: Pick<PrStatus, "mergeable" | "checks">): string {
  const conflicts = s.mergeable === false;
  const failed = s.checks.some((c) => c.status === "failed");
  if (conflicts && failed) return "Fix conflicts & checks";
  if (conflicts) return "Fix conflicts";
  if (failed) return "Fix failing checks";
  return "Fix";
}

/** Disabled state, label, and tooltip for the Fix button on PullRequestCard. */
export function prFixState(
  s: Pick<PrStatus, "mergeable" | "checks">,
  opts: { pending?: boolean; sent?: boolean; jobRunning?: boolean },
): { disabled: boolean; label: string; title: string } {
  if (opts.pending) return { disabled: true, label: "Asking…", title: "Asking the job to fix it" };
  if (opts.jobRunning) return { disabled: true, label: "Fixing…", title: "The job is already working on this" };
  if (opts.sent) return { disabled: true, label: "Asked the job to fix it", title: "The job has been asked to fix it" };
  return { disabled: false, label: fixLabel(s), title: "Ask the job to fix it" };
}

/** Label for opening a pull request externally in a new tab. */
export function prExternalLabel(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "github.com" || host.endsWith(".github.com")) return "Open on GitHub";
    if (host === "gitlab.com" || host.endsWith(".gitlab.com")) return "Open on GitLab";
  } catch {
    // fall through
  }
  return "Open pull request";
}

/** Fix: the job's next turn, told which checks failed and whether it
 *  conflicts. The checks' sentence stays first and word for word strut's
 *  own (`checksFixPrompt`), which reads a turn holding it as a Fix click. */
export function fixPrompt(s: Pick<PrStatus, "repo" | "number" | "head" | "base" | "mergeable" | "checks">): string {
  const failed = s.checks.filter((c) => c.status === "failed").map((c) => c.name);
  const said: string[] = [];
  if (failed.length) said.push(`The checks on ${s.repo}#${s.number} failed: ${failed.join(", ")}. Find out why, fix it, and push the fix to ${s.head} — the same pull request.`);
  if (s.mergeable === false) said.push(`${s.repo}#${s.number} has conflicts with ${s.base}. Merge ${s.base} into ${s.head}, resolve them, and push to ${s.head} — the same pull request.`);
  return said.join(" ");
}

/** Read again while it can still change. */
export const prLive = (state: PrStatus["state"] | undefined) => state !== "merged" && state !== "closed";

/** Refusals that polling again will not clear: a bad address, an unsupported
 *  host, or a token the forge refused for this PR. */
const PERMANENT_PR_ERROR = /^(?:pr_bad_url|pr_no_provider|github_unauthorized|github_not_found):/;

/** Whether an error reading a PR is permanent (polling again won't help). */
export function isPermanentPrError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return PERMANENT_PR_ERROR.test(msg);
}

/** Next polling interval for a PR status query, or `false` to stop.
 *  Settled PRs (merged/closed) and permanent refusals stop polling; transient
 *  failures (timeouts, network drops, rate limits, 5xx) keep polling so the
 *  card recovers without a page reload. */
export function prRefetchInterval(
  state: { data?: Pick<PrStatus, "state">; error: unknown },
  intervalMs: number,
): number | false {
  if (!prLive(state.data?.state)) return false;
  if (state.error && isPermanentPrError(state.error)) return false;
  return intervalMs;
}

export interface PrMergeCandidate {
  url: string;
  repo: string;
  number: number;
  job?: string;
  title?: string;
}

/** Extract deduplicated PR candidates from conversation deliverables, keeping
 *  only PRs whose repository appears at least twice in the conversation. */
export function multiPrCandidatesOf(
  deliverables: readonly { item: { job?: string; artifact: Pick<ArtifactRef, "kind" | "url" | "content" | "title"> } }[],
): PrMergeCandidate[] {
  const byKey = new Map<string, PrMergeCandidate>();
  for (const d of deliverables) {
    const pr = prOf(d.item.artifact);
    if (!pr) continue;
    const k = prKey(pr);
    const existing = byKey.get(k);
    if (existing) {
      if (!existing.job && d.item.job) existing.job = d.item.job;
      continue;
    }
    byKey.set(k, {
      url: pr.url,
      repo: pr.repo,
      number: pr.number,
      ...(d.item.job ? { job: d.item.job } : {}),
      ...(d.item.artifact.title ? { title: d.item.artifact.title } : {}),
    });
  }
  const all = [...byKey.values()];
  const repoCounts = new Map<string, number>();
  for (const c of all) {
    const rk = c.repo.toLowerCase();
    repoCounts.set(rk, (repoCounts.get(rk) ?? 0) + 1);
  }
  return all
    .filter((c) => (repoCounts.get(c.repo.toLowerCase()) ?? 0) >= 2)
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
}

