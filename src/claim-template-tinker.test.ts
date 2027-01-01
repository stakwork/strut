import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  assessTemplateTinkerReadiness,
  buildTemplateDatasetLines,
  buildTemplateTinkerCandidateFix,
  exportTemplateDataset,
  isDeterministicCheck,
  isTemplateApplicableToSubject,
  normalizeWorkKind,
  resolveTemplateTinkerRouting,
  type TemplateDatasetSample,
} from "./claim-template-tinker.js";
import { CLAIM_TEMPLATE_TYPE } from "./claim-templates.js";
import { isolateCandidateFix } from "./candidate-fix.js";
import {
  proposeCauseFix,
  rollbackCauseFix,
} from "./cause-apply.js";
import { createStrut } from "./createStrut.js";
import { MASKED } from "./datasets.js";
import { runEpistemicLoop } from "./epistemic-loop.js";
import type { GraphBackend } from "./graph/backend.js";
import { deduplicateCauseRun } from "./graph/cause-dedup.js";
import { routeRootCause } from "./graph/cause-router.js";
import {
  CLAIM_EDGES,
  CLAIM_TYPE,
  CHECK_TYPE,
  ClaimsReader,
  EVIDENCE_TYPE,
  SEALED_CLAIMS_NAMESPACE,
  TESTCASE_TYPE,
  type ClaimTemplateRow,
} from "./graph/claims.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { testBackends } from "./graph/test-util.js";
import type { RecordedLoop } from "./model-calls.js";
import { decideProposal, proposalsCapability, proposalsRoot } from "./proposals.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";

function sampleLoop(run: string, content: string, at = 1_700_000_000_000): RecordedLoop {
  return {
    run,
    step: "solve",
    model: "anthropic/claude-sonnet-4-6",
    at,
    from: 1,
    system: "You are a precise assistant.",
    tools: [],
    messages: [
      { role: "user", content: "Solve the task." },
      { role: "assistant", content },
    ],
  };
}

// ── 1. Pure helpers: work kinds, deterministic checks, routing, dataset build ──

