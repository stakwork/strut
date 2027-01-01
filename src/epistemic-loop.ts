/**
 * Epistemic Graph End-to-End Automation Orchestrator (Milestone 5):
 *
 * Chains the merged Epistemic Graph primitives into one thin, toggleable,
 * strictly budgeted loop:
 *   1. Drift detection / open intake (`pollDiagnosisQueue`, `namespace <> "sealed"`)
 *   2. 5 Whys diagnosis & Root Cause deduplication (`deduplicateCauseRun`,
 *      `PARENT_OF` chain wiring, `CAUSED`, `HAS_SOURCE`, root-only `ABOUT`,
 *      enforcing per-run new-Cause caps)
 *   3. Periodic cross-domain clustering (`runCauseClusteringPass`, cycle-free
 *      `PARENT_OF` taxonomy grouping preserving individual `ABOUT` targets)
 *   4. Auto time-cut `TestCase` generation (`generateRefutedTestCases` /
 *      `trials.generateCases`, strictly non-sealed)
 *   5. Five-lever Root Cause routing (`routeRootCauses`), budgeted isolated
 *      before-and-after Branch trials (`runCandidateTrial`), and handing
 *      passing fixes exclusively to `proposeCauseFix` (`cause/apply-fix`,
 *      `approver: "admin"`) for human approval in the Cause Review App.
 *
 * Safety invariants:
 *   - Sealed namespace boundary: refuses `namespace = "sealed"` and excludes
 *     sealed Claims, Evidence, Errors, and Causes at every stage.
 *   - Strict per-run dollar budget cap (`budgetUsd`) and per-run new-Cause cap
 *     (`maxNewCauses`) plus signal/root rate limits (`maxSignals`, `maxRoots`).
 *   - Zero live mutation before human approval: every Cause-driven fix exits as
 *     a `pending` `StrutProposal` (`cause/apply-fix`, `approver: "admin"`).
 *   - Existing `dream` and Claim/Evidence automated workflows remain completely
 *     uninterrupted.
 */
import { randomUUID } from "node:crypto";
import type { FixLever } from "./candidate-fix.js";
import {
  DEFAULT_CANDIDATE_TRIAL_BUDGET_USD,
  DEFAULT_SAMPLES_PER_CASE,
  runCandidateTrial,
  type CandidateTrialDeps,
  type RunCandidateTrialOptions,
} from "./candidate-trial.js";
import type { ProposeCauseFixOptions } from "./cause-apply.js";
import type { ConceptSources } from "./concept-sources.js";
import type { ProposalsCapability } from "./proposals.js";
import {
  DEFAULT_MAX_CASES_PER_CLAIM,
  generateRefutedTestCases,
  type GenerateRefutedCasesOptions,
  type GenerateRefutedCasesResult,
  type RefutedCasesDeps,
  type TestableSubjectKind,
} from "./refuted-cases.js";
import type { TrialsCapability } from "./trials.js";
import {
  runCauseClusteringPass,
  type RunCauseClusteringPassInput,
  type RunCauseClusteringPassResult,
} from "./graph/cause-cluster.js";
import {
  DEFAULT_MAX_NEW_CAUSES_PER_RUN,
  MAX_NEW_CAUSES_PER_RUN_LIMIT,
  CauseError,
  deduplicateCauseRun,
  type BatchChainInput,
  type CauseBackend,
  type DeduplicateCauseRunResult,
  type RootKind,
} from "./graph/cause-dedup.js";
import {
  routeRootCauses,
  type CauseFixDrafter,
  type RouteCausesBatchResult,
} from "./graph/cause-router.js";
import { isSealedNamespace, type ClaimTemplateRow, type ClaimsReader } from "./graph/claims.js";
import {
  pollDiagnosisQueue,
  type DiagnosisQueueItem,
  type DiagnosisQueueOptions,
  type DiagnosisQueueResult,
  type DiagnosisSignalKind,
} from "./graph/diagnosis-queue.js";

// ── Constants ──────────────────────────────────────────────────────────────

