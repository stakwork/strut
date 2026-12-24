import { z } from "zod";
import { defineStep } from "../../../core.js";
import type { JobListing } from "../../../job-index.js";
import { PEOPLE_READ_MAX, type Names, type PeopleReader } from "../../../people.js";
import { onJobsServer, requireJobIndex } from "./_shared.js";

/**
 * The job index's listing (plans/job-index.md §5) as a step, so a turn can
 * find an earlier job by words. `GET /jobs` is the same read over HTTP.
 * Each row also says whose it is (`whose`), so a turn can tell the person's
 * own job from another person's on the same work (plans/synthesis.md §1).
 */
export default defineStep({
  type: "job/list",
  description:
    `Earlier JOBS here, newest-used first: { jobs: [{ job, title?, whose?, createdBy?, actors?, createdAt?, usedAt, busy?, runs, holds, about? }], searchedSince? }. ` +
    `A row's \`about\`: the graph nodes the job is linked to (ref_ids); \`about\` in the input lists only the jobs linked to that node. ` +
    `\`q\` searches by words: every word must appear in a job's title (its id, when it has none) or in the title or summary of something it delivered — ` +
    `so "landing page" finds the job whose plan is titled that. \`whose\` is "yours", "<name>'s" or "another person's". \`busy\` names the run working in it now. ` +
    `A search reads for about 5 seconds: when it stops before the oldest job, \`searchedSince\` says how far back it got (jobs used before then were not searched). ` +
    `Then job/get for what a job produced, its files, and the thread an agent step can continue.`,
  input: z.object({
    q: z.string().optional().describe("Words to search for; all must match. Omit to list every job."),
    workflow: z.string().optional().describe("Only jobs with a run of this workflow."),
    prefix: z.string().optional().describe("Only jobs whose id starts with this (an app's own: app/<name>/)."),
    about: z.string().min(1).optional().describe("Only the jobs linked to this graph node (its ref_id), newest-used first."),
    limit: z.number().int().positive().optional().describe("At most this many, newest-used first."),
  }),
  output: z.object({ jobs: z.array(z.any()), searchedSince: z.string().optional() }),
  async run(cfg, ctx) {
    const there = await onJobsServer(ctx, "job/list", cfg.prefix, cfg);
    if (there) return there.output as { jobs: unknown[]; searchedSince?: string };
    const { jobs, searchedSince } = await requireJobIndex(ctx.services).list(cfg);
    const people = (ctx.services as { people?: PeopleReader } | undefined)?.people;
    const others = [...new Set(jobs.filter((j) => !mine(j, ctx.actor)).flatMap((j) => (j.createdBy ? [j.createdBy] : [])))].slice(0, PEOPLE_READ_MAX);
    const names: Names = people && others.length ? await people.names(others).catch(() => ({})) : {};
    return {
      jobs: jobs.map((j) => {
        const name = j.createdBy ? names[j.createdBy]?.name : undefined;
        const whose = mine(j, ctx.actor) ? "yours" : name ? `${name}'s` : j.createdBy ? "another person's" : undefined;
        return whose ? { ...j, whose } : j;
      }),
      ...(searchedSince ? { searchedSince } : {}),
    };
  },
});

/** The run's person launched a run under the job. */
const mine = (j: JobListing, actor: string | undefined): boolean => !!actor && (j.actors ?? (j.createdBy ? [j.createdBy] : [])).includes(actor);
