import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/search-steps",
  description:
    "Find step types by keyword in their names and descriptions. Check here before authoring a new step.",
  input: z.object({
    query: z.string().describe("Keywords, e.g. 'github pr'"),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).searchSteps(cfg.query);
  },
});
