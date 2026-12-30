import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";
import { claimsArgSchema } from "../../../claims-schemas.js";
import { workflowPublishedFrom } from "../../../workspace.js";

export default defineStep({
  type: "meta/publish-workflow",
  description:
    "Publish a workflow from full YAML: a new name creates v1, an existing one gets the next version. If the result has a `note` that the next boot puts a seeded workflow back, tell the person. Refused if it reaches a grader or sealed workflow, or declares `sealed:` or `peer:`.",
  input: z.object({
    name: z.string().describe("Workflow name, kebab-case"),
    yaml: z.string().describe("Full workflow YAML"),
    description: z.string().optional().describe("One-line summary"),
    category: z
      .string()
      .optional()
      .describe("Sidebar group; omit to keep"),
    claims: claimsArgSchema,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const res = await requireAuthoring(ctx.services).publishWorkflow(
      cfg.name,
      cfg.yaml,
      cfg.description,
      cfg.category,
      cfg.claims,
      workflowPublishedFrom(ctx),
    );
    const out = res as { ok?: boolean; name?: string; version?: string; changed?: boolean } | null;
    if (out?.ok && out.changed && out.name && out.version) {
      ctx.onWorkflowPublished?.({ name: out.name, version: out.version });
    }
    return res;
  },
});
