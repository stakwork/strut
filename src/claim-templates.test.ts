import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CLAIM_TEMPLATE_ATTRIBUTES,
  CLAIM_TEMPLATE_DOMAIN,
  CLAIM_TEMPLATE_KEY_SPEC,
  CLAIM_TEMPLATE_REUSED_EDGES,
  CLAIM_TEMPLATE_TYPE,
  CLAIM_EXTENSION_ATTRIBUTES,
  CHECK_EXTENSION_ATTRIBUTES,
  EVIDENCE_EXTENSION_ATTRIBUTES,
  DEFAULT_BUDGET_RATIO,
  claimTemplateNodeSchema,
  collectionStagesSchema,
  collectorWorkflowInputSchema,
  computeAggregateDownsideUsd,
  computeDelayedStageSchedule,
  computeEvidenceBudgetUsd,
  delayedStageEvidenceId,
  evaluateImpactGate,
  normalizeCollectorOutput,
  parseCollectionStages,
} from "./claim-templates.js";

describe("ClaimTemplate schema & reused edges", () => {
  it("locks the Epistemic ClaimTemplate schema and add-only optional extensions", () => {
    assert.equal(CLAIM_TEMPLATE_TYPE, "ClaimTemplate");
    assert.equal(CLAIM_TEMPLATE_KEY_SPEC, "claimtemplate-id");
    assert.equal(CLAIM_TEMPLATE_DOMAIN, "Epistemic");
    assert.equal(CLAIM_TEMPLATE_ATTRIBUTES.id, "string");
    assert.equal(CLAIM_TEMPLATE_ATTRIBUTES.claim_type, "string");
    assert.equal(CLAIM_TEMPLATE_ATTRIBUTES.collection_stages, "?string");
    assert.equal(CLAIM_TEMPLATE_ATTRIBUTES.tinker_enabled, "?boolean");
    assert.equal(CLAIM_TEMPLATE_ATTRIBUTES.tinker_model_id, "?string");
    assert.equal(CLAIM_TEMPLATE_ATTRIBUTES.retired_at, "?datetime");

    for (const [k, t] of Object.entries({
      ...CLAIM_EXTENSION_ATTRIBUTES,
      ...CHECK_EXTENSION_ATTRIBUTES,
      ...EVIDENCE_EXTENSION_ATTRIBUTES,
    })) {
      assert.ok(t.startsWith("?"), `extension attribute ${k} must be optional, got ${t}`);
    }
  });

  it("reuses only existing generic graph edges with zero new edge types", () => {
    const allowed = new Set(["USES_WORKFLOW", "DERIVED_FROM", "PARENT_OF", "SUPERSEDES"]);
    assert.equal(CLAIM_TEMPLATE_REUSED_EDGES.length, 4);
    for (const e of CLAIM_TEMPLATE_REUSED_EDGES) {
      assert.ok(allowed.has(e.edge), `unexpected edge type ${e.edge}`);
    }
    assert.ok(
      CLAIM_TEMPLATE_REUSED_EDGES.some(
        (e) => e.edge === "USES_WORKFLOW" && e.source === "ClaimTemplate" && e.target === "StrutWorkflow",
      ),
    );
    assert.ok(
      CLAIM_TEMPLATE_REUSED_EDGES.some(
        (e) => e.edge === "DERIVED_FROM" && e.source === "Claim" && e.target === "ClaimTemplate",
      ),
    );
  });

  it("validates a ClaimTemplate node and enforces collection_stages invariants", () => {
    const valid = claimTemplateNodeSchema.parse({
      id: "deterministic-contract",
      name: "Deterministic Contract",
      claim_type: "deterministic",
      subject_kinds: ["StrutWorkflow", "StrutStep"],
      default_impact_tier: "medium",
      collection_stages: [
        {
          stage: "immediate-exec",
          evidence_kind: "literal_immediate",
          trigger: "immediate",
          delay_hours: 0,
          estimated_cost_usd: 0,
          reliability_error_bar: 0,
        },
        {
          stage: "day-7-drift",
          evidence_kind: "delayed_derived",
          trigger: "delayed",
          delay_hours: 168,
          window_hours: 168,
          estimated_cost_usd: 0.05,
          reliability_error_bar: 0.05,
        },
      ],
    });
    assert.equal(valid.budget_ratio, DEFAULT_BUDGET_RATIO);
    assert.equal(valid.tinker_enabled, false);
    assert.equal(valid.collection_stages.length, 2);

    // Delayed stage with delay_hours: 0 must fail.
    assert.throws(() =>
      collectionStagesSchema.parse([
        { stage: "bad-delay", evidence_kind: "delayed_derived", trigger: "delayed", delay_hours: 0 },
      ]),
    );

    // Duplicate stage names must fail.
    assert.throws(() =>
      collectionStagesSchema.parse([
        { stage: "dup", evidence_kind: "literal_immediate", trigger: "immediate" },
        { stage: "dup", evidence_kind: "model_judged", trigger: "on_change" },
      ]),
    );

    // JSON string parsing helper.
    const parsed = parseCollectionStages(JSON.stringify(valid.collection_stages));
    assert.equal(parsed.length, 2);
    assert.deepEqual(parseCollectionStages(null), []);
  });

  it("validates the collector StrutWorkflow input contract", () => {
    const input = collectorWorkflowInputSchema.parse({
      claim: { id: "c1", text: "GET /health returns 200", claim_type: "deterministic", impact_total_usd: 500 },
      subject: { kind: "workflow", name: "health-check", version: "v3" },
      stage: {
        stage: "immediate-exec",
        evidence_kind: "literal_immediate",
        trigger: "immediate",
        delay_hours: 0,
        estimated_cost_usd: 0,
        reliability_error_bar: 0,
      },
      budgetRemainingUsd: 50,
    });
    assert.equal(input.subject.name, "health-check");
    assert.equal(input.budgetRemainingUsd, 50);
  });
});

