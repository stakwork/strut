import { z } from "zod";
import { caseSchema } from "../../../claims-schemas.js";
import { defineStep, type StepContext } from "../../../core.js";
import { requireAdminOrBudget, requireTrials } from "./_shared.js";

export default defineStep({
  type: "knowledge/cases",
  effect: "write",
  description:
    "Set the CASES of a check (a claim on a Concept, a workflow or a step), replaced whole: each a workflow, one input to it, and optional `params` overrides ({ workflow: \"orchestrator\", input: { prompt: \"Can you use bash?\" }, params?: { model: \"...\" } }) — what knowledge/trial and knowledge/test run to test the check. " +
    "A case is a TestCase node several checks may share: the same message under another check is the same case, and each of its runs is judged by every check it tests. One taken away is unlinked from this check alone. " +
    "`fromJobs` adds past jobs as cases (with `cases` absent, to the check's own): each is the job's first turn, run again seeing the server as it was when that job was asked (its `cut`) — the jobs, Recent Work and repositories of then, never the job itself or what came after. " +
    "Only strut's own admin page, or a run whose job has a budget, may call it. Returns { ok, cases }, each { id, workflow, input, params?, cut? }.",
  input: z
    .object({
      claim: z.string().describe("The check, by its claim id (knowledge/checks lists them)."),
      cases: z.array(caseSchema).optional().describe("Every case the check keeps (listed first written first). Absent with fromJobs: the check's own."),
      fromJobs: z.array(z.string().min(1)).optional().describe("Past jobs to add as cases, by id (job/list finds them)."),
    })
    .refine((v) => v.cases !== undefined || !!v.fromJobs?.length, { message: "cases, fromJobs, or both" }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireAdminOrBudget(ctx, "knowledge/cases");
    const r = await requireTrials(ctx, "knowledge/cases").setCases({
      claim: cfg.claim,
      ...(cfg.cases ? { cases: cfg.cases } : {}),
      ...(cfg.fromJobs?.length ? { fromJobs: cfg.fromJobs } : {}),
      ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
