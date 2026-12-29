import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { checkSpecSchema } from "../../../claims-schemas.js";
import { requireAdminOrBudget, requireTrials, sealedCaller } from "./_shared.js";

/**
 * A CHECK added to a Concept: one sentence the work of every run that opens
 * the Concept must hold to, judged by the standard check (`concept-check`)
 * or the `checks` given. Strut's admin page and a sealed harness (a workflow
 * `sealed: true`) speak as themselves and may seal it (`sealed: true`: the
 * claim, its checks and its evidence in the `sealed` namespace, for evals);
 * a run whose job has a budget adds open claims, as the AI.
 */
export default defineStep({
  type: "knowledge/add-check",
  effect: "write",
  description:
    "Add a check to a Concept: one sentence the work of every run that opens it must hold to. A model judges those runs against it unless `checks` gives other instruments. " +
    "Give it cases with knowledge/cases and run them with knowledge/trial. Needs a job with a budget.",
  input: z.object({
    concept: z.string().describe("The Concept's exact name."),
    text: z.string().describe("One plain sentence that should hold."),
    checks: z.array(checkSpecSchema).min(1).optional().describe("Instead of the default model judge."),
    sealed: z.boolean().optional().describe("An eval's claim, hidden. Only an admin or a sealed workflow may set it."),
  }),
  output: z.any(),
  // The card a person accepts: the rule, and the page it is on.
  async describe(cfg) {
    return { title: `Add a check to ${cfg.concept}`, summary: cfg.text };
  },
  async run(cfg, ctx: StepContext) {
    if (!sealedCaller(ctx)) await requireAdminOrBudget(ctx, "knowledge/add-check");
    const r = await requireTrials(ctx, "knowledge/add-check").addCheck(
      { concept: cfg.concept, text: cfg.text, ...(cfg.checks ? { checks: cfg.checks } : {}), ...(cfg.sealed ? { sealed: true } : {}) },
      ctx,
    );
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
