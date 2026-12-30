import { z } from "zod";
import { defineStep } from "../../../core.js";
import { editsSchema, requireAuthoring } from "./_shared.js";
import { claimsArgSchema } from "../../../claims-schemas.js";
import { workflowPublishedFrom } from "../../../workspace.js";

export default defineStep({
  type: "meta/edit-workflow",
  description:
    "Publish a new version of an existing workflow by exact-string `edits` to its YAML, for a small change. Read it first with meta/get-workflow. Same checks as meta/publish-workflow, which replaces the whole YAML.",
  input: z.object({
    name: z.string().describe("Workflow to edit"),
    edits: editsSchema,
    description: z.string().optional().describe("One-line summary"),
    category: z.string().optional().describe("Sidebar group; omit to keep"),
    claims: claimsArgSchema,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const res = await requireAuthoring(ctx.services).editWorkflow(cfg.name, cfg.edits, cfg.description, cfg.category, cfg.claims, workflowPublishedFrom(ctx));
    const out = res as { ok?: boolean; name?: string; version?: string; changed?: boolean } | null;
    if (out?.ok && out.changed && out.name && out.version) {
      ctx.onWorkflowPublished?.({ name: out.name, version: out.version });
    }
    return res;
  },
});
