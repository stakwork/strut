import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import {
  DEFAULT_MAX_NEW_CAUSES_PER_RUN,
  DEFAULT_MIN_CLUSTER_MEMBERS,
  DEFAULT_MIN_DISTINCT_TARGETS,
  DEFAULT_MIN_SHARED_TOKENS,
  DEFAULT_MIN_SIMILARITY,
  MAX_NEW_CAUSES_PER_RUN_LIMIT,
  ROOT_KINDS,
} from "../../../graph/cause-cluster.js";
import { graphCtx } from "../graph/_shared.js";
import { requireTree } from "./_shared.js";

const explicitClusterSchema = z.object({
  identity_key: z.string().min(1).optional().describe("Optional explicit identity_key; defaults to deterministic hash of normalized cluster name."),
  name: z.string().min(1).describe("Higher-level systemic pattern name."),
  description: z.string().optional(),
  mechanism: z.string().optional(),
});

/**
 * Run a periodic cross-project Root Cause clustering pass (or link an explicit
 * cluster) using existing `PARENT_OF` edges — preserving individual Root Cause
 * `ABOUT` targets, respecting the sealed namespace boundary, preventing cycles,
 * and stamping `diagnosis_run_id` for clean `revertCauseRun` Undo.
 */
export default defineStep({
  type: "knowledge/cluster-causes",
  effect: "write",
  description:
    "Detect recurring Root Causes across projects, workflows, apps, and Concepts and group them under shared higher-level taxonomy Cause nodes via PARENT_OF edges (or link an explicit cluster), never mutating individual ABOUT targets or sealed nodes and preventing cycles.",
  input: z.object({
    diagnosis_run_id: z.string().min(1).optional().describe("Clustering run id stamped for run-level Undo (defaults to current runId)."),
    cluster: explicitClusterSchema.optional().describe("Explicit cluster mode: taxonomy Cause to create/reuse (requires member_ref_ids)."),
    member_ref_ids: z.array(z.string().min(1)).min(1).optional().describe("Explicit cluster mode: UUIDv4 ref_ids of live non-sealed Cause nodes to link under `cluster`."),
    root_kind: z.enum(ROOT_KINDS).optional().describe("Auto-pass filter: only inspect Root Causes with this root_kind."),
    min_caused_count: z.number().int().min(0).optional().describe("Auto-pass filter: only inspect Root Causes with at least this many dynamic CAUSED edges."),
    min_members: z.number().int().min(2).default(DEFAULT_MIN_CLUSTER_MEMBERS).describe("Minimum Root Causes per detected cluster (default 2)."),
    min_distinct_targets: z.number().int().min(1).default(DEFAULT_MIN_DISTINCT_TARGETS).describe("Minimum distinct target_ref values per detected cluster (default 2)."),
    min_distinct_domains: z.number().int().min(1).optional().describe("Minimum distinct inferred project/domain keys per detected cluster."),
    min_similarity: z.number().min(0).max(1).default(DEFAULT_MIN_SIMILARITY).describe("Minimum pairwise token similarity (0-1, default 0.35)."),
    min_shared_tokens: z.number().int().min(1).default(DEFAULT_MIN_SHARED_TOKENS).describe("Minimum shared informative tokens between connected Root Causes (default 2)."),
    limit: z.number().int().min(1).max(500).default(500).describe("Maximum Root Causes to inspect (default 500)."),
    dry_run: z.boolean().default(false).describe("Preview detected systemic clusters without writing nodes or edges."),
    max_new_causes_per_run: z
      .number()
      .int()
      .min(1)
      .max(MAX_NEW_CAUSES_PER_RUN_LIMIT)
      .default(DEFAULT_MAX_NEW_CAUSES_PER_RUN)
      .describe("Safety cap on newly created cluster Cause nodes per run (default 20)."),
    on_cap: z.enum(["stop", "throw"]).default("stop").describe('Cap behavior: "stop" skips over-cap clusters; "throw" fails immediately.'),
  }),
  output: z.any(),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/cluster-causes");
    const runId = cfg.diagnosis_run_id?.trim() || ctx?.runId?.trim();
    if (!runId) throw new Error("knowledge/cluster-causes requires diagnosis_run_id");

    const b = await graphCtx(ctx);
    const { linkRootCausesToCluster, runCauseClusteringPass } = await import("../../../graph/cause-cluster.js");

    if (cfg.cluster) {
      if (!cfg.member_ref_ids || cfg.member_ref_ids.length === 0) {
        throw new Error("knowledge/cluster-causes requires member_ref_ids when `cluster` is provided");
      }
      return linkRootCausesToCluster(b, {
        diagnosis_run_id: runId,
        cluster: cfg.cluster,
        member_ref_ids: cfg.member_ref_ids,
        max_new_causes_per_run: cfg.max_new_causes_per_run,
      });
    }

    return runCauseClusteringPass(b, {
      diagnosis_run_id: runId,
      ...(cfg.root_kind ? { root_kind: cfg.root_kind } : {}),
      ...(cfg.min_caused_count !== undefined ? { min_caused_count: cfg.min_caused_count } : {}),
      min_members: cfg.min_members,
      min_distinct_targets: cfg.min_distinct_targets,
      ...(cfg.min_distinct_domains !== undefined ? { min_distinct_domains: cfg.min_distinct_domains } : {}),
      min_similarity: cfg.min_similarity,
      min_shared_tokens: cfg.min_shared_tokens,
      limit: cfg.limit,
      dry_run: cfg.dry_run,
      max_new_causes_per_run: cfg.max_new_causes_per_run,
      on_cap: cfg.on_cap,
    });
  },
});
