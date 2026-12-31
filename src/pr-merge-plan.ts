/**
 * Multi-PR file-overlap graph and minimum-rerun merge wave planner.
 *
 * Groups open pull requests targeting the same repository into merge waves:
 * - PRs in the same wave touch disjoint files and can be updated and merged
 *   in parallel without causing merge conflicts for each other.
 * - PRs that touch overlapping files are placed in sequential waves (Wave 1,
 *   Wave 2, …) with the exact overlapping file paths called out so Wave 2+
 *   PRs are not rebased and re-tested in CI before Wave 1 merges.
 * - Already merged or closed PRs are excluded; repositories with fewer than
 *   2 open PRs are omitted.
 */

export type PrMergeState = "open" | "draft" | "merged" | "closed";
export type PrMergeCheckStatus = "failed" | "running" | "passed" | "skipped";

export interface PrMergeCheck {
  name: string;
  status: PrMergeCheckStatus;
  url?: string;
}

export interface PrMergeCounts {
  passed: number;
  failed: number;
  running: number;
  skipped: number;
  total: number;
}

export interface PrMergeInput {
  url: string;
  repo: string;
  number: number;
  title: string;
  state: PrMergeState;
  author?: string;
  head: string;
  base: string;
  headSha: string;
  mergeable: boolean | null;
  mergeableState?: string;
  checks: PrMergeCheck[];
  counts: PrMergeCounts;
  /** Changed file paths (relative to repo root; renames include both paths). */
  files: string[];
  /** True when the forge's changed-file list was truncated. */
  filesTruncated?: boolean;
  /** Optional job id that produced this PR. */
  job?: string;
}

export interface PrMergeBlocker {
  number: number;
  title: string;
  url: string;
  wave: number;
  files: string[];
}

export interface PrMergeItem {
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
  checks: PrMergeCheck[];
  counts: PrMergeCounts;
  filesCount: number;
  filesTruncated?: boolean;
  dirty: boolean;
  ready: boolean;
  job?: string;
  wave: number;
  /** Earlier-wave PRs that share at least one changed file with this PR. */
  blockedBy: PrMergeBlocker[];
}

export interface PrMergeWave {
  wave: number;
  label: string;
  prs: PrMergeItem[];
}

export interface PrOverlapEdge {
  prs: [number, number];
  files: string[];
}

export interface PrMergeGroup {
  repo: string;
  totalOpen: number;
  waves: PrMergeWave[];
  overlaps: PrOverlapEdge[];
  overlappingFiles: string[];
  hasConflicts: boolean;
  filesTruncated?: boolean;
}

export function isPrDirty(pr: Pick<PrMergeInput, "mergeable" | "mergeableState">): boolean {
  return pr.mergeable === false || pr.mergeableState === "dirty";
}

export function isPrReady(pr: Pick<PrMergeInput, "state" | "mergeable" | "mergeableState" | "counts">): boolean {
  if (pr.state !== "open") return false;
  if (isPrDirty(pr)) return false;
  if (pr.counts.failed > 0 || pr.counts.running > 0) return false;
  if (pr.mergeable === null || pr.mergeableState === "unknown") return false;
  if (
    pr.mergeableState === "blocked" ||
    pr.mergeableState === "behind" ||
    pr.mergeableState === "draft" ||
    pr.mergeableState === "unstable"
  ) {
    return false;
  }
  return true;
}

function readinessRank(pr: PrMergeInput): number {
  const dirty = isPrDirty(pr);
  if (pr.state === "draft") return dirty ? 0 : 1;
  if (dirty) return 2;
  if (pr.counts.failed > 0) return 3;
  if (isPrReady(pr)) return 5;
  return 4;
}

function waveLabel(wave: number, count: number): string {
  if (wave === 1) return count > 1 ? "Merge in parallel" : "Merge first";
  const prev = wave - 1;
  return count > 1 ? `Update & merge in parallel after Wave ${prev}` : `Update after Wave ${prev} merges`;
}

function sharedFiles(a: ReadonlySet<string>, b: ReadonlySet<string>): string[] {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  const out: string[] = [];
  for (const f of small) {
    if (big.has(f)) out.push(f);
  }
  out.sort();
  return out;
}

/**
 * Partition open pull requests by repository into minimum-rerun merge waves.
 * Merged and closed PRs are ignored, and repositories with fewer than 2 open
 * PRs are omitted.
 */
