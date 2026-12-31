import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegistry } from "./steps/registry.js";
import { validateWorkflowYaml } from "./validate.js";
import { flowFromYaml } from "./workspace.js";
import { runWorkflow } from "./runner.js";
import { MemoryRunStore } from "./store.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { testBackends } from "./graph/test-util.js";
import type { GraphBackend } from "./graph/backend.js";
import {
  CLAIM_TEMPLATE_TYPE,
  CLAIM_TYPES,
  EVIDENCE_KINDS,
  claimTemplateNodeSchema,
  collectorWorkflowOutputSchema,
  computeAggregateDownsideUsd,
  computeDelayedStageSchedule,
  computeEvidenceBudgetUsd,
  evaluateImpactGate,
  normalizeCollectorOutput,
  parseCollectionStages,
} from "./claim-templates.js";
import {
  CLAIM_TEMPLATE_CATEGORY,
  CLAIM_TEMPLATE_PUBLISHER,
  STARTER_CLAIM_TEMPLATES,
  readCollectorWorkflowYaml,
  seedClaimTemplates,
} from "./claim-templates-seed.js";
import { createStrut } from "./createStrut.js";
import { LadybugBackend } from "./graph/ladybug/backend.js";

describe("starter ClaimTemplate definitions and collector workflows", () => {
  it("defines six starter templates covering all ClaimTypes and all EvidenceKinds", () => {
    assert.equal(STARTER_CLAIM_TEMPLATES.length, 6);

    const claimTypes = new Set(STARTER_CLAIM_TEMPLATES.map((t) => t.claim_type));
    assert.deepEqual([...claimTypes].sort(), [...CLAIM_TYPES].sort());

    const ids = new Set(STARTER_CLAIM_TEMPLATES.map((t) => t.id));
    assert.equal(ids.size, 6, "starter template IDs must be unique");

    const workflows = new Set(STARTER_CLAIM_TEMPLATES.map((t) => t.workflow));
    assert.equal(workflows.size, 6, "starter collector workflows must be unique");

    const coveredKinds = new Set<string>();
    for (const tpl of STARTER_CLAIM_TEMPLATES) {
      const parsed = claimTemplateNodeSchema.parse({
        id: tpl.id,
        name: tpl.name,
        description: tpl.description,
        claim_type: tpl.claim_type,
        subject_kinds: [...tpl.subject_kinds],
        default_impact_tier: tpl.default_impact_tier,
        budget_ratio: tpl.budget_ratio,
        collection_stages: [...tpl.collection_stages],
        tinker_enabled: false,
        publisher: CLAIM_TEMPLATE_PUBLISHER,
      });
      assert.ok(parsed.collection_stages.length >= 1, `${tpl.id} has at least one stage`);
      for (const stage of parsed.collection_stages) coveredKinds.add(stage.evidence_kind);
    }

    assert.deepEqual([...coveredKinds].sort(), [...EVIDENCE_KINDS].sort(), "all five evidence kinds are modeled");
  });

  it("enforces impact gating and delayed observation windows across starter templates", () => {
    const det = STARTER_CLAIM_TEMPLATES.find((t) => t.claim_type === "deterministic")!;
    const deliv = STARTER_CLAIM_TEMPLATES.find((t) => t.claim_type === "deliverable")!;
    const delayed = STARTER_CLAIM_TEMPLATES.find((t) => t.claim_type === "delayed_outcome")!;

    // Free deterministic stage runs even on a $0.01 claim.
    const pennyGate = evaluateImpactGate({
      aggregateDownsideUsd: 0.01,
      evidenceBudgetUsd: 0.001,
      cumulativeSpentUsd: 0,
      stage: det.collection_stages[0]!,
    });
    assert.equal(pennyGate.allowed, true);

    // Human review stage on deliverable is gated out on a $5 claim, allowed on default high ($500) tier.
    const humanStage = deliv.collection_stages.find((s) => s.evidence_kind === "human_feedback")!;
    assert.equal(
      evaluateImpactGate({
        aggregateDownsideUsd: 5,
        evidenceBudgetUsd: 0.5,
        cumulativeSpentUsd: 0,
        stage: humanStage,
      }).allowed,
      false,
    );
    const highDownside = computeAggregateDownsideUsd({}, deliv)!;
    const highBudget = computeEvidenceBudgetUsd({}, deliv)!;
    assert.equal(highDownside, 500);
    assert.equal(highBudget, 50);
    assert.equal(
      evaluateImpactGate({
        aggregateDownsideUsd: highDownside,
        evidenceBudgetUsd: highBudget,
        cumulativeSpentUsd: 0.02,
        stage: humanStage,
      }).allowed,
      true,
    );

    // Delayed outcome stages compute +24h and +7d schedules cleanly.
    const baseIso = "2026-12-31T00:00:00.000Z";
    const day1 = computeDelayedStageSchedule(baseIso, delayed.collection_stages[0]!)!;
    const day7 = computeDelayedStageSchedule(baseIso, delayed.collection_stages[1]!)!;
    assert.equal(day1.dueAt, "2027-01-01T00:00:00.000Z");
    assert.equal(day1.windowStart, baseIso);
    assert.equal(day7.dueAt, "2027-01-07T00:00:00.000Z");
    assert.equal(day7.windowStart, baseIso);
  });

  it("all six collector workflow YAMLs validate cleanly against the built-in step registry", async () => {
    const registry = await createRegistry([]);
    for (const tpl of STARTER_CLAIM_TEMPLATES) {
      const yamlText = await readCollectorWorkflowYaml(tpl.workflow);
      const validation = validateWorkflowYaml(yamlText, { registry });
      assert.equal(validation.ok, true, `${tpl.workflow} failed validation: ${JSON.stringify(validation.errors, null, 2)}`);
      const flow = flowFromYaml(tpl.workflow, "v1", yamlText);
      assert.equal(flow.name, tpl.workflow);
      assert.notEqual(flow.sealed, true, `${tpl.workflow} should not be sealed`);
      for (const step of flow.steps) {
        assert.ok(
          !/^(meta|eval|gaia|harvey)\//.test(step.type),
          `${tpl.workflow} step ${step.id} must not use restricted step type ${step.type}`,
        );
      }
    }
  });

  it("collect-deterministic executes exec checks and returns notEvaluated when no target is supplied", async () => {
    const registry = await createRegistry([]);
    const yamlText = await readCollectorWorkflowYaml("collect-deterministic");
    const flow = flowFromYaml("collect-deterministic", "v1", yamlText);

    const passRun = await runWorkflow(flow, {
      claim: { id: "c1", text: "node exits 0", claim_type: "deterministic" },
      subject: { kind: "step", name: "example/step" },
      stage: STARTER_CLAIM_TEMPLATES[0]!.collection_stages[0]!,
      budgetRemainingUsd: 0.1,
      context: { cmd: "node", args: ["-e", "console.log('contract ok')"], cwd: process.cwd() },
    }, registry);
    assert.equal(passRun.status, "success");
    collectorWorkflowOutputSchema.parse(passRun.output);
    const normPass = normalizeCollectorOutput("subflow", passRun);
    assert.equal(normPass.kind, "evidence");
    if (normPass.kind === "evidence") {
      assert.equal(normPass.items.length, 1);
      assert.equal(normPass.items[0]!.supports, true);
      assert.equal(normPass.items[0]!.evidence_kind, "literal_immediate");
      assert.equal(normPass.items[0]!.collection_cost_usd, 0);
      assert.equal(normPass.items[0]!.confidence_interval, 0);
      assert.match(normPass.items[0]!.content, /contract ok/);
    }

    const skipRun = await runWorkflow(flow, {
      claim: { id: "c1", text: "missing target", claim_type: "deterministic" },
      subject: { kind: "step", name: "example/step" },
      stage: STARTER_CLAIM_TEMPLATES[0]!.collection_stages[0]!,
      budgetRemainingUsd: 0.1,
      context: {},
    }, registry);
    assert.equal(skipRun.status, "success");
    collectorWorkflowOutputSchema.parse(skipRun.output);
    const normSkip = normalizeCollectorOutput("subflow", skipRun);
    assert.equal(normSkip.kind, "cannot-run");
  });

  it("collect-deliverable emits human_feedback evidence for reviewer verdicts and defers open human stages", async () => {
    const registry = await createRegistry([]);
    const yamlText = await readCollectorWorkflowYaml("collect-deliverable");
    const flow = flowFromYaml("collect-deliverable", "v1", yamlText);
    const delivTpl = STARTER_CLAIM_TEMPLATES.find((t) => t.claim_type === "deliverable")!;
    const humanStage = delivTpl.collection_stages.find((s) => s.evidence_kind === "human_feedback")!;

    const verdictRun = await runWorkflow(flow, {
      claim: { id: "c2", text: "PR satisfies design", claim_type: "deliverable" },
      subject: { kind: "job", name: "job-1" },
      stage: humanStage,
      budgetRemainingUsd: 50,
      context: { verdict: { supports: true, content: "Reviewed and approved on PR #42" } },
    }, registry);
    assert.equal(verdictRun.status, "success");
    collectorWorkflowOutputSchema.parse(verdictRun.output);
    const normVerdict = normalizeCollectorOutput("subflow", verdictRun);
    assert.equal(normVerdict.kind, "evidence");
    if (normVerdict.kind === "evidence") {
      assert.equal(normVerdict.items[0]!.supports, true);
      assert.equal(normVerdict.items[0]!.evidence_kind, "human_feedback");
      assert.equal(normVerdict.items[0]!.confidence_interval, 0.05);
    }

    const pendingRun = await runWorkflow(flow, {
      claim: { id: "c2", text: "PR satisfies design", claim_type: "deliverable" },
      subject: { kind: "job", name: "job-1" },
      stage: humanStage,
      budgetRemainingUsd: 50,
      context: {},
    }, registry);
    assert.equal(pendingRun.status, "success");
    const normPending = normalizeCollectorOutput("subflow", pendingRun);
    assert.equal(normPending.kind, "cannot-run");
  });

  it("all six starter collector workflows return notEvaluated when invoked without a target context", async () => {
    const registry = await createRegistry([]);
    for (const tpl of STARTER_CLAIM_TEMPLATES) {
      const yamlText = await readCollectorWorkflowYaml(tpl.workflow);
      const flow = flowFromYaml(tpl.workflow, "v1", yamlText);
      const run = await runWorkflow(flow, {
        claim: { id: `c-${tpl.claim_type}`, text: "requires context", claim_type: tpl.claim_type },
        subject: { kind: "workflow", name: "sample" },
        stage: tpl.collection_stages[0]!,
        budgetRemainingUsd: 1,
        context: {},
      }, registry);
      assert.equal(run.status, "success", `${tpl.workflow} run failed: ${run.error?.message}`);
      collectorWorkflowOutputSchema.parse(run.output);
      const norm = normalizeCollectorOutput("subflow", run);
      assert.equal(norm.kind, "cannot-run", `${tpl.workflow} must return notEvaluated on empty context`);
    }
  });
});

