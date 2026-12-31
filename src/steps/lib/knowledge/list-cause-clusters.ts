import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphCtx } from "../graph/_shared.js";
import { requireTree } from "./_shared.js";

/**
 * Read cross-project / cross-domain systemic Cause clusters with dynamically
 * computed `PARENT_OF* -> CAUSED` impact counts, spanned targets/domains/levers,
 * and `first_seen_at`/`last_seen_at` — never storing stale counters on nodes.
 */
export default defineStep({
  type: "knowledge/list-cause-clusters",
  effect: "read",
  description:
    "List non-sealed systemic Cause clusters sorted by dynamic aggregate CAUSED impact count descending (traversing PARENT_OF* -> CAUSED across projects/domains), or inspect one cluster by ref_id or identity_key.",
  input: z.object({
    cluster: z
      .string()
      .min(1)
      .optional()
      .describe("Inspect a single Cause cluster by UUIDv4 ref_id or identity_key (returns { found, summary, tree })."),
    diagnosis_run_id: z.string().min(1).optional().describe("Filter to clusters created by this diagnosis_run_id."),
    min_caused_count: z.number().int().min(0).optional().describe("Only include clusters with at least this many dynamic CAUSED edges."),
    min_members: z.number().int().min(0).optional().describe("Only include clusters grouping at least this many Root Causes."),
    limit: z.number().int().min(1).max(500).default(100).describe("Maximum clusters to return (default 100)."),
  }),
  output: z.any(),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/list-cause-clusters");
    const b = await graphCtx(ctx);
    const { listCauseClusters, readCauseCluster } = await import("../../../graph/cause-cluster.js");

    if (cfg.cluster) {
      const found = await readCauseCluster(b, cfg.cluster);
      return found ? { found: true, ...found } : { found: false };
    }

    const clusters = await listCauseClusters(b, {
      ...(cfg.diagnosis_run_id ? { diagnosis_run_id: cfg.diagnosis_run_id } : {}),
      ...(cfg.min_caused_count !== undefined ? { min_caused_count: cfg.min_caused_count } : {}),
      ...(cfg.min_members !== undefined ? { min_members: cfg.min_members } : {}),
      limit: cfg.limit,
    });
    return { clusters, count: clusters.length };
  },
});
