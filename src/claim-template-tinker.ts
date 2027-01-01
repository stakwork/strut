/**
 * CLAIM-TEMPLATE DATASET EXPORT, NARROW TINKER ROUTING & GENERALIZED LOOP
 * (Epistemic Graph, Milestone 7):
 *
 * Connects `ClaimTemplate` nodes (`tinker_enabled`, `tinker_model_id`,
 * `USES_WORKFLOW`, `subject_kinds`, `collection_stages`) to `src/datasets.ts`,
 * `stadeum/tinker`, `src/candidate-fix.ts` (`params_branch`),
 * `src/candidate-trial.ts` (Branch + Compare), and `src/cause-apply.ts`
 * (human approval in the unified Epistemic Review App).
 *
 * Invariants:
 *   1. Sealed boundary: unconditionally refuses `namespace = "sealed"` and
 *      never exports sealed Claims, TestCases, Evidence, or Causes.
 *   2. Deterministic signal gate: template dataset export filters to passing,
 *      non-sealed samples backed by deterministic checks (`literal_immediate`,
 *      `exec`, `http/verify`, or deterministic code checks — never model-judged
 *      or unverified runs by default) and annotates deterministic rewards.
 *   3. Opt-in narrow routing: `resolveTemplateTinkerRouting` never routes
 *      unless the caller opts in, the template is active with
 *      `tinker_enabled: true` and a non-empty `tinker_model_id`, and the target
 *      work matches the template's work kind / workflow scope. Tinker models
 *      always force `reasoning: "high"`.
 *   4. Branch + Compare before human approval: `buildTemplateTinkerCandidateFix`
 *      produces a `CandidateFix<"model">` isolated on a `params_branch` and
 *      gated by `cause/apply-fix` (`approver: "admin"`) with one-click rollback.
 */
import { mkdir, open, rename } from "node:fs/promises";
import { dirname } from "node:path";
import {
  parseCandidateFix,
  type CandidateFix,
} from "./candidate-fix.js";
import {
  COLLECTOR_SUBJECT_KINDS,
  type CollectorSubjectKind,
} from "./claim-templates.js";
import {
  conversationsOf,
  heldOutOf,
  isLoop,
  scrubber,
  type DatasetLine,
  type DatasetSample,
} from "./datasets.js";
import {
  listDeduplicatedRootCauses,
  type CauseBackend,
  type RootCauseFrequencySummary,
} from "./graph/cause-dedup.js";
import {
  SEALED_CLAIMS_NAMESPACE,
  isSealedNamespace,
  type CheckRow,
  type ClaimRow,
  type ClaimTemplateRow,
  type ClaimsReader,
  type EvidenceRow,
  type TestCaseRow,
} from "./graph/claims.js";
import type { RunStore } from "./store.js";

// ── Work-Kind Normalization ────────────────────────────────────────────────

/** Canonical short work kinds supported across the generalized Epistemic loop. */
export const GENERALIZED_WORK_KINDS = COLLECTOR_SUBJECT_KINDS;
export type GeneralizedWorkKind = CollectorSubjectKind;

const SUBJECT_KIND_ALIASES: Readonly<Record<string, GeneralizedWorkKind>> = {
  workflow: "workflow",
  strutworkflow: "workflow",
  step: "step",
  tool: "step",
  strutstep: "step",
  app: "app",
  strutapp: "app",
  concept: "concept",
  job: "job",
  strutjob: "job",
  node: "node",
};

/** Normalize a graph node type or short subject kind to a `GeneralizedWorkKind`.
 *  Package-defined operational node types (e.g. `DevOpsBox`, `Repository`) normalize to `"node"`. */
export function normalizeWorkKind(raw: string | undefined | null): GeneralizedWorkKind | null {
  if (!raw || !raw.trim()) return null;
  const key = raw.trim().toLowerCase();
  return SUBJECT_KIND_ALIASES[key] ?? "node";
}

/** Check whether a `ClaimTemplate` applies to a given subject kind or graph node label.
 *  When `template.subject_kinds` is absent or empty, the template is considered generic (all kinds). */
export function isTemplateApplicableToSubject(
  template: Pick<ClaimTemplateRow, "subject_kinds">,
  subjectKind: string,
): boolean {
  const kinds = template.subject_kinds;
  if (!kinds || kinds.length === 0) return true;
  const target = subjectKind.trim().toLowerCase();
  const targetNorm = normalizeWorkKind(subjectKind);
  for (const k of kinds) {
    const kLower = k.trim().toLowerCase();
    if (kLower === target) return true;
    const kNorm = normalizeWorkKind(k);
    if (kNorm && targetNorm && kNorm === targetNorm) return true;
  }
  return false;
}