export function planPrMergeWaves(prs: readonly PrMergeInput[]): PrMergeGroup[] {
  // 1. Filter to open/draft PRs and deduplicate by normalized URL.
  const seen = new Set<string>();
  const byRepo = new Map<string, { displayRepo: string; list: PrMergeInput[] }>();

  for (const pr of prs) {
    if (pr.state === "merged" || pr.state === "closed") continue;
    const key = pr.url.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const repoKey = pr.repo.trim().toLowerCase();
    if (!repoKey) continue;
    let bucket = byRepo.get(repoKey);
    if (!bucket) {
      bucket = { displayRepo: pr.repo.trim(), list: [] };
      byRepo.set(repoKey, bucket);
    }
    bucket.list.push(pr);
  }

  const groups: PrMergeGroup[] = [];

  for (const { displayRepo, list } of byRepo.values()) {
    if (list.length < 2) continue;

    // 2. Build normalized changed-file sets and pairwise overlap graph.
    const fileSets = list.map((pr) => {
      const set = new Set<string>();
      for (const f of pr.files) {
        const clean = f.trim();
        if (clean) set.add(clean);
      }
      return set;
    });

    const adj = Array.from({ length: list.length }, () => new Map<number, string[]>());
    const overlaps: PrOverlapEdge[] = [];
    const overlappingFileSet = new Set<string>();

    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]!;
        // PRs targeting different base branches do not directly conflict on merge.
        if (a.base && b.base && a.base !== b.base) continue;
        const files = sharedFiles(fileSets[i]!, fileSets[j]!);
        if (files.length === 0) continue;
        adj[i]!.set(j, files);
        adj[j]!.set(i, files);
        const pair: [number, number] = a.number <= b.number ? [a.number, b.number] : [b.number, a.number];
        overlaps.push({ prs: pair, files });
        for (const f of files) overlappingFileSet.add(f);
      }
    }

    overlaps.sort((x, y) => x.prs[0] - y.prs[0] || x.prs[1] - y.prs[1]);

    // 3. Assign waves greedily: prioritize cleaner/ready PRs first, then lower
    //    conflict degree (puts larger independent sets into Wave 1 to minimize
    //    total CI reruns), then PR number ascending for deterministic output.
    const order = list.map((_, idx) => idx);
    order.sort((i, j) => {
      const rDiff = readinessRank(list[j]!) - readinessRank(list[i]!);
      if (rDiff !== 0) return rDiff;
      const degDiff = adj[i]!.size - adj[j]!.size;
      if (degDiff !== 0) return degDiff;
      return list[i]!.number - list[j]!.number;
    });

    const waveOf = new Array<number>(list.length).fill(0);
    const waveMembers: number[][] = [];

    for (const idx of order) {
      let assigned = 0;
      for (let w = 0; w < waveMembers.length; w++) {
        const conflictsWithWave = waveMembers[w]!.some((other) => adj[idx]!.has(other));
        if (!conflictsWithWave) {
          assigned = w + 1;
          waveMembers[w]!.push(idx);
          break;
        }
      }
      if (assigned === 0) {
        waveMembers.push([idx]);
        assigned = waveMembers.length;
      }
      waveOf[idx] = assigned;
    }

    // 4. Materialize waves and explicit earlier-wave blockers.
    const waves: PrMergeWave[] = waveMembers.map((members, wIdx) => {
      const waveNum = wIdx + 1;
      const items: PrMergeItem[] = members.map((idx) => {
        const pr = list[idx]!;
        const blockedBy: PrMergeBlocker[] = [];
        for (const [otherIdx, files] of adj[idx]!.entries()) {
          const otherWave = waveOf[otherIdx]!;
          if (otherWave < waveNum) {
            const other = list[otherIdx]!;
            blockedBy.push({
              number: other.number,
              title: other.title,
              url: other.url,
              wave: otherWave,
              files,
            });
          }
        }
        blockedBy.sort((a, b) => a.wave - b.wave || a.number - b.number);

        return {
          url: pr.url,
          repo: pr.repo,
          number: pr.number,
          title: pr.title,
          state: pr.state as "open" | "draft",
          ...(pr.author ? { author: pr.author } : {}),
          head: pr.head,
          base: pr.base,
          headSha: pr.headSha,
          mergeable: pr.mergeable,
          ...(pr.mergeableState ? { mergeableState: pr.mergeableState } : {}),
          checks: pr.checks,
          counts: pr.counts,
          filesCount: fileSets[idx]!.size,
          ...(pr.filesTruncated ? { filesTruncated: true } : {}),
          dirty: isPrDirty(pr),
          ready: isPrReady(pr),
          ...(pr.job ? { job: pr.job } : {}),
          wave: waveNum,
          blockedBy,
        };
      });

      items.sort((a, b) => Number(b.ready) - Number(a.ready) || Number(a.dirty) - Number(b.dirty) || a.number - b.number);
      return {
        wave: waveNum,
        label: waveLabel(waveNum, items.length),
        prs: items,
      };
    });

    const anyDirty = waves.some((w) => w.prs.some((p) => p.dirty));
    const anyTruncated = list.some((p) => p.filesTruncated);
    groups.push({
      repo: displayRepo,
      totalOpen: list.length,
      waves,
      overlaps,
      overlappingFiles: [...overlappingFileSet].sort(),
      hasConflicts: overlaps.length > 0 || anyDirty,
      ...(anyTruncated ? { filesTruncated: true } : {}),
    });
  }

  groups.sort((a, b) => Number(b.hasConflicts) - Number(a.hasConflicts) || b.overlaps.length - a.overlaps.length || a.repo.localeCompare(b.repo));
  return groups;
}

