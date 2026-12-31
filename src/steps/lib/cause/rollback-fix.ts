import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import {
  CAUSE_ROLLBACK_STEP,
  CauseApplyError,
  depsFromStepContext,
  rollbackCauseFix,
  type CauseRollbackReceipt,
} from "../../../cause-apply.js";
import { recordCauseRollbackFeedback } from "../../../cause-feedback.js";
import { pageCall } from "../../../run-step.js";

/**
 * Human-triggered one-click rollback for an applied Cause-driven `StrutProposal`.
 * Restores the exact pre-apply snapshot captured when `cause/apply-fix` ran.
 */
export default defineStep({
  type: CAUSE_ROLLBACK_STEP,
  effect: "write",
  approver: "admin",
  description:
    "Roll back an applied Cause-driven fix proposal to its recorded pre-apply snapshot (one-click rollback in Cause Review App).",
  input: z.object({
    proposal_id: z.string().min(1).describe("The applied Cause fix proposal id to roll back."),
    reason: z.string().optional().describe("Optional reason for rolling back."),
  }),
  output: z.any(),
  outcome(output) {
    const r = output as Partial<CauseRollbackReceipt> | undefined;
    if (!r?.lever || !r?.target_ref) return undefined;
    return `Rolled back ${r.lever} fix on "${r.target_ref}"`;
  },
  async run(cfg, ctx: StepContext) {
    // Only a human-triggered page call or an approved proposal may roll back.
    if (!ctx.proposal?.id && (!ctx.actor || !pageCall(ctx))) {
      throw new CauseApplyError(
        "UNAPPROVED",
        "cause/rollback-fix requires a human-triggered call (Cause Review App page action or approved proposal)",
      );
    }
    const deps = depsFromStepContext(ctx);
    const receipt = await rollbackCauseFix(cfg.proposal_id, deps, {
      ...(ctx.actor ? { by: ctx.actor } : {}),
      ...(cfg.reason ? { reason: cfg.reason } : {}),
    });
    if (deps.graph && deps.proposals) {
      const proposal = await deps.proposals.get(cfg.proposal_id).catch(() => null);
      if (proposal) {
        await recordCauseRollbackFeedback(deps.graph, proposal, receipt, {
          ...(ctx.actor ? { by: ctx.actor } : {}),
          ...(cfg.reason ? { reason: cfg.reason } : {}),
        }).catch((err) => console.error(`[cause-feedback] rollback ${cfg.proposal_id}:`, err));
      }
    }
    return receipt;
  },
});
