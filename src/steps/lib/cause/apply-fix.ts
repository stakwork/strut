import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import {
  CAUSE_APPLY_STEP,
  applyCauseFixFromProposal,
  buildCauseProposalCard,
  causeFixProposalInputSchema,
  depsFromStepContext,
  type CauseApplyReceipt,
  type CauseFixProposalInput,
} from "../../../cause-apply.js";

/**
 * StrutProposal-gated apply step for Cause-driven fixes across all five levers
 * (`concept`, `prompt`, `tool`, `workflow`/`app`, `model`).
 *
 * Refuses any direct execution that is not backed by a human-approved
 * `StrutProposal` (`ctx.proposal.id`). Existing Claim/Evidence automation
 * (`dream`, `knowledge/edit-page`, etc.) never calls this step and remains
 * completely uninterrupted.
 */
export default defineStep({
  type: CAUSE_APPLY_STEP,
  effect: "write",
  approver: "admin",
  sealed: true,
  description:
    "Apply a Cause-driven CandidateFix after human approval of its StrutProposal (with pre-apply snapshot for one-click rollback).",
  input: causeFixProposalInputSchema,
  output: z.any(),
  async describe(cfg) {
    const input = cfg as CauseFixProposalInput;
    const card = buildCauseProposalCard(
      input,
      `${input.candidate_fix.lever} fix: ${input.candidate_fix.summary}`,
      input.candidate_fix.summary,
    );
    return {
      title: card.title,
      ...(card.summary ? { summary: card.summary } : {}),
      fields: card.fields,
      actions: card.actions,
    };
  },
  outcome(output) {
    const r = output as Partial<CauseApplyReceipt> | undefined;
    if (!r?.lever || !r?.target_ref) return undefined;
    if (r.git_handoff) return `Prepared git-backed ${r.lever} fix for "${r.target_ref}"`;
    const ver = typeof r.applied?.["version"] === "string" ? ` (${r.applied["version"]})` : "";
    return `Applied ${r.lever} fix to "${r.target_ref}"${ver}`;
  },
  async run(cfg, ctx: StepContext) {
    return applyCauseFixFromProposal(cfg, ctx, depsFromStepContext(ctx));
  },
});
