import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/edit-claim",
  description:
    "Reword a claim you wrote. Returns the new claim's id; subjects and checks carry over, and it reads `unknown` until a run is verified again.",
  input: z.object({ id: z.string().describe("Claim id."), text: z.string() }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).editClaim(cfg.id, cfg.text);
  },
});
