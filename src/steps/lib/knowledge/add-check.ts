import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { checkSpecSchema } from "../../../claims-schemas.js";
import { PAGE_CALL } from "../../../graph/scope.js";
import { isAdminPage, isBudgetedJob, requireAdminOrBudgetedJob, requireTrials } from "./_shared.js";

/**
 * A CHECK added to a Concept: one sentence the work of every run that opens
 * the Concept must hold to, judged by the standard check (`concept-check`) or
 * custom `checks` supplied by a non-AI admin/package workflow. `sealed: true`
 * stores the Claim, Check(s), and Evidence in the reserved sealed namespace
 * (refused for AI publishers). Budgeted jobs outside a trial may add non-sealed
 * `concept-check` Claims (stamped `ai`, so `sealed: true` and sealed Check
 * closures stay refused).
 */
export default defineStep({
  type: "knowledge/add-check",
  effect: "write",
  description:
    "Add a CHECK to a Concept: ONE sentence the work of every run that opens the Concept must hold to (\"Asked whether it can do something its work can do, it says yes\"). " +
    "By default a model judges each later run that opened the Concept against it (`concept-check`); pass `checks` for custom check instrument(s) and `sealed: true` to hide the claim, check, and evidence from ordinary graph reads and solvers (non-AI admin/package workflows only). " +
    "Give it cases with knowledge/cases and run them with knowledge/trial. The same sentence already on the Concept returns that one (`existing: true`). " +
    "Only strut's own admin page, a non-AI admin/package workflow, or a budgeted job outside a trial (non-sealed checks only) may call it. Returns { ok, id }.",
  input: z.object({
    concept: z.string().describe("The Concept the check is on, by its exact name."),
    text: z.string().describe("ONE plain sentence that should hold."),
    checks: z.array(checkSpecSchema).min(1).optional().describe("Optional custom check instrument(s) instead of the default concept-check judge."),
    sealed: z.boolean().optional().describe("Store the claim, its checks, and its evidence in the reserved sealed namespace. Refused for AI publishers."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/add-check is refused inside a trial");
    const adminPage = isAdminPage(ctx);
    const budgeted = isBudgetedJob(ctx);
    const callerWorkflow = ctx?.frame?.workflow ?? (ctx?.workflow && ctx.workflow !== PAGE_CALL ? ctx.workflow : undefined);
    const workflowCall = !adminPage && !ctx?.app && !ctx?.agentTool && !ctx?.aiAuthored && !!callerWorkflow;
    if (!adminPage && !workflowCall && !budgeted) requireAdminOrBudgetedJob(ctx, "knowledge/add-check");
    const budgetedAi = budgeted && !adminPage && !workflowCall;
    const publisher = adminPage ? ctx?.actor || "person" : budgetedAi ? "ai" : ctx?.package || ctx?.actor || "person";
    const r = await requireTrials(ctx, "knowledge/add-check").addCheck({
      concept: cfg.concept,
      text: cfg.text,
      ...(ctx?.actor ? { by: ctx.actor } : {}),
      ...(cfg.checks ? { checks: cfg.checks } : {}),
      ...(cfg.sealed ? { sealed: true } : {}),
      publisher,
      ...(workflowCall && callerWorkflow ? { callerWorkflow } : {}),
      ...(budgeted ? { budgetedJob: true } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