/** Default strict per-run dollar budget cap for the Epistemic Graph loop. */
export const DEFAULT_EPISTEMIC_BUDGET_USD = DEFAULT_CANDIDATE_TRIAL_BUDGET_USD;

/** Hard upper bound on per-run dollar budget cap. */
export const MAX_EPISTEMIC_BUDGET_USD = 25.0;

/** Default per-run cap on newly created Cause nodes (diagnosis + clustering combined). */
export const DEFAULT_EPISTEMIC_MAX_NEW_CAUSES = DEFAULT_MAX_NEW_CAUSES_PER_RUN;

/** Default rate limit on intake signals polled per run. */
export const DEFAULT_EPISTEMIC_MAX_SIGNALS = 25;

/** Hard upper bound on intake signals polled per run. */
export const MAX_EPISTEMIC_MAX_SIGNALS = 200;

/** Default rate limit on Root Causes routed & trialed per run. */
export const DEFAULT_EPISTEMIC_MAX_ROOTS = 10;

/** Hard upper bound on Root Causes routed & trialed per run. */
export const MAX_EPISTEMIC_MAX_ROOTS = 100;

// ── Types ──────────────────────────────────────────────────────────────────

/** Result returned by a pluggable 5 Whys diagnoser for polled intake signals. */
export interface EpistemicDiagnosisOutcome {
  chains: BatchChainInput[];
  /** Optional model spend incurred during diagnosis (dollars), deducted from `budgetUsd`. */
  costUsd?: number;
}

/**
 * Pluggable 5 Whys diagnoser turning open non-sealed intake items into
 * top-down Cause chains (`Root Cause -[:PARENT_OF]-> ... -> Symptom Cause`).
 */
export type EpistemicDiagnoser = (
  items: readonly DiagnosisQueueItem[],
  ctx: { diagnosis_run_id: string; remainingBudgetUsd: number; maxNewCauses: number },
) => EpistemicDiagnosisOutcome | Promise<EpistemicDiagnosisOutcome>;

export interface EpistemicLoopDeps {
  /** Graph backend used for intake, Cause dedup, clustering, and routing (never sealed). */
  causeBackend: CauseBackend;
  /** Optional ClaimsReader for resolving governing `ClaimTemplate`s across work kinds. */
  claimsReader?: Pick<ClaimsReader, "templateForWorkflow" | "getTemplate">;
  /** Optional Concept source registry for enforcing "Edit Repo-Backed Concepts in Git". */
  conceptSources?: Pick<ConceptSources, "fromGit" | "fromGitByRef">;
  /** Optional 5 Whys diagnoser turning intake items into Cause chains. */
  diagnose?: EpistemicDiagnoser;
  /** Optional fix drafter turning routed Root Causes into `CandidateFix` payloads. */
  drafter?: CauseFixDrafter;
  /** Optional trials capability (for `generateCases`) or direct `RefutedCasesDeps`. */
  trials?: Pick<TrialsCapability, "generateCases">;
  refutedCasesDeps?: RefutedCasesDeps;
  /** Optional trial runner dependencies for real isolated before/after branch trials. */
  trialDeps?: CandidateTrialDeps;
  /** Optional custom trial runner override (defaults to `runCandidateTrial`). */
  runTrial?: typeof runCandidateTrial;
  /** Proposals capability for handing passing fixes exclusively to `proposeCauseFix` (approver: admin). */
  proposals?: ProposalsCapability;
}

