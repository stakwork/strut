import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/retire-check",
  description:
    "Retire a check you wrote. Refused for a claim's last active check: add its replacement first (meta/add-check), or retire the claim.",
  input: z.object({ id: z.string() }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).retireCheck(cfg.id);
  },
});
