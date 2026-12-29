import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphCtx } from "./_shared.js";

/**
 * Read-only raw Cypher in a workflow (src/graph/query.ts, the chat's
 * `graph_query` as a step). A workflow that needs a query the typed reads
 * cannot express has this door instead of a custom step that opens the
 * deployment's graph itself. Throws on a refused or failed query: a
 * workflow should stop there, and an agent reads the error as the tool's.
 */
const EXAMPLE = `- id: hosts
  type: graph/query
  config:
    cypher: >
      MATCH (h:Host {namespace: $ns})-[:RUNS]->(p:Package)
      RETURN h.name AS host, collect(p.name) AS packages
      ORDER BY host SKIP $skip LIMIT 500
    params: { ns: default, skip: 0 }
    maxRows: 500`;

export default defineStep({
  type: "graph/query",
  example: EXAMPLE,
  effect: "read",
  description:
    "Run one read-only Cypher query on this server's graph, for what the typed reads can't do: counts, grouping, joins across types. " +
    "Writes are refused (write with graph/create-node, graph/edit-node). Pass values as `params` ($name), never spliced into the text. " +
    "When `truncated`, page with ORDER BY … SKIP $skip LIMIT n, or aggregate. A refused or failed query fails the step. " +
    "On Neo4j a node's type is its label, with ref_id, node_key and namespace (filter on namespace: $ns, usually \"default\"); edge types are UPPER_SNAKE. " +
    "On a LadybugDB file every node is a row of one Node table, `MATCH (n:Node {node_type: 'Concept'})`, with key, title, search_text and created_at, live when n.deleted_at IS NULL; each edge type is its own rel table. " +
    "For one node use graph/graph-get, for words graph/graph-search, for one type by properties graph/find.",
  input: z.object({
    cypher: z.string().min(1).describe("One read-only Cypher query."),
    params: z.record(z.string(), z.any()).optional().describe("Values the query names as $name."),
    maxRows: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe("Row cap (default 100). Page or aggregate rather than raise it."),
    timeoutMs: z.number().int().min(1).max(60_000).optional().describe("Timeout in ms (default 15000)."),
  }),
  output: z.object({
    columns: z.array(z.string()),
    rows: z.array(z.record(z.string(), z.any())),
    rowCount: z.number(),
    truncated: z.boolean(),
    elapsedMs: z.number(),
  }),
  async run(cfg, ctx) {
    const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
    const { readQuery } = await import("../../../graph/query.js");
    // Strings whole: unlike a chat turn, a workflow reads the rows as data.
    // No provenance marker: rows are not what the caller named.
    return readQuery(b, cfg.cypher, {
      ...(cfg.params ? { params: cfg.params } : {}),
      ...(cfg.maxRows ? { maxRows: cfg.maxRows } : {}),
      ...(cfg.timeoutMs ? { timeoutMs: cfg.timeoutMs } : {}),
      maxStringLength: Infinity,
    });
  },
});
