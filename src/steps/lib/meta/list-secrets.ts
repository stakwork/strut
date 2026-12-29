import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/list-secrets",
  description:
    "List the names (never the values) of stored credentials, for ctx.services.secrets.get(\"NAME\") in a step's source.",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx) {
    return requireAuthoring(ctx.services).listSecrets();
  },
});
