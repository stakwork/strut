/**
 * BUDGETED BEFORE-AND-AFTER BRANCH TRIALS & STATISTICAL COMPARE REPORTS
 * (Epistemic Graph, Milestone 3):
 *
 * Orchestrates paired baseline (`main`) vs. isolated candidate trials for any
 * `CandidateFix` (or pre-isolated `CandidateFixHandle` from `src/candidate-fix.ts`)
 * over open, non-sealed time-cut `TestCase`s (`src/refuted-cases.ts`), under a
 * strict per-trial dollar budget cap (Decision 3A):
 *
 *   - Runs each `(testCase, sampleIndex)` pair on live `main` (baseline) and on
 *     the isolated candidate (`concept_branch`, `params_branch`, or `throwaway`),
 *     passing `RunTrial` (`case`, `claims`, `cut`, `pages`) so time-cut replays
 *     never mutate live state.
 *   - Strictly excludes `namespace = "sealed"` Claims and Evidence.
 *   - Reuses Strut's native `src/graph/claim-stats.ts` scoring to compute pass
 *     rates, one-sided 95% Clopper–Pearson lower bounds, two-sided Fisher exact
 *     p-values, cost delta, and deterministic `observed` vs. model-judged
 *     `asserted` splits.
 *   - Packs the verdict into a `CandidateReviewCard` view-model directly
 *     consumable by the `cause-review` app, and drops or flags fixes that fail
 *     to beat baseline so reviewers only see verified improvements.
 *
 * Existing Claim/Eval flows and automated fixes are completely untouched.
 */
import { randomBytes } from "node:crypto";
import type { Case } from "./claims-schemas.js";
import type { RunResult, RunTrial } from "./core.js";
import type { Strut, StrutRunOptions } from "./createStrut.js";
import {
  isolateCandidateFix,
  parseCandidateFix,
  type CandidateFix,
  type CandidateFixHandle,
  type ConceptFixDiff,
  type FixLever,
  type IsolateCandidateFixDeps,
  type IsolateCandidateFixOptions,
  type IsolationMode,
  type ModelFixDiff,
  type PromptFixDiff,
  type ToolFixDiff,
  type WorkflowFixDiff,
} from "./candidate-fix.js";
import {
  readCauseChain,
  type CauseBackend,
  type CauseChainTreeNode,
} from "./graph/causes.js";
import {
  COMPARE_ALPHA,
  clopperPearsonLow,
  compareClaimStats,
  type CompareOutcome,
} from "./graph/claim-stats.js";
import type {
  ClaimRow,
  ClaimsReader,
  EvidenceMode,
  EvidenceRow,
  SubjectRef,
  TestCaseRow,
} from "./graph/claims.js";
import { canonicalCaseId } from "./refuted-cases.js";
import type { RunStore } from "./store.js";
import { BUDGETED_MAX, TRIAL_N_MAX, lostOf } from "./trials.js";
import type { VerifyResult } from "./verify.js";

// ── Constants & Errors ─────────────────────────────────────────────────────

/** Default per-trial dollar budget cap (Decision 3A). */
export const DEFAULT_CANDIDATE_TRIAL_BUDGET_USD = 1.0;

/** Default paired samples executed per TestCase (matches `knowledge/test` default `n = 4`). */
export const DEFAULT_SAMPLES_PER_CASE = 4;

/** Error raised when a candidate trial request is invalid or violates safety boundaries. */
export class CandidateTrialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CandidateTrialError";
  }
}

// ── View-Model & Scoring Types (Cause Review App Compatible) ───────────────

/** One rung in a top-down 5 Whys causal chain, shaped for `cause-review`. */
export interface ReviewCardCauseNode {
  ref_id: string;
  identity_key?: string;
  name: string;
  description?: string;
  mechanism?: string;
  root_kind?: FixLever;
  cause_type?: string;
  target_ref?: string;
  target_label?: string;
  /** Depth index from Root (highest, e.g. 5) down to Symptom (1). */
  why_level?: number;
  tier_label?: string;
  evidence_excerpt?: string;
  source_run?: string;
}

/** One side (baseline `before` or candidate `after`) of a Compare report. */
export interface CompareSide {
  passed: number;
  judged: number;
  /** Pass rate `passed / judged`, or null when `judged === 0`. */
  passRate: number | null;
  /** One-sided 95% Clopper–Pearson lower bound, or null when `judged === 0`. */
  low: number | null;
  costUsd: number;
  observedPassed: number;
  observedJudged: number;
  assertedPassed: number;
  assertedJudged: number;
}

/** Per-Claim comparison row in a Compare report. */
export interface CompareClaimRow {
  id: string;
  text: string;
  concept?: string;
  mode: "observed" | "asserted" | "mixed";
  before: CompareSide;
  after: CompareSide;
  outcome: CompareOutcome;
  p: number | null;
  shareDelta: number | null;
}

/** Budget accounting for a single candidate trial. */
export interface TrialBudgetReport {
  capUsd: number;
  spentUsd: number;
  remainingUsd: number;
  stoppedByBudget: boolean;
  reason?: string;
}

/** Statistical before-and-after Compare report consumable by `cause-review`. */
export interface CompareSummary {
  testId: string;
  concept?: string;
  branch: string;
  isolation: IsolationMode;
  settled: boolean;
  before: CompareSide;
  after: CompareSide;
  outcome: CompareOutcome;
  p: number | null;
  shareDelta: number | null;
  costDeltaUsd: number;
  budget: TrialBudgetReport;
  claims: CompareClaimRow[];
}

