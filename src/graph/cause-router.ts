/**
 * Epistemic Graph Wave 3 — Route diagnosed Root Causes across the five
 * controllable fix levers (`concept`, `prompt`, `tool`, `workflow`, `model`).
 *
 * Pipeline:
 *   1. Read deduplicated Root Causes via `readRootCauseForRouting` /
 *      `listDeduplicatedRootCauses` (`src/graph/cause-dedup.ts`), strictly
 *      targeting Root Causes only (never leaf symptoms) and unconditionally
 *      excluding `namespace = "sealed"`.
 *   2. Resolve each Root Cause's controllable lever (`root_kind`) and
 *      `-[:ABOUT]->` target artifact (`Concept`, `StrutWorkflow`, `StrutStep`,
 *      `StrutApp`), detecting git-backed Concepts (`conceptSources`) to respect
 *      "Edit Repo-Backed Concepts in Git", as well as multi-lever and
 *      no-op / human-only cases.
 *   3. Draft and validate `CandidateFix` payloads (`src/candidate-fix.ts`),
 *      run isolated budgeted before/after trials (`runCandidateTrial` in
 *      `src/candidate-trial.ts`), and hand passing fixes to `proposeCauseFix`
 *      (`src/cause-apply.ts`) so human approval in `cause-review` gates every
 *      live apply.
 *
 * Existing Claim/Evidence automated fixes (`dream`, `knowledge/edit-page`,
 * live Claim checks) are completely untouched.
 *
 * Type-only engine imports: never loads neo4j-driver by itself.
 */
import {
  parseCandidateFix,
  type CandidateFix,
  type FixLever,
  type IsolateCandidateFixOptions,
} from "../candidate-fix.js";
import {
  DEFAULT_CANDIDATE_TRIAL_BUDGET_USD,
  flattenCauseChain,
  formatCandidateFixDiff,
  runCandidateTrial,
  type CandidateTrialDeps,
  type CandidateTrialResult,
  type ReviewCardCauseNode,
  type RunCandidateTrialOptions,
  type TrialDisposition,
} from "../candidate-trial.js";
import {
  proposeCauseFix,
  type GitArtifactTarget,
  type ProposeCauseFixOptions,
  type ProposeCauseFixResult,
} from "../cause-apply.js";
import type { ConceptSources, PageSource } from "../concept-sources.js";
import type { ProposalsCapability } from "../proposals.js";
import {
  CauseError,
  ROOT_KINDS,
  isRootKind,
  listDeduplicatedRootCauses,
  readRootCauseForRouting,
  type CauseBackend,
  type CauseChainTreeNode,
  type CauseLinkTarget,
  type ListDeduplicatedRootCausesOptions,
  type RootCauseFrequencySummary,
  type RootKind,
} from "./cause-dedup.js";
import {
  SEALED_CLAIMS_NAMESPACE,
  isSealedNamespace,
  type ClaimTemplateRow,
  type ClaimsReader,
} from "./claims.js";

// ── Types ───────────────────────────────────────────────────────────────────

export type TargetArtifactKind = "concept" | "workflow" | "step" | "app" | "job" | "node" | "unknown";

/** High-level routing classification for a single Root Cause. */
export type CauseRoutingAction =
  | "routed"
  | "multi_lever"
  | "noop"
  | "human_only"
  | "rejected_non_root";

/** Resolved controllable target artifact for a Root Cause. */
export interface ResolvedRouteTarget {
  lever: FixLever;
  target_ref: string;
  target_kind: TargetArtifactKind;
  target_node_ref_id?: string;
  about: CauseLinkTarget[];
  multi_artifact: boolean;
  suggested_levers: FixLever[];
  git_backed: boolean;
  git_source?: PageSource;
  git_target?: GitArtifactTarget;
  /** Governing active `ClaimTemplate` when resolved for this Root Cause's workflow or claim. */
  template?: ClaimTemplateRow;
  /** Non-empty when automatic single-lever routing cannot proceed safely. */
  blocked_reason?: string;
}

/** Context handed to a pluggable `CauseFixDrafter`. */
export interface RouteCauseContext {
  summary: RootCauseFrequencySummary;
  tree: CauseChainTreeNode;
  cause_chain: ReviewCardCauseNode[];
  lever: FixLever;
  target_ref: string;
  target_kind: TargetArtifactKind;
  target_node_ref_id?: string;
  about: CauseLinkTarget[];
  multi_artifact: boolean;
  suggested_levers: FixLever[];
  git_backed: boolean;
  git_source?: PageSource;
  git_target?: GitArtifactTarget;
  /** Governing active `ClaimTemplate` standardizing checks, impact gating, and narrow Tinker routing. */
  template?: ClaimTemplateRow;
}