// ── Deterministic Check Classification ─────────────────────────────────────

const NON_DETERMINISTIC_STEP_TYPES = new Set(["llm", "agent"]);

/**
 * Whether a `Check` produces high-signal deterministic observed verdicts
 * suitable for narrow Tinker dataset filtering and RLVR reward signals:
 *   - Must be an executable step check (never an external manual check).
 *   - Must not be a model judge (`llm` or `agent`) or `model_judged` / `human_feedback`.
 *   - Either explicitly tagged `evidence_kind === "literal_immediate"` or a
 *     deterministic code step (`exec`, `http/verify`, or custom step).
 */
export function isDeterministicCheck(
  check: Pick<CheckRow, "step_type" | "evidence_kind" | "reliability_error_bar" | "retired_at">,
): boolean {
  if (check.retired_at !== undefined) return false;
  if (!check.step_type) return false;
  const stepType = check.step_type.trim().toLowerCase();
  if (!stepType || NON_DETERMINISTIC_STEP_TYPES.has(stepType)) return false;
  if (check.evidence_kind === "model_judged" || check.evidence_kind === "human_feedback") return false;
  if (check.evidence_kind === "literal_immediate") return true;
  return true;
}

// ── Template Tinker Readiness Assessment ───────────────────────────────────

export interface TemplateTinkerReadiness {
  template: ClaimTemplateRow;
  claims: ClaimRow[];
  testCases: TestCaseRow[];
  deterministicCheckIds: string[];
  deterministicChecks: number;
  totalChecks: number;
  modelCauses: RootCauseFrequencySummary[];
  workflows: string[];
  eligible: boolean;
  reasons: string[];
}

export interface AssessTemplateReadinessOptions {
  /** Optional Cause backend for counting active `Cause.root_kind = "model"` signals on this template's workflows. */
  causeBackend?: Pick<CauseBackend, "query" | "namespace" | "dialect">;
  /** Minimum verified non-sealed TestCases required for readiness (default 1). */
  minTestCases?: number;
  /** Minimum active deterministic checks required for readiness (default 1). */
  minDeterministicChecks?: number;
}

/**
 * Assess whether a `ClaimTemplate` has verified non-sealed `TestCase`s,
 * high-signal deterministic checks, and (optionally) `Cause.root_kind = "model"`
 * signals ready for narrow Tinker dataset export and training.
 */
export async function assessTemplateTinkerReadiness(
  reader: Pick<ClaimsReader, "getTemplate" | "claimsForTemplate" | "checksFor" | "testCasesFor" | "subjectsOf">,
  templateId: string,
  opts: AssessTemplateReadinessOptions = {},
): Promise<TemplateTinkerReadiness | null> {
  if (opts.causeBackend && isSealedNamespace(opts.causeBackend.namespace)) {
    throw new Error(`assessTemplateTinkerReadiness refuses the "${SEALED_CLAIMS_NAMESPACE}" namespace`);
  }

  const template = await reader.getTemplate(templateId);
  if (!template) return null;

  const claims = (await reader.claimsForTemplate(templateId)).filter((c) => !c.sealed && c.belief_valid_to === undefined);
  const testCaseMap = new Map<string, TestCaseRow>();
  const detCheckIds = new Set<string>();
  let totalChecks = 0;
  const workflowSet = new Set<string>();
  if (template.workflow) workflowSet.add(template.workflow);

  for (const claim of claims) {
    const [checks, cases, subjects] = await Promise.all([
      reader.checksFor(claim.id, { includeSealed: false }),
      reader.testCasesFor(claim.id),
      reader.subjectsOf(claim.id, { includeSealed: false }),
    ]);
    for (const chk of checks) {
      if (chk.sealed || chk.retired_at !== undefined) continue;
      totalChecks++;
      if (isDeterministicCheck(chk)) detCheckIds.add(chk.id);
    }
    for (const tc of cases) {
      if (!testCaseMap.has(tc.id)) testCaseMap.set(tc.id, tc);
      if (tc.workflow) workflowSet.add(tc.workflow);
    }
    for (const s of subjects) {
      if (s.subject.kind === "workflow") workflowSet.add(s.subject.name);
    }
  }

  const workflows = [...workflowSet].sort();
  let modelCauses: RootCauseFrequencySummary[] = [];
  if (opts.causeBackend && workflows.length > 0) {
    const allModelCauses = await listDeduplicatedRootCauses(opts.causeBackend, {
      root_kind: "model",
      limit: 100,
    });
    const wfSet = new Set(workflows.map((w) => w.toLowerCase()));
    modelCauses = allModelCauses.filter((c) => {
      const target = (c.target_ref ?? "").replace(/^(workflow|model)\s*:\s*/i, "").trim().toLowerCase();
      if (target && wfSet.has(target)) return true;
      return (c.about ?? []).some(
        (a) => a.type === "StrutWorkflow" && typeof a.name === "string" && wfSet.has(a.name.toLowerCase()),
      );
    });
  }

  const minCases = Math.max(1, opts.minTestCases ?? 1);
  const minDet = Math.max(1, opts.minDeterministicChecks ?? 1);
  const testCases = [...testCaseMap.values()];
  const reasons: string[] = [];
  if (claims.length === 0) {
    reasons.push(`ClaimTemplate "${template.id}" has no active non-sealed Claims derived from it.`);
  }
  if (testCases.length < minCases) {
    reasons.push(`Need at least ${minCases} verified non-sealed TestCase(s) (found ${testCases.length}).`);
  }
  if (detCheckIds.size < minDet) {
    reasons.push(`Need at least ${minDet} active deterministic check(s) (found ${detCheckIds.size}).`);
  }

  return {
    template,
    claims,
    testCases,
    deterministicCheckIds: [...detCheckIds].sort(),
    deterministicChecks: detCheckIds.size,
    totalChecks,
    modelCauses,
    workflows,
    eligible: reasons.length === 0,
    reasons,
  };
}