/**
 * Automated gating disposition for a trialed fix:
 * - `promote`: statistically beats baseline with zero claim regressions.
 * - `flag`: no regression, but inconclusive (budget cap hit, unmeasured, or directional gain not yet `p < alpha`).
 * - `drop`: failed to beat baseline (regressed or flat with full budget run).
 */
export type TrialDisposition = "promote" | "flag" | "drop";

/**
 * Structured `ReviewCard` payload emitted for the `cause-review` app.
 * Matches `{ cause_chain, root_lever, diff, compare }` plus candidate fix metadata.
 */
export interface CandidateReviewCard {
  cause_id: string;
  cause_chain: ReviewCardCauseNode[];
  root_lever: FixLever;
  target_ref: string;
  summary: string;
  diff: string;
  candidate_fix: CandidateFix;
  compare: CompareSummary;
  branch_ref: string;
  disposition: TrialDisposition;
  disposition_reason: string;
}

// ── Execution Input / Output Types ─────────────────────────────────────────

/** Minimal Claim descriptor used during trial scoring (always non-sealed). */
export interface TrialClaimRef {
  id: string;
  text: string;
  concept?: string;
}

/** One verdict collected for a Claim (or individual check) on one sample run. */
export interface TrialVerdict {
  claimId: string;
  supports: boolean;
  mode: EvidenceMode;
  checkId?: string;
  content?: string;
}

/** Context passed to an optional custom `evaluateRun` scorer (useful for throwaway Struts & tests). */
export interface EvaluateRunContext {
  side: "baseline" | "candidate";
  testCase: TrialTestCase;
  sampleIndex: number;
  runResult: RunResult;
  claims: readonly TrialClaimRef[];
  handle: CandidateFixHandle;
}

/** A replayable `TestCase` (either a `TestCaseRow` from the graph or a `Case` with optional id). */
export type TrialTestCase = (Case & { id?: string }) | TestCaseRow;

/** Record of one executed run (baseline or candidate) in a paired sample. */
export interface CandidateTrialRunRecord {
  side: "baseline" | "candidate";
  caseId: string;
  sampleIndex: number;
  workflow: string;
  runId?: string;
  status: RunResult["status"] | "unrun" | "lost";
  costUsd: number;
  verdicts: TrialVerdict[];
  reason?: string;
}

/** Full result returned by `runCandidateTrial`. */
export interface CandidateTrialResult {
  testId: string;
  branch_id: string;
  isolation: IsolationMode;
  base_ref: string;
  candidate_ref: string;
  fix: CandidateFix;
  compare: CompareSummary;
  disposition: TrialDisposition;
  dispositionReason: string;
  /** True when the fix failed to beat baseline and was dropped from reviewer surfacing. */
  dropped: boolean;
  /**
   * Emitted `ReviewCard` payload for `cause-review`, or `null` when `dropped` is true
   * (unless `includeDroppedCard: true` is passed).
   */
  reviewCard: CandidateReviewCard | null;
  samples: CandidateTrialRunRecord[];
  plannedPairs: number;
  executedPairs: number;
  budget: TrialBudgetReport;
}

export type CandidateTrialInput =
  | {
      /** Pre-isolated handle from `isolateCandidateFix`. */
      handle: CandidateFixHandle;
      fix?: never;
    }
  | {
      /** Raw `CandidateFix` — isolated automatically via `isolateCandidateFix` and cleaned up on exit. */
      fix: CandidateFix;
      handle?: never;
      isolateOpts?: IsolateCandidateFixOptions;
    };

export interface CandidateTrialDeps {
  /** Live Strut instance used for baseline (`main`) runs and (if needed) isolating `fix`. */
  strut: Pick<Strut, "workspace" | "getRegistry" | "run" | "services"> & {
    store?: Pick<RunStore, "getRunSummary">;
  };
  /** Typed `ClaimsReader` for reading open Claims, TestCases, and collected Evidence (never sealed). */
  reader?: Pick<ClaimsReader, "getClaim" | "claimsFor" | "testCasesFor" | "evidenceFor" | "subjectsOf">;
  /** Native verifier for scoring baseline/branch runs against active Claims. */
  verifier?: {
    verifyRun(key: string, runId: string, opts?: { explicit?: boolean; root?: string; services?: unknown }): Promise<VerifyResult>;
  };
  /** Run store override for reading `totals.cost` on finished runs (defaults to `strut.store`). */
  store?: Pick<RunStore, "getRunSummary">;
  /** Optional graph backend for loading the `Cause` chain via `readCauseChain`. */
  causeBackend?: Pick<CauseBackend, "query" | "namespace" | "dialect">;
  /** Additional isolation dependencies forwarded to `isolateCandidateFix` when `input.fix` is given. */
  isolateDeps?: Omit<IsolateCandidateFixDeps, "strut">;
  /**
   * Optional custom run evaluator. When provided, used to score runs directly
   * (ideal for `throwaway` handles whose runs do not write to the live graph,
   * or deterministic unit tests).
   */
  evaluateRun?: (ctx: EvaluateRunContext) => Promise<TrialVerdict[]>;
  /**
   * Optional cost estimator/override per run (dollars), added on top of (or
   * replacing when `store` has no summary) `summary.totals.cost + verify.costUsd`.
   */
  costOfRun?: (ctx: {
    side: "baseline" | "candidate";
    workflow: string;
    runResult: RunResult;
    verifyCostUsd: number;
  }) => number | Promise<number>;
}