/** One drafted fix ready for isolated trial and approval-gated proposal. */
export interface DraftedCandidateFix {
  fix: CandidateFix;
  git_target?: GitArtifactTarget;
  isolateOpts?: IsolateCandidateFixOptions;
  trialOpts?: Partial<RunCandidateTrialOptions>;
  proposalOpts?: ProposeCauseFixOptions;
}

/** Outcome returned by a `CauseFixDrafter` for one Root Cause. */
export type DraftFixOutcome =
  | { action: "fix"; fix: CandidateFix; git_target?: GitArtifactTarget; isolateOpts?: IsolateCandidateFixOptions; trialOpts?: Partial<RunCandidateTrialOptions>; proposalOpts?: ProposeCauseFixOptions }
  | { action: "multi_lever"; fixes: DraftedCandidateFix[]; reason?: string }
  | { action: "noop"; reason: string }
  | { action: "human_only"; reason: string; suggested_levers?: FixLever[] };

/** Pluggable drafter that turns a resolved Root Cause context into one or more `CandidateFix` payloads. */
export type CauseFixDrafter = (ctx: RouteCauseContext) => DraftFixOutcome | Promise<DraftFixOutcome>;

/** Outcome for a single drafted `CandidateFix` after optional trial and proposal handoff. */
export interface RoutedFixOutcome {
  fix: CandidateFix;
  lever: FixLever;
  target_ref: string;
  git_backed: boolean;
  git_target?: GitArtifactTarget;
  trial?: CandidateTrialResult;
  disposition?: TrialDisposition;
  proposal?: ProposeCauseFixResult;
  status: "planned" | "proposed" | "dropped" | "flagged_not_proposed" | "trial_skipped";
  reason?: string;
}

/** Result of routing a single Root Cause. */
export interface RouteRootCauseResult {
  cause_id: string;
  identity_key: string;
  name: string;
  action: CauseRoutingAction;
  lever?: FixLever;
  target_ref?: string;
  target_kind?: TargetArtifactKind;
  git_backed: boolean;
  git_target?: GitArtifactTarget;
  multi_artifact: boolean;
  suggested_levers: FixLever[];
  /** Governing active `ClaimTemplate` when resolved for this Root Cause. */
  template?: ClaimTemplateRow;
  cause_chain: ReviewCardCauseNode[];
  fixes: RoutedFixOutcome[];
  reason?: string;
}

/** Result of routing a batch of deduplicated Root Causes. */
export interface RouteCausesBatchResult {
  total_examined: number;
  routed: RouteRootCauseResult[];
  proposed_count: number;
  dropped_count: number;
  human_only_count: number;
  noop_count: number;
  rejected_non_root_count: number;
  total_trial_cost_usd: number;
  stopped_by_total_budget: boolean;
}

export interface RouteCauseDeps {
  /** Graph backend used to read deduplicated Root Causes (must be non-sealed). */
  causeBackend: Pick<CauseBackend, "query" | "namespace" | "dialect">;
  /** Optional Concept source registry for enforcing "Edit Repo-Backed Concepts in Git". */
  conceptSources?: Pick<ConceptSources, "fromGit" | "fromGitByRef">;
  /** Optional ClaimsReader for resolving the governing `ClaimTemplate` (checks, impact gating, narrow Tinker routing). */
  claimsReader?: Pick<ClaimsReader, "templateForWorkflow" | "getTemplate">;
  /** Pluggable drafter that generates `CandidateFix` payloads for a resolved Root Cause. */
  drafter?: CauseFixDrafter;
  /** Optional trial runner dependencies (when omitted, trials are skipped unless `runTrial` override is given). */
  trialDeps?: CandidateTrialDeps;
  /** Optional custom trial runner override (defaults to `runCandidateTrial`). */
  runTrial?: typeof runCandidateTrial;
  /** Proposals capability for handing passing fixes to `proposeCauseFix` (human approval gate). */
  proposals?: ProposalsCapability;
}