function prStatusTag(pr: PrMergeItem): string {
  const tags: string[] = [];
  if (pr.state === "draft") tags.push("draft");
  if (pr.dirty) tags.push("has merge conflicts");
  if (pr.counts.failed > 0) tags.push(`${pr.counts.failed} check${pr.counts.failed === 1 ? "" : "s"} failed`);
  else if (pr.counts.running > 0) tags.push("checks running");
  else if (pr.counts.total > 0) tags.push("checks passed");
  return tags.length > 0 ? tags.join(", ") : "open";
}

/**
 * Concise plain-text summary injected into Jamie's orchestrator prompt when
 * a conversation has 2+ open PRs in the same repository, so Jamie proactively
 * knows about file overlaps, conflicts, and wave ordering.
 */
export function formatPrMergePlanContext(groups: readonly PrMergeGroup[]): string {
  if (groups.length === 0) return "";
  const lines: string[] = ["Open pull requests in this conversation (grouped into merge waves to minimize CI reruns):"];
  for (const g of groups) {
    const waveSummary =
      g.overlaps.length > 0
        ? `${g.totalOpen} open PRs, ${g.waves.length} waves — file overlaps detected`
        : g.hasConflicts
          ? `${g.totalOpen} open PRs, ${g.waves.length} wave — merge conflicts with base`
          : `${g.totalOpen} open PRs, 1 wave — disjoint files, safe to merge in parallel`;
    lines.push(`- ${g.repo} (${waveSummary}):`);
    for (const w of g.waves) {
      const prDesc = w.prs.map((p) => {
        const blockerText =
          p.blockedBy.length > 0
            ? `; overlaps ${p.blockedBy
                .map((b) => {
                  const preview = b.files.slice(0, 3).join(", ");
                  const more = b.files.length > 3 ? ` +${b.files.length - 3} more` : "";
                  return `#${b.number} on ${preview}${more}`;
                })
                .join("; ")}`
            : "";
        return `#${p.number} "${p.title}" (${prStatusTag(p)}${blockerText})`;
      });
      lines.push(`  - Wave ${w.wave} (${w.label}): ${prDesc.join("; ")}`);
    }
  }
  if (groups.some((g) => g.overlaps.length > 0)) {
    lines.push("Avoid rebasing or re-running CI on Wave 2+ PRs until the overlapping earlier-wave PRs merge.");
  }
  return `${lines.join("\n")}\n\n`;
}

export function updatePrPrompt(
  pr: Pick<PrMergeItem, "repo" | "number" | "title" | "head" | "base" | "dirty" | "blockedBy">,
): string {
  const conflictPart = pr.dirty ? " resolve its merge conflicts," : "";
  const overlapPart =
    pr.blockedBy.length > 0 ? ` (after ${pr.blockedBy.map((b) => `#${b.number}`).join(", ")} merges)` : "";
  return `Update ${pr.repo}#${pr.number} ("${pr.title}") from ${pr.base}${overlapPart},${conflictPart} and push to ${pr.head} — the same pull request.`;
}

export function updateWavePrompt(repo: string, wave: Pick<PrMergeWave, "wave" | "prs">): string {
  const nums = wave.prs.map((p) => `#${p.number}`).join(", ");
  return `Update Wave ${wave.wave} pull requests in ${repo} (${nums}) from their base branch, resolve any merge conflicts, and push to their existing branches.`;
}
