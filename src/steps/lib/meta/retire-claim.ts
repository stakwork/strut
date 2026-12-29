import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/retire-claim",
  description:
    "Retire a claim you wrote that is no longer a requirement. Its evidence and history stay.",
  input: z.object({ id: z.string() }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).retireClaim(cfg.id);
  },
});