for (const tb of testBackends()) {
  describe(`seedClaimTemplates graph seeding (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;
    let ws: GraphWorkspaceStore;

    before(async () => {
      b = await tb.open();
      await tb.wipe(b);
      if (b.kind === "neo4j") await seedStrutDomain(b);
      ws = new GraphWorkspaceStore(b);
    });

    after(async () => {
      await tb.close(b);
    });

    it("seeds all six ClaimTemplate nodes linked via USES_WORKFLOW to versioned collector StrutWorkflows idempotently", async () => {
      const first = await seedClaimTemplates(ws, b);
      assert.equal(first.length, 6);
      for (const item of first) {
        assert.equal(item.action, "seeded", `${item.id}: ${item.error}`);
        assert.ok(item.templateRefId, `${item.id} has templateRefId`);
        assert.ok(item.workflowRefId, `${item.id} has workflowRefId`);
        assert.equal(item.workflowChanged, true);
        assert.equal(item.edgeCreated, true);

        const meta = await ws.getWorkflowMetadata(item.workflow);
        assert.ok(meta, `workflow ${item.workflow} published`);
        assert.equal(meta.category, CLAIM_TEMPLATE_CATEGORY);

        // Verify USES_WORKFLOW edge from ClaimTemplate -> StrutWorkflow
        const wfNeighbors = await b.reader.neighbors(item.templateRefId!, {
          edge_types: ["USES_WORKFLOW"],
          direction: "forward",
        });
        assert.equal(wfNeighbors.edges.length, 1, `${item.id} has exactly one USES_WORKFLOW target`);
        assert.equal(wfNeighbors.edges[0]!.target, item.workflowRefId);
        const wfNode = wfNeighbors.nodes.find((n) => n.ref_id === item.workflowRefId);
        assert.ok(wfNode);
        assert.equal(wfNode.node_type, "StrutWorkflow");
        assert.equal(wfNode.properties["name"], item.workflow);

        // Verify stored collection_stages parse cleanly
        const tplNode = await b.reader.getNode(item.templateRefId!);
        assert.ok(tplNode);
        assert.equal(tplNode.node_type, CLAIM_TEMPLATE_TYPE);
        assert.equal(tplNode.properties["claim_type"], item.claim_type);
        const stages = parseCollectionStages(tplNode.properties["collection_stages"] as string);
        assert.ok(stages.length >= 1);
      }

      // Second boot is 100% idempotent: same ref_ids, no duplicate edges, no new workflow versions.
      const second = await seedClaimTemplates(ws, b);
      assert.equal(second.length, 6);
      for (let i = 0; i < first.length; i++) {
        assert.equal(second[i]!.action, "seeded");
        assert.equal(second[i]!.templateRefId, first[i]!.templateRefId);
        assert.equal(second[i]!.workflowRefId, first[i]!.workflowRefId);
        assert.equal(second[i]!.workflowChanged, false);
        assert.equal(second[i]!.edgeCreated, false);
      }
    });

    it("does not overwrite a ClaimTemplate created by a different publisher", async () => {
      const custom = await b.nodes.write(
        {
          type: CLAIM_TEMPLATE_TYPE,
          data: {
            id: "starter-custom-owned",
            name: "User Custom Template",
            claim_type: "deterministic",
            publisher: "alice",
          },
        },
        "upsert",
      );

      const res = await seedClaimTemplates(ws, b, [
        { ...STARTER_CLAIM_TEMPLATES[0]!, id: "starter-custom-owned", name: "Should Not Overwrite" },
      ]);
      assert.equal(res[0]!.action, "skipped");
      const afterNode = await b.reader.getNode(custom.ref_id);
      assert.equal(afterNode?.properties["name"], "User Custom Template");
      assert.equal(afterNode?.properties["publisher"], "alice");
    });
    it("createStrut seeds starter ClaimTemplates on boot by default and respects claimTemplates: false", async () => {
      await tb.wipe(b);
      if (b.kind === "neo4j") await seedStrutDomain(b);
      const wsOff = new GraphWorkspaceStore(b);
      const strutOff = await createStrut({
        workspace: wsOff,
        store: new MemoryRunStore(),
        claimTemplates: false,
        concepts: false,
        browserWorkflows: false,
        journeyWorkflows: false,
        privacyWorkflows: false,
        mediaWorkflows: false,
        systemWorkflows: false,
        job: false,
        orchestrator: false,
        builder: false,
        views: false,
        jamie: false,
        knowledge: false,
        earnings: false,
      });
      const d = b.dialect;
      const beforeRows = await b.query(
        `MATCH ${d.node("t", CLAIM_TEMPLATE_TYPE, { namespace: "$ns" })} WHERE ${d.live("t")} RETURN t.id AS id`,
        { ns: b.namespace },
      );
      assert.equal(beforeRows.length, 0, "claimTemplates: false skips seeding");
      await strutOff.close();

      const wsOn = new GraphWorkspaceStore(b);
      const strutOn = await createStrut({
        workspace: wsOn,
        store: new MemoryRunStore(),
        concepts: false,
        browserWorkflows: false,
        journeyWorkflows: false,
        privacyWorkflows: false,
        mediaWorkflows: false,
        systemWorkflows: false,
        job: false,
        orchestrator: false,
        builder: false,
        views: false,
        jamie: false,
        knowledge: false,
        earnings: false,
      });

      const rows = await b.query(
        `MATCH ${d.node("t", CLAIM_TEMPLATE_TYPE, { namespace: "$ns" })}-[:USES_WORKFLOW]->${d.node("w", "StrutWorkflow", { namespace: "$ns" })} WHERE ${d.live("t")} AND ${d.live("w")} RETURN t.id AS id, w.name AS wf`,
        { ns: b.namespace },
      );
      assert.equal(rows.length, 6);
      assert.deepEqual(
        rows.map((r) => `${r["id"]}:${r["wf"]}`).sort(),
        STARTER_CLAIM_TEMPLATES.map((t) => `${t.id}:${t.workflow}`).sort(),
      );
      await strutOn.close();
    });
  });
}
