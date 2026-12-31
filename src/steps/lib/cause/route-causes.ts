import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { candidateFixSchema, type CandidateFix } from "../../../candidate-fix.js";
import type { CandidateTrialDeps } from "../../../candidate-trial.js";
import { gitArtifactTargetSchema, type GitArtifactTarget } from "../../../cause-apply.js";
import type { ConceptSources } from "../../../concept-sources.js";
import { ROOT_KINDS } from "../../../graph/cause-dedup.js";
import type { ProposalsCapability } from "../../../proposals.js";
import { graphCtx } from "../graph/_shared.js";
import { requireTree } from "../knowledge/_shared.js";

const draftedFixInputSchema = z.object({
  cause_id: z.string().min(1).describe("Root Cause ref_id or identity_key this fix addresses."),
  fix: candidateFixSchema.describe("Structured CandidateFix payload."),
  git_target: gitArtifactTargetSchema.optional().describe("Optional explicit git PR / package_commit handoff target."),
});

/**
 * Thin lib step for routing diagnosed non-sealed Root Causes across the five
 * controllable fix levers (`concept`, `prompt`, `tool`, `workflow`, `model`).
 *
 * - Without `fixes`: returns the resolved routing plan (lever, canonical target,
 *   git-backed Concept detection, multi-artifact flags, and flattened cause chain).
 * - With `fixes` + `propose: true`: validates each CandidateFix, respects
 *   "Edit Repo-Backed Concepts in Git", and hands passing fixes to `proposeCauseFix`
 *   so human approval in `cause-review` gates every live apply.
 */
