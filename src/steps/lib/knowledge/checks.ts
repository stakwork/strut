import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { noteEvalJob, requireTrials, sealedCaller } from "./_shared.js";

export default defineStep({
  type: "knowledge/checks",
  effect: "read",
  description:
    "A Concept's checks and tests, by exact name: each check (a claim on the page) with its cases and its verdicts on the current wording; " +
    "each test of a change, newest first, with both wordings' verdicts (`live` when one is the page now); `running`, samples not yet judged; and `problem`, why the last run gave no verdict. " +
    "A case's `pages` are what it read: a test runs it only if it read a changed page.",
  input: z.object({
    concept: z.string().describe("The Concept's exact name."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/checks is refused inside a trial");
    await noteEvalJob(ctx);
    return (await requireTrials(ctx, "knowledge/checks").checks(cfg.concept, sealedCaller(ctx) ? { includeSealed: true } : {})) ?? `no Concept named "${cfg.concept}": names are exact`;
  },
});
