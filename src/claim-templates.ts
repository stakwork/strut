/**
 * Locked ClaimTemplate node data definition, add-only Epistemic field
 * contracts, pre-run impact cost gate, delayed-stage scheduling math, and
 * backwards-compatible multi-evidence collector output normalization.
 *
 * Pure module: no graph engine, no runtime side effects.
 * See `plans/claim-templates.md`.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AttrType } from "./graph/strut-schemas.js";
import type { SeedEdgeDef } from "./graph/seed-types.js";

// ── Constants & Taxonomy ────────────────────────────────────────────────────

export const CLAIM_TEMPLATE_TYPE = "ClaimTemplate";
export const CLAIM_TEMPLATE_KEY_SPEC = "claimtemplate-id";
export const CLAIM_TEMPLATE_DOMAIN = "Epistemic";
export const CLAIM_TEMPLATE_INDEX = ["name", "description", "claim_type"] as const;

export const CLAIM_TYPES = [
  "deterministic",
  "ui_journey",
  "behavioral",
  "data_log",
  "deliverable",
  "delayed_outcome",
] as const;
export type ClaimType = (typeof CLAIM_TYPES)[number];

export const EVIDENCE_KINDS = [
  "literal_immediate",
  "synthetic_ui",
  "model_judged",
  "human_feedback",
  "delayed_derived",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const IMPACT_TIERS = ["low", "medium", "high", "critical"] as const;
export type ImpactTier = (typeof IMPACT_TIERS)[number];

export const IMPACT_TIER_DEFAULTS_USD: Readonly<Record<ImpactTier, number>> = {
  low: 1,
  medium: 25,
  high: 500,
  critical: 10_000,
};

export const DEFAULT_BUDGET_RATIO = 0.1;

export const STAGE_TRIGGERS = ["immediate", "on_change", "delayed", "manual"] as const;
export type StageTrigger = (typeof STAGE_TRIGGERS)[number];

export const COLLECTOR_SUBJECT_KINDS = ["step", "workflow", "job", "concept", "app", "node"] as const;
export type CollectorSubjectKind = (typeof COLLECTOR_SUBJECT_KINDS)[number];

// ── Locked Graph Schema Definitions (consumed by seed-types.ts in Step 2) ──

/** Exact attributes of the `ClaimTemplate` Epistemic seed node type. */
export const CLAIM_TEMPLATE_ATTRIBUTES: Readonly<Record<string, AttrType>> = {
  id: "string",
  name: "string",
  description: "?string",
  claim_type: "string",
  subject_kinds: "?string",
  default_impact_tier: "?string",
  budget_ratio: "?float",
  collection_stages: "?string",
  tinker_enabled: "?boolean",
  tinker_model_id: "?string",
  publisher: "?string",
  retired_at: "?datetime",
};

/** Add-only optional attributes on existing Epistemic node types. */
export const CLAIM_EXTENSION_ATTRIBUTES: Readonly<Record<string, AttrType>> = {
  claim_type: "?string",
  impact_unit_usd: "?float",
  impact_frequency: "?float",
  impact_total_usd: "?float",
  impact_tier: "?string",
  evidence_budget_usd: "?float",
};

export const CHECK_EXTENSION_ATTRIBUTES: Readonly<Record<string, AttrType>> = {
  evidence_kind: "?string",
  estimated_cost_usd: "?float",
  reliability_error_bar: "?float",
  collect_delay_hours: "?float",
  observation_window_hours: "?float",
};

export const EVIDENCE_EXTENSION_ATTRIBUTES: Readonly<Record<string, AttrType>> = {
  evidence_kind: "?string",
  collection_cost_usd: "?float",
  confidence_interval: "?float",
};

/**
 * Reused generic directional edges for `ClaimTemplate`.
 * Zero new edge types are added to Neo4j or LadybugDB.
 */
export const CLAIM_TEMPLATE_REUSED_EDGES: readonly SeedEdgeDef[] = [
  { edge: "USES_WORKFLOW", source: CLAIM_TEMPLATE_TYPE, target: "StrutWorkflow" },
  { edge: "DERIVED_FROM", source: "Claim", target: CLAIM_TEMPLATE_TYPE },
  { edge: "PARENT_OF", source: CLAIM_TEMPLATE_TYPE, target: CLAIM_TEMPLATE_TYPE },
  { edge: "SUPERSEDES", source: CLAIM_TEMPLATE_TYPE, target: CLAIM_TEMPLATE_TYPE },
];