describe("Pre-run impact cost gate", () => {
  it("computes unit x frequency downside and tier fallback", () => {
    assert.equal(computeAggregateDownsideUsd({ impact_unit_usd: 0.01, impact_frequency: 1 }), 0.01);
    assert.equal(computeAggregateDownsideUsd({ impact_unit_usd: 0.01, impact_frequency: 1_000_000 }), 10_000);
    assert.equal(computeAggregateDownsideUsd({ impact_total_usd: 42, impact_unit_usd: 1, impact_frequency: 100 }), 42);
    assert.equal(computeAggregateDownsideUsd({ impact_tier: "high" }), 500);
    assert.equal(computeAggregateDownsideUsd({}, { default_impact_tier: "medium" }), 25);
    assert.equal(computeAggregateDownsideUsd({}), null);
  });

  it("computes evidence budget cap from downside x budget_ratio or explicit override", () => {
    assert.equal(computeEvidenceBudgetUsd({ impact_total_usd: 1000 }), 100);
    assert.equal(computeEvidenceBudgetUsd({ impact_total_usd: 1000 }, { budget_ratio: 0.25 }), 250);
    assert.equal(computeEvidenceBudgetUsd({ impact_total_usd: 1000, evidence_budget_usd: 15 }), 15);
    assert.equal(computeEvidenceBudgetUsd({}), null);
  });

  it("gates paid checks on one-off penny error while allowing free checks and high-volume claims", () => {
    const oneOffDownside = computeAggregateDownsideUsd({ impact_unit_usd: 0.01, impact_frequency: 1 })!;
    const oneOffBudget = computeEvidenceBudgetUsd({ impact_unit_usd: 0.01, impact_frequency: 1 })!;

    // Free deterministic check always runs.
    const freeDecision = evaluateImpactGate({
      aggregateDownsideUsd: oneOffDownside,
      evidenceBudgetUsd: oneOffBudget,
      cumulativeSpentUsd: 0,
      stage: { estimated_cost_usd: 0 },
    });
    assert.equal(freeDecision.allowed, true);

    // $1.00 paid check is gated out on $0.01 downside.
    const paidOneOff = evaluateImpactGate({
      aggregateDownsideUsd: oneOffDownside,
      evidenceBudgetUsd: oneOffBudget,
      cumulativeSpentUsd: 0,
      stage: { estimated_cost_usd: 1.0 },
    });
    assert.equal(paidOneOff.allowed, false);
    assert.equal(paidOneOff.reason, "budget_exceeded");

    // $1.00 paid check passes on $10,000 high-volume downside.
    const highVolDownside = computeAggregateDownsideUsd({ impact_unit_usd: 0.01, impact_frequency: 1_000_000 })!;
    const highVolBudget = computeEvidenceBudgetUsd({ impact_unit_usd: 0.01, impact_frequency: 1_000_000 })!;
    const paidHighVol = evaluateImpactGate({
      aggregateDownsideUsd: highVolDownside,
      evidenceBudgetUsd: highVolBudget,
      cumulativeSpentUsd: 0,
      stage: { estimated_cost_usd: 1.0 },
    });
    assert.equal(paidHighVol.allowed, true);
    assert.equal(paidHighVol.budgetRemainingUsd, 1000);

    // min_impact_usd gate.
    const belowMin = evaluateImpactGate({
      aggregateDownsideUsd: 25,
      evidenceBudgetUsd: 2.5,
      cumulativeSpentUsd: 0,
      stage: { estimated_cost_usd: 0.5, min_impact_usd: 100 },
    });
    assert.equal(belowMin.allowed, false);
    assert.equal(belowMin.reason, "below_min_impact");
  });
});

