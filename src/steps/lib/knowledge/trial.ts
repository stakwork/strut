import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { requireAdminOrBudget, requireTrials } from "./_shared.js";

/**
 * RUN a check (plans/claim-trials.md §3): each of its cases, `n` times, as
 * fresh runs, as things are, on main or on a branch. The claim is on a
 * Concept, a workflow or a step (specs/EVAL_SPEC.md §5). A run is a TRIAL: nothing it starts
 * leaves it (a job, a proposal, a run on another strut are held), and the
 * check judges every sample whatever its policy. Returns at once; the
 * verdicts land as evidence, which knowledge/checks reads.
 */
export default defineStep({
  type: "knowledge/trial",
  effect: "write",
  description:
    "RUN a check — a claim on a Concept, a workflow or a step: each of its cases, `n` times, as fresh runs, each judged by the check and by every other check the same case tests, whatever their policy. A run here is a trial: the jobs it would start, its proposals and its runs on other servers are held, so it leaves nothing behind; a case whose workflow is a job's runs as a job of its own (with what it holds, a pod), closed once it is judged. " +
    "Returns at once with { ok, batch: { id, total, done } }; the verdicts arrive as they are judged (a Concept's: knowledge/checks `samples`, and `running` while any is left; a workflow's: its runs' evidence). Each sample spends as a run and its judge do. " +
    "Only strut's own admin page, or a run whose job has a budget, may call it.",
  input: z.object({
    claim: z.string().describe("The check, by its claim id."),
    n: z.number().int().min(1).default(4).describe("Samples of each case (at most 20; up to 100 on a job with budget left)."),
    root: z.string().optional().describe("Optional target Concept root for routing-miss observation during the trial."),
    branch: z.string().optional().describe("Run every sample on this branch, its pages and its params; main when absent. knowledge/compare then reads it against another."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireAdminOrBudget(ctx, "knowledge/trial");
    const r = await requireTrials(ctx, "knowledge/trial").trial({
      claim: cfg.claim,
      n: cfg.n,
      ...(cfg.root ? { root: cfg.root } : {}),
      ...(cfg.branch ? { branch: cfg.branch } : {}),
      ...(ctx.actor ? { by: ctx.actor } : {}),
      // The samples spend the asking job's budget (src/jobs.ts `budgetUsd`).
      ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
