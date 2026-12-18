import { z } from "zod";
import { caseSchema } from "../../../claims-schemas.js";
import { defineStep, type StepContext } from "../../../core.js";
import { requireAdminOrBudget, requireTrials } from "./_shared.js";

export default defineStep({
  type: "knowledge/cases",
  effect: "write",
  description:
    "Set the CASES of a check on a Concept, replaced whole: each a workflow, one input to it, and optional `params` overrides ({ workflow: \"orchestrator\", input: { prompt: \"Can you use bash?\" }, params?: { model: \"...\" } }) — what knowledge/trial and knowledge/test run to test the check. " +
    "A case is a TestCase node several checks may share: the same message under another check is the same case, and each of its runs is judged by every check it tests. One taken away is unlinked from this check alone. " +
    "`fromJob` adds a case made from a PAST JOB: the first message of the conversation that started it, with its files, replayed in a clean room as the box was when that message arrived; the case lists its `source` (the cut, each repository's commit then, what the original cost and delivered). " +
    "Only strut's own admin page, or a run whose job has a budget, may call it. Returns { ok, cases }, each { id, workflow, input, params?, source? }.",
  input: z.object({
    claim: z.string().describe("The check, by its claim id (knowledge/checks lists them)."),
    cases: z.array(caseSchema).optional().describe("Every case the check keeps (listed first written first). Omitted with `fromJob`: the ones it has."),
    fromJob: z.string().optional().describe("A past job, by id: its first message becomes one more case."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireAdminOrBudget(ctx, "knowledge/cases");
    if (!cfg.cases && !cfg.fromJob) throw new Error("knowledge/cases: give the cases, or a past job (`fromJob`)");
    const r = await requireTrials(ctx, "knowledge/cases").setCases({
      claim: cfg.claim,
      ...(cfg.cases ? { cases: cfg.cases } : {}),
      ...(cfg.fromJob ? { fromJob: cfg.fromJob } : {}),
      ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