export default defineStep({
  type: "cause/route-causes",
  effect: "write",
  description:
    "Route deduplicated non-sealed Root Causes across the five controllable fix levers (concept, prompt, tool, workflow, model), optionally proposing validated CandidateFix payloads for human approval in cause-review.",
  input: z.object({
    root: z
      .string()
      .min(1)
      .optional()
      .describe("Route a single Root Cause by UUIDv4 ref_id or identity_key."),
    root_kind: z.enum(ROOT_KINDS).optional().describe("Filter by controllable fix lever."),
    target_ref: z.string().min(1).optional().describe("Filter by normalized target_ref."),
    target_node_ref_id: z.string().min(1).optional().describe("Filter by ABOUT target node ref_id."),
    cause_type: z.string().min(1).optional().describe("Filter by cause_type."),
    diagnosis_run_id: z.string().min(1).optional().describe("Filter by diagnosis_run_id."),
    min_caused_count: z.number().int().min(0).optional().describe("Minimum dynamic CAUSED provenance count."),
    limit: z.number().int().min(1).max(200).default(50).describe("Maximum Root Causes to route (default 50)."),
    fixes: z
      .array(draftedFixInputSchema)
      .optional()
      .describe("Optional pre-drafted CandidateFix payloads keyed by cause_id."),
    propose: z
      .boolean()
      .default(false)
      .describe("Hand validated fixes to proposeCauseFix for human approval in cause-review (default false)."),
    execute_trials: z
      .boolean()
      .default(false)
      .describe("Run isolated budgeted before-and-after Branch trials via runCandidateTrial before proposing (default false)."),
    budget_usd: z
      .number()
      .min(0)
      .optional()
      .describe("Optional per-trial dollar budget cap."),
    total_budget_usd: z
      .number()
      .min(0)
      .optional()
      .describe("Optional aggregate dollar budget cap across the batch of routed Root Causes."),
    samples_per_case: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe("Paired samples per TestCase when execute_trials is true (default 4)."),
    propose_flagged: z
      .boolean()
      .optional()
      .describe("Also propose inconclusive non-regressing ('flag') trial outcomes (default false)."),
    require_significance: z
      .boolean()
      .optional()
      .describe("Require Fisher p < 0.05 to promote a fix in trials (default true)."),
  }),
  output: z.any(),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    requireTree(ctx, "cause/route-causes");
    const b = await graphCtx(ctx);
    const bag = (ctx?.services ?? {}) as Record<string, unknown>;
    const conceptSources = bag["conceptSources"] as Pick<ConceptSources, "fromGit" | "fromGitByRef"> | undefined;
    const proposals = bag["proposals"] as ProposalsCapability | undefined;
    const candidateTrialDeps = bag["candidateTrialDeps"] as CandidateTrialDeps | undefined;

    const { routeRootCause, routeRootCauses } = await import("../../../graph/cause-router.js");

    // Build an optional map-backed drafter from cfg.fixes
    const byCause = new Map<string, Array<{ fix: CandidateFix; git_target?: GitArtifactTarget }>>();
    for (const entry of cfg.fixes ?? []) {
      const list = byCause.get(entry.cause_id) ?? [];
      list.push({
        fix: entry.fix as CandidateFix,
        ...(entry.git_target ? { git_target: entry.git_target } : {}),
      });
      byCause.set(entry.cause_id, list);
    }

    const drafter =
      cfg.fixes !== undefined
        ? (rctx: { summary: { ref_id: string; identity_key: string } }) => {
            const matched = byCause.get(rctx.summary.ref_id) ?? byCause.get(rctx.summary.identity_key) ?? [];
            if (matched.length === 0) {
              return { action: "noop" as const, reason: "No drafted CandidateFix provided for this Root Cause." };
            }
            if (matched.length === 1) {
              const only = matched[0]!;
              return {
                action: "fix" as const,
                fix: only.fix,
                ...(only.git_target ? { git_target: only.git_target } : {}),
              };
            }
            return {
              action: "multi_lever" as const,
              fixes: matched,
            };
          }
        : undefined;

    const canRunTrials = cfg.execute_trials && !!candidateTrialDeps;

    const deps = {
      causeBackend: b,
      ...(conceptSources ? { conceptSources } : {}),
      ...(drafter ? { drafter } : {}),
      ...(canRunTrials ? { trialDeps: candidateTrialDeps } : {}),
      ...(cfg.propose && proposals ? { proposals } : {}),
    };

    const opts = {
      executeTrials: canRunTrials,
      propose: cfg.propose,
      ...(cfg.budget_usd !== undefined ? { budgetUsd: cfg.budget_usd } : {}),
      ...(cfg.total_budget_usd !== undefined ? { totalBudgetUsd: cfg.total_budget_usd } : {}),
      ...(cfg.propose_flagged !== undefined ? { proposeFlagged: cfg.propose_flagged } : {}),
      ...(cfg.samples_per_case !== undefined || cfg.require_significance !== undefined
        ? {
            trialOpts: {
              ...(cfg.samples_per_case !== undefined ? { samplesPerCase: cfg.samples_per_case } : {}),
              ...(cfg.require_significance !== undefined ? { requireSignificance: cfg.require_significance } : {}),
            },
          }
        : {}),
      ...(ctx?.actor || ctx?.runId
        ? {
            proposalOpts: {
              by: {
                ...(ctx.workflow ? { workflow: ctx.workflow } : {}),
                ...(ctx.runId ? { runId: ctx.runId } : {}),
                ...(ctx.actor ? { actor: ctx.actor } : {}),
                ...(ctx.principal ? { principal: ctx.principal } : {}),
              },
            },
          }
        : {}),
    };

    if (cfg.root) {
      const result = await routeRootCause(cfg.root, deps, opts);
      return result ? { found: true, result } : { found: false };
    }

    return routeRootCauses(deps, {
      ...opts,
      filter: {
        ...(cfg.root_kind ? { root_kind: cfg.root_kind } : {}),
        ...(cfg.target_ref ? { target_ref: cfg.target_ref } : {}),
        ...(cfg.target_node_ref_id ? { target_node_ref_id: cfg.target_node_ref_id } : {}),
        ...(cfg.cause_type ? { cause_type: cfg.cause_type } : {}),
        ...(cfg.diagnosis_run_id ? { diagnosis_run_id: cfg.diagnosis_run_id } : {}),
        ...(cfg.min_caused_count !== undefined ? { min_caused_count: cfg.min_caused_count } : {}),
        limit: cfg.limit,
      },
    });
  },
});
