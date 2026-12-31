# Claim Templates, Impact-Gated Evidence, and Collector Workflows

Status: **Contract locked** (Milestone 6, Step 1).
Pure contract & helpers: `src/claim-templates.ts` (tested in `src/claim-templates.test.ts`).
Follow-up steps:
- Step 2: Seed `ClaimTemplate` in `src/graph/seed-types.ts`, `src/graph/schema-seed.ts`, and `src/graph/ladybug/registry.ts`, plus add-only fields on `Claim`, `Check`, and `Evidence`.
- Step 3a: Seed initial `ClaimTemplate` nodes and collector `StrutWorkflow`s from live graph patterns.
- Step 3b: Enforce pre-run impact gating, multi-evidence `evidence[]` recording, and delayed-stage scheduling in `src/verify.ts` and `src/scheduler.ts`.

---

## 1. Why `ClaimTemplate` + `StrutWorkflow`

Strut's workflow engine already provides four capabilities that evidence collection needs:
- **Immutable versioning & drift detection**: `StrutWorkflowVersion` content hashes stamped onto `Evidence` trigger `on_change` re-verification automatically.
- **Branching & composition**: `depends`, `if`, `foreach`, `loop`, `onError`, and `subflow` let a collector run a free deterministic check first and escalate to synthetic UI or LLM judgment only when needed.
- **Cost-tracked human evidence**: the core `human` step supports `withinHours` expiry, `onError` fallbacks, multi-worker consensus, and `pay.usd` tracking.
- **Safety & isolation**: `verify.ts` runs checks with `origin: "verify"` (preventing infinite recursion) and enforces `sealedInClosure`.

A workflow alone leaves four structural gaps that `ClaimTemplate` solves:
1. **Queryable taxonomy & learning**: classifying claims into natural categories, tracking empirical reliability error bars, and binding opt-in narrow Tinker models.
2. **Pre-run impact cost gating**: checking a claim's aggregate downside and remaining budget *before* launching a paid workflow.
3. **Multi-evidence output**: recording multiple typed `Evidence` nodes from a single collector run.
4. **Durable delayed observation windows**: re-running a collector `+24h`, `+7d`, or `+30d` later across server restarts (where in-memory `wait` cannot survive).

---

## 2. `ClaimTemplate` Node Data Definition

Registered in the `Epistemic` domain (paralleling `Claim`, `Check`, `Evidence`, `TestCase`, and `Cause`).

- **Type**: `ClaimTemplate`
- **Key spec**: `claimtemplate-id`
- **Domain**: `Epistemic`
- **Title key**: `name`
- **Description key**: `description`
- **Fulltext index**: `["name", "description", "claim_type"]`
- **Embed**: `true`

| Attribute | Graph Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Stable lowercase alphanumeric ID (`newEpistemicId()` or slug). Keyed by `claimtemplate-id`. |
| `name` | `string` | Yes | Human-readable template name. |
| `description` | `?string` | No | Plain-language summary of what claims this template covers. |
| `claim_type` | `string` | Yes | Natural category: `deterministic`, `ui_journey`, `behavioral`, `data_log`, `deliverable`, or `delayed_outcome`. |
| `subject_kinds` | `?string` | No | JSON array of valid target node types (e.g. `["StrutWorkflow","StrutStep","StrutApp"]`). |
| `default_impact_tier` | `?string` | No | Default downside tier when a Claim omits explicit impact: `low`, `medium`, `high`, or `critical`. |
| `budget_ratio` | `?float` | No | Maximum fraction of aggregate downside spendable on evidence collection (default `0.10`, range `(0, 1]`). |
| `collection_stages` | `?string` | No | JSON array of declarative `CollectionStage` objects read before invoking the collector workflow. |
| `tinker_enabled` | `?boolean` | No | Opt-in flag enabling narrow Tinker model routing for this template's work kind (default `false`). |
| `tinker_model_id` | `?string` | No | Active narrow Tinker checkpoint ID scoped strictly to this template's work kind. |
| `publisher` | `?string` | No | Audit provenance (actor or package that created/published the template). |
| `retired_at` | `?datetime` | No | Soft-retirement timestamp; unset means active. Revisions link via `SUPERSEDES`. |