export interface RunCandidateTrialOptions {
  /** Strict per-trial dollar budget cap (Decision 3A). Default: `DEFAULT_CANDIDATE_TRIAL_BUDGET_USD` ($1.00). */
  budgetUsd?: number;
  /** Optional Strut job id whose runner-level budget also guards LLM/agent calls inside each run. */
  budgetJob?: string;
  /** Paired samples per TestCase (default `DEFAULT_SAMPLES_PER_CASE` = 4). */
  samplesPerCase?: number;
  /** Explicit open Claim ids to evaluate (strictly non-sealed). */
  claimIds?: readonly string[];
  /** Explicit open Claim descriptors (used when running without a live `ClaimsReader`). */
  claims?: readonly TrialClaimRef[];
  /** Subject whose open Claims and TestCases should be loaded when `claimIds` is omitted. */
  subject?: SubjectRef;
  /** Explicit `TestCase`s to replay. When omitted, loaded from `reader.testCasesFor(claimId)`. */
  testCases?: readonly TrialTestCase[];
  /** Optional Concept root passed to `RunTrial.root` and `verifier.verifyRun`. */
  conceptRoot?: string;
  /** Optional pre-loaded `Cause` chain rungs for the `ReviewCard`. */
  causeChain?: readonly ReviewCardCauseNode[];
  /** Two-sided Fisher significance threshold (default `COMPARE_ALPHA` = 0.05). */
  alpha?: number;
  /**
   * Require statistical significance (`p < alpha`) to mark a fix `promote` (default `true`).
   * When `false`, any strictly positive pass-rate improvement with zero regressions promotes.
   */
  requireSignificance?: boolean;
  /**
   * Emit `reviewCard` even when `disposition === "drop"` (default `false`, so dropped
   * fixes yield `reviewCard: null` and never reach human review).
   */
  includeDroppedCard?: boolean;
  /** Actor identity for baseline & candidate runs. */
  actor?: string;
  /** Keep the auto-isolated handle alive after the trial returns (default `false`). */
  keepHandle?: boolean;
  /** Clean up a caller-provided handle after the trial returns (default `false`). */
  cleanupHandle?: boolean;
}

// ── Formatting Helpers ─────────────────────────────────────────────────────

function roundUsd(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1e6) / 1e6;
}

/** Format any `CandidateFix`'s diff into a clean, human-readable diff string for `cause-review`. */
export function formatCandidateFixDiff(fix: CandidateFix): string {
  switch (fix.lever) {
    case "concept": {
      const d = fix.diff as ConceptFixDiff;
      const lines: string[] = [];
      if (d.edits?.length) {
        for (const e of d.edits) {
          lines.push(`@@ ${e.property ?? "docs"} @@`);
          for (const l of e.old.split("\n")) lines.push(`- ${l}`);
          for (const l of e.new.split("\n")) lines.push(`+ ${l}`);
        }
      } else if (d.docs === null) {
        lines.push(`--- concept/${fix.target_ref}`);
        lines.push("+++ /dev/null");
      } else if (d.docs !== undefined) {
        lines.push(`+++ concept/${fix.target_ref}`);
        for (const l of d.docs.split("\n")) lines.push(`+ ${l}`);
      }
      if (d.description !== undefined) {
        lines.push(`@@ description @@`);
        lines.push(`+ ${d.description}`);
      }
      return lines.join("\n") || `concept/${fix.target_ref}: (no diff)`;
    }
    case "prompt": {
      const d = fix.diff as PromptFixDiff;
      const lines = [`@@ workflow/${fix.target_ref} params @@`];
      for (const [k, v] of Object.entries(d.params)) {
        const val = typeof v === "string" ? v : JSON.stringify(v);
        lines.push(`+ ${k}: ${val}`);
      }
      return lines.join("\n");
    }
    case "model": {
      const d = fix.diff as ModelFixDiff;
      const lines = [`@@ workflow/${fix.target_ref} model params @@`];
      if (d.model !== undefined) {
        lines.push(`+ ${d.param ?? "model"}: ${d.model}`);
      }
      for (const [k, v] of Object.entries(d.params ?? {})) {
        const val = typeof v === "string" ? v : JSON.stringify(v);
        lines.push(`+ ${k}: ${val}`);
      }
      return lines.join("\n");
    }
    case "tool": {
      const d = fix.diff as ToolFixDiff;
      if (d.edits?.length) {
        const lines: string[] = [];
        for (const e of d.edits) {
          lines.push(`@@ step/${fix.target_ref} @@`);
          for (const l of e.old.split("\n")) lines.push(`- ${l}`);
          for (const l of e.new.split("\n")) lines.push(`+ ${l}`);
        }
        return lines.join("\n");
      }
      return [`+++ step/${fix.target_ref}`, ...(d.code ?? "").split("\n").map((l) => `+ ${l}`)].join("\n");
    }
    case "workflow": {
      const d = fix.diff as WorkflowFixDiff;
      if (d.kind === "app") {
        const lines = [`@@ app/${fix.target_ref} @@`];
        if (d.appDir) lines.push(`+ appDir: ${d.appDir}`);
        for (const file of Object.keys(d.files ?? {}).sort()) {
          lines.push(`+ file: ${file}`);
        }
        return lines.join("\n");
      }
      if (d.edits?.length) {
        const lines: string[] = [];
        for (const e of d.edits) {
          lines.push(`@@ workflow/${fix.target_ref} @@`);
          for (const l of e.old.split("\n")) lines.push(`- ${l}`);
          for (const l of e.new.split("\n")) lines.push(`+ ${l}`);
        }
        return lines.join("\n");
      }
      return [`+++ workflow/${fix.target_ref}`, ...(d.yaml ?? "").split("\n").map((l) => `+ ${l}`)].join("\n");
    }
  }
}

