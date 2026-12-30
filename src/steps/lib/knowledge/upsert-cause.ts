import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import {
  DEFAULT_MAX_NEW_CAUSES_PER_RUN,
  MAX_NEW_CAUSES_PER_RUN_LIMIT,
  ROOT_KINDS,
  type BatchChainInput,
} from "../../../graph/cause-dedup.js";
import { graphCtx } from "../graph/_shared.js";
import { requireTree } from "./_shared.js";

const rootCauseSchema = z.object({
  identity_key: z.string().min(1).optional().describe("Optional explicit identity_key; defaults to deterministic hash of (root_kind, normalized target_ref, normalized name)."),
  name: z.string().min(1).describe("Root cause statement (Why 5)."),
  description: z.string().optional(),
  mechanism: z.string().optional(),
  root_kind: z.enum(ROOT_KINDS).describe("Controllable fix lever: concept | prompt | tool | workflow | model."),
  cause_type: z.string().optional(),
  target_ref: z.string().min(1).describe("Controllable target artifact identifier (e.g. Concept name, workflow/step/app name)."),
  target_node_ref_id: z.string().min(1).optional().describe("Optional UUIDv4 graph ref_id of the target artifact node for Root Cause -[:ABOUT]-> target."),
});

const chainStepSchema = z.object({
  identity_key: z.string().min(1).optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  mechanism: z.string().optional(),
  cause_type: z.string().optional(),
});

const causedTargetSchema = z.union([
  z.object({ ref_id: z.string().min(1).describe("UUIDv4 graph ref_id of an open Evidence or Error node.") }),
  z.object({ evidence_id: z.string().min(1).describe("32-char epistemic Evidence.id (resolved to UUIDv4 ref_id before writing).") }),
]);

const sourceTargetSchema = z.object({
  ref_id: z.string().min(1).describe("UUIDv4 graph ref_id of the originating StrutRun or StrutAgentSession."),
  context: z.string().optional(),
  start_time: z.number().optional(),
  end_time: z.number().optional(),
  post_url: z.string().optional(),
});

const chainSchema = z.object({
  root: rootCauseSchema,
  intermediates: z.array(chainStepSchema).optional(),
  symptom: chainStepSchema.optional(),
  caused: z.array(causedTargetSchema).optional(),
  sources: z.array(sourceTargetSchema).optional(),
  at: z.number().optional(),
});

/**
 * Deduplicate Root Causes and wire `PARENT_OF`, `CAUSED`, `HAS_SOURCE`, and
 * root-only `ABOUT` chains for a diagnosis run, enforcing the per-run safety
 * cap and sealed-namespace boundary.
 */
export default defineStep({
  type: "knowledge/upsert-cause",
  effect: "write",
  description:
    "Upsert one or more top-down Cause chains (Root Cause -[:PARENT_OF]-> ... -> Symptom Cause) with deterministic Root Cause deduplication on (root_kind, target_ref, statement), leaf CAUSED -> Evidence/Error (by UUIDv4 ref_id, rejecting sealed) and HAS_SOURCE -> StrutRun/StrutAgentSession links, root-only ABOUT targeting, and a per-run safety cap on new Causes.",
  input: z.object({
    diagnosis_run_id: z.string().min(1).optional().describe("Diagnosis run id stamped for run-level Undo (defaults to current runId)."),
    chains: z.array(chainSchema).min(1).optional().describe("Batch of Cause chains to upsert under one diagnosis_run_id."),
    root: rootCauseSchema.optional().describe("Single chain shorthand: Root Cause (use either `chains` or `root`)."),
    intermediates: z.array(chainStepSchema).optional().describe("Single chain shorthand: intermediate Causes ordered top-down."),
    symptom: chainStepSchema.optional().describe("Single chain shorthand: leaf Symptom Cause."),
    caused: z.array(causedTargetSchema).optional().describe("Single chain shorthand: Evidence or Error targets linked from the leaf via CAUSED."),
    sources: z.array(sourceTargetSchema).optional().describe("Single chain shorthand: StrutRun or StrutAgentSession provenance linked via HAS_SOURCE."),
    at: z.number().optional().describe("Single chain shorthand: epoch seconds for CAUSED.at."),
    max_new_causes_per_run: z
      .number()
      .int()
      .min(1)
      .max(MAX_NEW_CAUSES_PER_RUN_LIMIT)
      .default(DEFAULT_MAX_NEW_CAUSES_PER_RUN)
      .describe("Safety cap on newly created Cause nodes per diagnosis run (default 20)."),
    on_cap: z
      .enum(["stop", "throw"])
      .default("stop")
      .describe('Batch cap behavior: "stop" skips over-cap chains and reports them in `capped`; "throw" fails immediately.'),
  }),
  output: z.any(),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/upsert-cause");
    const runId = cfg.diagnosis_run_id?.trim() || ctx?.runId?.trim();
    if (!runId) throw new Error("knowledge/upsert-cause requires diagnosis_run_id");

    const b = await graphCtx(ctx);
    const { deduplicateCauseRun, upsertDeduplicatedCauseChain } = await import("../../../graph/cause-dedup.js");

    if (cfg.chains && cfg.chains.length > 0) {
      return deduplicateCauseRun(b, {
        diagnosis_run_id: runId,
        chains: cfg.chains as BatchChainInput[],
        max_new_causes_per_run: cfg.max_new_causes_per_run,
        on_cap: cfg.on_cap,
      });
    }

    if (!cfg.root) {
      throw new Error("knowledge/upsert-cause requires either `chains` or `root`");
    }

    return upsertDeduplicatedCauseChain(b, {
      diagnosis_run_id: runId,
      root: cfg.root,
      ...(cfg.intermediates ? { intermediates: cfg.intermediates } : {}),
      ...(cfg.symptom ? { symptom: cfg.symptom } : {}),
      ...(cfg.caused ? { caused: cfg.caused } : {}),
      ...(cfg.sources ? { sources: cfg.sources } : {}),
      ...(cfg.at !== undefined ? { at: cfg.at } : {}),
      max_new_causes_per_run: cfg.max_new_causes_per_run,
    });
  },
});