// ── Zod Schemas ─────────────────────────────────────────────────────────────

export const claimTypeSchema = z.enum(CLAIM_TYPES);
export const evidenceKindSchema = z.enum(EVIDENCE_KINDS);
export const impactTierSchema = z.enum(IMPACT_TIERS);
export const stageTriggerSchema = z.enum(STAGE_TRIGGERS);

export const collectionStageSchema = z
  .object({
    stage: z.string().min(1).max(120),
    evidence_kind: evidenceKindSchema,
    trigger: stageTriggerSchema.default("immediate"),
    delay_hours: z.number().finite().min(0).default(0),
    window_hours: z.number().finite().positive().optional(),
    estimated_cost_usd: z.number().finite().min(0).default(0),
    reliability_error_bar: z.number().finite().min(0).max(1).default(0),
    min_impact_usd: z.number().finite().min(0).optional(),
    workflow_input: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((s) => s.trigger !== "delayed" || s.delay_hours > 0, {
    message: "delayed stages must specify delay_hours > 0",
    path: ["delay_hours"],
  });

export type CollectionStage = z.infer<typeof collectionStageSchema>;

export const collectionStagesSchema = z
  .array(collectionStageSchema)
  .refine((stages) => new Set(stages.map((s) => s.stage)).size === stages.length, {
    message: "collection_stages must have unique stage names",
  });

export const claimTemplateNodeSchema = z.object({
  id: z.string().min(1).regex(/^[a-z0-9][a-z0-9_-]*$/, "lowercase alphanumeric, underscore, or hyphen"),
  name: z.string().min(1),
  description: z.string().optional(),
  claim_type: claimTypeSchema,
  subject_kinds: z.array(z.string().min(1)).optional(),
  default_impact_tier: impactTierSchema.optional(),
  budget_ratio: z.number().finite().gt(0).lte(1).default(DEFAULT_BUDGET_RATIO),
  collection_stages: collectionStagesSchema.default([]),
  tinker_enabled: z.boolean().default(false),
  tinker_model_id: z.string().min(1).optional(),
  publisher: z.string().min(1).optional(),
  retired_at: z.string().datetime().optional(),
});

export type ClaimTemplateNode = z.infer<typeof claimTemplateNodeSchema>;

/** Input passed to a ClaimTemplate's linked `USES_WORKFLOW` collector. */
export const collectorWorkflowInputSchema = z.object({
  claim: z.object({
    id: z.string().min(1),
    text: z.string().min(1),
    claim_type: claimTypeSchema.optional(),
    impact_total_usd: z.number().finite().min(0).optional(),
    impact_tier: impactTierSchema.optional(),
    evidence_budget_usd: z.number().finite().min(0).optional(),
  }),
  subject: z.object({
    kind: z.enum(COLLECTOR_SUBJECT_KINDS),
    name: z.string().min(1),
    version: z.string().min(1).optional(),
  }),
  stage: z.object({
    stage: z.string().min(1),
    evidence_kind: evidenceKindSchema,
    trigger: stageTriggerSchema,
    delay_hours: z.number().finite().min(0),
    window_hours: z.number().finite().positive().optional(),
    estimated_cost_usd: z.number().finite().min(0),
    reliability_error_bar: z.number().finite().min(0).max(1),
  }),
  budgetRemainingUsd: z.number().finite().min(0).nullable(),
  context: z.record(z.string(), z.unknown()).optional(),
});

export type CollectorWorkflowInput = z.infer<typeof collectorWorkflowInputSchema>;

export const evidenceLocatorSchema = z
  .object({
    url: z.string().optional(),
    path: z.string().optional(),
    start_time: z.number().optional(),
    end_time: z.number().optional(),
  })
  .passthrough();

export type EvidenceLocator = z.infer<typeof evidenceLocatorSchema>;

export const evidenceItemSchema = z.object({
  supports: z.boolean(),
  content: z.string(),
  evidence_kind: evidenceKindSchema.optional(),
  locator: evidenceLocatorSchema.optional(),
  asserted: z.boolean().optional(),
  collection_cost_usd: z.number().finite().min(0).optional(),
  confidence_interval: z.number().finite().min(0).max(1).optional(),
});

export type EvidenceItem = z.infer<typeof evidenceItemSchema>;

export const collectorWorkflowOutputSchema = z.union([
  z.object({ evidence: z.array(evidenceItemSchema) }),
  evidenceItemSchema,
  z.object({ notEvaluated: z.string() }),
]);

// ── Collection Stages Parsing ───────────────────────────────────────────────

/** Parse `ClaimTemplate.collection_stages` from a JSON string or array. */
export function parseCollectionStages(raw: string | readonly unknown[] | null | undefined): CollectionStage[] {
  if (raw == null || raw === "") return [];
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  return collectionStagesSchema.parse(parsed);
}

// ── Pre-Run Impact Cost Gate ────────────────────────────────────────────────

export interface ClaimImpactFields {
  impact_unit_usd?: number | null;
  impact_frequency?: number | null;
  impact_total_usd?: number | null;
  impact_tier?: ImpactTier | null;
  evidence_budget_usd?: number | null;
}

export interface TemplateImpactDefaults {
  default_impact_tier?: ImpactTier | null;
  budget_ratio?: number | null;
}

const isNonNegativeFinite = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0;

/**
 * Compute aggregate downside in USD:
 * 1. Explicit `claim.impact_total_usd`
 * 2. `claim.impact_unit_usd * claim.impact_frequency`
 * 3. Tier default from `claim.impact_tier ?? template?.default_impact_tier`
 * 4. `null` (legacy uncapped claim)
 */
export function computeAggregateDownsideUsd(
  claim: ClaimImpactFields,
  template?: TemplateImpactDefaults | null,
): number | null {
  if (isNonNegativeFinite(claim.impact_total_usd)) return claim.impact_total_usd;
  if (isNonNegativeFinite(claim.impact_unit_usd) && isNonNegativeFinite(claim.impact_frequency)) {
    return claim.impact_unit_usd * claim.impact_frequency;
  }
  const tier = claim.impact_tier ?? template?.default_impact_tier ?? null;
  if (tier && tier in IMPACT_TIER_DEFAULTS_USD) return IMPACT_TIER_DEFAULTS_USD[tier];
  return null;
}

/**
 * Compute the maximum total evidence-collection spend (USD) for a claim:
 * 1. Explicit `claim.evidence_budget_usd`
 * 2. `aggregate_downside_usd * (template?.budget_ratio ?? DEFAULT_BUDGET_RATIO)`
 * 3. `null` (legacy uncapped claim)
 */
export function computeEvidenceBudgetUsd(
  claim: ClaimImpactFields,
  template?: TemplateImpactDefaults | null,
): number | null {
  if (isNonNegativeFinite(claim.evidence_budget_usd)) return claim.evidence_budget_usd;
  const downside = computeAggregateDownsideUsd(claim, template);
  if (downside === null) return null;
  const ratio =
    typeof template?.budget_ratio === "number" && Number.isFinite(template.budget_ratio) && template.budget_ratio > 0 && template.budget_ratio <= 1
      ? template.budget_ratio
      : DEFAULT_BUDGET_RATIO;
  return downside * ratio;
}

export type ImpactGateDecision =
  | { allowed: true; budgetRemainingUsd: number | null }
  | { allowed: false; reason: "below_min_impact" | "budget_exceeded"; budgetRemainingUsd: number | null };

export interface ImpactGateInput {
  aggregateDownsideUsd: number | null;
  evidenceBudgetUsd: number | null;
  cumulativeSpentUsd: number;
  stage: Pick<CollectionStage, "estimated_cost_usd" | "min_impact_usd">;
}

/**
 * Pre-run impact cost gate evaluated before invoking a check or collector stage.
 * Free checks (`estimated_cost_usd === 0`) are always allowed.
 */
export function evaluateImpactGate(input: ImpactGateInput): ImpactGateDecision {
  const spent = isNonNegativeFinite(input.cumulativeSpentUsd) ? input.cumulativeSpentUsd : 0;
  const remaining =
    input.evidenceBudgetUsd !== null ? Math.max(0, input.evidenceBudgetUsd - spent) : null;

  if (input.stage.estimated_cost_usd === 0) {
    return { allowed: true, budgetRemainingUsd: remaining };
  }
  if (
    input.aggregateDownsideUsd !== null &&
    isNonNegativeFinite(input.stage.min_impact_usd) &&
    input.aggregateDownsideUsd < input.stage.min_impact_usd
  ) {
    return { allowed: false, reason: "below_min_impact", budgetRemainingUsd: remaining };
  }
  if (
    input.evidenceBudgetUsd !== null &&
    spent + input.stage.estimated_cost_usd > input.evidenceBudgetUsd + 1e-12
  ) {
    return { allowed: false, reason: "budget_exceeded", budgetRemainingUsd: remaining };
  }
  return { allowed: true, budgetRemainingUsd: remaining };
}

// ── Backwards-Compatible Multi-Evidence Normalizer ──────────────────────────

const MAX_CONTENT_CHARS = 2000;
const bound = (s: string, n = MAX_CONTENT_CHARS) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const tail = (s: string, n = MAX_CONTENT_CHARS) => (s.length > n ? `…${s.slice(-(n - 1))}` : s);

export type NormalizedCollectorOutput =
  | { kind: "evidence"; items: EvidenceItem[] }
  /** `silent`: it ran, and its claim is not about this subject (`answersNothing`). */
  | { kind: "cannot-run"; reason: string; silent?: true };

/** A check that ran and answered `{ content }` with no `supports`, or a null
 *  one (directly, or under `object` / `json`): its claim is not about this subject. */
export function answersNothing(out: Record<string, unknown> | null | undefined): boolean {
  return [out, out?.["object"], out?.["json"]].some((o) => {
    const v = o as { supports?: unknown; content?: unknown } | null | undefined;
    return !!v && typeof v === "object" && (v.supports ?? null) === null && typeof v.content === "string";
  });
}

function coerceEvidenceItem(v: unknown): EvidenceItem | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o["supports"] !== "boolean") return null;
  const content =
    typeof o["content"] === "string"
      ? o["content"]
      : o["content"] === undefined
        ? ""
        : JSON.stringify(o["content"]);
  const locator =
    o["locator"] && typeof o["locator"] === "object" && !Array.isArray(o["locator"])
      ? (o["locator"] as EvidenceLocator)
      : undefined;
  const kindParsed = evidenceKindSchema.safeParse(o["evidence_kind"]);
  const cost = isNonNegativeFinite(o["collection_cost_usd"]) ? o["collection_cost_usd"] : undefined;
  const ci =
    typeof o["confidence_interval"] === "number" &&
    Number.isFinite(o["confidence_interval"]) &&
    o["confidence_interval"] >= 0 &&
    o["confidence_interval"] <= 1
      ? o["confidence_interval"]
      : undefined;

  return {
    supports: o["supports"],
    content: bound(content),
    ...(kindParsed.success ? { evidence_kind: kindParsed.data } : {}),
    ...(locator ? { locator } : {}),
    ...(o["asserted"] === true ? { asserted: true } : {}),
    ...(cost !== undefined ? { collection_cost_usd: cost } : {}),
    ...(ci !== undefined ? { confidence_interval: ci } : {}),
  };
}

