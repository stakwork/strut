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
    "Add a CHECK to a Concept: ONE sentence the work of every run that opens the Concept must hold to (\"Asked whether it can do something its work can do, it says yes\"). " +
    "By default a model judges each later run that opened the Concept against it (`concept-check`); `checks` names other instruments. " +
    "Give it cases with knowledge/cases and run them with knowledge/trial. The same sentence already on the Concept returns that one (`existing: true`). " +
    "Strut's own admin page, a sealed workflow, or a run whose job has a budget may call it. Returns { ok, id }.",
  input: z.object({
    concept: z.string().describe("The Concept the check is on, by its exact name."),
    text: z.string().describe("ONE plain sentence that should hold."),
    checks: z.array(checkSpecSchema).min(1).optional().describe("Check instrument(s) instead of the default concept-check judge."),
    sealed: z.boolean().optional().describe("An eval's claim, hidden from every caller but an admin and a sealed workflow: only those two may set it."),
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