---

## 3. Add-Only Extensions on Existing Epistemic Nodes

Every new attribute is optional (`?`), keeping existing `Claim`, `Check`, and `Evidence` nodes 100% backwards-compatible.

### `Claim`
| Attribute | Graph Type | Purpose |
| --- | --- | --- |
| `claim_type` | `?string` | Natural claim category (mirrors `ClaimTemplate.claim_type`). |
| `impact_unit_usd` | `?float` | Downside in USD of a single failure instance. |
| `impact_frequency` | `?float` | Expected number of affected instances over the claim's horizon. |
| `impact_total_usd` | `?float` | Explicit aggregate downside override in USD. |
| `impact_tier` | `?string` | Coarse downside tier (`low` \| `medium` \| `high` \| `critical`). |
| `evidence_budget_usd` | `?float` | Explicit evidence spend cap in USD (overrides `aggregate_downside_usd * budget_ratio`). |

### `Check`
| Attribute | Graph Type | Purpose |
| --- | --- | --- |
| `evidence_kind` | `?string` | Kind of evidence produced (`literal_immediate`, `synthetic_ui`, `model_judged`, `human_feedback`, `delayed_derived`). |
| `estimated_cost_usd` | `?float` | Estimated USD cost per execution (`0` for free deterministic checks). |
| `reliability_error_bar` | `?float` | Expected error/flakiness margin in `[0, 1]` (e.g. `0` for `exec`, `0.15` for UI, `0.20` for LLM judge). |
| `collect_delay_hours` | `?float` | Delay after subject event before collecting (`0` = immediate). |
| `observation_window_hours` | `?float` | Observation window duration in hours for delayed/derived checks. |

### `Evidence`
| Attribute | Graph Type | Purpose |
| --- | --- | --- |
| `evidence_kind` | `?string` | Kind of evidence recorded. |
| `collection_cost_usd` | `?float` | Actual USD spent producing this evidence. |
| `confidence_interval` | `?float` | Statistical or empirical error bar in `[0, 1]` associated with this observation. |

---

## 4. Reused Generic Graph Edges (Zero New Edge Types)

Following **Reuse Existing Graph Edges for New Node Types**, `ClaimTemplate` introduces **zero** new edge types:

| Edge | Source | Target | Meaning |
| --- | --- | --- | --- |
| `USES_WORKFLOW` | `ClaimTemplate` | `StrutWorkflow` | Executable, versioned evidence-collection workflow for this template. |
| `DERIVED_FROM` | `Claim` | `ClaimTemplate` | Claim instantiated from (and governed by) this template. |
| `PARENT_OF` | `ClaimTemplate` | `ClaimTemplate` | Taxonomy / inheritance hierarchy between templates. |
| `SUPERSEDES` | `ClaimTemplate` | `ClaimTemplate` | Immutable version chain when a template is revised. |

All four edge names (`USES_WORKFLOW`, `DERIVED_FROM`, `PARENT_OF`, `SUPERSEDES`) already exist in both Neo4j and `LADYBUG_EDGE_TYPES`.

### Step 2 Neo4j & LadybugDB Parity Checklist
When seeding `ClaimTemplate` in Step 2, update:
- `src/graph/seed-types.ts`: add `CLAIM_TEMPLATE_TYPE`, `SEED_TYPES` entry, `SEED_DOMAINS` entry (`"Epistemic"`), `SEED_EDGES` entries, and add-only optional attributes on `Claim`, `Check`, and `Evidence`.
- `src/graph/schema-seed.ts` & `src/graph/ladybug/registry.ts`: verify `ClaimTemplate` seeds cleanly in the `Epistemic` domain on both engines.
- Neo4j schema count tests (if any Strut-domain counts change): `src/graph/vein-migration.test.ts`, `src/graph/search.test.ts`, `src/steps/lib/graph/graph-steps.test.ts`, `src/graph/seed-types.test.ts`, `src/graph/schema-seed.test.ts`, `src/graph/ladybug/registry.test.ts`.

---

