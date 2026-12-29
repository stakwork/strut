import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";
import { checkSpecSchema } from "../../../claims-schemas.js";

export default defineStep({
  type: "meta/add-check",
  description:
    "Add another check to an existing claim, e.g. a free `exec` on every run beside an `llm` judge on change. A refutation from any check refutes the claim. Only on a claim you wrote, or any claim about a job. A check never uses gaia/*, harvey/*, eval/* or meta/* steps, directly or through a subflow or agent.",
  input: z.object({ claim: z.string().describe("Claim id"), check: checkSpecSchema }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).addCheck(cfg.claim, cfg.check);
  },
});
