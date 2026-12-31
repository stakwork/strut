import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { DIAGNOSIS_SIGNAL_KINDS, pollDiagnosisQueue } from "../../../graph/diagnosis-queue.js";
import { graphCtx } from "../graph/_shared.js";
import { requireTree } from "../knowledge/_shared.js";

/**
 * Passive, read-only, sealed-safe intake step for the Epistemic Graph loop.
 * Polls open refuted `Evidence`, unresolved `Error` nodes, and human
 * corrections while unconditionally excluding `namespace = "sealed"` and
 * skipping signals already diagnosed by a live `(:Cause)-[:CAUSED]->` edge.
 */
export default defineStep({
  type: "cause/poll-queue",
  effect: "read",
  description:
    "Poll open non-sealed failure signals (refuted Evidence, unresolved Errors, and human corrections) for 5 Whys Cause diagnosis. Strictly excludes namespace = 'sealed' and skips signals already linked to a Cause.",
  input: z.object({
    since: z
      .number()
      .optional()
      .describe("Only include signals observed at or after this epoch-second timestamp."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .default(25)
      .describe("Maximum intake signals to return (default 25, max 200)."),
    kinds: z
      .array(z.enum(DIAGNOSIS_SIGNAL_KINDS))
      .min(1)
      .optional()
      .describe("Signal kinds to poll (default: evidence, error, human_correction)."),
    exclude_diagnosed: z
      .boolean()
      .default(true)
      .describe("Skip signals that already have an incoming Cause -[:CAUSED]-> edge (default true)."),
    include_rejected_proposals: z
      .boolean()
      .default(true)
      .describe("Include rejected StrutProposal nodes as human corrections (default true)."),
    include_fixed_errors: z
      .boolean()
      .default(false)
      .describe("Include resolved Error nodes (default false)."),
    include_retired_claims: z
      .boolean()
      .default(false)
      .describe("Include refuted Evidence on retired/superseded Claims (default false)."),
  }),
  output: z.any(),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    requireTree(ctx, "cause/poll-queue");
    const b = await graphCtx(ctx);
    const result = await pollDiagnosisQueue(b, {
      ...(cfg.since !== undefined ? { since: cfg.since } : {}),
      limit: cfg.limit,
      ...(cfg.kinds?.length ? { kinds: cfg.kinds } : {}),
      excludeDiagnosed: cfg.exclude_diagnosed,
      includeRejectedProposals: cfg.include_rejected_proposals,
      includeFixedErrors: cfg.include_fixed_errors,
      includeRetiredClaims: cfg.include_retired_claims,
    });

    const lines = result.items.map((item, idx) => {
      const target = item.target_ref_id ? ` target_ref_id=${item.target_ref_id}` : "";
      const source = item.source?.ref_id ? ` source_ref_id=${item.source.ref_id}` : "";
      return `${idx + 1}. [${item.kind}]${target}${source} ${item.summary}`;
    });

    return {
      ...result,
      text: lines.length > 0 ? lines.join("\n") : "(no open non-sealed signals)",
    };
  },
});