/**
 * Flatten a top-down `CauseChainTreeNode` (`readCauseChain`) into an ordered
 * `ReviewCardCauseNode[]` (Root at index 0, down to Symptom leaf).
 */
export function flattenCauseChain(tree: CauseChainTreeNode | null): ReviewCardCauseNode[] {
  if (!tree) return [];
  const linear: CauseChainTreeNode[] = [];
  const seen = new Set<string>();
  const walk = (node: CauseChainTreeNode): void => {
    if (seen.has(node.ref_id)) return;
    seen.add(node.ref_id);
    linear.push(node);
    for (const child of node.children) walk(child);
  };
  walk(tree);

  const depth = linear.length;
  return linear.map((n, idx) => {
    const whyLevel = depth - idx;
    const isRoot = idx === 0;
    const isLeaf = idx === depth - 1;
    const tierLabel = isRoot ? "Root Cause" : isLeaf ? "Symptom" : "Intermediate";
    const rootKind =
      n.root_kind === "concept" ||
      n.root_kind === "prompt" ||
      n.root_kind === "tool" ||
      n.root_kind === "workflow" ||
      n.root_kind === "model"
        ? n.root_kind
        : undefined;
    const evidence = n.caused[0];
    const source = n.sources[0];
    return {
      ref_id: n.ref_id,
      ...(n.identity_key ? { identity_key: n.identity_key } : {}),
      name: n.name,
      ...(n.description ? { description: n.description } : {}),
      ...(n.mechanism ? { mechanism: n.mechanism } : {}),
      ...(rootKind ? { root_kind: rootKind } : {}),
      ...(n.cause_type ? { cause_type: n.cause_type } : {}),
      ...(n.target_ref ? { target_ref: n.target_ref } : {}),
      why_level: whyLevel,
      tier_label: tierLabel,
      ...(evidence?.name ? { evidence_excerpt: evidence.name } : {}),
      ...(source?.ref_id ? { source_run: source.ref_id } : {}),
    };
  });
}

// ── Pure Statistical Compare & Disposition Scoring ─────────────────────────

interface SideAccumulator {
  passed: number;
  judged: number;
  costUsd: number;
  observedPassed: number;
  observedJudged: number;
  assertedPassed: number;
  assertedJudged: number;
}

function emptyAccumulator(): SideAccumulator {
  return {
    passed: 0,
    judged: 0,
    costUsd: 0,
    observedPassed: 0,
    observedJudged: 0,
    assertedPassed: 0,
    assertedJudged: 0,
  };
}

function finalizeSide(acc: SideAccumulator): CompareSide {
  return {
    passed: acc.passed,
    judged: acc.judged,
    passRate: acc.judged > 0 ? acc.passed / acc.judged : null,
    low: clopperPearsonLow(acc.passed, acc.judged),
    costUsd: roundUsd(acc.costUsd),
    observedPassed: acc.observedPassed,
    observedJudged: acc.observedJudged,
    assertedPassed: acc.assertedPassed,
    assertedJudged: acc.assertedJudged,
  };
}

function inferRowMode(before: CompareSide, after: CompareSide): "observed" | "asserted" | "mixed" {
  const obs = before.observedJudged + after.observedJudged;
  const asr = before.assertedJudged + after.assertedJudged;
  if (obs > 0 && asr === 0) return "observed";
  if (asr > 0 && obs === 0) return "asserted";
  return "mixed";
}

/**
 * Pure scorer: given paired sample records, Claim metadata, and budget state,
 * computes per-Claim and overall `CompareSummary` using `src/graph/claim-stats.ts`
 * (95% Clopper–Pearson lower bounds, two-sided Fisher exact p-values, observed
 * vs. asserted split, cost delta) and determines the gating `TrialDisposition`.
 */
