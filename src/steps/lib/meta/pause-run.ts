import { z } from "zod";
import { defineStep } from "../../../core.js";
import { ownRunRefusal, requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/pause-run",
  description:
    "Pause a live run and the runs it launched at the next step boundary, to read it before resuming or cancelling. Not for this run itself.",
  input: z.object({
    name: z.string().describe("Workflow name"),
    runId: z.string().describe("Run id"),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const own = ownRunRefusal(ctx.control, cfg.runId, "pause");
    if (own) return { error: own };
    return requireAuthoring(ctx.services).controlRun(cfg.name, cfg.runId, "pause", {
      ...(ctx.principal ? { principal: ctx.principal } : {}),
    });
  },
});
