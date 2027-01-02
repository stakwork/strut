import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { LIMIT_MAX_MINUTES } from "../../../follow-ups.js";
import { isAdminPage, requireAdminOrBudget, requireTrials, tellJob } from "./_shared.js";

/**
 * RUN a check (plans/claim-trials.md §3), or a task set: each case, `n`
 * times, as fresh runs, as things are, on each ARM — main or a branch
 * (specs/EVAL_SPEC.md §5). The claim is on a Concept, a workflow or a step;
 * a task set is a package's claim sets (plans/datasets-and-training.md). A
 * run is a TRIAL: nothing it starts leaves it (a job, a proposal, a run on
 * another strut are held), and the check judges every sample whatever its
 * policy. Returns at once; the trial is kept (its id is the batch's), and
 * knowledge/trials reads it: each arm's verdicts, time and cost, against
 * the first. In a job's turn strut follows it up (`tellJob`): the job gets
 * one turn when it ends, with knowledge/trials' `brief`.
 *
 * `stop` ends one instead: an admin's page any, a job only what it started.
 */
export default defineStep({
  type: "knowledge/trial",
  effect: "write",
  description:
    "Run a check (claim) or a task set (package) `n` times per case on each arm (`branches`: branch names or \"main\"), judged by every check its cases test. Trial runs start nothing outside themselves. " +
    "Returns at once with { batch: { id, total } }; knowledge/trials { trial: id } reads each arm against the first. In a job, strut sends the result as a new turn (`followUp: true`): end your turn instead of waiting. " +
    "`stop` ends one this job started, keeping its verdicts so far. Admin page, or a job with a budget.",
  input: z.object({
    claim: z.string().optional().describe("The check, by its claim id."),
    package: z.string().optional().describe("A task set instead (knowledge/trials lists them)."),
    n: z.number().int().min(1).default(4).describe("Samples of each case on each arm (at most 20; 100 with a budget)."),
    root: z.string().optional().describe("Optional target Concept root for routing-miss observation during the trial."),
    branch: z.string().optional().describe("Run every sample on this branch, its pages and its params; main when absent."),
    branches: z.array(z.string()).optional().describe('The arms, each a branch or "main"; each is compared with the first.'),
    budgetUsd: z.number().positive().optional().describe("Admin page only: its own budget, in dollars."),
    record: z.boolean().optional().describe("Keep every model call of its samples, for knowledge/dataset."),
    stop: z.string().optional().describe("Alone: a batch id (this step's, or knowledge/test's) to stop."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireAdminOrBudget(ctx, "knowledge/trial");
    if (cfg.stop) {
      const by = isAdminPage(ctx) ? { why: "a person stopped it" } : { job: ctx.budgetJob ?? "", why: "the job stopped it" };
      const r = await requireTrials(ctx, "knowledge/trial").stop({ id: cfg.stop, ...by });
      if (!("ok" in r)) throw new Error(r.error);
      return r;
    }
    // A budget of its own is a person's yes to the spending, typed on strut's own page.
    if (cfg.budgetUsd !== undefined && !isAdminPage(ctx)) throw new Error("knowledge/trial: a budget of its own is set on strut's own page by an admin; a job's trial spends the job's budget");
    const r = await requireTrials(ctx, "knowledge/trial").trial({
      ...(cfg.claim ? { claim: cfg.claim } : {}),
      ...(cfg.package ? { package: cfg.package } : {}),
      n: cfg.n,
      ...(cfg.root ? { root: cfg.root } : {}),
      ...(cfg.branch ? { branch: cfg.branch } : {}),
      ...(cfg.branches?.length ? { branches: cfg.branches } : {}),
      ...(cfg.budgetUsd !== undefined ? { budgetUsd: cfg.budgetUsd } : {}),
      ...(cfg.record ? { record: true } : {}),
      ...(ctx.actor ? { by: ctx.actor } : {}),
      // The samples spend the asking job's budget (src/jobs.ts `budgetUsd`).
      ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    const told = await tellJob(ctx, { id: `knowledge-trial-${r.batch.id}`, look: { type: "knowledge/trials", input: { trial: r.batch.id, brief: true } }, limitMinutes: LIMIT_MAX_MINUTES });
    return { ...r, ...told };
  },
});