export function scoreCompareReport(input: {
  testId: string;
  branch: string;
  isolation: IsolationMode;
  concept?: string;
  claims: readonly TrialClaimRef[];
  samples: readonly CandidateTrialRunRecord[];
  budget: TrialBudgetReport;
  alpha?: number;
  requireSignificance?: boolean;
}): { compare: CompareSummary; disposition: TrialDisposition; dispositionReason: string } {
  const alpha = input.alpha ?? COMPARE_ALPHA;
  const requireSignificance = input.requireSignificance ?? true;

  const claimMap = new Map<string, TrialClaimRef>();
  for (const c of input.claims) claimMap.set(c.id, c);

  const perClaimBefore = new Map<string, SideAccumulator>();
  const perClaimAfter = new Map<string, SideAccumulator>();
  const overallBefore = emptyAccumulator();
  const overallAfter = emptyAccumulator();

  for (const c of input.claims) {
    perClaimBefore.set(c.id, emptyAccumulator());
    perClaimAfter.set(c.id, emptyAccumulator());
  }

  for (const sample of input.samples) {
    const overallAcc = sample.side === "baseline" ? overallBefore : overallAfter;
    overallAcc.costUsd += sample.costUsd;

    if (sample.status === "unrun" || sample.status === "lost") continue;

    // Group verdicts on this run by claimId so multi-check claims score
    // conjunction at the sample level while preserving each check's
    // observed vs. asserted split cleanly.
    const byClaim = new Map<string, TrialVerdict[]>();
    for (const v of sample.verdicts) {
      if (!claimMap.has(v.claimId)) {
        claimMap.set(v.claimId, { id: v.claimId, text: v.claimId });
        perClaimBefore.set(v.claimId, emptyAccumulator());
        perClaimAfter.set(v.claimId, emptyAccumulator());
      }
      const list = byClaim.get(v.claimId) ?? [];
      list.push(v);
      byClaim.set(v.claimId, list);
    }

    const claimCountOnRun = byClaim.size;
    const perClaimCostShare = claimCountOnRun > 0 ? sample.costUsd / claimCountOnRun : 0;

    for (const [claimId, verdicts] of byClaim) {
      const claimAcc = (sample.side === "baseline" ? perClaimBefore : perClaimAfter).get(claimId)!;
      const allPassed = verdicts.every((v) => v.supports);

      claimAcc.judged += 1;
      if (allPassed) claimAcc.passed += 1;
      claimAcc.costUsd += perClaimCostShare;

      overallAcc.judged += 1;
      if (allPassed) overallAcc.passed += 1;

      for (const v of verdicts) {
        if (v.mode === "observed") {
          claimAcc.observedJudged += 1;
          overallAcc.observedJudged += 1;
          if (v.supports) {
            claimAcc.observedPassed += 1;
            overallAcc.observedPassed += 1;
          }
        } else {
          claimAcc.assertedJudged += 1;
          overallAcc.assertedJudged += 1;
          if (v.supports) {
            claimAcc.assertedPassed += 1;
            overallAcc.assertedPassed += 1;
          }
        }
      }
    }
  }

  const claimRows: CompareClaimRow[] = [];
  for (const [id, meta] of claimMap) {
    const before = finalizeSide(perClaimBefore.get(id) ?? emptyAccumulator());
    const after = finalizeSide(perClaimAfter.get(id) ?? emptyAccumulator());
    const stats = compareClaimStats(before, after, alpha);
    claimRows.push({
      id,
      text: meta.text,
      ...(meta.concept ? { concept: meta.concept } : {}),
      mode: inferRowMode(before, after),
      before,
      after,
      outcome: stats.outcome,
      p: stats.p,
      shareDelta: stats.shareDelta,
    });
  }

  const before = finalizeSide(overallBefore);
  const after = finalizeSide(overallAfter);
  const overall = compareClaimStats(before, after, alpha);
  const costDeltaUsd = roundUsd(after.costUsd - before.costUsd);

  const compare: CompareSummary = {
    testId: input.testId,
    ...(input.concept ? { concept: input.concept } : {}),
    branch: input.branch,
    isolation: input.isolation,
    settled: true,
    before,
    after,
    outcome: overall.outcome,
    p: overall.p,
    shareDelta: overall.shareDelta,
    costDeltaUsd,
    budget: input.budget,
    claims: claimRows,
  };

  const { disposition, reason } = determineDisposition(compare, { alpha, requireSignificance });
  return { compare, disposition, dispositionReason: reason };
}

/** Decide whether a trialed fix should be promoted to human review, flagged, or dropped. */
export function determineDisposition(
  compare: CompareSummary,
  opts: { alpha?: number; requireSignificance?: boolean } = {},
): { disposition: TrialDisposition; reason: string } {
  const alpha = opts.alpha ?? COMPARE_ALPHA;
  const requireSignificance = opts.requireSignificance ?? true;

  const regressedClaim = compare.claims.find((c) => c.outcome === "worse");
  if (regressedClaim) {
    return {
      disposition: "drop",
      reason: `Claim "${regressedClaim.text}" regressed (${regressedClaim.before.passed}/${regressedClaim.before.judged} -> ${regressedClaim.after.passed}/${regressedClaim.after.judged}, p=${regressedClaim.p?.toFixed(4) ?? "n/a"}).`,
    };
  }

  if (compare.outcome === "worse") {
    return {
      disposition: "drop",
      reason: `Candidate regressed overall (${compare.before.passed}/${compare.before.judged} -> ${compare.after.passed}/${compare.after.judged}, p=${compare.p?.toFixed(4) ?? "n/a"}).`,
    };
  }

  if (compare.outcome === "unmeasured" || compare.before.judged === 0 || compare.after.judged === 0) {
    return {
      disposition: "flag",
      reason: compare.budget.stoppedByBudget
        ? `Stopped by budget cap ($${compare.budget.capUsd.toFixed(2)}) before paired verdicts completed.`
        : "No paired verdicts were collected to compare baseline against candidate.",
    };
  }

  const beforeRate = compare.before.passRate ?? 0;
  const afterRate = compare.after.passRate ?? 0;

  if (afterRate < beforeRate) {
    return {
      disposition: "drop",
      reason: `Candidate pass rate (${(afterRate * 100).toFixed(1)}%) is lower than baseline (${(beforeRate * 100).toFixed(1)}%).`,
    };
  }

  if (compare.outcome === "better") {
    return {
      disposition: "promote",
      reason: `Candidate beat baseline (${compare.before.passed}/${compare.before.judged} -> ${compare.after.passed}/${compare.after.judged}, p=${compare.p?.toFixed(4) ?? "n/a"} < ${alpha}).`,
    };
  }

  if (afterRate > beforeRate) {
    if (!requireSignificance) {
      return {
        disposition: "promote",
        reason: `Candidate beat baseline (${compare.before.passed}/${compare.before.judged} -> ${compare.after.passed}/${compare.after.judged}).`,
      };
    }
    return {
      disposition: "flag",
      reason: compare.budget.stoppedByBudget
        ? `Candidate improved directionally (${compare.before.passed}/${compare.before.judged} -> ${compare.after.passed}/${compare.after.judged}, p=${compare.p?.toFixed(4) ?? "n/a"}), but stopped at budget cap ($${compare.budget.capUsd.toFixed(2)}) before reaching p < ${alpha}.`
        : `Candidate improved directionally (${compare.before.passed}/${compare.before.judged} -> ${compare.after.passed}/${compare.after.judged}), but p=${compare.p?.toFixed(4) ?? "n/a"} >= ${alpha}.`,
    };
  }

  // afterRate === beforeRate
  if (compare.budget.stoppedByBudget) {
    return {
      disposition: "flag",
      reason: `Tied at ${(afterRate * 100).toFixed(1)}% when trial stopped at budget cap ($${compare.budget.capUsd.toFixed(2)}).`,
    };
  }

  return {
    disposition: "drop",
    reason: `Candidate failed to beat baseline (tied at ${compare.before.passed}/${compare.before.judged} vs ${compare.after.passed}/${compare.after.judged}).`,
  };
}