export interface RouteCauseOptions {
  /** Per-trial dollar budget cap (default: `DEFAULT_CANDIDATE_TRIAL_BUDGET_USD`). */
  budgetUsd?: number;
  /** Optional aggregate dollar budget cap across a batch of Root Causes. */
  totalBudgetUsd?: number;
  /** Default trial options forwarded to `runCandidateTrial`. */
  trialOpts?: Omit<RunCandidateTrialOptions, "budgetUsd" | "causeChain">;
  /** Whether to run isolated trials when `trialDeps` or `runTrial` is provided (default: `true`). */
  executeTrials?: boolean;
  /** Whether to hand passing fixes to `proposeCauseFix` when `proposals` is provided (default: `true`). */
  propose?: boolean;
  /** Also propose `"flag"` (inconclusive, non-regressing) trial outcomes (default: `false`; only `"promote"` is proposed). */
  proposeFlagged?: boolean;
  /** Default proposal metadata forwarded to `proposeCauseFix`. */
  proposalOpts?: ProposeCauseFixOptions;
}

export interface RouteCausesBatchOptions extends RouteCauseOptions {
  /** Filter options forwarded to `listDeduplicatedRootCauses`. */
  filter?: ListDeduplicatedRootCausesOptions;
}

// ── Target & Lever Resolution Helpers ───────────────────────────────────────

const TARGET_PREFIX_RE = /^(concept|workflow|step|tool|app|prompt|model|job|node)\s*:\s*/i;

/** Strip a leading artifact type prefix (`Concept:Foo` -> `Foo`) and trim. */
export function stripTargetPrefix(raw: string): { prefix?: string; name: string } {
  const trimmed = raw.trim();
  const m = TARGET_PREFIX_RE.exec(trimmed);
  if (!m) return { name: trimmed };
  return { prefix: m[1]!.toLowerCase(), name: trimmed.slice(m[0].length).trim() };
}

/** Infer `TargetArtifactKind` from a graph node `type` label. */
export function artifactKindFromNodeType(nodeType?: string): TargetArtifactKind {
  switch (nodeType) {
    case "Concept":
      return "concept";
    case "StrutWorkflow":
      return "workflow";
    case "StrutStep":
      return "step";
    case "StrutApp":
      return "app";
    case "StrutJob":
      return "job";
    default:
      return "unknown";
  }
}

/** Infer default controllable `FixLever` from a `TargetArtifactKind`. */
export function defaultLeverForArtifactKind(kind: TargetArtifactKind): FixLever | undefined {
  switch (kind) {
    case "concept":
      return "concept";
    case "step":
      return "tool";
    case "workflow":
    case "app":
    case "job":
      return "workflow";
    default:
      return undefined;
  }
}

/** Check whether a `TargetArtifactKind` is compatible with a given `FixLever`. */
export function isTargetKindCompatibleWithLever(kind: TargetArtifactKind, lever: FixLever): boolean {
  if (kind === "unknown" || kind === "job" || kind === "node") return true;
  switch (lever) {
    case "concept":
      return kind === "concept";
    case "prompt":
    case "model":
      return kind === "workflow";
    case "tool":
      return kind === "step";
    case "workflow":
      return kind === "workflow" || kind === "app";
  }
}

/** Build a `GitArtifactTarget` for a git-backed Concept `PageSource`. */
export function buildConceptGitTarget(source: PageSource, summary?: string): GitArtifactTarget {
  const isOpenedPackageRepo = source.set.startsWith("pkg/") && !!source.checkout;
  if (isOpenedPackageRepo) {
    return {
      kind: "package_commit",
      package: source.checkout!,
      ...(source.repository ? { repo: source.repository } : {}),
      file: source.file,
      ...(summary ? { message: summary } : {}),
    };
  }
  return {
    kind: "pr",
    repo: source.repository ?? source.set,
    file: source.file,
    ...(summary ? { message: summary } : {}),
  };
}

/** Check whether a Concept is seeded from git via `conceptSources`. */
async function resolveConceptGitSource(
  targetRef: string,
  targetNodeRefId: string | undefined,
  conceptSources: RouteCauseDeps["conceptSources"],
): Promise<PageSource | undefined> {
  if (!conceptSources) return undefined;
  if (targetNodeRefId) {
    const byRef = await conceptSources.fromGitByRef(targetNodeRefId).catch(() => null);
    if (byRef) return byRef;
  }
  const byName = await conceptSources.fromGit([targetRef]).catch(() => new Map<string, PageSource>());
  return byName.get(targetRef);
}

/**
 * Resolve a Root Cause's controllable lever, canonical target artifact,
 * multi-artifact span, and git-backed Concept metadata.
 */