describe("Backwards-compatible collector output normalizer", () => {
  it("accepts multi-evidence evidence[] lists and rejects empty lists", () => {
    const multi = normalizeCollectorOutput("subflow", {
      status: "success",
      output: {
        evidence: [
          { supports: true, evidence_kind: "literal_immediate", content: "ok", collection_cost_usd: 0, confidence_interval: 0 },
          { supports: false, evidence_kind: "model_judged", content: "missing citation", asserted: true, collection_cost_usd: 0.02, confidence_interval: 0.15 },
        ],
      },
    });
    assert.equal(multi.kind, "evidence");
    if (multi.kind === "evidence") {
      assert.equal(multi.items.length, 2);
      assert.equal(multi.items[0].supports, true);
      assert.equal(multi.items[1].supports, false);
      assert.equal(multi.items[1].asserted, true);
      assert.equal(multi.items[1].collection_cost_usd, 0.02);
    }

    const empty = normalizeCollectorOutput("subflow", { status: "success", output: { evidence: [] } });
    assert.equal(empty.kind, "cannot-run");
  });

  it("stays backwards-compatible with single verdicts, notEvaluated, and bare exec", () => {
    const single = normalizeCollectorOutput("http/verify", {
      status: "success",
      output: { supports: true, content: "200 OK" },
    });
    assert.equal(single.kind, "evidence");
    if (single.kind === "evidence") assert.equal(single.items.length, 1);

    const skipped = normalizeCollectorOutput("subflow", {
      status: "success",
      output: { notEvaluated: "app did not boot" },
    });
    assert.equal(skipped.kind, "cannot-run");

    // It ran, and its claim is not about this subject: left out, or null as a template writes it.
    for (const output of [{ content: "wrote no plan" }, { supports: null, content: "asked for no plan" }, { object: { content: "wrote no plan" } }]) {
      assert.deepEqual(normalizeCollectorOutput("subflow", { status: "success", output }), { kind: "cannot-run", reason: "the check returned no { supports, content }", silent: true });
    }
    assert.equal("silent" in normalizeCollectorOutput("llm", { status: "success", output: { text: "looks fine" } }), false);

    const execOk = normalizeCollectorOutput("exec", {
      status: "success",
      output: { code: 0, stdout: "all green", stderr: "" },
    });
    assert.equal(execOk.kind, "evidence");
    if (execOk.kind === "evidence") {
      assert.equal(execOk.items[0].supports, true);
      assert.equal(execOk.items[0].evidence_kind, "literal_immediate");
    }

    const execMissing = normalizeCollectorOutput("exec", {
      status: "success",
      output: { code: 127, stdout: "", stderr: "command not found" },
    });
    assert.equal(execMissing.kind, "cannot-run");
  });
});

describe("Delayed-stage scheduler helpers", () => {
  it("computes deterministic IDs and due/window timestamps for delayed stages", () => {
    const id1 = delayedStageEvidenceId("claim1", "v2", "day-7-drift");
    const id2 = delayedStageEvidenceId("claim1", "v2", "day-7-drift");
    const id3 = delayedStageEvidenceId("claim1", "v2", "day-30-drift");
    assert.equal(id1, id2);
    assert.notEqual(id1, id3);

    const sched = computeDelayedStageSchedule("2026-12-01T00:00:00.000Z", {
      stage: "day-7-drift",
      trigger: "delayed",
      delay_hours: 168,
      window_hours: 24,
    });
    assert.deepEqual(sched, {
      stage: "day-7-drift",
      dueAt: "2026-12-08T00:00:00.000Z",
      windowStart: "2026-12-07T00:00:00.000Z",
      windowEnd: "2026-12-08T00:00:00.000Z",
    });

    assert.equal(
      computeDelayedStageSchedule("2026-12-01T00:00:00.000Z", {
        stage: "immediate-exec",
        trigger: "immediate",
        delay_hours: 0,
      }),
      null,
    );
  });
});
