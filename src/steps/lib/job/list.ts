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
    `List earlier jobs here, newest-used first. \`q\` matches every word in a job's title or in what it delivered; a search stops after about 5 s, and \`searchedSince\` says how far back it got. ` +
    `Then job/get for a job's outputs, files and threads.`,
  input: z.object({
    q: z.string().optional().describe("words that must all match; omit to list every job"),
    workflow: z.string().optional().describe("only jobs with a run of this workflow"),
    prefix: z.string().optional().describe("only job ids starting with this (an app's: app/<name>/)"),
    about: z.string().min(1).optional().describe("only jobs linked to this graph node (ref_id)"),
    limit: z.number().int().positive().optional().describe("at most this many"),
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