export interface EpistemicLoopOptions {
  /** Explicit diagnosis run id stamped on all created Cause nodes/edges (defaults to `epistemic-<uuid>`). */
  diagnosisRunId?: string;
  /** Only inspect intake signals observed at or after this epoch-second timestamp. */
  since?: number;
  /** Restrict intake signal kinds (default: all three — evidence, error, human_correction). */
  kinds?: readonly DiagnosisSignalKind[];
  /** Explicit human corrections to merge into intake (sealed targets are still excluded). */
  humanCorrections?: DiagnosisQueueOptions["humanCorrections"];
  /** Optional pre-diagnosed Cause chains (used instead of calling `deps.diagnose`). */
  diagnosedChains?: readonly BatchChainInput[];
  /** Strict per-run aggregate dollar budget cap covering diagnosis + trials (default $1.00). */
  budgetUsd?: number;
  /** Optional per-trial dollar cap (default `min(budgetUsd, DEFAULT_CANDIDATE_TRIAL_BUDGET_USD)`). */
  perTrialBudgetUsd?: number;
  /** Strict per-run cap on newly created Cause nodes across diagnosis + clustering (default 20). */
  maxNewCauses?: number;
  /** Rate limit on intake signals polled per run (default 25). */
  maxSignals?: number;
  /** Rate limit on Root Causes routed/trialed per run (default 10). */
  maxRoots?: number;
  /** Run periodic cross-domain clustering pass (default true). */
  runClustering?: boolean;
  /** Extra options forwarded to `runCauseClusteringPass`. */
  clusterOpts?: Omit<RunCauseClusteringPassInput, "diagnosis_run_id" | "max_new_causes_per_run" | "on_cap">;
  /** Auto-generate time-cut `TestCase`s from open refuted Evidence (default true). */
  generateCases?: boolean;
  /** Subject kinds scanned by auto `TestCase` generation (default: concept, workflow, step). */
  caseSubjectKinds?: readonly TestableSubjectKind[];
  /** Max `TestCase`s retained per Claim during auto generation (default 20). */
  maxCasesPerClaim?: number;
  /** Also route existing Root Causes even when intake polled 0 new signals (default false). */
  routeExisting?: boolean;
  /** Optional domain-slice filter for Root Cause routing. */
  rootKind?: RootKind;
  targetRef?: string;
  minCausedCount?: number;
  /** Optional `ClaimTemplate.id` scoping this loop pass (standardizes checks, impact gating, and Tinker routing). */
  templateId?: string;
  /** Execute isolated before/after trials when `trialDeps` or `runTrial` is present (default true). */
  executeTrials?: boolean;
  /** Paired samples per `TestCase` during trials (default 4). */
  samplesPerCase?: number;
  /** Extra options forwarded to `runCandidateTrial`. */
  trialOpts?: Omit<RunCandidateTrialOptions, "budgetUsd" | "causeChain" | "samplesPerCase">;
  /** Hand passing fixes to `proposeCauseFix` when `proposals` is provided (default true). */
  propose?: boolean;
  /** Also propose `"flag"` (inconclusive, non-regressing) fixes (default false). */
  proposeFlagged?: boolean;
  /** Metadata forwarded to `proposeCauseFix`. */
  proposalOpts?: ProposeCauseFixOptions;
}

export interface EpistemicLoopProposalRef {
  id: string;
  cause_id: string;
  lever: FixLever;
  target_ref: string;
  status: "pending";
  url: string;
}

export interface EpistemicLoopResult {
  diagnosis_run_id: string;
  started_at: number;
  finished_at: number;
  idle: boolean;
  budget: {
    cap_usd: number;
    spent_usd: number;
    remaining_usd: number;
    stopped_by_budget: boolean;
  };
  caps: {
    max_new_causes: number;
    created_causes: number;
    capped_causes: number;
    max_signals: number;
    max_roots: number;
  };
  intake: DiagnosisQueueResult;
  dedup: DeduplicateCauseRunResult | null;
  clusters: RunCauseClusteringPassResult | null;
  cases: GenerateRefutedCasesResult | null;
  routing: RouteCausesBatchResult | null;
  /** Governing `ClaimTemplate` when `templateId` was specified and resolved. */
  template?: ClaimTemplateRow | null;
  proposals: EpistemicLoopProposalRef[];
  summary: string;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function roundUsd(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1e6) / 1e6;
}

function clampBudget(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_EPISTEMIC_BUDGET_USD;
  if (!Number.isFinite(raw) || raw < 0) {
    throw new CauseError("INVALID", `budgetUsd must be a non-negative finite number (got ${String(raw)})`);
  }
  return roundUsd(Math.min(raw, MAX_EPISTEMIC_BUDGET_USD));
}