// ── Template-Scoped Dataset Export (composing src/datasets.ts) ─────────────

/**
 * One OpenAI-chat training/eval conversation exported for a `ClaimTemplate`,
 * extending `DatasetLine` (`src/datasets.ts`) with template provenance and
 * deterministic reward metadata for `stadeum/tinker`.
 */
export interface TemplateDatasetLine extends DatasetLine {
  template_id: string;
  claim_type: string;
  claim_ids: string[];
  deterministic_checks: number;
  reward: number;
}

/** One candidate passing sample belonging to a `ClaimTemplate`'s verified TestCases. */
export interface TemplateDatasetSample extends DatasetSample {
  /** Non-sealed Claim IDs verified by this sample. */
  claimIds: string[];
  /** Number of passing deterministic checks backing this sample. */
  deterministicChecks: number;
  /** Whether every check on this sample passed (must be `true` to be exported). */
  passed: boolean;
  /** Sealed samples are unconditionally rejected. */
  sealed?: boolean;
}

export interface TemplateDatasetSummary {
  at: string;
  by?: string;
  template_id: string;
  claim_type: string;
  holdOut: number;
  samples: number;
  heldOut: number;
  conversations: number;
  trained: number;
  bytes: number;
  testCases: number;
  deterministicChecks: number;
  left: {
    sealed: number;
    failed: number;
    nonDeterministic: number;
    unrecorded: number;
  };
}

export interface BuildTemplateDatasetOptions {
  template: Pick<ClaimTemplateRow, "id" | "claim_type">;
  samples: readonly TemplateDatasetSample[];
  holdOut?: number;
  secretValues?: readonly string[];
  /** Require at least one passing deterministic check per sample (default `true`). */
  requireDeterministic?: boolean;
  by?: string;
  now?: Date;
}

/**
 * Pure: build template-scoped training/eval `TemplateDatasetLine`s by composing
 * `src/datasets.ts` (`conversationsOf`, `heldOutOf`, `scrubber`).
 *
 * Strictly excludes sealed samples, failed samples, and (by default) samples
 * without deterministic check backing. Holds whole samples out into `split: "test"`.
 */