export async function resolveRootCauseTarget(
  summary: RootCauseFrequencySummary,
  conceptSources?: RouteCauseDeps["conceptSources"],
  claimsReader?: RouteCauseDeps["claimsReader"],
): Promise<ResolvedRouteTarget | { rejected_non_root: true; reason: string }> {
  // Strictly enforce Root Cause targeting: intermediate & symptom Causes never carry root_kind.
  if (!isRootKind(summary.root_kind)) {
    return {
      rejected_non_root: true,
      reason: `Cause "${summary.name}" (${summary.ref_id}) has no valid root_kind (${ROOT_KINDS.join(" | ")}); routing targets Root Causes only, never leaf symptoms or intermediate causes.`,
    };
  }

  const lever: RootKind = summary.root_kind;
  const about = summary.about ?? [];

  // Deduplicate distinct ABOUT targets by ref_id.
  const distinctAboutMap = new Map<string, CauseLinkTarget>();
  for (const link of about) {
    if (!distinctAboutMap.has(link.ref_id)) distinctAboutMap.set(link.ref_id, link);
  }
  const distinctAbout = [...distinctAboutMap.values()];
  const multiArtifact = distinctAbout.length > 1;

  // Collect suggested levers from all linked ABOUT targets + the root's own lever.
  const leverSet = new Set<FixLever>([lever]);
  for (const link of distinctAbout) {
    const inferred = defaultLeverForArtifactKind(artifactKindFromNodeType(link.type));
    if (inferred) leverSet.add(inferred);
  }
  const suggestedLevers = [...leverSet];

  // Choose primary ABOUT target matching the root lever, falling back to first ABOUT target.
  const compatibleAbout = distinctAbout.find((a) =>
    isTargetKindCompatibleWithLever(artifactKindFromNodeType(a.type), lever),
  );
  const primaryAbout = compatibleAbout ?? distinctAbout[0];

  // Resolve target_ref & target_kind from ABOUT target or summary.target_ref.
  const parsedRaw = summary.target_ref ? stripTargetPrefix(summary.target_ref) : { name: "" };
  const targetRef = primaryAbout?.name?.trim() || parsedRaw.name;

  let targetKind: TargetArtifactKind = primaryAbout
    ? artifactKindFromNodeType(primaryAbout.type)
    : "unknown";
  if (targetKind === "unknown") {
    if (parsedRaw.prefix === "app") targetKind = "app";
    else if (parsedRaw.prefix === "concept") targetKind = "concept";
    else if (parsedRaw.prefix === "step" || parsedRaw.prefix === "tool") targetKind = "step";
    else if (parsedRaw.prefix === "workflow" || parsedRaw.prefix === "prompt" || parsedRaw.prefix === "model") {
      targetKind = "workflow";
    } else if (lever === "concept") targetKind = "concept";
    else if (lever === "tool") targetKind = "step";
    else if (lever === "prompt" || lever === "model" || lever === "workflow") targetKind = "workflow";
  }

  let blockedReason: string | undefined;
  if (!targetRef) {
    blockedReason = `Root Cause "${summary.name}" (${summary.ref_id}) has neither an ABOUT target artifact nor a target_ref.`;
  } else if (distinctAbout.length > 0 && !compatibleAbout) {
    const foundTypes = distinctAbout.map((a) => a.type ?? "unknown").join(", ");
    blockedReason = `Root Cause lever "${lever}" does not match its ABOUT target artifact type(s): ${foundTypes}.`;
  }

  // Respect "Edit Repo-Backed Concepts in Git": detect git-seeded Concepts.
  let gitSource: PageSource | undefined;
  let gitTarget: GitArtifactTarget | undefined;
  if (lever === "concept" && targetRef) {
    gitSource = await resolveConceptGitSource(targetRef, primaryAbout?.ref_id, conceptSources);
    if (gitSource) {
      gitTarget = buildConceptGitTarget(gitSource, summary.name);
    }
  }

  // Resolve governing ClaimTemplate when a ClaimsReader is provided and the
  // Root Cause targets a workflow (or links directly to a ClaimTemplate).
  let template: ClaimTemplateRow | undefined;
  if (claimsReader && targetRef) {
    const templateAbout = distinctAbout.find((a) => a.type === "ClaimTemplate");
    if (templateAbout?.name) {
      template = (await claimsReader.getTemplate(templateAbout.name).catch(() => null)) ?? undefined;
    }
    if (!template && targetKind === "workflow") {
      template = (await claimsReader.templateForWorkflow(targetRef).catch(() => null)) ?? undefined;
    }
  }

  return {
    lever,
    target_ref: targetRef,
    target_kind: targetKind,
    ...(primaryAbout?.ref_id ? { target_node_ref_id: primaryAbout.ref_id } : {}),
    about: distinctAbout,
    multi_artifact: multiArtifact,
    suggested_levers: suggestedLevers,
    git_backed: !!gitSource,
    ...(gitSource ? { git_source: gitSource } : {}),
    ...(gitTarget ? { git_target: gitTarget } : {}),
    ...(template ? { template } : {}),
    ...(blockedReason ? { blocked_reason: blockedReason } : {}),
  };
}