// ── Sealed-Safe Claim & TestCase Resolution ────────────────────────────────

function normalizeTestCase(tc: TrialTestCase): Case & { id: string } {
  const id = "id" in tc && typeof tc.id === "string" && tc.id.length > 0 ? tc.id : canonicalCaseId(tc);
  return {
    id,
    workflow: tc.workflow,
    input: tc.input,
    ...(tc.params ? { params: tc.params } : {}),
    ...(tc.cut ? { cut: tc.cut } : {}),
    ...(tc.read ? { read: tc.read } : {}),
    ...(tc.pages ? { pages: tc.pages } : {}),
    ...(tc.start ? { start: tc.start } : {}),
    ...(tc.person ? { person: tc.person } : {}),
  };
}

async function resolveClaimsAndCases(
  fix: CandidateFix,
  deps: CandidateTrialDeps,
  opts: RunCandidateTrialOptions,
): Promise<{ claims: TrialClaimRef[]; testCases: Array<Case & { id: string }> }> {
  const claimsMap = new Map<string, TrialClaimRef>();
  const reader = deps.reader;

  // 1. Explicit claim descriptors (non-sealed).
  for (const c of opts.claims ?? []) {
    claimsMap.set(c.id, c);
  }

  // 2. Explicit claim ids resolved via ClaimsReader with includeSealed: false.
  if (opts.claimIds?.length) {
    if (!reader) {
      for (const id of opts.claimIds) {
        if (!claimsMap.has(id)) claimsMap.set(id, { id, text: id });
      }
    } else {
      for (const id of opts.claimIds) {
        const row: ClaimRow | null = await reader.getClaim(id, { includeSealed: false });
        if (!row || row.sealed === true) {
          throw new CandidateTrialError(`claim "${id}" not found or is in the sealed namespace (excluded from automated trials)`);
        }
        const subjects = await reader.subjectsOf(id, { includeSealed: false }).catch(() => []);
        const conceptSub = subjects.find((s) => s.subject.kind === "concept")?.subject;
        claimsMap.set(row.id, {
          id: row.id,
          text: row.claim_text || row.name,
          ...(conceptSub && conceptSub.kind === "concept" ? { concept: conceptSub.name } : {}),
        });
      }
    }
  }

  // 3. Subject lookup when no explicit claims were provided.
  if (claimsMap.size === 0 && reader) {
    const subject: SubjectRef | undefined =
      opts.subject ??
      (fix.lever === "concept"
        ? { kind: "concept", name: fix.target_ref }
        : fix.lever === "prompt" || fix.lever === "model" || (fix.lever === "workflow" && (fix.diff as WorkflowFixDiff).kind !== "app")
          ? { kind: "workflow", name: fix.target_ref }
          : fix.lever === "tool"
            ? { kind: "step", type: fix.target_ref }
            : undefined);

    if (subject) {
      const rows = await reader.claimsFor(subject, { includeSealed: false });
      for (const row of rows) {
        if (row.sealed === true) continue;
        claimsMap.set(row.id, {
          id: row.id,
          text: row.claim_text || row.name,
          ...(subject.kind === "concept" ? { concept: subject.name } : {}),
        });
      }
    }
  }

  // 4. Resolve TestCases: explicit list first, else load from reader.testCasesFor(claimId).
  const caseMap = new Map<string, Case & { id: string }>();
  if (opts.testCases?.length) {
    for (const tc of opts.testCases) {
      const norm = normalizeTestCase(tc);
      caseMap.set(norm.id, norm);
    }
  } else if (reader) {
    for (const claimId of claimsMap.keys()) {
      const rows = await reader.testCasesFor(claimId, { includeSealed: false });
      for (const row of rows) {
        const norm = normalizeTestCase(row);
        if (!caseMap.has(norm.id)) caseMap.set(norm.id, norm);
      }
    }
  }

  return {
    claims: [...claimsMap.values()],
    testCases: [...caseMap.values()],
  };
}

