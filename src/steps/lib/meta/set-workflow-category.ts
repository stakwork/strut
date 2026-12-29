import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/set-workflow-category",
  description:
    "Set or clear a workflow's sidebar category, publishing no new version. Reuse a category from meta/list-workflows where one fits.",
  input: z.object({
    name: z.string().describe("Workflow name"),
    category: z.string().nullable().describe("Category, or null to clear"),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).setWorkflowCategory(cfg.name, cfg.category);
  },
});