describe("claim-template-tinker pure contracts", () => {
  it("normalizes all generalized work kinds including operational package node types", () => {
    assert.equal(normalizeWorkKind("StrutWorkflow"), "workflow");
    assert.equal(normalizeWorkKind("workflow"), "workflow");
    assert.equal(normalizeWorkKind("StrutStep"), "step");
    assert.equal(normalizeWorkKind("tool"), "step");
    assert.equal(normalizeWorkKind("StrutApp"), "app");
    assert.equal(normalizeWorkKind("Concept"), "concept");
    assert.equal(normalizeWorkKind("StrutJob"), "job");
    assert.equal(normalizeWorkKind("node"), "node");
    assert.equal(normalizeWorkKind("DevOpsBox"), "node");
    assert.equal(normalizeWorkKind("Repository"), "node");
    assert.equal(normalizeWorkKind(""), null);

    assert.equal(
      isTemplateApplicableToSubject({ subject_kinds: ["StrutWorkflow", "StrutJob"] }, "workflow"),
      true,
    );
    assert.equal(
      isTemplateApplicableToSubject({ subject_kinds: ["StrutWorkflow", "StrutJob"] }, "job"),
      true,
    );
    assert.equal(
      isTemplateApplicableToSubject({ subject_kinds: ["StrutWorkflow", "StrutJob"] }, "Concept"),
      false,
    );
    assert.equal(
      isTemplateApplicableToSubject({ subject_kinds: ["node"] }, "DevOpsBox"),
      true,
    );
    assert.equal(isTemplateApplicableToSubject({}, "StrutApp"), true);
  });

  it("classifies deterministic observed checks vs model-judged and external checks", () => {
    assert.equal(isDeterministicCheck({ step_type: "exec", evidence_kind: "literal_immediate" }), true);
    assert.equal(isDeterministicCheck({ step_type: "http/verify" }), true);
    assert.equal(isDeterministicCheck({ step_type: "custom/validate-json" }), true);
    assert.equal(isDeterministicCheck({ step_type: "llm", evidence_kind: "model_judged" }), false);
    assert.equal(isDeterministicCheck({ step_type: "agent" }), false);
    assert.equal(isDeterministicCheck({ step_type: "exec", evidence_kind: "model_judged" }), false);
    assert.equal(isDeterministicCheck({ step_type: "exec", evidence_kind: "human_feedback" }), false);
    assert.equal(isDeterministicCheck({ step_type: undefined }), false);
    assert.equal(isDeterministicCheck({ step_type: "exec", retired_at: 12345 }), false);
  });

  it("enforces opt-in, scope, sealed boundary, and high reasoning for narrow Tinker routing", () => {
    const tpl: ClaimTemplateRow = {
      ref_id: "tpl-ref-1",
      id: "tpl-sql-contract",
      name: "SQL Contract",
      claim_type: "deterministic",
      subject_kinds: ["StrutWorkflow", "StrutStep"],
      collection_stages: [],
      tinker_enabled: true,
      tinker_model_id: "tinker/Qwen/Qwen3-32B;tinker://ckpt-sql-v1",
      workflow: "sql-generator",
    };

    // Default off when optIn is false
    assert.deepEqual(
      resolveTemplateTinkerRouting({ template: tpl, optIn: false, workflow: "sql-generator" }),
      { routed: false, reason: "opt_in_required" },
    );

    // Sealed namespace always refused
    assert.deepEqual(
      resolveTemplateTinkerRouting({
        template: tpl,
        optIn: true,
        workflow: "sql-generator",
        namespace: SEALED_CLAIMS_NAMESPACE,
      }),
      { routed: false, reason: "sealed_namespace" },
    );

    // Retired or disabled templates refused
    assert.deepEqual(
      resolveTemplateTinkerRouting({
        template: { ...tpl, retired_at: 1700000000 },
        optIn: true,
        workflow: "sql-generator",
      }),
      { routed: false, reason: "template_inactive" },
    );
    assert.deepEqual(
      resolveTemplateTinkerRouting({
        template: { ...tpl, tinker_enabled: false },
        optIn: true,
        workflow: "sql-generator",
      }),
      { routed: false, reason: "tinker_disabled" },
    );
    assert.deepEqual(
      resolveTemplateTinkerRouting({
        template: { ...tpl, tinker_model_id: "   " },
        optIn: true,
        workflow: "sql-generator",
      }),
      { routed: false, reason: "no_tinker_model_id" },
    );

    // Out-of-scope workflow or subjectKind refused (never bleeds into orchestrator or unrelated jobs)
    assert.deepEqual(
      resolveTemplateTinkerRouting({
        template: tpl,
        optIn: true,
        workflow: "orchestrator",
      }),
      { routed: false, reason: "out_of_template_scope" },
    );
    assert.deepEqual(
      resolveTemplateTinkerRouting({
        template: tpl,
        optIn: true,
        workflow: "sql-generator",
        subjectKind: "Concept",
      }),
      { routed: false, reason: "out_of_template_scope" },
    );

    // Matching opt-in work routes to narrow Tinker checkpoint with reasoning: "high"
    assert.deepEqual(
      resolveTemplateTinkerRouting({
        template: tpl,
        optIn: true,
        workflow: "sql-generator",
        subjectKind: "workflow",
      }),
      {
        routed: true,
        model: "tinker/Qwen/Qwen3-32B;tinker://ckpt-sql-v1",
        reasoning: "high",
        template_id: "tpl-sql-contract",
        claim_type: "deterministic",
      },
    );
  });

  it("exports only non-sealed passing deterministic samples, holds whole samples out, and masks secrets", () => {
    const samples: TemplateDatasetSample[] = [
      {
        run: "run-pass-1",
        case: "case-a",
        arm: "main",
        loops: [sampleLoop("run-pass-1", "Answer using SUPER_SECRET_VALUE_12345 and sk-ant-abcdefghijklmnopqrstuv")],
        claimIds: ["claim-1"],
        deterministicChecks: 2,
        passed: true,
      },
      {
        run: "run-pass-2",
        case: "case-b",
        arm: "main",
        loops: [sampleLoop("run-pass-2", "Clean answer 2")],
        claimIds: ["claim-1", "claim-2"],
        deterministicChecks: 1,
        passed: true,
      },
      {
        run: "run-sealed",
        case: "case-s",
        arm: "main",
        loops: [sampleLoop("run-sealed", "Hidden eval")],
        claimIds: ["claim-sealed"],
        deterministicChecks: 1,
        passed: true,
        sealed: true,
      },
      {
        run: "run-failed",
        case: "case-f",
        arm: "main",
        loops: [sampleLoop("run-failed", "Wrong answer")],
        claimIds: ["claim-1"],
        deterministicChecks: 1,
        passed: false,
      },
      {
        run: "run-llm-only",
        case: "case-j",
        arm: "main",
        loops: [sampleLoop("run-llm-only", "Only LLM judged")],
        claimIds: ["claim-1"],
        deterministicChecks: 0,
        passed: true,
      },
      {
        run: "run-no-calls",
        case: "case-n",
        arm: "main",
        loops: [],
        claimIds: ["claim-1"],
        deterministicChecks: 1,
        passed: true,
      },
    ];

    const { lines, summary } = buildTemplateDatasetLines({
      template: { id: "tpl-sql-contract", claim_type: "deterministic" },
      samples,
      holdOut: 1,
      secretValues: ["SUPER_SECRET_VALUE_12345"],
      by: "test-actor",
    });

    assert.equal(summary.template_id, "tpl-sql-contract");
    assert.equal(summary.samples, 2);
    assert.equal(summary.heldOut, 1);
    assert.equal(summary.conversations, 2);
    assert.equal(summary.testCases, 2);
    assert.equal(summary.deterministicChecks, 3);
    assert.deepEqual(summary.left, {
      sealed: 1,
      failed: 1,
      nonDeterministic: 1,
      unrecorded: 1,
    });

    const splits = lines.map((l) => l.split).sort();
    assert.deepEqual(splits, ["test", "train"]);

    const line1 = lines.find((l) => l.sample === "run-pass-1")!;
    assert.equal(line1.template_id, "tpl-sql-contract");
    assert.equal(line1.claim_type, "deterministic");
    assert.deepEqual(line1.claim_ids, ["claim-1"]);
    assert.equal(line1.deterministic_checks, 2);
    assert.equal(line1.reward, 1);
    const assistantMsg = line1.messages.find((m) => m.role === "assistant")!;
    assert.ok(!assistantMsg.content.includes("SUPER_SECRET_VALUE_12345"));
    assert.ok(!assistantMsg.content.includes("sk-ant-abcdefghijklmnopqrstuv"));
    assert.ok(assistantMsg.content.includes(MASKED));
  });
});

