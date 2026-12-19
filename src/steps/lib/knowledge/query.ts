import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphCtx } from "../graph/_shared.js";
import { requireAdminPage } from "./_shared.js";

/**
 * Admin-gated read-only Cypher for `strut/knowledge` — delegates to
 * `src/graph/query.ts` (`readQuery`) with read-only guardrails (write-keyword
 * pre-check, READ-mode transaction, row cap, timeout, and embedding
 * compaction) and `graphMetadata: true` so nodes and edges carry uniform
 * identity/endpoint metadata for downstream graph visualization on both
 * Neo4j and LadybugDB.
 *
 * `graph/query` stays refused from every app page (`grantRefusal` in
 * `src/apps/tools.ts`); this step is granted only to `strut/knowledge` and
 * requires strut's own first-party page shown to an admin (`requireAdminPage`).
 */
export default defineStep({
  type: "knowledge/query",
  effect: "read",
  description:
    "Run ONE read-only Cypher query against this server's graph from strut's Knowledge app, for an admin alone: " +
    "returns `{ columns, rows, rowCount, truncated, elapsedMs }` with node/edge metadata (`elementId`, `labels` / `type`, " +
    "`startNodeElementId`, `endNodeElementId`, `properties`) for graph visualization and embedding vectors compacted. " +
    "Writes (CREATE, MERGE, SET, DELETE, apoc.*, LOAD, COPY, …) are refused by both a keyword pre-check and the engine's read-only mode. " +
    "Only strut's own page shown to an admin may call it.",
  input: z.object({
    cypher: z.string().min(1).describe("One read-only Cypher query."),
    params: z.record(z.string(), z.any()).optional().describe("Values the query names as $name."),
    maxRows: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe("Row cap, 1–1000 (default 100). Past it, `truncated: true`."),
    timeoutMs: z
      .number()
      .int()
      .min(1)
      .max(60_000)
      .optional()
      .describe("How long the query may run, in ms (default 15000, at most 60000)."),
  }),
  output: z.object({
    columns: z.array(z.string()),
    rows: z.array(z.record(z.string(), z.any())),
    rowCount: z.number(),
    truncated: z.boolean(),
    elapsedMs: z.number(),
  }),
  async run(cfg, ctx: StepContext) {
    requireAdminPage(ctx, "knowledge/query", "runs read-only Cypher queries");
    const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
    const { readQuery } = await import("../../../graph/query.js");
    return readQuery(b, cfg.cypher, {
      ...(cfg.params ? { params: cfg.params } : {}),
      ...(cfg.maxRows ? { maxRows: cfg.maxRows } : {}),
      ...(cfg.timeoutMs ? { timeoutMs: cfg.timeoutMs } : {}),
      maxStringLength: Infinity,
      graphMetadata: true,
    });
  },
});
