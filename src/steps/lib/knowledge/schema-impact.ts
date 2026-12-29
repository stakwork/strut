import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { schemaImpact } from "../../../graph/schema-crud.js";
import { graphCtx } from "../graph/_shared.js";
import { requireAdminPage, requireTree } from "./_shared.js";

/**
 * Preview the impact of deleting a node type (Schema) in the Knowledge app:
 * live/deleted instance counts, incident edge count, active CHILD_OF child
 * schemas, and protected/system status. Restricted to strut's own page shown
 * to an admin of this server (`requireAdminPage`).
 */
export default defineStep({
  type: "knowledge/schema-impact",
  effect: "read",
  description:
    "Inspect the deletion impact of a node type (Schema): live and deleted node counts, incident edge count, active CHILD_OF child schemas, and protected/system status. " +
    "Only strut's own page shown to an admin may call it.",
  input: z.object({
    type: z.string().min(1).describe("The node type (Schema) name to inspect."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/schema-impact is refused inside a trial");
    requireAdminPage(ctx, "knowledge/schema-impact");
    requireTree(ctx, "knowledge/schema-impact");
    const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
    return schemaImpact(b, b.schemas, cfg.type);
  },
});
