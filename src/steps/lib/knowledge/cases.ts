import { z } from "zod";
import { caseSchema } from "../../../claims-schemas.js";
import { defineStep, type StepContext } from "../../../core.js";
import { requireAdminOrBudgetedJob, requireTrials } from "./_shared.js";

export default defineStep({
  type: "knowledge/cases",
  effect: "write",
  description:
    "Set the CASES of a check on a Concept, replaced whole: each a workflow, one input to it, and optional `params` overrides ({ workflow: \"orchestrator\", input: { prompt: \"Can you use bash?\" }, params?: { model: \"...\" } }) — what knowledge/trial and knowledge/test run to test the check. " +
    "A case is a TestCase node several checks may share: the same message under another check is the same case, and each of its runs is judged by every check it tests. One taken away is unlinked from this check alone. " +
    "Only strut's own admin page or a budgeted job outside a trial may call it. Returns { ok, cases }, each { id, workflow, input, params? }.",
  input: z.object({
    claim: z.string().describe("The check, by its claim id (knowledge/checks lists them)."),
    cases: z.array(caseSchema).describe("Every case the check keeps (listed first written first)."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    requireAdminOrBudgetedJob(ctx, "knowledge/cases");
    const r = await requireTrials(ctx, "knowledge/cases").setCases({
      claim: cfg.claim,
      cases: cfg.cases,
      ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
