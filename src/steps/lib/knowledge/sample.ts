import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { requireAdminOrBudget, requireTrials, sealedCaller } from "./_shared.js";

export default defineStep({
  type: "knowledge/sample",
  effect: "read",
  description:
    "Open one sample of a check: its trial run's input (the case), output (the reply) and kept files. Trial runs only. " +
    "Refused for a hidden task (only sealed checks test it). Needs the admin page or a job with a budget.",
  input: z.object({
    workflow: z.string().describe("The workflow the sample ran (from knowledge/checks or knowledge/trials)."),
    run: z.string().describe("The sample's run id."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireAdminOrBudget(ctx, "knowledge/sample");
    return (await requireTrials(ctx, "knowledge/sample").sample({ workflow: cfg.workflow, run: cfg.run }, sealedCaller(ctx) ? { includeSealed: true } : {})) ?? `run ${cfg.run} of ${cfg.workflow} was not a trial: only a trial's message and reply are read here`;
  },
});
