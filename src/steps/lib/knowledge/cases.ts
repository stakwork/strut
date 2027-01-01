import { z } from "zod";
import { caseSchema } from "../../../claims-schemas.js";
import { defineStep, type StepContext } from "../../../core.js";
import { requireAdminOrBudget, requireTrials, sealedCaller } from "./_shared.js";

export default defineStep({
  type: "knowledge/cases",
  effect: "write",
  description:
    "Set a check's cases, replacing the list: each a workflow, an input and optional `params`, run by knowledge/test and knowledge/trial. " +
    "Checks may share a case; one removed is unlinked from this check only. " +
    "`fromJobs` adds past jobs as cases: each job's first turn, run again against the server as it was then. " +
    "Needs the admin page or a job with a budget.",
  input: z
    .object({
      claim: z.string().describe("The check's claim id (from knowledge/checks)."),
      cases: z.array(caseSchema).optional().describe("Every case the check keeps. Omit with fromJobs to keep the current ones."),
      fromJobs: z.array(z.string().min(1)).optional().describe("Past job ids to add as cases (job/list finds them)."),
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
      ...(sealedCaller(ctx) ? {} : { openOnly: true }),
    });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