export function buildTemplateDatasetLines(
  opts: BuildTemplateDatasetOptions,
): { lines: TemplateDatasetLine[]; summary: TemplateDatasetSummary } {
  const holdOut = Math.max(0, Math.trunc(opts.holdOut ?? 0));
  const requireDet = opts.requireDeterministic !== false;
  const left = { sealed: 0, failed: 0, nonDeterministic: 0, unrecorded: 0 };
  const kept: TemplateDatasetSample[] = [];

  for (const s of opts.samples) {
    if (s.sealed) {
      left.sealed++;
      continue;
    }
    if (!s.passed) {
      left.failed++;
      continue;
    }
    if (requireDet && s.deterministicChecks < 1) {
      left.nonDeterministic++;
      continue;
    }
    if (!s.loops || s.loops.length === 0) {
      left.unrecorded++;
      continue;
    }
    kept.push(s);
  }

  const held = heldOutOf(
    kept.map((s) => s.run),
    holdOut,
  );
  const scrub = scrubber(opts.secretValues ?? []);
  const lines: TemplateDatasetLine[] = [];
  const uniqueCases = new Set<string>();
  let totalDetChecks = 0;
  let trained = 0;
  let bytes = 0;

  for (const s of kept) {
    uniqueCases.add(s.case);
    totalDetChecks += s.deterministicChecks;
    const split: "train" | "test" = held.has(s.run) ? "test" : "train";
    const baseLines = conversationsOf(s, split, scrub);
    for (const base of baseLines) {
      const line: TemplateDatasetLine = {
        ...base,
        template_id: opts.template.id,
        claim_type: String(opts.template.claim_type),
        claim_ids: [...new Set(s.claimIds)].sort(),
        deterministic_checks: s.deterministicChecks,
        reward: 1,
      };
      lines.push(line);
      trained += line.messages.filter((m) => m.trainable).length;
      bytes += Buffer.byteLength(JSON.stringify(line) + "\n");
    }
  }

  const summary: TemplateDatasetSummary = {
    at: (opts.now ?? new Date()).toISOString(),
    ...(opts.by ? { by: opts.by } : {}),
    template_id: opts.template.id,
    claim_type: String(opts.template.claim_type),
    holdOut,
    samples: kept.length,
    heldOut: held.size,
    conversations: lines.length,
    trained,
    bytes,
    testCases: uniqueCases.size,
    deterministicChecks: totalDetChecks,
    left,
  };

  return { lines, summary };
}

export interface ExportTemplateDatasetDeps {
  reader: Pick<
    ClaimsReader,
    "getTemplate" | "claimsForTemplate" | "checksFor" | "testCasesFor" | "evidenceFor" | "subjectsOf"
  >;
  store: Pick<RunStore, "modelCalls">;
  causeBackend?: Pick<CauseBackend, "query" | "namespace" | "dialect">;
  secretValues?: () => Promise<string[]>;
  now?: () => Date;
}

export interface ExportTemplateDatasetOptions {
  templateId: string;
  holdOut?: number;
  requireDeterministic?: boolean;
  /** Optional pre-collected samples (when omitted, collected from live passing non-sealed Evidence + RunStore). */
  samples?: readonly TemplateDatasetSample[];
  /** Optional output file path for writing the JSONL dataset. */
  outPath?: string;
  /** With `outPath`: write only `"train"` or `"test"` lines. */
  split?: "train" | "test";
  by?: string;
}

export interface ExportTemplateDatasetResult {
  readiness: TemplateTinkerReadiness;
  summary: TemplateDatasetSummary;
  lines: TemplateDatasetLine[];
  file?: { path: string; split?: "train" | "test"; lines: number; bytes: number };
}

/**
 * Collect passing, non-sealed, recorded runs for a `ClaimTemplate`'s derived
 * Claims and deterministic Checks from `ClaimsReader` + `RunStore`, then export
 * a secret-scrubbed, whole-sample-split `TemplateDatasetLine` JSONL dataset.
 */
export async function exportTemplateDataset(
  deps: ExportTemplateDatasetDeps,
  opts: ExportTemplateDatasetOptions,
): Promise<ExportTemplateDatasetResult> {
  const readiness = await assessTemplateTinkerReadiness(deps.reader, opts.templateId, {
    ...(deps.causeBackend ? { causeBackend: deps.causeBackend } : {}),
  });
  if (!readiness) {
    throw new Error(`ClaimTemplate "${opts.templateId}" not found or retired`);
  }

  let samples: TemplateDatasetSample[];
  if (opts.samples) {
    samples = [...opts.samples];
  } else {
    samples = await collectSamplesFromEvidence(deps.reader, deps.store, readiness);
  }

  const secretVals = (await deps.secretValues?.().catch(() => [] as string[])) ?? [];
  const { lines, summary } = buildTemplateDatasetLines({
    template: readiness.template,
    samples,
    holdOut: opts.holdOut ?? 0,
    secretValues: secretVals,
    requireDeterministic: opts.requireDeterministic ?? true,
    ...(opts.by ? { by: opts.by } : {}),
    ...(deps.now ? { now: deps.now() } : {}),
  });

  let file: ExportTemplateDatasetResult["file"];
  if (opts.outPath) {
    await mkdir(dirname(opts.outPath), { recursive: true });
    let writtenLines = 0;
    let writtenBytes = 0;
    const tmpPath = `${opts.outPath}.tmp`;
    const fh = await open(tmpPath, "w");
    try {
      for (const line of lines) {
        if (opts.split && line.split !== opts.split) continue;
        const text = JSON.stringify(line) + "\n";
        await fh.write(text);
        writtenLines++;
        writtenBytes += Buffer.byteLength(text);
      }
    } finally {
      await fh.close();
    }
    await rename(tmpPath, opts.outPath);
    file = {
      path: opts.outPath,
      ...(opts.split ? { split: opts.split } : {}),
      lines: writtenLines,
      bytes: writtenBytes,
    };
  }

  return {
    readiness,
    summary,
    lines,
    ...(file ? { file } : {}),
  };
}