function clampPositiveInt(raw: number | undefined, def: number, max: number, name: string): number {
  if (raw === undefined) return def;
  if (!Number.isInteger(raw) || raw < 1) {
    throw new CauseError("INVALID", `${name} must be a positive integer (got ${String(raw)})`);
  }
  return Math.min(raw, max);
}

// ── Main Orchestrator ──────────────────────────────────────────────────────

/**
 * Execute one toggleable Epistemic Graph automation cycle:
 * intake → 5 Whys dedup → cross-domain clustering → auto time-cut TestCases →
 * 5-lever routing → budgeted isolated Branch trials → admin-gated Cause Review proposals.
 */
export async function runEpistemicLoop(
  deps: EpistemicLoopDeps,
  opts: EpistemicLoopOptions = {},
): Promise<EpistemicLoopResult> {
  if (isSealedNamespace(deps.causeBackend.namespace)) {
    throw new CauseError(
      "SEALED_BOUNDARY",
      `runEpistemicLoop refuses to run against the sealed namespace ("${deps.causeBackend.namespace}")`,
    );
  }

  const startedAt = Math.floor(Date.now() / 1000);
  const diagnosisRunId = opts.diagnosisRunId?.trim() || `epistemic-${randomUUID().slice(0, 12)}`;
  const capUsd = clampBudget(opts.budgetUsd);
  const perTrialCapUsd = opts.perTrialBudgetUsd !== undefined ? clampBudget(opts.perTrialBudgetUsd) : Math.min(capUsd, DEFAULT_CANDIDATE_TRIAL_BUDGET_USD);
  const maxNewCauses = clampPositiveInt(opts.maxNewCauses, DEFAULT_EPISTEMIC_MAX_NEW_CAUSES, MAX_NEW_CAUSES_PER_RUN_LIMIT, "maxNewCauses");
  const maxSignals = clampPositiveInt(opts.maxSignals, DEFAULT_EPISTEMIC_MAX_SIGNALS, MAX_EPISTEMIC_MAX_SIGNALS, "maxSignals");
  const maxRoots = clampPositiveInt(opts.maxRoots, DEFAULT_EPISTEMIC_MAX_ROOTS, MAX_EPISTEMIC_MAX_ROOTS, "maxRoots");
  const template: ClaimTemplateRow | null | undefined =
    opts.templateId && deps.claimsReader
      ? await deps.claimsReader.getTemplate(opts.templateId)
      : undefined;

  let spentUsd = 0;
  let stoppedByBudget = false;
  let createdCauses = 0;
  let cappedCauses = 0;

  // ── 1. Passive sealed-safe intake ────────────────────────────────────────
  const intake = await pollDiagnosisQueue(deps.causeBackend, {
    ...(opts.since !== undefined ? { since: opts.since } : {}),
    limit: maxSignals,
    excludeDiagnosed: true,
    ...(opts.kinds ? { kinds: opts.kinds } : {}),
    ...(opts.humanCorrections ? { humanCorrections: opts.humanCorrections } : {}),
  });

  const hasChains = (opts.diagnosedChains?.length ?? 0) > 0;
  const runClustering = opts.runClustering !== false;
  const routeExisting = opts.routeExisting === true;

  // Short-circuit cleanly with zero spend when there is nothing to process.
  if (intake.items.length === 0 && !hasChains && !routeExisting && !runClustering) {
    const finishedAt = Math.floor(Date.now() / 1000);
    return {
      diagnosis_run_id: diagnosisRunId,
      started_at: startedAt,
      finished_at: finishedAt,
      idle: true,
      budget: { cap_usd: capUsd, spent_usd: 0, remaining_usd: capUsd, stopped_by_budget: false },
      caps: { max_new_causes: maxNewCauses, created_causes: 0, capped_causes: 0, max_signals: maxSignals, max_roots: maxRoots },
      intake,
      dedup: null,
      clusters: null,
      cases: null,
      routing: null,
      proposals: [],
      summary: "Idle: no open non-sealed signals to diagnose.",
    };
  }

  // ── 2. 5 Whys diagnosis & Root Cause deduplication ───────────────────────
  let dedup: DeduplicateCauseRunResult | null = null;
  let chainsToWrite: BatchChainInput[] = opts.diagnosedChains ? [...opts.diagnosedChains] : [];

  if (chainsToWrite.length === 0 && intake.items.length > 0 && deps.diagnose) {
    const remainingBeforeDiag = roundUsd(Math.max(0, capUsd - spentUsd));
    if (remainingBeforeDiag <= 0 && capUsd === 0) {
      // Allow zero-cost deterministic diagnosers to run when capUsd === 0;
      // if they report cost > 0 we flag stoppedByBudget below.
    }
    const diag = await deps.diagnose(intake.items, {
      diagnosis_run_id: diagnosisRunId,
      remainingBudgetUsd: remainingBeforeDiag,
      maxNewCauses,
    });
    chainsToWrite = diag.chains ?? [];
    if (diag.costUsd && diag.costUsd > 0) {
      spentUsd = roundUsd(spentUsd + diag.costUsd);
      if (spentUsd >= capUsd) stoppedByBudget = true;
    }
  }

  if (chainsToWrite.length > 0) {
    dedup = await deduplicateCauseRun(deps.causeBackend, {
      diagnosis_run_id: diagnosisRunId,
      chains: chainsToWrite,
      max_new_causes_per_run: maxNewCauses,
      on_cap: "stop",
    });
    createdCauses += dedup.new_causes_created;
    cappedCauses += dedup.capped.length;
  }

  // ── 3. Periodic cross-domain clustering (shares per-run new-Cause cap) ───
  let clusters: RunCauseClusteringPassResult | null = null;
  if (runClustering) {
    const remainingCauseBudget = Math.max(0, maxNewCauses - createdCauses);
    if (remainingCauseBudget > 0) {
      clusters = await runCauseClusteringPass(deps.causeBackend, {
        ...(opts.clusterOpts ?? {}),
        diagnosis_run_id: diagnosisRunId,
        max_new_causes_per_run: remainingCauseBudget,
        on_cap: "stop",
      });
      createdCauses += clusters.new_causes_created;
      cappedCauses += clusters.skipped_capped.length;
    }
  }

  // ── 4. Auto time-cut TestCase generation from open refuted Evidence ──────
  let cases: GenerateRefutedCasesResult | null = null;
  const shouldGenerateCases = opts.generateCases !== false;
  if (shouldGenerateCases && (deps.trials || deps.refutedCasesDeps)) {
    const caseOpts: GenerateRefutedCasesOptions = {
      ...(opts.caseSubjectKinds?.length ? { kinds: opts.caseSubjectKinds } : {}),
      ...(opts.since !== undefined ? { since: opts.since * 1000 } : {}),
      maxCasesPerClaim: opts.maxCasesPerClaim ?? DEFAULT_MAX_CASES_PER_CLAIM,
    };
    if (deps.trials) {
      const r = await deps.trials.generateCases(caseOpts);
      if ("ok" in r && r.ok) cases = r.result;
    } else if (deps.refutedCasesDeps) {
      cases = await generateRefutedTestCases(deps.refutedCasesDeps, caseOpts);
    }
  }

  // ── 5. Five-lever routing + budgeted isolated Branch trials + proposals ──
  let routing: RouteCausesBatchResult | null = null;
  const proposals: EpistemicLoopProposalRef[] = [];
  const shouldRoute = (dedup !== null && dedup.results.length > 0) || routeExisting;

  if (shouldRoute) {
    const remainingBudgetUsd = roundUsd(Math.max(0, capUsd - spentUsd));
    const wantsTrials = opts.executeTrials !== false && (!!deps.trialDeps || !!deps.runTrial);

    if (wantsTrials && remainingBudgetUsd <= 0) {
      // Budget already exhausted: do NOT run trials or propose unverified fixes.
      stoppedByBudget = true;
    } else {
      routing = await routeRootCauses(
        {
          causeBackend: deps.causeBackend,
          ...(deps.claimsReader ? { claimsReader: deps.claimsReader } : {}),
          ...(deps.conceptSources ? { conceptSources: deps.conceptSources } : {}),
          ...(deps.drafter ? { drafter: deps.drafter } : {}),
          ...(deps.trialDeps ? { trialDeps: deps.trialDeps } : {}),
          ...(deps.runTrial ? { runTrial: deps.runTrial } : {}),
          ...(deps.proposals ? { proposals: deps.proposals } : {}),
        },
        {
          budgetUsd: Math.min(perTrialCapUsd, remainingBudgetUsd),
          totalBudgetUsd: remainingBudgetUsd,
          executeTrials: wantsTrials,
          propose: opts.propose !== false && !!deps.proposals,
          ...(opts.proposeFlagged !== undefined ? { proposeFlagged: opts.proposeFlagged } : {}),
          ...(opts.proposalOpts ? { proposalOpts: opts.proposalOpts } : {}),
          trialOpts: {
            ...(opts.trialOpts ?? {}),
            samplesPerCase: opts.samplesPerCase ?? DEFAULT_SAMPLES_PER_CASE,
          },
          filter: {
            limit: maxRoots,
            ...(opts.rootKind ? { root_kind: opts.rootKind } : {}),
            ...(opts.targetRef ? { target_ref: opts.targetRef } : {}),
            ...(opts.minCausedCount !== undefined ? { min_caused_count: opts.minCausedCount } : {}),
            // When not routing pre-existing roots, scope routing to this diagnosis run's Root Causes.
            ...(!routeExisting && dedup ? { diagnosis_run_id: diagnosisRunId } : {}),
          },
        },
      );

      spentUsd = roundUsd(spentUsd + routing.total_trial_cost_usd);
      if (routing.stopped_by_total_budget || spentUsd >= capUsd) {
        if (routing.stopped_by_total_budget) stoppedByBudget = true;
      }

      for (const rootResult of routing.routed) {
        for (const fixOutcome of rootResult.fixes) {
          if (fixOutcome.proposal) {
            proposals.push({
              id: fixOutcome.proposal.proposal.id,
              cause_id: fixOutcome.fix.cause_id,
              lever: fixOutcome.lever,
              target_ref: fixOutcome.target_ref,
              status: "pending",
              url: fixOutcome.proposal.url,
            });
          }
        }
      }
    }
  }

  const finishedAt = Math.floor(Date.now() / 1000);
  const remainingUsd = roundUsd(Math.max(0, capUsd - spentUsd));
  const idle = intake.items.length === 0 && !dedup && (clusters?.new_causes_created ?? 0) === 0 && (routing?.total_examined ?? 0) === 0;

  const summaryParts = [
    `intake=${intake.counts.total}`,
    `causes_created=${createdCauses}`,
    ...(cappedCauses > 0 ? [`capped=${cappedCauses}`] : []),
    ...(clusters ? [`clusters=${clusters.new_causes_created}`] : []),
    ...(cases ? [`cases_added=${cases.added}`] : []),
    ...(routing ? [`routed=${routing.total_examined}`, `proposed=${proposals.length}`] : []),
    `spent=$${spentUsd.toFixed(4)}/$${capUsd.toFixed(2)}`,
    ...(stoppedByBudget ? ["stopped_by_budget=true"] : []),
  ];

  return {
    diagnosis_run_id: diagnosisRunId,
    started_at: startedAt,
    finished_at: finishedAt,
    idle,
    budget: {
      cap_usd: capUsd,
      spent_usd: spentUsd,
      remaining_usd: remainingUsd,
      stopped_by_budget: stoppedByBudget,
    },
    caps: {
      max_new_causes: maxNewCauses,
      created_causes: createdCauses,
      capped_causes: cappedCauses,
      max_signals: maxSignals,
      max_roots: maxRoots,
    },
    intake,
    dedup,
    clusters,
    cases,
    routing,
    ...(template !== undefined ? { template } : {}),
    proposals,
    summary: `Epistemic loop (${diagnosisRunId}): ${summaryParts.join(", ")}`,
  };
}
