import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { isAdminPage } from "../../../sealed.js";
import { requireKeeper, requireTrials } from "./_shared.js";

/**
 * KEEP A PAST JOB AS A TEST (Jamie's "Keep as a test" on a finished job):
 * the job's first turn becomes a case (src/job-case.ts: run again seeing
 * the server as it was when it was asked) on every check of the pages it
 * used, so every later test of those pages runs it too. Runs nothing and
 * spends nothing, so the job's own person may keep it, on strut's own page.
 * With `rule` — what the person says it should have done — that sentence
 * becomes a check on the page with this job as its first case: a rule on a
 * page judges every later run of it, so only an admin's page adds one here.
 */
export default defineStep({
  type: "knowledge/keep-job",
  effect: "write",
  description:
    "Keep a past job as a TEST: its first turn becomes a case, run again seeing the server as it was when that job was asked, on every check of `concepts` (the pages it used; a check that is not about a run gives no verdict on it). " +
    "With `rule`, what it should have done becomes a check on that page with the job as its first case (an admin's). Runs nothing. " +
    "Returns { ok, case, pages: [{ concept, checks }] (on how many checks of each the case now is), rule? (the new check's id) }.",
  input: z.object({
    job: z.string().min(1).describe("The past job, by id."),
    concepts: z.array(z.string().min(1)).min(1).max(20).describe("The pages it used, by exact name (job/get with concepts lists them)."),
    rule: z
      .object({
        concept: z.string().min(1).describe("The page the rule is on."),
        text: z.string().min(1).describe("ONE plain sentence: what the job should have done."),
      })
      .optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireKeeper(ctx, "knowledge/keep-job", cfg.job);
    if (cfg.rule && !isAdminPage(ctx) && !ctx.proposal) throw new Error("knowledge/keep-job: a new rule on a page judges every later run of it, so only an admin adds one here");
    const r = await requireTrials(ctx, "knowledge/keep-job").keepJob({ job: cfg.job, concepts: cfg.concepts, ...(cfg.rule ? { rule: cfg.rule } : {}) }, ctx);
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
