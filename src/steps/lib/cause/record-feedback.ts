import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { isCauseProposal } from "../../../cause-apply.js";
import {
  CAUSE_FEEDBACK_DECISIONS,
  CAUSE_RECORD_FEEDBACK_STEP,
  CauseFeedbackError,
  recordCauseProposalDecision,
  rungChallengeSchema,
} from "../../../cause-feedback.js";
import type { GraphBackend } from "../../../graph/backend.js";
import { proposalsOf } from "../../../proposals.js";
import { pageCall } from "../../../run-step.js";

/**
 * Thin lib step for recording human review decisions (`approve`, per-rung
 * `feedback`, `reject`, `rollback`) on Cause-driven `StrutProposal`s as
 * structured learning signals in the graph (subject to the hard depth cap of 2
 * and sealed namespace boundary).
 *
 * Refuses non-Cause proposals so existing Claim/Evidence automation remains
 * completely untouched.
 */
export default defineStep({
  type: CAUSE_RECORD_FEEDBACK_STEP,
  effect: "write",
  description:
    "Record a human review decision (approve, per-rung feedback, reject, or rollback) on a Cause-driven StrutProposal as a learning signal in the graph (depth cap 2).",
  input: z.object({
    proposal_id: z.string().min(1).describe("The Cause-driven StrutProposal id."),
    decision: z
      .enum(CAUSE_FEEDBACK_DECISIONS)
      .optional()
      .describe("Review decision (approve | feedback | reject | rollback). Defaults from proposal status."),
    note: z.string().optional().describe("Reviewer note, rejection reason, or rung challenge explanation."),
    rung: rungChallengeSchema
      .optional()
      .describe("Optional challenged rung in the 5 Whys chain (ref_id, why_level, name)."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (!ctx.proposal?.id && (!ctx.actor || !pageCall(ctx))) {
      throw new CauseFeedbackError(
        "INVALID",
        "cause/record-feedback requires a human-triggered call (Cause Review App page action or approved proposal)",
      );
    }
    const bag = (ctx.services ?? {}) as Record<string, unknown>;
    const graph = bag["graph"] as GraphBackend | undefined;
    if (!graph) {
      throw new CauseFeedbackError("INVALID", "cause/record-feedback requires a graph backend (ctx.services.graph)");
    }
    const proposals = proposalsOf(ctx.services);
    if (!proposals) {
      throw new CauseFeedbackError("INVALID", "cause/record-feedback requires proposals capability");
    }
    const proposal = await proposals.get(cfg.proposal_id);
    if (!proposal) {
      throw new CauseFeedbackError("NOT_FOUND", `StrutProposal "${cfg.proposal_id}" not found`);
    }
    if (!isCauseProposal(proposal)) {
      throw new CauseFeedbackError(
        "NOT_CAUSE_PROPOSAL",
        `Proposal "${cfg.proposal_id}" is not a Cause-driven fix proposal`,
      );
    }
    return recordCauseProposalDecision(graph, proposal, {
      ...(cfg.decision ? { decision: cfg.decision } : {}),
      ...(cfg.note ? { note: cfg.note } : {}),
      ...(cfg.rung ? { rung: cfg.rung } : {}),
      ...(ctx.actor ? { decided_by: ctx.actor } : {}),
    });
  },
});
