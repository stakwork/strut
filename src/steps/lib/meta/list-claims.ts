import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";
import { subjectSchema } from "../../../claims-schemas.js";

export default defineStep({
  type: "meta/list-claims",
  description:
    "Any subject's active claims, with their checks and status: supported, refuted, stale (evidence is about an older version) or unknown. `assertedOnly`: only someone's word, nothing observed; `unverified`: checks with no evidence on the active version; `openSlot`: an external check waits on someone.",
  input: z.object({ subject: subjectSchema }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).listClaims(cfg.subject);
  },
});