// ── 2. Graph-backed integration: ClaimsReader, readiness, dataset export, Branch+Approval+Rollback, generalized loop ──

for (const tb of testBackends()) {
  describe(`ClaimTemplate generalized loop & narrow Tinker routing (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;
    let ws: GraphWorkspaceStore;
    let reader: ClaimsReader;
    let dataDir: string;

    before(async () => {
      b = await tb.open();
      await tb.wipe(b);
      if (b.kind === "neo4j") await seedStrutDomain(b);
      ws = new GraphWorkspaceStore(b);
      reader = new ClaimsReader(b);
      dataDir = await mkdtemp(join(tmpdir(), "strut-tpl-tinker-"));
    });

    after(async () => {
      await tb.close(b);
      await rm(dataDir, { recursive: true, force: true });
    });

    it("reads ClaimTemplates, assesses Tinker readiness excluding sealed claims, and exports JSONL dataset", async () => {
      const wfYaml = [
        "name: invoice-extract",
        "params:",
        "  model: anthropic/claude-sonnet-4-6",
        "  reasoning: medium",
        "steps:",
        "  - id: out",
        "    type: pack",
        "    config:",
        "      ok: true",
      ].join("\n");
      await ws.publishWorkflowByContent("invoice-extract", wfYaml, "Extract invoice fields");

      const wfNode = await b.nodes.write(
        { type: "StrutWorkflow", data: { name: "invoice-extract" } },
        "upsert",
        { namespace: b.namespace },
      );

      const tplNode = await b.nodes.write(
        {
          type: CLAIM_TEMPLATE_TYPE,
          data: {
            id: "tpl-invoice-contract",
            name: "Invoice Contract",
            description: "Deterministic JSON schema contract for invoice extraction",
            claim_type: "deterministic",
            subject_kinds: JSON.stringify(["StrutWorkflow", "StrutJob"]),
            default_impact_tier: "medium",
            budget_ratio: 0.1,
            tinker_enabled: false,
            publisher: "test",
          },
        },
        "upsert",
        { namespace: b.namespace },
      );
      await b.edges.write({
        edge: CLAIM_EDGES.USES_WORKFLOW,
        source_ref_id: tplNode.ref_id,
        target_ref_id: wfNode.ref_id,
      });

      // Active non-sealed Claim derived from the template
      const claimNode = await b.nodes.write(
        {
          type: CLAIM_TYPE,
          data: {
            id: "claim-inv-1",
            name: "invoice-extract outputs valid JSON",
            claim_text: "invoice-extract outputs valid JSON",
            claim_type: "deterministic",
          },
        },
        "upsert",
        { namespace: b.namespace },
      );
      await b.edges.write({
        edge: CLAIM_EDGES.DERIVED_FROM,
        source_ref_id: claimNode.ref_id,
        target_ref_id: tplNode.ref_id,
      });
      await b.edges.write({
        edge: CLAIM_EDGES.ABOUT,
        source_ref_id: claimNode.ref_id,
        target_ref_id: wfNode.ref_id,
      });

      // Sealed Claim derived from the template (must NEVER leak!)
      const sealedClaim = await b.nodes.write(
        {
          type: CLAIM_TYPE,
          data: {
            id: "claim-inv-sealed",
            name: "hidden sealed claim",
            claim_text: "hidden sealed claim",
          },
        },
        "upsert",
        { namespace: SEALED_CLAIMS_NAMESPACE },
      );
      await b.edges.write({
        edge: CLAIM_EDGES.DERIVED_FROM,
        source_ref_id: sealedClaim.ref_id,
        target_ref_id: tplNode.ref_id,
      });

      // Deterministic check + TestCase + passing Evidence
      const checkNode = await b.nodes.write(
        {
          type: CHECK_TYPE,
          data: {
            id: "chk-inv-exec",
            name: "json-schema-exec",
            step_type: "exec",
            evidence_kind: "literal_immediate",
            estimated_cost_usd: 0,
            reliability_error_bar: 0,
          },
        },
        "upsert",
        { namespace: b.namespace },
      );
      await b.edges.write({
        edge: CLAIM_EDGES.TESTS,
        source_ref_id: checkNode.ref_id,
        target_ref_id: claimNode.ref_id,
      });

      const tcNode = await b.nodes.write(
        {
          type: TESTCASE_TYPE,
          data: {
            id: "tc-inv-1",
            name: "tc-inv-1",
            case_workflow: "invoice-extract",
            case_input: JSON.stringify({ doc: "invoice-001.pdf" }),
          },
        },
        "upsert",
        { namespace: b.namespace },
      );
      await b.edges.write({
        edge: CLAIM_EDGES.TESTS,
        source_ref_id: tcNode.ref_id,
        target_ref_id: claimNode.ref_id,
      });

      const runNode = await b.nodes.write(
        {
          type: "StrutRun",
          data: {
            name: "run-inv-1",
            run_id: "run-inv-1",
            workflow_name: "invoice-extract",
            run_status: "success",
            started_at: 1700000000,
          },
        },
        "upsert",
        { namespace: b.namespace },
      );
      const evNode = await b.nodes.write(
        {
          type: EVIDENCE_TYPE,
          data: {
            id: "ev-inv-1",
            name: "schema ok",
            content: "Exit 0: schema valid",
            evidence_mode: "observed",
            evidence_status: "collected",
            evidence_kind: "literal_immediate",
            observed_at: 1700000100,
          },
        },
        "upsert",
        { namespace: b.namespace },
      );
      await b.edges.write({
        edge: CLAIM_EDGES.EVIDENCED_BY,
        source_ref_id: claimNode.ref_id,
        target_ref_id: evNode.ref_id,
        properties: { strength: 1 },
      });
      await b.edges.write({
        edge: CLAIM_EDGES.PRODUCED_BY,
        source_ref_id: evNode.ref_id,
        target_ref_id: checkNode.ref_id,
      });
      await b.edges.write({
        edge: CLAIM_EDGES.HAS_SOURCE,
        source_ref_id: evNode.ref_id,
        target_ref_id: runNode.ref_id,
        properties: { context: JSON.stringify({ case: "tc-inv-1" }) },
      });

      // Add a Root Cause with root_kind = "model" targeting invoice-extract
      await deduplicateCauseRun(b, {
        diagnosis_run_id: "diag-model-1",
        chains: [
          {
            root: {
              name: "Base frontier model hallucinates tax field on invoices",
              mechanism: "Generic model lacks narrow invoice schema calibration",
              root_kind: "model",
              target_ref: "workflow:invoice-extract",
              about: [{ ref_id: wfNode.ref_id }],
            },
            symptom: {
              name: "Invoice JSON schema validation failed",
              mechanism: "Missing tax_total field",
            },
            caused: [{ ref_id: evNode.ref_id }],
            sources: [{ ref_id: runNode.ref_id }],
          },
        ],
      });

      // 1. ClaimsReader template methods
      const fetched = await reader.getTemplate("tpl-invoice-contract");
      assert.ok(fetched);
      assert.equal(fetched.workflow, "invoice-extract");

      const listed = await reader.listTemplates({ claimType: "deterministic" });
      assert.ok(listed.some((t) => t.id === "tpl-invoice-contract" && t.workflow === "invoice-extract"));

      const byWf = await reader.templateForWorkflow("invoice-extract");
      assert.equal(byWf?.id, "tpl-invoice-contract");

      const derived = await reader.claimsForTemplate("tpl-invoice-contract");
      assert.deepEqual(
        derived.map((c) => c.id),
        ["claim-inv-1"],
        "sealed claims must be excluded",
      );

      // 2. Assess Tinker readiness
      const readiness = await assessTemplateTinkerReadiness(reader, "tpl-invoice-contract", {
        causeBackend: b,
      });
      assert.ok(readiness);
      assert.equal(readiness.eligible, true);
      assert.equal(readiness.claims.length, 1);
      assert.equal(readiness.testCases.length, 1);
      assert.equal(readiness.deterministicChecks, 1);
      assert.equal(readiness.modelCauses.length, 1);
      assert.ok(readiness.workflows.includes("invoice-extract"));

      // 3. Export JSONL dataset from live passing Evidence + RunStore
      const outPath = join(dataDir, "invoice-dataset.jsonl");
      const exported = await exportTemplateDataset(
        {
          reader,
          causeBackend: b,
          store: {
            modelCalls: async (wf, runId) =>
              wf === "invoice-extract" && runId === "run-inv-1"
                ? [{ record: sampleLoop("run-inv-1", '{"tax_total": 12.50, "token": "sk-ant-123456789012345678901234"}') } as never]
                : [],
          },
        },
        { templateId: "tpl-invoice-contract", outPath, by: "test-user" },
      );

      assert.equal(exported.summary.samples, 1);
      assert.equal(exported.summary.conversations, 1);
      assert.equal(exported.file?.lines, 1);
      const rawJsonl = await readFile(outPath, "utf8");
      const parsedLine = JSON.parse(rawJsonl.trim());
      assert.equal(parsedLine.template_id, "tpl-invoice-contract");
      assert.equal(parsedLine.reward, 1);
      assert.ok(!rawJsonl.includes("sk-ant-123456789012345678901234"));

      // 4. Generalized cause-router + epistemic-loop attach the governing ClaimTemplate
      const routed = await routeRootCause(readiness.modelCauses[0]!.ref_id, {
        causeBackend: b,
        claimsReader: reader,
      });
      assert.ok(routed);
      assert.equal(routed.action, "routed");
      assert.equal(routed.lever, "model");
      assert.equal(routed.template?.id, "tpl-invoice-contract");

      const loopRes = await runEpistemicLoop(
        { causeBackend: b, claimsReader: reader },
        { templateId: "tpl-invoice-contract", routeExisting: true, runClustering: false, generateCases: false },
      );
      assert.equal(loopRes.template?.id, "tpl-invoice-contract");
      assert.equal(loopRes.routing?.routed[0]?.template?.id, "tpl-invoice-contract");

      // 5. Branch isolation + Human approval + Rollback for narrow Tinker checkpoint
      const tinkerCkpt = "tinker/Qwen/Qwen3-32B;tinker://invoice-v1";
      const fix = buildTemplateTinkerCandidateFix({
        causeId: readiness.modelCauses[0]!.ref_id,
        template: fetched,
        tinkerModelId: tinkerCkpt,
      });
      assert.equal(fix.lever, "model");
      assert.equal(fix.diff.template_id, "tpl-invoice-contract");
      assert.equal(fix.diff.tinker_enabled, true);

      const strut = await createStrut({
        dataDir: join(dataDir, "strut-runtime"),
        graph: b,
        workspace: ws,
        claimTemplates: false,
      });
      const handle = await isolateCandidateFix(fix, { strut });
      try {
        assert.equal(handle.isolation, "params_branch");
        // Verify branch overrides include reasoning: "high" for tinker/* model
        const branchesCap = (strut.services as {
          branches: { get(name: string): Promise<{ params?: Record<string, Record<string, unknown>> } | null> };
        }).branches;
        const branchRec = await branchesCap.get(handle.branch_id);
        assert.equal(branchRec?.params?.["invoice-extract"]?.["model"], tinkerCkpt);
        assert.equal(branchRec?.params?.["invoice-extract"]?.["reasoning"], "high");
        // Live ClaimTemplate is untouched before human approval
        const beforeApprove = await reader.getTemplate("tpl-invoice-contract");
        assert.equal(beforeApprove?.tinker_enabled, false);
        assert.equal(beforeApprove?.tinker_model_id, undefined);
      } finally {
        await handle.cleanup();
      }

      // Propose via cause/apply-fix (admin approval gate), approve via decideProposal, and rollback
      const propDir = join(dataDir, "strut-runtime");
      const proposals = proposalsCapability(propDir);
      const proposed = await proposeCauseFix(
        { cause_id: fix.cause_id, candidate_fix: fix },
        { proposals },
      );
      assert.equal(proposed.status, "pending");
      const decided = await decideProposal(
        proposalsRoot(propDir),
        proposed.proposal.id,
        { action: "accept", by: "admin-1", scope: "full", admin: true },
        { registry: strut.getRegistry(), services: { ...strut.services, proposals, workspace: ws, graph: b } },
      );
      assert.equal(decided.status, 200);

      const afterApprove = await reader.getTemplate("tpl-invoice-contract");
      assert.equal(afterApprove?.tinker_enabled, true);
      assert.equal(afterApprove?.tinker_model_id, tinkerCkpt);

      // Rollback restores both workflow version and ClaimTemplate tinker fields
      await rollbackCauseFix(
        proposed.proposal.id,
        { proposals, workspace: ws, graph: b, dataDir: propDir },
        { by: "admin-1" },
      );
      const afterRollback = await reader.getTemplate("tpl-invoice-contract");
      assert.equal(afterRollback?.tinker_enabled, false);
      assert.equal(afterRollback?.tinker_model_id, undefined);
    });
  });
}
