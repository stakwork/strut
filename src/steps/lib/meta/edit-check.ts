import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";
import { checkSpecSchema } from "../../../claims-schemas.js";

export default defineStep({
  type: "meta/edit-check",
  description:
    "Change a check you wrote: pass only the fields to change. Returns the new check's id; the claim reads `unknown` until it runs again. A check never uses gaia/*, harvey/*, eval/* or meta/* steps, directly or through a subflow or agent.",
  input: z.object({ id: z.string().describe("Check id."), patch: checkSpecSchema }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).editCheck(cfg.id, cfg.patch);
  },
});