// ── Trial & Proposal Handoff Helper ─────────────────────────────────────────

function roundUsd(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1e6) / 1e6;
}

async function processDraftedFix(
  drafted: DraftedCandidateFix,
  summary: RootCauseFrequencySummary,
  causeChain: ReviewCardCauseNode[],
  deps: RouteCauseDeps,
  opts: RouteCauseOptions,
  remainingTotalBudget?: number,
): Promise<{ outcome: RoutedFixOutcome; costUsd: number }> {
  // Validate the CandidateFix contract strictly.
  const fix = parseCandidateFix(drafted.fix);
  if (fix.cause_id !== summary.ref_id && fix.cause_id !== summary.identity_key) {
    throw new CauseError(
      "INVALID",
      `CandidateFix cause_id "${fix.cause_id}" does not match Root Cause "${summary.ref_id}" (identity_key: "${summary.identity_key}")`,
    );
  }

  // Resolve git-backed Concept target (even for secondary levers in a multi-lever fix).
  let gitTarget = drafted.git_target;
  let gitBacked = !!gitTarget;
  if (fix.lever === "concept" && !gitTarget && deps.conceptSources) {
    const gitSource = await resolveConceptGitSource(fix.target_ref, undefined, deps.conceptSources);
    if (gitSource) {
      gitBacked = true;
      gitTarget = buildConceptGitTarget(gitSource, fix.summary);
    }
  }

  const executeTrials = opts.executeTrials !== false && (!!deps.trialDeps || !!deps.runTrial);
  const shouldPropose = opts.propose !== false && !!deps.proposals;

  let trial: CandidateTrialResult | undefined;
  let costUsd = 0;

  if (executeTrials) {
    const perTrialCap = opts.budgetUsd ?? DEFAULT_CANDIDATE_TRIAL_BUDGET_USD;
    const effectiveCap =
      remainingTotalBudget !== undefined ? Math.max(0, Math.min(perTrialCap, remainingTotalBudget)) : perTrialCap;

    const trialRunner = deps.runTrial ?? runCandidateTrial;
    trial = await trialRunner(
      { fix, ...(drafted.isolateOpts ? { isolateOpts: drafted.isolateOpts } : {}) },
      deps.trialDeps!,
      {
        ...(opts.trialOpts ?? {}),
        ...(drafted.trialOpts ?? {}),
        budgetUsd: effectiveCap,
        causeChain,
      },
    );
    costUsd = roundUsd(trial.budget.spentUsd);

    if (trial.disposition === "drop") {
      return {
        costUsd,
        outcome: {
          fix,
          lever: fix.lever,
          target_ref: fix.target_ref,
          git_backed: gitBacked,
          ...(gitTarget ? { git_target: gitTarget } : {}),
          trial,
          disposition: "drop",
          status: "dropped",
          reason: trial.dispositionReason,
        },
      };
    }

    if (trial.disposition === "flag" && !opts.proposeFlagged) {
      return {
        costUsd,
        outcome: {
          fix,
          lever: fix.lever,
          target_ref: fix.target_ref,
          git_backed: gitBacked,
          ...(gitTarget ? { git_target: gitTarget } : {}),
          trial,
          disposition: "flag",
          status: "flagged_not_proposed",
          reason: trial.dispositionReason,
        },
      };
    }
  }

  if (shouldPropose) {
    const proposalInput = {
      cause_id: fix.cause_id,
      candidate_fix: fix,
      cause_chain: causeChain,
      ...(trial ? { compare: trial.compare as unknown as Record<string, unknown>, branch: trial.branch_id } : {}),
      diff: trial?.reviewCard?.diff ?? formatCandidateFixDiff(fix),
      ...(gitTarget ? { git_target: gitTarget } : {}),
    };

    const proposal = await proposeCauseFix(
      proposalInput,
      { proposals: deps.proposals! },
      {
        ...(opts.proposalOpts ?? {}),
        ...(drafted.proposalOpts ?? {}),
        rationale: drafted.proposalOpts?.rationale ?? opts.proposalOpts?.rationale ?? fix.summary,
      },
    );

    return {
      costUsd,
      outcome: {
        fix,
        lever: fix.lever,
        target_ref: fix.target_ref,
        git_backed: gitBacked,
        ...(gitTarget ? { git_target: gitTarget } : {}),
        ...(trial ? { trial, disposition: trial.disposition } : {}),
        proposal,
        status: "proposed",
        ...(trial ? { reason: trial.dispositionReason } : {}),
      },
    };
  }

  return {
    costUsd,
    outcome: {
      fix,
      lever: fix.lever,
      target_ref: fix.target_ref,
      git_backed: gitBacked,
      ...(gitTarget ? { git_target: gitTarget } : {}),
      ...(trial ? { trial, disposition: trial.disposition } : {}),
      status: executeTrials ? "planned" : "trial_skipped",
      ...(trial ? { reason: trial.dispositionReason } : {}),
    },
  };
}