/** Collect passing recorded runs linked to a template's non-sealed Claims & deterministic Checks. */
async function collectSamplesFromEvidence(
  reader: Pick<ClaimsReader, "evidenceFor">,
  store: Pick<RunStore, "modelCalls">,
  readiness: TemplateTinkerReadiness,
): Promise<TemplateDatasetSample[]> {
  const detSet = new Set(readiness.deterministicCheckIds);
  const byRun = new Map<
    string,
    {
      run: string;
      workflow: string;
      caseId: string;
      arm: string;
      claimIds: Set<string>;
      detPassCount: number;
      hasRefutation: boolean;
    }
  >();

  for (const claim of readiness.claims) {
    const evRows: EvidenceRow[] = await reader.evidenceFor(claim.id, undefined, { includeSealed: false });
    for (const ev of evRows) {
      if (ev.evidence_status !== "collected") continue;
      if (typeof ev.strength !== "number") continue;
      const runId = ev.source?.run_id;
      const runKey = ev.source?.run_key;
      if (!runId || !runKey) continue;
      const key = `${runKey}::${runId}`;
      let entry = byRun.get(key);
      if (!entry) {
        entry = {
          run: runId,
          workflow: runKey,
          caseId: ev.source?.context?.case ?? readiness.testCases[0]?.id ?? claim.id,
          arm: ev.source?.context?.branch ?? "main",
          claimIds: new Set<string>(),
          detPassCount: 0,
          hasRefutation: false,
        };
        byRun.set(key, entry);
      }
      entry.claimIds.add(claim.id);
      if (ev.strength < 0) {
        entry.hasRefutation = true;
      } else if (ev.strength > 0 && ev.check_id && detSet.has(ev.check_id)) {
        entry.detPassCount++;
      }
    }
  }

  const out: TemplateDatasetSample[] = [];
  for (const entry of byRun.values()) {
    const calls = (await store.modelCalls?.(entry.workflow, entry.run).catch(() => [])) ?? [];
    const loops = calls.map((c) => c.record).filter(isLoop);
    out.push({
      run: entry.run,
      case: entry.caseId,
      arm: entry.arm,
      loops,
      claimIds: [...entry.claimIds],
      deterministicChecks: entry.detPassCount,
      passed: !entry.hasRefutation && entry.detPassCount > 0,
    });
  }
  return out;
}

// ── Opt-In Narrow Tinker Model Routing ─────────────────────────────────────

export interface TemplateTinkerRoutingInput {
  /** Governing `ClaimTemplate` (null/undefined means no template routing). */
  template: ClaimTemplateRow | null | undefined;
  /** Caller must explicitly opt in; default is always off. */
  optIn: boolean;
  /** Workflow being launched, if known. */
  workflow?: string;
  /** Subject kind (e.g. `"workflow"`, `"step"`, `"app"`, `"concept"`, `"job"`, `"node"`), if known. */
  subjectKind?: string;
  /** Optional explicit allowed workflow names derived from the template's Claims/TestCases. */
  allowedWorkflows?: readonly string[];
  /** Graph namespace; sealed namespaces never route to narrow Tinker models. */
  namespace?: string;
}

export type TemplateTinkerRoutingDecision =
  | {
      routed: true;
      model: string;
      /** Tinker models always require `"high"` reasoning effort (Qwen4 rejects `"medium"`). */
      reasoning?: "high";
      template_id: string;
      claim_type: string;
    }
  | {
      routed: false;
      reason:
        | "opt_in_required"
        | "sealed_namespace"
        | "template_inactive"
        | "tinker_disabled"
        | "no_tinker_model_id"
        | "out_of_template_scope";
    };

