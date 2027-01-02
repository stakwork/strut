import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { ROOT_KINDS } from "../../../graph/cause-dedup.js";
import { graphCtx } from "../graph/_shared.js";
import { requireTree } from "./_shared.js";

/**
 * Read deduplicated Root Causes with dynamically computed `PARENT_OF* -> CAUSED`
 * frequency counts, `first_seen_at`/`last_seen_at`, symptom provenance, and
 * `ABOUT` target artifacts — for Wave 3 lever routing and cross-domain clustering.
 */
export default defineStep({
  type: "knowledge/list-root-causes",
  effect: "read",
  description:
    "List deduplicated non-sealed Root Causes sorted by dynamic CAUSED provenance count descending (with first_seen_at, last_seen_at, symptoms, and ABOUT target artifacts), or inspect one Root Cause by ref_id or identity_key.",
  input: z.object({
    root: z
      .string()
      .min(1)
      .optional()
      .describe("Inspect a single Root Cause by UUIDv4 ref_id or identity_key (returns { summary, tree })."),
    root_kind: z.enum(ROOT_KINDS).optional().describe("Filter by controllable fix lever."),
    target_ref: z.string().min(1).optional().describe("Filter by normalized target_ref."),
    target_node_ref_id: z.string().min(1).optional().describe("Filter to Root Causes linked via ABOUT to this target node ref_id."),
    cause_type: z.string().min(1).optional().describe("Filter by cause_type."),
    diagnosis_run_id: z.string().min(1).optional().describe("Filter to Root Causes originally created by this diagnosis_run_id."),
    include_feedback: z.boolean().optional().describe("Include review feedback / proposal approval audit Cause nodes (default false)."),
    min_caused_count: z.number().int().min(0).optional().describe("Only include Root Causes with at least this many dynamic CAUSED provenance edges."),
    limit: z.number().int().min(1).max(500).default(100).describe("Maximum Root Causes to return (default 100)."),
  }),
  output: z.any(),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/list-root-causes");
    const b = await graphCtx(ctx);
    const { listDeduplicatedRootCauses, readRootCauseForRouting } = await import("../../../graph/cause-dedup.js");

    if (cfg.root) {
      const found = await readRootCauseForRouting(b, cfg.root);
      return found ? { found: true, ...found } : { found: false };
    }

    const roots = await listDeduplicatedRootCauses(b, {
      ...(cfg.root_kind ? { root_kind: cfg.root_kind } : {}),
      ...(cfg.target_ref ? { target_ref: cfg.target_ref } : {}),
      ...(cfg.target_node_ref_id ? { target_node_ref_id: cfg.target_node_ref_id } : {}),
      ...(cfg.cause_type ? { cause_type: cfg.cause_type } : {}),
      ...(cfg.diagnosis_run_id ? { diagnosis_run_id: cfg.diagnosis_run_id } : {}),
      ...(cfg.include_feedback ? { include_feedback: true } : {}),
      ...(cfg.min_caused_count !== undefined ? { min_caused_count: cfg.min_caused_count } : {}),
      limit: cfg.limit,
    });
    return { roots, count: roots.length };
  },
});
