import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/verify-run",
  description:
    "Verify a finished run now and wait: run the checks of every claim on what it executed. Runs are verified automatically but in the background, so call this before reading statuses right after a run (meta/list-claims). Also fires `manual` checks and re-verifies after a claim or check changed.",
  input: z.object({
    name: z.string().describe("Workflow name (not a sealed one), or `step:<type>` for a meta/run-step run."),
    runId: z.string(),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).verifyRun(cfg.name, cfg.runId);
  },
});