function coerceEvidenceList(v: unknown): NormalizedCollectorOutput | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o["evidence"])) return null;
  if (o["evidence"].length === 0) {
    return { kind: "cannot-run", reason: "the collector returned an empty evidence list" };
  }
  const items: EvidenceItem[] = [];
  for (const raw of o["evidence"]) {
    const item = coerceEvidenceItem(raw);
    if (!item) return { kind: "cannot-run", reason: "an entry in evidence[] had no { supports, content }" };
    items.push(item);
  }
  return { kind: "evidence", items };
}

/**
 * Normalize a check or collector workflow output into typed `EvidenceItem[]`.
 * 100% backwards-compatible with `verify.ts`'s `mapCheckResult`:
 *   - `{ evidence: [...] }` (multi-evidence collector return)
 *   - `{ supports, content, locator?, asserted?, ... }` (direct, `object`, `json`, or `exec` stdout)
 *   - `{ notEvaluated: "<why>" }`
 *   - bare `exec` exit code
 *   - `{ content }` with no `supports`: nothing to say (`silent`)
 */
export function normalizeCollectorOutput(
  stepType: string,
  result: { status: string; output?: unknown; error?: { message?: string } | null },
): NormalizedCollectorOutput {
  if (result.status !== "success") {
    return { kind: "cannot-run", reason: bound(result.error?.message ?? `check run ${result.status}`, 300) };
  }
  const out = result.output as Record<string, unknown> | null | undefined;

  // 1. Multi-evidence return (direct, or under `object` / `json`).
  const multi =
    coerceEvidenceList(out) ?? coerceEvidenceList(out?.["object"]) ?? coerceEvidenceList(out?.["json"]);
  if (multi) return multi;

  // 2. Single-verdict return (direct, or under `object` / `json`).
  const single =
    coerceEvidenceItem(out) ?? coerceEvidenceItem(out?.["object"]) ?? coerceEvidenceItem(out?.["json"]);
  if (single) return { kind: "evidence", items: [single] };

  // 3. Explicit skip.
  if (out && typeof out === "object" && typeof out["notEvaluated"] === "string") {
    return { kind: "cannot-run", reason: bound(out["notEvaluated"] as string, 300) };
  }

  // 4. Bare `exec` (or subflow ending in `exec`).
  const execShaped = !!out && typeof out === "object" && typeof out["stdout"] === "string" && "code" in out;
  if ((stepType === "exec" || execShaped) && out && typeof out === "object") {
    const stdout = typeof out["stdout"] === "string" ? (out["stdout"] as string) : "";
    const stderr = typeof out["stderr"] === "string" ? (out["stderr"] as string) : "";
    try {
      const parsed = JSON.parse(stdout.trim());
      const parsedMulti = coerceEvidenceList(parsed);
      if (parsedMulti) return parsedMulti;
      const parsedSingle = coerceEvidenceItem(parsed);
      if (parsedSingle) return { kind: "evidence", items: [parsedSingle] };
    } catch {
      // Not JSON: fall through to exit code.
    }
    const code = out["code"];
    if (code === 0) {
      return {
        kind: "evidence",
        items: [{ supports: true, evidence_kind: "literal_immediate", content: tail((stdout || stderr).trim()) || "exit 0", collection_cost_usd: 0 }],
      };
    }
    if (code === 126 || code === 127) {
      return { kind: "cannot-run", reason: bound(`exit ${code}: ${(stderr || stdout).trim()}`, 300) };
    }
    if (typeof code === "number") {
      return {
        kind: "evidence",
        items: [{ supports: false, evidence_kind: "literal_immediate", content: tail((stderr || stdout).trim()) || `exit ${code}`, collection_cost_usd: 0 }],
      };
    }
    return { kind: "cannot-run", reason: "the check process was killed" };
  }

  return { kind: "cannot-run", reason: "the check returned no { supports, content }", ...(answersNothing(out) ? { silent: true } : {}) };
}

