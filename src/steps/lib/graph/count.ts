import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphCtx, errText, excludeDomainsInput } from "./_shared.js";

const EXAMPLE = `- id: sizes
  type: graph/count
  config: {}`;

export default defineStep({
  type: "graph/count",
  effect: "read",
  description:
    "How many nodes of each type and edges of each type this server's graph holds, with the totals, in ONE call — use it instead of " +
    "graph/query whenever the question is a count by type (\"how many messages are there\", \"what is in the graph\"): it works the same " +
    "on every graph backend, with no Cypher. Counts what the other reads show: live nodes in the namespace (soft-deleted and muted ones " +
    "left out) of the types the caller may read, and the live edges between them. " +
    "Returns `{ namespace, nodes: { total, by_type: { Type: n } }, edges: { total, by_type: { EDGE_TYPE: n } } }`, each by_type largest first. " +
    "For the nodes of one type that match properties use graph/find (`count: true`); for one node's edges, graph/graph-get.\n\n" +
    EXAMPLE,
  input: z.object({
    namespace: z.string().optional().describe("The data partition to count (default: this server's)."),
    exclude_domains: z.string().optional().describe(excludeDomainsInput),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    try {
      const exclude_domains = cfg.exclude_domains?.split(",").map((d) => d.trim()).filter(Boolean);
      const b = await graphCtx(ctx as StepContext<StrutCapabilities>, { exclude_domains });
      const { countGraph } = await import("../../../graph/count.js");
      // No provenance marker: a count names no node.
      return await countGraph(b, cfg.namespace !== undefined ? { namespace: cfg.namespace } : {});
    } catch (e) {
      return errText("graph/count", e);
    }
  },
});
