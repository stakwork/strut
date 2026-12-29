import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";
import { checkSpecSchema, subjectSchema } from "../../../claims-schemas.js";

export default defineStep({
  type: "meta/add-claim",
  description:
    "State how a step, workflow or job should behave, with the checks that test it. When you are publishing the subject anyway, pass `claims` to meta/create-step, meta/edit-step or meta/publish-workflow instead. Turn a fixed failure into a claim so it can't come back. A step or workflow must be one you published. A check never uses gaia/*, harvey/*, eval/* or meta/* steps, directly or through a subflow or agent. Returns { id, checks }.",
  input: z.object({
    subjects: z.array(subjectSchema).min(1),
    text: z.string().describe("One plain sentence: behavior, not mechanism or output schema."),
    checks: z.array(checkSpecSchema).min(1),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).addClaim({ subjects: cfg.subjects, text: cfg.text, checks: cfg.checks });
  },
});
