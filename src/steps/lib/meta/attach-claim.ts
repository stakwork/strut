import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";
import { subjectSchema } from "../../../claims-schemas.js";

export default defineStep({
  type: "meta/attach-claim",
  description:
    "Attach an existing claim, anyone's, to a step or workflow you published, or a job; its checks come along. Share a claim this way, never by copying it.",
  input: z.object({ id: z.string().describe("Claim id."), subject: subjectSchema }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).attachClaim(cfg.id, cfg.subject);
  },
});