// ── Single Root Cause Router ────────────────────────────────────────────────

/**
 * Route a single diagnosed Root Cause (by UUIDv4 `ref_id` or `identity_key`)
 * across the five controllable fix levers:
 *   - Strictly rejects `namespace = "sealed"` and non-Root Causes (leaf symptoms / intermediates).
 *   - Resolves `root_kind`, `ABOUT` target artifact, multi-artifact span, and git-backed Concepts.
 *   - Drafts `CandidateFix`(es) via `deps.drafter` (or returns a routing plan when omitted).
 *   - Runs isolated budgeted before/after trials (`runCandidateTrial`) and hands passing fixes
 *     to `proposeCauseFix` for human approval in `cause-review`.
 */
export async function routeRootCause(
  refIdOrIdentityKey: string,
  deps: RouteCauseDeps,
  opts: RouteCauseOptions = {},
): Promise<RouteRootCauseResult | null> {
  if (isSealedNamespace(deps.causeBackend.namespace)) {
    throw new CauseError(
      "SEALED_BOUNDARY",
      `Cause routing is refused in the "${SEALED_CLAIMS_NAMESPACE}" namespace`,
    );
  }

  const loaded = await readRootCauseForRouting(deps.causeBackend, refIdOrIdentityKey);
  if (!loaded) return null;

  return routeLoadedRootCause(loaded.summary, loaded.tree, deps, opts).then((r) => r.result);
}

