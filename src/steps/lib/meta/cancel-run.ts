import { z } from "zod";
import { defineStep } from "../../../core.js";
import { ownRunRefusal, requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/cancel-run",
  description:
    "Cancel a live run and the runs it launched; it stops at its next step boundary. If it stays `cancelling` because a step never returns, call again with force: true. Not for this run itself.",
  input: z.object({
    name: z.string().describe("Workflow name"),
    runId: z.string().describe("Run id"),
    force: z
      .boolean()
      .optional()
      .describe("Abandon steps still executing (their code is not killed)."),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const own = ownRunRefusal(ctx.control, cfg.runId, "cancel");
    if (own) return { error: own };
    return requireAuthoring(ctx.services).controlRun(cfg.name, cfg.runId, "cancel", {
      ...(ctx.principal ? { principal: ctx.principal } : {}),
      ...(cfg.force ? { force: true } : {}),
    });
  },
});
