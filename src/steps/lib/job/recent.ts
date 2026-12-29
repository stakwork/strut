import { z } from "zod";
import { defineStep } from "../../../core.js";
import type { JobArtifact } from "../../../job-index.js";
import { prOf } from "../../../pr-checks.js";
import { RECENT, newerDay, recentOutput } from "../context/recent.js";
import { requireJobIndex } from "./_shared.js";

/**
 * The `Recent Jobs` page of Recent Work (plans/recent-work.md §5,
 * plans/synthesis.md §1): this run's person's jobs, newest used first, with
 * the repositories each checked out and what it delivered. Never another
 * person's, so a person with none has an empty list: another person's work
 * on the same thing is found by `job/list { q }` when work starts.
 */
export default defineStep({
  type: "job/recent",
  description:
    "YOUR recent jobs here, newest used first (by the day, then by name): { items: [{ name (its title), what (its id, its repositories, whether it is working now, what it delivered: its pull request with the state the job last reported, else its newest deliverable), at, link (the pull request) }], total (how many are yours, when that is quick to count) }. Never another person's. job/get for one.",
  effect: "read",
  input: z.object({}),
  output: recentOutput,
  async run(_cfg, ctx) {
    if (!ctx.actor) return { items: [] };
    const { jobs, total } = await requireJobIndex(ctx.services).list({ actor: ctx.actor, limit: RECENT.pageItems, artifacts: true, count: true });
    return {
      ...(total !== undefined ? { total } : {}),
      // The newest used (the index's order), shown by the day each was used,
      // then by name (`newerDay`): moving between two jobs moves neither.
      items: jobs
        .map((j) => {
          const { delivered, link } = deliveredBy(j.artifacts ?? []);
          return {
            name: j.title ?? j.job,
            what: [`job ${j.job}`, j.repos?.length ? j.repos.join(", ") : "", j.busy ? "working now" : "", delivered].filter(Boolean).join("; "),
            at: j.usedAt,
            ...(link ? { link } : {}),
            node: { type: "StrutJob", id: j.job },
            mine: true,
          };
        })
        .sort((x, y) => newerDay(x.at, y.at) || x.name.localeCompare(y.name)),
    };
  },
});

/** What a job delivered, in a few words: its newest pull request as
 *  `owner/repo#n` with the state the job last reported (no call to its forge),
 *  else its newest deliverable's title. */
function deliveredBy(artifacts: readonly JobArtifact[]): { delivered?: string; link?: string } {
  for (const a of artifacts) {
    const pr = prOf(a);
    if (!pr) continue;
    const state = stateOf(a.content);
    return { delivered: `delivered ${pr.repo}#${pr.number}${state ? ` (${state})` : ""}`, link: pr.url };
  }
  const newest = artifacts[0];
  return newest ? { delivered: `delivered "${newest.title}"` } : {};
}

/** A pull request's `content.state` as the job reported it (`open`,
 *  `draft`, `merged`, `closed`); content may be JSON text. */
function stateOf(content: unknown): string | undefined {
  let c = content;
  if (typeof c === "string") {
    try {
      c = JSON.parse(c);
    } catch {
      return undefined;
    }
  }
  const state = (c as { state?: unknown } | null | undefined)?.state;
  return typeof state === "string" && state ? state : undefined;
}