async function routeLoadedRootCause(
  summary: RootCauseFrequencySummary,
  tree: CauseChainTreeNode,
  deps: RouteCauseDeps,
  opts: RouteCauseOptions,
  remainingTotalBudget?: number,
): Promise<{ result: RouteRootCauseResult; costUsd: number }> {
  const causeChain = flattenCauseChain(tree);
  const resolved = await resolveRootCauseTarget(summary, deps.conceptSources, deps.claimsReader);

  if ("rejected_non_root" in resolved) {
    return {
      costUsd: 0,
      result: {
        cause_id: summary.ref_id,
        identity_key: summary.identity_key,
        name: summary.name,
        action: "rejected_non_root",
        git_backed: false,
        multi_artifact: false,
        suggested_levers: [],
        cause_chain: causeChain,
        fixes: [],
        reason: resolved.reason,
      },
    };
  }

  if (resolved.blocked_reason) {
    return {
      costUsd: 0,
      result: {
        cause_id: summary.ref_id,
        identity_key: summary.identity_key,
        name: summary.name,
        action: "human_only",
        lever: resolved.lever,
        ...(resolved.target_ref ? { target_ref: resolved.target_ref } : {}),
        target_kind: resolved.target_kind,
        git_backed: resolved.git_backed,
        ...(resolved.git_target ? { git_target: resolved.git_target } : {}),
        multi_artifact: resolved.multi_artifact,
        suggested_levers: resolved.suggested_levers,
        cause_chain: causeChain,
        fixes: [],
        reason: resolved.blocked_reason,
      },
    };
  }

  // Plan-only mode when no drafter is provided.
  if (!deps.drafter) {
    return {
      costUsd: 0,
      result: {
        cause_id: summary.ref_id,
        identity_key: summary.identity_key,
        name: summary.name,
        action: resolved.multi_artifact ? "multi_lever" : "routed",
        lever: resolved.lever,
        target_ref: resolved.target_ref,
        target_kind: resolved.target_kind,
        git_backed: resolved.git_backed,
        ...(resolved.git_target ? { git_target: resolved.git_target } : {}),
        multi_artifact: resolved.multi_artifact,
        suggested_levers: resolved.suggested_levers,
        ...(resolved.template ? { template: resolved.template } : {}),
        cause_chain: causeChain,
        fixes: [],
        ...(resolved.multi_artifact
          ? {
              reason: `Root Cause spans ${resolved.about.length} ABOUT artifacts (${resolved.about.map((a) => a.name ?? a.ref_id).join(", ")}); supply a multi-lever drafter or review manually.`,
            }
          : {}),
      },
    };
  }

  const ctx: RouteCauseContext = {
    summary,
    tree,
    cause_chain: causeChain,
    lever: resolved.lever,
    target_ref: resolved.target_ref,
    target_kind: resolved.target_kind,
    ...(resolved.target_node_ref_id ? { target_node_ref_id: resolved.target_node_ref_id } : {}),
    about: resolved.about,
    multi_artifact: resolved.multi_artifact,
    suggested_levers: resolved.suggested_levers,
    git_backed: resolved.git_backed,
    ...(resolved.git_source ? { git_source: resolved.git_source } : {}),
    ...(resolved.git_target ? { git_target: resolved.git_target } : {}),
    ...(resolved.template ? { template: resolved.template } : {}),
  };

  const draftedOutcome = await deps.drafter(ctx);

  if (draftedOutcome.action === "noop") {
    return {
      costUsd: 0,
      result: {
        cause_id: summary.ref_id,
        identity_key: summary.identity_key,
        name: summary.name,
        action: "noop",
        lever: resolved.lever,
        target_ref: resolved.target_ref,
        target_kind: resolved.target_kind,
        git_backed: resolved.git_backed,
        ...(resolved.git_target ? { git_target: resolved.git_target } : {}),
        multi_artifact: resolved.multi_artifact,
        suggested_levers: resolved.suggested_levers,
        cause_chain: causeChain,
        fixes: [],
        reason: draftedOutcome.reason,
      },
    };
  }

  if (draftedOutcome.action === "human_only") {
    return {
      costUsd: 0,
      result: {
        cause_id: summary.ref_id,
        identity_key: summary.identity_key,
        name: summary.name,
        action: "human_only",
        lever: resolved.lever,
        target_ref: resolved.target_ref,
        target_kind: resolved.target_kind,
        git_backed: resolved.git_backed,
        ...(resolved.git_target ? { git_target: resolved.git_target } : {}),
        multi_artifact: resolved.multi_artifact,
        suggested_levers: draftedOutcome.suggested_levers ?? resolved.suggested_levers,
        cause_chain: causeChain,
        fixes: [],
        reason: draftedOutcome.reason,
      },
    };
  }

  const draftedList: DraftedCandidateFix[] =
    draftedOutcome.action === "multi_lever"
      ? draftedOutcome.fixes
      : [
          {
            fix: draftedOutcome.fix,
            git_target: draftedOutcome.git_target ?? resolved.git_target,
            ...(draftedOutcome.isolateOpts ? { isolateOpts: draftedOutcome.isolateOpts } : {}),
            ...(draftedOutcome.trialOpts ? { trialOpts: draftedOutcome.trialOpts } : {}),
            ...(draftedOutcome.proposalOpts ? { proposalOpts: draftedOutcome.proposalOpts } : {}),
          },
        ];

  if (draftedList.length === 0) {
    return {
      costUsd: 0,
      result: {
        cause_id: summary.ref_id,
        identity_key: summary.identity_key,
        name: summary.name,
        action: "human_only",
        lever: resolved.lever,
        target_ref: resolved.target_ref,
        target_kind: resolved.target_kind,
        git_backed: resolved.git_backed,
        ...(resolved.git_target ? { git_target: resolved.git_target } : {}),
        multi_artifact: resolved.multi_artifact,
        suggested_levers: resolved.suggested_levers,
        cause_chain: causeChain,
        fixes: [],
        reason: "Drafter returned an empty multi_lever fix list; human review required.",
      },
    };
  }

  const outcomes: RoutedFixOutcome[] = [];
  let totalCostUsd = 0;
  let budgetLeft = remainingTotalBudget;

  for (const item of draftedList) {
    const withGit: DraftedCandidateFix =
      item.fix.lever === "concept" && !item.git_target && resolved.git_target && item.fix.target_ref === resolved.target_ref
        ? { ...item, git_target: resolved.git_target }
        : item;
    const { outcome, costUsd } = await processDraftedFix(
      withGit,
      summary,
      causeChain,
      deps,
      opts,
      budgetLeft,
    );
    outcomes.push(outcome);
    totalCostUsd = roundUsd(totalCostUsd + costUsd);
    if (budgetLeft !== undefined) {
      budgetLeft = roundUsd(Math.max(0, budgetLeft - costUsd));
    }
  }

  const action: CauseRoutingAction =
    draftedOutcome.action === "multi_lever" || outcomes.length > 1 ? "multi_lever" : "routed";

  return {
    costUsd: totalCostUsd,
    result: {
      cause_id: summary.ref_id,
      identity_key: summary.identity_key,
      name: summary.name,
      action,
      lever: resolved.lever,
      target_ref: resolved.target_ref,
      target_kind: resolved.target_kind,
      git_backed: resolved.git_backed || outcomes.some((o) => o.git_backed),
      ...(resolved.git_target ? { git_target: resolved.git_target } : {}),
      multi_artifact: resolved.multi_artifact,
      suggested_levers: resolved.suggested_levers,
      ...(resolved.template ? { template: resolved.template } : {}),
      cause_chain: causeChain,
      fixes: outcomes,
      ...(draftedOutcome.action === "multi_lever" && draftedOutcome.reason ? { reason: draftedOutcome.reason } : {}),
    },
  };
}