## 5. Declarative `collection_stages` Schema

`ClaimTemplate.collection_stages` is a JSON array of stage descriptors evaluated by `verify.ts` and the delayed-stage scheduler *before* invoking the collector workflow:

```ts
interface CollectionStage {
  /** Unique stage identifier within the template (e.g. "immediate-exec", "day-7-drift"). */
  stage: string;
  /** Evidence kind produced by this stage. */
  evidence_kind: "literal_immediate" | "synthetic_ui" | "model_judged" | "human_feedback" | "delayed_derived";
  /** When this stage fires: immediate | on_change | delayed | manual. */
  trigger: "immediate" | "on_change" | "delayed" | "manual";
  /** Hours to wait after the subject event before running (default 0; must be > 0 when trigger === "delayed"). */
  delay_hours: number;
  /** Optional observation window length in hours (e.g. 24, 168, 720). */
  window_hours?: number;
  /** Estimated USD cost per execution (default 0). */
  estimated_cost_usd: number;
  /** Expected error/flakiness margin in [0, 1] (default 0). */
  reliability_error_bar: number;
  /** Optional minimum aggregate downside USD required to run this stage. */
  min_impact_usd?: number;
  /** Optional static inputs merged into the collector workflow input for this stage. */
  workflow_input?: Record<string, unknown>;
}
```

Invariants enforced by `collectionStagesSchema`:
- Stage names are unique within a template.
- A stage with `trigger: "delayed"` must declare `delay_hours > 0`.
- `estimated_cost_usd >= 0`, `delay_hours >= 0`, `reliability_error_bar` in `[0, 1]`.

---

## 6. `StrutWorkflow` Collector Contract (Backwards-Compatible)

### Input passed to the linked `StrutWorkflow`

```ts
interface CollectorWorkflowInput {
  claim: {
    id: string;
    text: string;
    claim_type?: ClaimType;
    impact_total_usd?: number;
    impact_tier?: ImpactTier;
    evidence_budget_usd?: number;
  };
  subject: {
    kind: "step" | "workflow" | "job" | "concept" | "app" | "node";
    name: string;
    version?: string;
  };
  stage: {
    stage: string;
    evidence_kind: EvidenceKind;
    trigger: StageTrigger;
    delay_hours: number;
    window_hours?: number;
    estimated_cost_usd: number;
    reliability_error_bar: number;
  };
  /** Remaining evidence budget in USD, or null when the claim is uncapped (legacy). */
  budgetRemainingUsd: number | null;
  /** Subject-specific payload (run output/input/params, job dir/urls, publish source, window bounds). */
  context?: Record<string, unknown>;
}
```

### Output accepted by `verify.ts`

`normalizeCollectorOutput` preserves 100% compatibility with existing single-check outputs while supporting multi-evidence collector workflows:

1. **Multi-evidence list (new)**:
   ```json
   {
     "evidence": [
       {
         "supports": true,
         "evidence_kind": "literal_immediate",
         "content": "Exit 0: schema validation passed",
         "collection_cost_usd": 0,
         "confidence_interval": 0
       },
       {
         "supports": false,
         "evidence_kind": "model_judged",
         "content": "Output omitted required citation",
         "asserted": true,
         "collection_cost_usd": 0.014,
         "confidence_interval": 0.15,
         "locator": { "path": "report.md" }
       }
     ]
   }
   ```
   - An empty `evidence: []` is treated as `cannot-run` (`"the collector returned an empty evidence list"`), never as a silent pass.
   - Each entry produces its own `Evidence` node linked via `Claim -[:EVIDENCED_BY]-> Evidence`, `Evidence -[:PRODUCED_BY]-> Check`, and `Evidence -[:HAS_SOURCE]-> StrutRun`.
   - Any entry with `supports: false` refutes the claim.
2. **Single verdict (existing)**: `{ supports, content, locator?, asserted?, evidence_kind?, collection_cost_usd?, confidence_interval? }` (directly on output, or under `object`, `json`, or `exec` stdout JSON) — normalized to a single-element `evidence` array.
3. **Explicit skip (existing)**: `{ notEvaluated: "<reason>" }` — `cannot-run`; writes no evidence.
4. **Bare `exec` (existing)**: exit 0 → single `supports: true` (`literal_immediate`), non-zero (except 126/127) → single `supports: false`, 126/127 or signal → `cannot-run`.

