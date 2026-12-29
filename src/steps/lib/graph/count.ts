import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphCtx, errText, excludeDomainsInput } from "./_shared.js";

const EXAMPLE = `- id: sizes
  type: graph/count
  config: {}`;

export default defineStep({
  type: "graph/count",
  example: EXAMPLE,
  effect: "read",
  description:
    "Count the graph's nodes and edges by type, with totals, on any backend. Use it instead of graph/query for counts by type; " +
    "for nodes of one type that match properties, graph/find (`count: true`).",
  input: z.object({
    namespace: z.string().optional().describe("Namespace to count (default: this server's)."),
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