// ── Batch Root Cause Router ─────────────────────────────────────────────────

/**
 * List deduplicated non-sealed Root Causes (sorted by dynamic `CAUSED`
 * frequency descending via `listDeduplicatedRootCauses`) and route each one
 * across the five controllable fix levers, respecting an optional aggregate
 * dollar budget cap (`totalBudgetUsd`).
 */
export async function routeRootCauses(
  deps: RouteCauseDeps,
  opts: RouteCausesBatchOptions = {},
): Promise<RouteCausesBatchResult> {
  if (isSealedNamespace(deps.causeBackend.namespace)) {
    throw new CauseError(
      "SEALED_BOUNDARY",
      `Cause routing is refused in the "${SEALED_CLAIMS_NAMESPACE}" namespace`,
    );
  }

  const roots = await listDeduplicatedRootCauses(deps.causeBackend, opts.filter ?? {});
  const routed: RouteRootCauseResult[] = [];

  let proposedCount = 0;
  let droppedCount = 0;
  let humanOnlyCount = 0;
  let noopCount = 0;
  let rejectedNonRootCount = 0;
  let totalTrialCostUsd = 0;
  let stoppedByTotalBudget = false;

  for (const summary of roots) {
    if (opts.totalBudgetUsd !== undefined && totalTrialCostUsd >= opts.totalBudgetUsd) {
      stoppedByTotalBudget = true;
      break;
    }

    const loaded = await readRootCauseForRouting(deps.causeBackend, summary.ref_id);
    if (!loaded) continue;

    const remaining =
      opts.totalBudgetUsd !== undefined ? roundUsd(Math.max(0, opts.totalBudgetUsd - totalTrialCostUsd)) : undefined;

    const { result, costUsd } = await routeLoadedRootCause(loaded.summary, loaded.tree, deps, opts, remaining);
    routed.push(result);
    totalTrialCostUsd = roundUsd(totalTrialCostUsd + costUsd);

    if (result.action === "human_only") humanOnlyCount++;
    else if (result.action === "noop") noopCount++;
    else if (result.action === "rejected_non_root") rejectedNonRootCount++;

    for (const f of result.fixes) {
      if (f.status === "proposed") proposedCount++;
      else if (f.status === "dropped") droppedCount++;
    }
  }

  return {
    total_examined: routed.length,
    routed,
    proposed_count: proposedCount,
    dropped_count: droppedCount,
    human_only_count: humanOnlyCount,
    noop_count: noopCount,
    rejected_non_root_count: rejectedNonRootCount,
    total_trial_cost_usd: totalTrialCostUsd,
    stopped_by_total_budget: stoppedByTotalBudget,
  };
}