---

## 7. Pre-Run Impact Gate

Evidence collection never spends more than the aggregate downside of a claim being wrong.

### Tier Defaults (USD)
| `impact_tier` | Default `aggregate_downside_usd` | Default `evidence_budget_usd` (`budget_ratio = 0.10`) |
| --- | --- | --- |
| `low` | `$1` | `$0.10` |
| `medium` | `$25` | `$2.50` |
| `high` | `$500` | `$50.00` |
| `critical` | `$10,000` | `$1,000.00` |

### Formula
```text
aggregate_downside_usd = claim.impact_total_usd
                      ?? (claim.impact_unit_usd * claim.impact_frequency)
                      ?? TIER_DEFAULT[claim.impact_tier ?? template.default_impact_tier]
                      ?? null (legacy uncapped)

evidence_budget_usd    = claim.evidence_budget_usd
                      ?? (aggregate_downside_usd != null ? aggregate_downside_usd * (template.budget_ratio ?? 0.10) : null)
```

### Gate Decision (`evaluateImpactGate`)
1. **Free checks always run**: if `stage.estimated_cost_usd === 0`, the gate allows execution regardless of downside (a `$0.01` claim still runs free `exec` checks).
2. **Minimum impact threshold**: if `aggregate_downside_usd !== null` and `stage.min_impact_usd !== undefined` and `aggregate_downside_usd < stage.min_impact_usd`, skip with `reason: "below_min_impact"`.
3. **Budget cap**: if `evidence_budget_usd !== null` and `cumulative_spent_usd + stage.estimated_cost_usd > evidence_budget_usd`, skip with `reason: "budget_exceeded"`.
4. **Allowed**: run the stage with `budgetRemainingUsd = evidence_budget_usd !== null ? Math.max(0, evidence_budget_usd - cumulative_spent_usd) : null`.

---

## 8. Delayed-Stage Scheduler Design

In-memory `wait` steps do not survive server restarts and cannot hold 24h, 7d, or 30d observation windows. Instead, delayed stages are persisted in the graph using Strut's existing `Evidence` (`evidence_status: "planned"`) mechanism — requiring **zero new node types** and **zero new edge types**:

1. **Enqueue on immediate verify**: When a verify pass finishes for `(claim, subject, version)` and the claim's `ClaimTemplate` declares one or more stages with `trigger: "delayed"` (`delay_hours > 0`):
   - Compute `dueAt = baseAt + stage.delay_hours * 3_600_000` and observation window `[windowStart, dueAt]` (where `windowStart = dueAt - (stage.window_hours ?? stage.delay_hours) * 3_600_000`).
   - Write a deterministic planned `Evidence` node (`id = delayedStageEvidenceId(claim.id, version, stage.stage)`), with `evidence_status: "planned"`, `evidence_kind: stage.evidence_kind`, `observed_at: dueAt`, and `description` recording the stage metadata (`stage`, `windowStart`, `dueAt`, `subject`).
   - Idempotency: re-verifying the same `(claim, subject, version)` hits the same deterministic `Evidence` ID and does not duplicate scheduled work.
2. **Periodic sweep**: A lightweight scheduler tick (or system automation) queries planned `Evidence` nodes whose `observed_at <= now` and whose `Claim` is active (not retired/superseded):
   - Re-evaluates `evaluateImpactGate` using the claim's current cumulative evidence spend.
   - If gated out, marks the planned `Evidence` node superseded/skipped with the gate reason (never re-fires).
   - If allowed, invokes the template's `USES_WORKFLOW` collector with `{ claim, subject, stage, budgetRemainingUsd, context: { windowStart, windowEnd: dueAt } }`.
   - Records the returned `evidence[]` entries as `evidence_status: "collected"`, closing the planned slot.
3. **Restart safety**: All due timestamps live in the graph, so restarts neither lose pending 7d/30d checks nor double-fire already collected stages.
