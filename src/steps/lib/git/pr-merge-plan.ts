import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { ConversationsCapability, ConversationViewer } from "../../../conversations.js";
import type { JobsCapability } from "../../../jobs.js";
import { pullRequestAt } from "../../../git-hosts.js";
import { formatPrMergePlanContext, planPrMergeWaves, type PrMergeGroup, type PrMergeInput } from "../../../pr-merge-plan.js";
import { callForgeStep, forgeStepFor, pullRequestStatusOutput, type PullRequestStatus } from "./_forge.js";

const EXAMPLE = `- id: plan
  type: git/pr-merge-plan
  config:
    prs:
      - url: "https://github.com/org/repo/pull/12"
      - url: "https://github.com/org/repo/pull/15"`;

export interface PrCandidate {
  url: string;
  repo: string;
  number: number;
  job?: string;
}

export interface PrMergePlanError {
  url: string;
  repo: string;
  number: number;
  error: string;
}

export interface PrMergePlanResult {
  groups: PrMergeGroup[];
  errors: PrMergePlanError[];
  /** Concise plain-text summary for Jamie's orchestrator prompt; empty when no multi-PR repo exists. */
  contextText: string;
}

function artifactPrUrl(a: unknown): string | null {
  if (!a || typeof a !== "object") return null;
  const rec = a as Record<string, unknown>;
  if (rec["kind"] !== "pull_request") return null;
  if (typeof rec["url"] === "string" && rec["url"].trim()) return rec["url"].trim();
  const content = rec["content"];
  if (content && typeof content === "object" && typeof (content as Record<string, unknown>)["url"] === "string") {
    return ((content as Record<string, unknown>)["url"] as string).trim();
  }
  if (typeof content === "string") {
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      if (typeof parsed?.["url"] === "string" && parsed["url"].trim()) return parsed["url"].trim();
    } catch {
      if (content.trim().startsWith("http")) return content.trim();
    }
  }
  return null;
}

/** Extract deduplicated PR candidates from a conversation's turns and linked jobs. */
export async function collectSessionPrs(session: string, ctx: StepContext<StrutCapabilities>): Promise<PrCandidate[]> {
  const conversations = (ctx?.services as { conversations?: ConversationsCapability } | undefined)?.conversations;
  if (!conversations || !session.trim()) return [];
  const viewer: ConversationViewer = ctx.actor ? { actor: ctx.actor } : {};
  const view = await conversations.get({ session, limit: 100 }, viewer).catch(() => null);
  if (!view?.turns?.length) return [];

  const byKey = new Map<string, PrCandidate>();
  const add = (url: string | null, job?: string) => {
    if (!url) return;
    const parsed = pullRequestAt(url);
    if (!parsed) return;
    const key = parsed.url.toLowerCase();
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.job && job) existing.job = job;
      return;
    }
    byKey.set(key, { url: parsed.url, repo: parsed.repo, number: parsed.number, ...(job ? { job } : {}) });
  };

  const jobIds = new Set<string>(view.jobs ?? []);
  for (const turn of view.turns) {
    const turnJob = turn.jobs?.length === 1 ? turn.jobs[0]?.job : undefined;
    for (const j of turn.jobs ?? []) jobIds.add(j.job);
    for (const d of turn.delivered ?? []) {
      jobIds.add(d.job);
      for (const a of d.artifacts ?? []) add(artifactPrUrl(a), d.job);
    }
    for (const a of turn.artifacts ?? []) {
      const job = (a as { job?: string }).job ?? turnJob;
      add(artifactPrUrl(a), job);
    }
  }
  const jobs = (ctx?.services as { jobs?: Pick<JobsCapability, "get"> } | undefined)?.jobs;
  if (jobs?.get && jobIds.size > 0) {
    const views = await Promise.all([...jobIds].map((job) => jobs.get!(job).catch(() => null)));
    for (const jv of views) {
      if (!jv) continue;
      for (const a of jv.artifacts ?? []) add(artifactPrUrl(a), jv.job);
    }
  }
  return [...byKey.values()];
}