/**
 * Pure: decide whether a run should opt-in route to a `ClaimTemplate`'s narrow
 * Tinker checkpoint.
 *
 * Strictly scoped to that template's work kind and workflows: general jobs,
 * orchestrator runs, sealed runs, or workflows outside the template's scope
 * never route to the narrow model.
 */
export function resolveTemplateTinkerRouting(
  input: TemplateTinkerRoutingInput,
): TemplateTinkerRoutingDecision {
  if (input.optIn !== true) {
    return { routed: false, reason: "opt_in_required" };
  }
  if (isSealedNamespace(input.namespace)) {
    return { routed: false, reason: "sealed_namespace" };
  }
  const tpl = input.template;
  if (!tpl || tpl.retired_at !== undefined) {
    return { routed: false, reason: "template_inactive" };
  }
  if (tpl.tinker_enabled !== true) {
    return { routed: false, reason: "tinker_disabled" };
  }
  const model = tpl.tinker_model_id?.trim();
  if (!model) {
    return { routed: false, reason: "no_tinker_model_id" };
  }

  // Enforce subject-kind scope when specified.
  if (input.subjectKind && !isTemplateApplicableToSubject(tpl, input.subjectKind)) {
    return { routed: false, reason: "out_of_template_scope" };
  }

  // Enforce workflow scope when the template names a workflow or allowedWorkflows.
  if (input.workflow) {
    const scope = new Set<string>();
    if (tpl.workflow) scope.add(tpl.workflow);
    for (const w of input.allowedWorkflows ?? []) if (w) scope.add(w);
    if (scope.size > 0 && !scope.has(input.workflow)) {
      return { routed: false, reason: "out_of_template_scope" };
    }
  }

  return {
    routed: true,
    model,
    ...(model.startsWith("tinker/") ? { reasoning: "high" as const } : {}),
    template_id: tpl.id,
    claim_type: String(tpl.claim_type),
  };
}

// ── Branch + Compare CandidateFix Builder for Narrow Tinker Checkpoints ────

export interface BuildTemplateTinkerFixOptions {
  /** Originating Root `Cause` ref_id or identity_key (typically `root_kind === "model"`). */
  causeId: string;
  /** Target `ClaimTemplate` being updated with the narrow Tinker checkpoint. */
  template: Pick<ClaimTemplateRow, "id" | "name" | "workflow">;
  /** Target workflow whose `params` are tested on a `params_branch` (defaults to `template.workflow`). */
  workflow?: string;
  /** Trained narrow Tinker checkpoint ID (e.g. `tinker/Qwen/Qwen3-32B;tinker://...`). */
  tinkerModelId: string;
  /** Workflow param key carrying the model (default `"model"`). */
  param?: string;
  /** Optional extra param overrides (never widening grants). */
  params?: Record<string, unknown>;
  /** Plain-language summary shown on the Epistemic Review App proposal card. */
  summary?: string;
}

/**
 * Build a validated `CandidateFix<"model">` for testing a trained narrow Tinker
 * checkpoint on an isolated Strut `params_branch` via `runCandidateTrial` and
 * submitting passing improvements to `proposeCauseFix` (`cause/apply-fix`,
 * `approver: "admin"`) for human approval in the unified Epistemic Review App.
 */
export function buildTemplateTinkerCandidateFix(
  opts: BuildTemplateTinkerFixOptions,
): CandidateFix<"model"> {
  const workflow = (opts.workflow ?? opts.template.workflow ?? "").trim();
  if (!workflow) {
    throw new Error(`ClaimTemplate "${opts.template.id}" has no target workflow for Tinker params_branch verification`);
  }
  const model = opts.tinkerModelId.trim();
  if (!model) {
    throw new Error("tinkerModelId must be a non-empty checkpoint identifier");
  }
  const param = opts.param?.trim() || "model";
  const extraParams = opts.params ? { ...opts.params } : undefined;
  const summary =
    opts.summary?.trim() ||
    `Route ClaimTemplate "${opts.template.name}" (${opts.template.id}) workflow "${workflow}" to narrow Tinker model ${model}`;

  return parseCandidateFix({
    cause_id: opts.causeId,
    lever: "model",
    target_ref: workflow,
    diff: {
      model,
      ...(param !== "model" ? { param } : {}),
      ...(extraParams && Object.keys(extraParams).length > 0 ? { params: extraParams } : {}),
      template_id: opts.template.id,
      tinker_enabled: true,
    },
    summary,
  }) as CandidateFix<"model">;
}
