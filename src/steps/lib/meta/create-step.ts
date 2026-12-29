import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";
import { claimsArgSchema } from "../../../claims-schemas.js";
import { publishedFrom } from "../../../workspace.js";

export default defineStep({
  type: "meta/create-step",
  description:
    "Publish a new custom step type from TypeScript source. Reach the network with ctx.services.http(url, opts) and credentials with ctx.services.secrets.get(name), never fetch or process.env. To change an existing step, use meta/edit-step.",
  input: z.object({
    name: z
      .string()
      .describe("Step type, e.g. 'candidates/my-fetcher'."),
    code: z
      .string()
      .describe(
        'Full TypeScript source: import { z, defineStep } from "strut"; export default defineStep({ type: "<name>", input: z.object({...}), output: z.any(), async run(cfg, ctx) {...} });',
      ),
    description: z.string().optional().describe("One-line summary"),
    claims: claimsArgSchema,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).createStep(cfg.name, cfg.code, cfg.description, cfg.claims, publishedFrom(ctx));
  },
});