/** Deduplicate and parse PR candidates from explicit input. */
export function normalizePrCandidates(
  prs: readonly { url: string; job?: string }[],
): PrCandidate[] {
  const byKey = new Map<string, PrCandidate>();
  for (const item of prs) {
    const parsed = pullRequestAt(item.url);
    if (!parsed) continue;
    const key = parsed.url.toLowerCase();
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.job && item.job) existing.job = item.job;
      continue;
    }
    byKey.set(key, { url: parsed.url, repo: parsed.repo, number: parsed.number, ...(item.job ? { job: item.job } : {}) });
  }
  return [...byKey.values()];
}

/** Keep only candidates belonging to a repo with 2+ PRs so single-PR repos make 0 forge calls. */
export function multiPrRepoCandidates(candidates: readonly PrCandidate[]): PrCandidate[] {
  const counts = new Map<string, number>();
  for (const c of candidates) {
    const k = c.repo.toLowerCase();
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return candidates.filter((c) => (counts.get(c.repo.toLowerCase()) ?? 0) >= 2);
}

/**
 * Group multiple open pull requests in the same repository into minimum-rerun
 * merge waves based on changed-file overlap.
 */
export async function buildPrMergePlan(
  candidates: readonly PrCandidate[],
  fetchStatus: (url: string) => Promise<PullRequestStatus>,
): Promise<PrMergePlanResult> {
  const multi = multiPrRepoCandidates(candidates);
  if (multi.length < 2) {
    return { groups: [], errors: [], contextText: "" };
  }

  const inputs: PrMergeInput[] = [];
  const errors: PrMergePlanError[] = [];

  await Promise.all(
    multi.map(async (c) => {
      try {
        const status = await fetchStatus(c.url);
        inputs.push({
          url: status.url,
          repo: status.repo,
          number: status.number,
          title: status.title,
          state: status.state,
          ...(status.author ? { author: status.author } : {}),
          head: status.head,
          base: status.base,
          headSha: status.headSha,
          mergeable: status.mergeable,
          ...(status.mergeableState ? { mergeableState: status.mergeableState } : {}),
          checks: status.checks.map((ch) => ({
            name: ch.name,
            status: ch.status,
            ...(ch.url ? { url: ch.url } : {}),
          })),
          counts: status.counts,
          files: status.files ?? [],
          ...(status.filesTruncated ? { filesTruncated: true } : {}),
          ...(c.job ? { job: c.job } : {}),
        });
      } catch (err) {
        errors.push({
          url: c.url,
          repo: c.repo,
          number: c.number,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );

  const groups = planPrMergeWaves(inputs);
  const contextText = formatPrMergePlanContext(groups);
  return { groups, errors, contextText };
}

export default defineStep({
  type: "git/pr-merge-plan",
  effect: "read",
  description:
    "Detect multiple open pull requests targeting the same repository, inspect their live state, checks, mergeability and changed files using the viewer's token, " +
    "and partition them into minimum-rerun merge waves (disjoint files in the same parallel wave; overlapping files in sequential waves with explicit file paths). " +
    "Excludes merged and closed PRs, and omits repositories with fewer than 2 open PRs.\n\n" +
    EXAMPLE,
  input: z.object({
    prs: z
      .array(
        z.object({
          url: z.string().min(1),
          job: z.string().optional(),
          title: z.string().optional(),
        }),
      )
      .optional()
      .describe("Pull requests to inspect and group."),
    session: z
      .string()
      .optional()
      .describe("Conversation session id: collects its pull requests when `prs` is omitted."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>): Promise<PrMergePlanResult> {
    const candidates = cfg.prs
      ? normalizePrCandidates(cfg.prs)
      : cfg.session
        ? await collectSessionPrs(cfg.session, ctx)
        : [];
    return buildPrMergePlan(candidates, async (url) => {
      const step = forgeStepFor(ctx, url, "pull_request_status", "reads a pull request");
      return pullRequestStatusOutput.parse(await callForgeStep(ctx, step, { url, files: true }));
    });
  },
});