// ── Cost & Verdict Collection ──────────────────────────────────────────────

async function readRunModelCost(
  store: Pick<RunStore, "getRunSummary"> | undefined,
  workflow: string,
  runId: string,
): Promise<number> {
  if (!store) return 0;
  const summary = await store.getRunSummary(workflow, runId).catch(() => null);
  const cost = summary?.totals?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : 0;
}

async function collectEvidenceVerdicts(
  reader: NonNullable<CandidateTrialDeps["reader"]>,
  claimIds: readonly string[],
  runId: string,
): Promise<TrialVerdict[]> {
  const out: TrialVerdict[] = [];
  for (const claimId of claimIds) {
    const rows: EvidenceRow[] = await reader.evidenceFor(claimId, undefined, { includeSealed: false });
    for (const e of rows) {
      if (e.evidence_status !== "collected") continue;
      if (e.source?.run_id !== runId) continue;
      if (typeof e.strength !== "number") continue;
      out.push({
        claimId,
        supports: e.strength > 0,
        mode: e.evidence_mode === "observed" ? "observed" : "asserted",
        ...(e.check_id ? { checkId: e.check_id } : {}),
        ...(e.content ? { content: e.content } : {}),
      });
    }
  }
  return out;
}

// ── Main Orchestrator ──────────────────────────────────────────────────────

/**
 * Execute a budgeted paired baseline (`main`) vs. isolated candidate trial
 * across time-cut `TestCase`s, compute statistical `CompareSummary` scores,
 * and emit a `CandidateReviewCard` (or drop/flag fixes that fail to beat
 * baseline).
 */
