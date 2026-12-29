import { z } from "zod";
import { defineStep } from "../../../core.js";
import { editsSchema, requireAuthoring } from "./_shared.js";
import { claimsArgSchema } from "../../../claims-schemas.js";
import { publishedFrom } from "../../../workspace.js";

export default defineStep({
  type: "meta/edit-step",
  description:
    "Publish a new version of an existing custom step; built-in steps can't be edited. Read it first with meta/get-step (source: true). Pass either `code` (the full source) or `edits` (for a small change), not both.",
  input: z.object({
    type: z.string().describe("Custom step type to edit"),
    code: z.string().optional().describe("Full updated source, shaped as for meta/create-step"),
    edits: editsSchema.optional(),
    description: z.string().optional().describe("New one-line summary"),
    claims: claimsArgSchema,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.code !== undefined && cfg.edits) return { error: "Pass either the full step source or `edits`, not both. Nothing was published." };
    const given = cfg.edits ? { edits: cfg.edits } : cfg.code;
    if (given === undefined) return { error: "Pass the full step source or `edits` (exact-string replacements). Nothing was published." };
    return requireAuthoring(ctx.services).editStep(cfg.type, given, cfg.description, cfg.claims, publishedFrom(ctx));
  },
});
