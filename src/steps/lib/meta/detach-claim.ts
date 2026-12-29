import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";
import { subjectSchema } from "../../../claims-schemas.js";

export default defineStep({
  type: "meta/detach-claim",
  description:
    "Detach a claim you wrote from one subject; it stays on its others. A claim's last subject can't be detached: retire the claim instead.",
  input: z.object({ id: z.string(), subject: subjectSchema }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).detachClaim(cfg.id, cfg.subject);
  },
});
