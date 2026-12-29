import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { requireAdminOrBudget, requireTrials } from "./_shared.js";

export default defineStep({
  type: "knowledge/sample",
  effect: "read",
  description:
    "Open one sample of a check: its trial run's input (the case), output (the reply) and kept files. Trial runs only. " +
    "Needs the admin page or a job with a budget.",
  input: z.object({
    workflow: z.string().describe("The workflow the sample ran (from knowledge/checks)."),
    run: z.string().describe("The sample's run id."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireAdminOrBudget(ctx, "knowledge/sample");
    return (await requireTrials(ctx, "knowledge/sample").sample({ workflow: cfg.workflow, run: cfg.run })) ?? `run ${cfg.run} of ${cfg.workflow} was not a trial: only a trial's message and reply are read here`;
  },
});
