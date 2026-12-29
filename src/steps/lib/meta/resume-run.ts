import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/resume-run",
  description:
    "Resume a paused run, or rerun a failed, cancelled or interrupted one under the same id: steps that succeeded replay at no cost, the rest run. It uses the active version, so a fix you just published applies. Returns at once; follow it with meta/get-run.",
  input: z.object({
    name: z.string().describe("Workflow name"),
    runId: z.string().describe("Run id"),
    from: z.string().optional().describe('Step path to rerun from even if it succeeded, e.g. "wf/result"'),
    version: z
      .string()
      .optional()
      .describe('"active" (default), a label like "v4", or "run" for the version the run started on'),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).resumeRun(
      cfg.name,
      cfg.runId,
      {
        ...(cfg.from ? { from: cfg.from } : {}),
        ...(cfg.version === "run" ? {} : { version: cfg.version || "active" }),
      },
      { ...(ctx.principal ? { principal: ctx.principal } : {}) },
    );
  },
});
