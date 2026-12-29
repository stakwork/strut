import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/validate-workflow",
  description:
    "Check workflow YAML without publishing it, before meta/publish-workflow: bad YAML or templates, unknown steps or ids, cycles, and config that fails a step's schema.",
  input: z.object({
    yaml: z.string().describe("Workflow YAML"),
    name: z
      .string()
      .optional()
      .describe("Name it will be published under, if the YAML has no `name:`"),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).validateWorkflow(cfg.yaml, cfg.name);
  },
});