export async function runCandidateTrial(
  input: CandidateTrialInput,
  deps: CandidateTrialDeps,
  opts: RunCandidateTrialOptions = {},
): Promise<CandidateTrialResult> {
  const budgetUsd = opts.budgetUsd ?? DEFAULT_CANDIDATE_TRIAL_BUDGET_USD;
  if (typeof budgetUsd !== "number" || !Number.isFinite(budgetUsd) || budgetUsd < 0) {
    throw new CandidateTrialError(`budgetUsd must be a finite number >= 0 (got ${String(budgetUsd)})`);
  }

  const maxSamples = opts.budgetJob ? BUDGETED_MAX : TRIAL_N_MAX;
  const samplesPerCase = opts.samplesPerCase ?? DEFAULT_SAMPLES_PER_CASE;
  if (!Number.isInteger(samplesPerCase) || samplesPerCase < 1 || samplesPerCase > maxSamples) {
    throw new CandidateTrialError(`samplesPerCase must be an integer between 1 and ${maxSamples} (got ${String(samplesPerCase)})`);
  }

  const testId = `ct-${randomBytes(5).toString("hex")}`;
  const actor = opts.actor ?? "candidate-trial";

  let handle: CandidateFixHandle;
  let ownsHandle = false;
  if (input.handle) {
    handle = input.handle;
  } else {
    const fix = parseCandidateFix(input.fix);
    handle = await isolateCandidateFix(
      fix,
      { strut: deps.strut, ...(deps.isolateDeps ?? {}) },
      input.isolateOpts,
    );
    ownsHandle = true;
  }

  const shouldCleanup = ownsHandle ? !opts.keepHandle : opts.cleanupHandle === true;

  try {
    const { claims, testCases } = await resolveClaimsAndCases(handle.fix, deps, opts);
    if (testCases.length === 0) {
      throw new CandidateTrialError(
        `no open TestCases found to trial candidate fix for "${handle.fix.target_ref}" (supply opts.testCases or link TestCases to open Claims)`,
      );
    }

    const openClaimIds = claims.map((c) => c.id);
    const conceptRoot =
      opts.conceptRoot ?? (handle.lever === "concept" ? handle.fix.target_ref : undefined);

    const store = deps.store ?? deps.strut.store;
    const samples: CandidateTrialRunRecord[] = [];
    const plannedPairs = testCases.length * samplesPerCase;
    let executedPairs = 0;
    let spentUsd = 0;
    let stoppedByBudget = false;
    let stopReason: string | undefined;

    const budgetExhausted = (): boolean => {
      if (spentUsd >= budgetUsd) {
        stoppedByBudget = true;
        stopReason = `trial budget cap ($${budgetUsd.toFixed(4)}) reached after spending $${spentUsd.toFixed(4)}`;
        return true;
      }
      return false;
    };

    const runOneSide = async (
      side: "baseline" | "candidate",
      tc: Case & { id: string },
      sampleIndex: number,
    ): Promise<CandidateTrialRunRecord> => {
      const cutPages = tc.cut
        ? [...new Set([...(tc.read ?? tc.pages ?? []), ...(conceptRoot ? [conceptRoot] : [])])]
        : undefined;

      const trial: RunTrial = {
        case: tc.id,
        claims: openClaimIds,
        ...(conceptRoot ? { root: conceptRoot } : {}),
        ...(tc.cut ? { cut: tc.cut, pages: cutPages ?? [] } : {}),
      };

      const runOpts: StrutRunOptions<unknown> = {
        actor,
        principal: actor,
        trial,
        ...(tc.params ? { params: tc.params } : {}),
        ...(opts.budgetJob ? { budgetJob: opts.budgetJob } : {}),
      };

      const res: RunResult =
        side === "baseline"
          ? await deps.strut.run(tc.workflow, tc.input, runOpts)
          : await handle.run(tc.workflow, tc.input, {
              actor,
              principal: actor,
              trial,
              ...(tc.params ? { params: tc.params } : {}),
              ...(opts.budgetJob ? { budgetJob: opts.budgetJob } : {}),
            });

      const lost = lostOf(res);
      let verifyCostUsd = 0;
      let verdicts: TrialVerdict[] = [];

      if (!lost) {
        if (deps.evaluateRun) {
          verdicts = await deps.evaluateRun({
            side,
            testCase: tc,
            sampleIndex,
            runResult: res,
            claims,
            handle,
          });
        } else if (deps.verifier && deps.reader) {
          const pass = await deps.verifier.verifyRun(tc.workflow, res.runId, {
            explicit: true,
            ...(conceptRoot ? { root: conceptRoot } : {}),
          });
          verifyCostUsd = typeof pass.costUsd === "number" && Number.isFinite(pass.costUsd) ? pass.costUsd : 0;
          verdicts = await collectEvidenceVerdicts(deps.reader, openClaimIds, res.runId);
        }
      }

      const activeStore =
        side === "candidate" && handle.isolation === "throwaway"
          ? handle.throwaway?.strut.store ?? store
          : store;
      const modelCostUsd = await readRunModelCost(activeStore, tc.workflow, res.runId);
      const runCostUsd = deps.costOfRun
        ? await deps.costOfRun({ side, workflow: tc.workflow, runResult: res, verifyCostUsd })
        : roundUsd(modelCostUsd + verifyCostUsd);

      spentUsd = roundUsd(spentUsd + Math.max(0, runCostUsd));

      if (res.error?.budget) {
        stoppedByBudget = true;
        stopReason = res.error.message;
      }

      if (lost) {
        return {
          side,
          caseId: tc.id,
          sampleIndex,
          workflow: tc.workflow,
          runId: res.runId,
          status: lost.state === "unrun" ? "unrun" : "lost",
          costUsd: runCostUsd,
          verdicts: [],
          reason: lost.why,
        };
      }

      return {
        side,
        caseId: tc.id,
        sampleIndex,
        workflow: tc.workflow,
        runId: res.runId,
        status: res.status,
        costUsd: runCostUsd,
        verdicts,
      };
    };

    // Execute paired baseline vs. candidate samples in round-robin order over TestCases
    // so an early budget stop still covers diverse cases rather than only the first case.
    outer: for (let sampleIndex = 0; sampleIndex < samplesPerCase; sampleIndex++) {
      for (const tc of testCases) {
        if (budgetExhausted()) break outer;

        const baseRec = await runOneSide("baseline", tc, sampleIndex);
        samples.push(baseRec);

        if (budgetExhausted()) {
          samples.push({
            side: "candidate",
            caseId: tc.id,
            sampleIndex,
            workflow: tc.workflow,
            status: "unrun",
            costUsd: 0,
            verdicts: [],
            reason: stopReason,
          });
          break outer;
        }

        const candRec = await runOneSide("candidate", tc, sampleIndex);
        samples.push(candRec);
        executedPairs += 1;

        if (stoppedByBudget) break outer;
      }
    }

    const budget: TrialBudgetReport = {
      capUsd: roundUsd(budgetUsd),
      spentUsd: roundUsd(spentUsd),
      remainingUsd: roundUsd(Math.max(0, budgetUsd - spentUsd)),
      stoppedByBudget,
      ...(stopReason ? { reason: stopReason } : {}),
    };

    const { compare, disposition, dispositionReason } = scoreCompareReport({
      testId,
      branch: handle.branch_id,
      isolation: handle.isolation,
      ...(conceptRoot ? { concept: conceptRoot } : {}),
      claims,
      samples,
      budget,
      alpha: opts.alpha,
      requireSignificance: opts.requireSignificance,
    });

    // Load Cause chain for the ReviewCard (if provided or readable via causeBackend).
    let causeChain: ReviewCardCauseNode[] = opts.causeChain ? [...opts.causeChain] : [];
    if (causeChain.length === 0 && deps.causeBackend) {
      const tree = await readCauseChain(deps.causeBackend, handle.fix.cause_id).catch(() => null);
      causeChain = flattenCauseChain(tree);
    }

    const dropped = disposition === "drop";
    const reviewCard: CandidateReviewCard | null =
      !dropped || opts.includeDroppedCard
        ? {
            cause_id: handle.fix.cause_id,
            cause_chain: causeChain,
            root_lever: handle.lever,
            target_ref: handle.fix.target_ref,
            summary: handle.fix.summary,
            diff: formatCandidateFixDiff(handle.fix),
            candidate_fix: handle.fix,
            compare,
            branch_ref: handle.candidate_ref,
            disposition,
            disposition_reason: dispositionReason,
          }
        : null;

    return {
      testId,
      branch_id: handle.branch_id,
      isolation: handle.isolation,
      base_ref: handle.base_ref,
      candidate_ref: handle.candidate_ref,
      fix: handle.fix,
      compare,
      disposition,
      dispositionReason,
      dropped,
      reviewCard,
      samples,
      plannedPairs,
      executedPairs,
      budget,
    };
  } finally {
    if (shouldCleanup) {
      await handle.cleanup().catch(() => undefined);
    }
  }
}