// ── Delayed-Stage Scheduling Helpers ────────────────────────────────────────

export interface DelayedStageSchedule {
  stage: string;
  dueAt: string;
  windowStart: string;
  windowEnd: string;
}

/**
 * Deterministic planned-Evidence ID for a delayed collection stage.
 * Prevents duplicate scheduling across restarts or repeated verify passes.
 */
export function delayedStageEvidenceId(claimId: string, version: string, stage: string): string {
  const digest = createHash("sha256")
    .update(`delayed-stage:${claimId}:${version}:${stage}`)
    .digest("hex")
    .slice(0, 24);
  return `ds${digest}`;
}

/**
 * Compute the due timestamp and observation window for a delayed stage
 * relative to `baseAtIso`. Returns `null` for non-delayed stages.
 */
export function computeDelayedStageSchedule(
  baseAtIso: string,
  stage: Pick<CollectionStage, "stage" | "trigger" | "delay_hours" | "window_hours">,
): DelayedStageSchedule | null {
  if (stage.trigger !== "delayed" || stage.delay_hours <= 0) return null;
  const baseMs = Date.parse(baseAtIso);
  if (Number.isNaN(baseMs)) throw new Error(`Invalid baseAtIso: ${baseAtIso}`);
  const dueMs = baseMs + stage.delay_hours * 3_600_000;
  const windowHours = stage.window_hours ?? stage.delay_hours;
  const windowStartMs = dueMs - windowHours * 3_600_000;
  return {
    stage: stage.stage,
    dueAt: new Date(dueMs).toISOString(),
    windowStart: new Date(windowStartMs).toISOString(),
    windowEnd: new Date(dueMs).toISOString(),
  };
}
