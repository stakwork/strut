import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { purgeNodeSchema, softDeleteNodeSchema } from "../../../graph/schema-crud.js";
import { graphCtx } from "../graph/_shared.js";
import { requireAdminPage, requireTree } from "./_shared.js";

/**
 * Soft-delete (tombstone) or permanently purge a node type (Schema) and its
 * instances in the Knowledge app. Soft-delete tombstones the `:Schema` node
 * (`deleted_at`, and `is_deleted = true` on Neo4j) and soft-deletes live
 * instances; permanent purge requires `confirm_permanent: true` and
 * detach-deletes all instances, vectors, and the `:Schema` node. Both refuse
 * protected/system types (Strut types, Thing, internal plumbing) and types
 * with active CHILD_OF child schemas. Restricted to strut's own page shown to
 * an admin of this server (`requireAdminPage`).
 */
export default defineStep({
  type: "knowledge/delete-schema",
  effect: "write",
  approver: "admin",
  description:
    "Delete a node type (Schema): `mode: 'soft'` (default) tombstones the Schema and soft-deletes its live instances; " +
    "`mode: 'permanent'` requires `confirm_permanent: true` and detach-deletes all instances, vectors, and the Schema node. " +
    "Refuses Strut system/protected types and types with active CHILD_OF child schemas. " +
    "Only strut's own page shown to an admin may call it.",
  input: z.object({
    type: z.string().min(1).describe("The node type (Schema) name to delete."),
    mode: z.enum(["soft", "permanent"]).default("soft").describe("Deletion mode: `soft` tombstones the Schema and instances; `permanent` purges them."),
    confirm_permanent: z.boolean().optional().describe("Explicit confirmation flag (`true`) required when `mode` is `permanent`."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/delete-schema is refused inside a trial");
    requireAdminPage(ctx, "knowledge/delete-schema");
    requireTree(ctx, "knowledge/delete-schema");
    const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
    if (cfg.mode === "permanent") {
      return purgeNodeSchema(b, b.schemas, cfg.type, { confirm_permanent: cfg.confirm_permanent === true });
    }
    return softDeleteNodeSchema(b, b.schemas, cfg.type);
  },
});
