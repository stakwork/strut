import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StrutCapabilities } from "./capabilities.js";
import type { StepContext } from "./core.js";
import { CAUSE_APPLY_STEP, isCauseProposal } from "./cause-apply.js";
import { createStrut } from "./createStrut.js";
import { runEpistemicLoop } from "./epistemic-loop.js";
import { openGraphBackend, type GraphBackend } from "./graph/backend.js";
import { CauseError, readCauseChain } from "./graph/cause-dedup.js";
import { CLAIM_EDGES, CLAIM_TYPE, EVIDENCE_TYPE, SEALED_CLAIMS_NAMESPACE } from "./graph/claims.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import type { Proposal, ProposalsCapability } from "./proposals.js";
import { createRegistry } from "./steps/registry.js";
import pollQueueStep from "./steps/lib/cause/poll-queue.js";
import { MemoryRunStore } from "./store.js";
import { SYSTEM_DIR, installSystemWorkflow, isSystemWorkflow } from "./system-workflows.js";
import { validateWorkflowYaml } from "./validate.js";

function evidenceId(seed: string): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, 32);
}

function createMemoryProposals(): { cap: ProposalsCapability; records: Proposal[] } {
  const records: Proposal[] = [];
  const cap: ProposalsCapability = {
    propose: async (draft) => {
      const id = `p-e2e-${records.length + 1}`;
      const p: Proposal = {
        id,
        status: "pending",
        step: draft.step,
        input: draft.input,
        title: draft.title,
        ...(draft.summary ? { summary: draft.summary } : {}),
        ...(draft.rationale ? { rationale: draft.rationale } : {}),
        ...(draft.approver ? { approver: draft.approver } : {}),
        ...(draft.fields ? { fields: draft.fields } : {}),
        ...(draft.actions ? { actions: draft.actions } : {}),
        by: draft.by ?? {},
        at: new Date().toISOString(),
      };
      records.push(p);
      return p;
    },
    get: async (id) => records.find((r) => r.id === id) ?? null,
    list: async () => [...records],
    decide: async () => {
      throw new Error("not used in unit stub");
    },
  };
  return { cap, records };
}

describe("Epistemic Graph automation workflow & end-to-end loop (LadybugDB)", () => {
  let tmpDir: string;
  let graph: GraphBackend;

  before(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "strut-epistemic-loop-e2e-"));
    graph = await openGraphBackend({ kind: "ladybug", path: join(tmpDir, "graph.lbug") });
  });

  after(async () => {
    await graph.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("ships epistemic-loop as a valid, toggleable system workflow installed OFF by default without disturbing dream", async () => {
    const yamlText = await readFile(join(SYSTEM_DIR, "epistemic-loop", "workflow.yaml"), "utf-8");
    const autoJson = JSON.parse(await readFile(join(SYSTEM_DIR, "epistemic-loop", "automation.json"), "utf-8")) as {
      name: string;
      trigger: { every: string; minutes: number };
      input: Record<string, unknown>;
    };

    const registry = await createRegistry([]);
    const validation = validateWorkflowYaml(yamlText, { registry });
    assert.equal(validation.ok, true, JSON.stringify(validation.errors, null, 2));
    assert.equal(isSystemWorkflow("epistemic-loop"), true);
    assert.equal(autoJson.name, "Epistemic Graph Loop");
    assert.equal(autoJson.input["budget_usd"], 1);
    assert.equal(autoJson.input["max_new_causes"], 20);
    assert.equal(autoJson.input["propose"], true);

    const workspace = new GraphWorkspaceStore(graph);
    const store = new MemoryRunStore();
    const strut = await createStrut({
      workspace,
      store,
      dataDir: tmpDir,
      graph,
      serveUi: false,
      enableChat: false,
      scheduler: false,
      autoResume: false,
      claims: true,
      history: false,
      voice: false,
      stt: false,
      tts: false,
      job: false,
      orchestrator: false,
      builder: false,
      jamie: false,
      knowledge: false,
      browserWorkflows: false,
      journeyWorkflows: false,
      mediaWorkflows: false,
      packageIndexes: [],
      serve: false,
      servePoll: false,
      subscriptionPoll: false,
    });

    try {
      // epistemic-loop is installed as a system workflow with its automation OFF by default
      const loopMeta = await workspace.getWorkflowMetadata("epistemic-loop");
      assert.ok(loopMeta, "epistemic-loop should be installed at boot");
      assert.equal(loopMeta.category, "system");
      assert.equal(loopMeta.automations?.length, 1);
      assert.equal(loopMeta.automations![0]!.enabled, false, "epistemic-loop automation must be OFF by default");
      assert.equal(loopMeta.automations![0]!.setBy, "strut");

      // dream remains installed and untouched
      const dreamMeta = await workspace.getWorkflowMetadata("dream");
      assert.ok(dreamMeta, "dream must remain installed");
      assert.equal(dreamMeta.category, "system");
      assert.equal(dreamMeta.automations?.length, 1);

      // Admin toggling epistemic-loop ON is preserved across re-installs
      const toggled = { ...loopMeta.automations![0]!, enabled: true, setBy: "person" as const };
      await workspace.setWorkflowAutomations("epistemic-loop", [toggled]);
      await installSystemWorkflow(workspace, "epistemic-loop", yamlText, autoJson, { on: false, store });
      const afterReinstall = await workspace.getWorkflowMetadata("epistemic-loop");
      assert.equal(afterReinstall!.automations![0]!.enabled, true, "admin toggle must be preserved");
      assert.equal(afterReinstall!.automations![0]!.setBy, "person");

      // candidateTrialDeps is wired onto strut.services for cause/route-causes execute_trials
      const svc = strut.services as Record<string, unknown>;
      assert.ok(svc["candidateTrialDeps"], "candidateTrialDeps should be injected on services when claims are enabled");
    } finally {
      await strut.close();
    }
  });

  it("runs the full loop end-to-end: open refuted Evidence/Error → intake (excluding sealed) → Cause dedup → clustering → routing → real isolated trial → pending StrutProposal with zero live mutation", async () => {
    const subDir = await mkdtemp(join(tmpdir(), "strut-epistemic-e2e-full-"));
    const subGraph = await openGraphBackend({ kind: "ladybug", path: join(subDir, "graph.lbug") });
    const workspace = new GraphWorkspaceStore(subGraph);
    const store = new MemoryRunStore();
    const strut = await createStrut({
      workspace,
      store,
      dataDir: subDir,
      graph: subGraph,
      serveUi: false,
      enableChat: false,
      scheduler: false,
      autoResume: false,
      claims: true,
      history: false,
      voice: false,
      stt: false,
      tts: false,
      job: false,
      orchestrator: false,
      builder: false,
      jamie: false,
      knowledge: false,
      browserWorkflows: false,
      journeyWorkflows: false,
      mediaWorkflows: false,
      packageIndexes: [],
      serve: false,
      servePoll: false,
      subscriptionPoll: false,
    });

    try {
      // 1. Publish a live workflow with a broken default param
      const wfName = "e2e-loop-wf";
      const originalYaml = [
        `name: ${wfName}`,
        "params:",
        "  mode: broken",
        "steps:",
        "  - id: out",
        "    type: pack",
        "    config:",
        '      mode: "{{ params.mode }}"',
      ].join("\n");
      await workspace.publishWorkflowByContent(wfName, originalYaml);

      const wfRows = await subGraph.query(
        `MATCH ${subGraph.dialect.node("w", "StrutWorkflow", { name: "$name" })} WHERE w.namespace = $ns AND ${subGraph.dialect.live("w")} RETURN w.ref_id AS ref_id LIMIT 1`,
        { name: wfName, ns: subGraph.namespace },
      );
      const wfRefId = String(wfRows[0]!["ref_id"]);

      // 2. Seed open Claim + open refuted Evidence + unresolved Error
      const testBase = Math.floor(Date.now() / 1000) + 60;
      const openClaim = await subGraph.nodes.write(
        {
          type: CLAIM_TYPE,
          data: {
            id: "cl-loop-open-1",
            name: "e2e-loop-wf returns fixed mode",
            claim_text: "e2e-loop-wf returns fixed mode",
            belief_valid_from: testBase - 100,
          },
        },
        "upsert",
      );
      const openEv = await subGraph.nodes.write(
        {
          type: EVIDENCE_TYPE,
          data: {
            id: evidenceId("ev-loop-open-1"),
            name: "Workflow returned broken mode",
            content: "Expected mode=fixed, got mode=broken",
            evidence_status: "collected",
            evidence_mode: "observed",
            observed_at: testBase,
          },
        },
        "upsert",
      );
      await subGraph.edges.write({
        edge: CLAIM_EDGES.EVIDENCED_BY,
        source_ref_id: openClaim.ref_id,
        target_ref_id: openEv.ref_id,
        properties: { strength: -1 },
      });

      const openErr = await subGraph.nodes.write(
        {
          type: "Error",
          data: {
            error_key: "err-loop-open-1",
            name: "err-loop-open-1",
            title: "Workflow mode assertion failed",
            error_kind: "run",
            error_place: `workflow:${wfName}`,
            error_message: "Assertion failed: mode was broken instead of fixed",
            first_seen_at: testBase + 10,
            last_seen_at: testBase + 10,
            seen_count: 1,
          },
        },
        "upsert",
      );

      // 3. Seed a SEALED Claim + SEALED refuted Evidence (must NEVER be polled or diagnosed!)
      const sealedClaim = await subGraph.nodes.write(
        {
          type: CLAIM_TYPE,
          data: {
            id: "cl-loop-sealed-1",
            name: "Sealed eval claim",
            claim_text: "Sealed eval claim must remain invisible",
            belief_valid_from: testBase - 100,
          },
        },
        "upsert",
        { namespace: SEALED_CLAIMS_NAMESPACE },
      );
      const sealedEv = await subGraph.nodes.write(
        {
          type: EVIDENCE_TYPE,
          data: {
            id: evidenceId("ev-loop-sealed-1"),
            name: "Sealed refuted evidence",
            content: "SECRET_SEALED_EVAL_FAILURE",
            evidence_status: "collected",
            evidence_mode: "observed",
            observed_at: testBase + 20,
          },
        },
        "upsert",
        { namespace: SEALED_CLAIMS_NAMESPACE },
      );
      await subGraph.edges.write({
        edge: CLAIM_EDGES.EVIDENCED_BY,
        source_ref_id: sealedClaim.ref_id,
        target_ref_id: sealedEv.ref_id,
        namespace: SEALED_CLAIMS_NAMESPACE,
        properties: { strength: -1 },
      });

      // 4. Verify cause/poll-queue lib step returns open signals and excludes sealed
      const pollStepOut = (await pollQueueStep.run(
        { since: testBase - 5, limit: 25, exclude_diagnosed: true, include_rejected_proposals: true, include_fixed_errors: false, include_retired_claims: false },
        { runId: "r-poll", services: { graph: subGraph } } as unknown as StepContext<StrutCapabilities>,
      )) as { items: Array<{ target_ref_id?: string; summary: string }>; counts: { evidence: number; error: number } };
      assert.equal(pollStepOut.counts.evidence, 1);
      assert.equal(pollStepOut.counts.error, 1);
      assert.equal(
        pollStepOut.items.some((i) => i.target_ref_id === sealedEv.ref_id || i.summary.includes("SECRET_SEALED")),
        false,
        "sealed refuted Evidence must NEVER appear in cause/poll-queue",
      );

      // 5. Run the full end-to-end Epistemic Loop
      const { cap: proposals, records } = createMemoryProposals();

      const loopResult = await runEpistemicLoop(
        {
          causeBackend: subGraph,
          diagnose: async (items) => {
            // Both open signals (refuted Evidence + open Error) trace to the same Why 5 Root Cause
            assert.equal(items.length, 2);
            return {
              costUsd: 0.01,
              chains: items.map((item) => ({
                root: {
                  name: "e2e-loop-wf defaults mode param to broken instead of fixed",
                  root_kind: "prompt" as const,
                  target_ref: wfName,
                  target_node_ref_id: wfRefId,
                },
                symptom: {
                  name: `Surface symptom (${item.kind}): ${item.summary.slice(0, 60)}`,
                },
                caused: item.target_ref_id ? [{ ref_id: item.target_ref_id }] : [],
              })),
            };
          },
          drafter: (ctx) => ({
            action: "fix",
            fix: {
              cause_id: ctx.summary.ref_id,
              lever: "prompt",
              target_ref: ctx.target_ref,
              diff: { params: { mode: "fixed" } },
              summary: "Switch e2e-loop-wf default mode param from broken to fixed",
            },
          }),
          trialDeps: {
            strut,
            evaluateRun: async ({ runResult, claims }) => [
              {
                claimId: claims[0]!.id,
                supports: (runResult.output as { mode?: string } | undefined)?.mode === "fixed",
                mode: "observed",
              },
            ],
            costOfRun: () => 0.002,
          },
          proposals,
        },
        {
          diagnosisRunId: "epistemic-e2e-run-1",
          budgetUsd: 0.5,
          maxNewCauses: 10,
          samplesPerCase: 4,
          runClustering: true,
          generateCases: false,
          trialOpts: {
            claims: [{ id: "cl-loop-open-1", text: "e2e-loop-wf returns fixed mode" }],
            testCases: [{ workflow: wfName, input: {} }],
          },
        },
      );

      // Verify intake excluded sealed signals
      assert.equal(loopResult.idle, false);
      assert.equal(loopResult.intake.counts.evidence, 1);
      assert.equal(loopResult.intake.counts.error, 1);
      assert.equal(
        loopResult.intake.items.some((i) => i.target_ref_id === sealedEv.ref_id),
        false,
        "sealed Evidence must never enter loop intake",
      );

      // Verify Cause chain deduplication merged 2 distinct symptoms onto 1 Root Cause
      assert.ok(loopResult.dedup);
      assert.equal(loopResult.dedup.results.length, 2);
      const rootRefId = loopResult.dedup.results[0]!.root.ref_id;
      assert.equal(loopResult.dedup.results[1]!.root.ref_id, rootRefId, "both symptoms must deduplicate onto one Root Cause");
      assert.equal(loopResult.dedup.results[0]!.root.created, true);
      assert.equal(loopResult.dedup.results[1]!.root.created, false);

      const chainTree = await readCauseChain(subGraph, rootRefId);
      assert.ok(chainTree);
      assert.equal(chainTree.children.length, 2, "Root Cause should have 2 Symptom Cause children via PARENT_OF");

      // Verify routing + real isolated branch trial proved improvement and proposed to Cause Review App
      assert.ok(loopResult.routing);
      assert.equal(loopResult.routing.proposed_count, 1);
      assert.equal(loopResult.proposals.length, 1);
      assert.equal(loopResult.proposals[0]!.status, "pending");
      assert.equal(loopResult.proposals[0]!.lever, "prompt");
      assert.equal(loopResult.proposals[0]!.target_ref, wfName);

      assert.equal(records.length, 1);
      assert.equal(records[0]!.step, CAUSE_APPLY_STEP);
      assert.equal(records[0]!.approver, "admin");
      assert.equal(isCauseProposal(records[0]!), true);
      assert.equal(records[0]!.status, "pending");

      // CRITICAL: ZERO live mutation before human approval!
      const liveRun = await strut.run(wfName, {});
      assert.equal((liveRun.output as { mode?: string }).mode, "broken", "live main workflow must remain untouched before human approval");

      // Verify budget tracking
      assert.ok(loopResult.budget.spent_usd > 0);
      assert.ok(loopResult.budget.spent_usd <= 0.5);
      assert.equal(loopResult.budget.stopped_by_budget, false);

      // 6. Re-polling the queue is idempotent (both open signals are now diagnosed)
      const secondRun = await runEpistemicLoop(
        { causeBackend: subGraph },
        { since: testBase - 5, runClustering: false, generateCases: false, routeExisting: false },
      );
      assert.equal(secondRun.idle, true);
      assert.equal(secondRun.intake.counts.total, 0);
      assert.equal(secondRun.intake.counts.evidence, 0);
      assert.equal(secondRun.intake.counts.error, 0);
      assert.equal(secondRun.budget.spent_usd, 0);
    } finally {
      await strut.close();
      await subGraph.close();
      await rm(subDir, { recursive: true, force: true });
    }
  });

  it("enforces strict per-run dollar budget cap, per-run new-Cause cap, and refuses sealed namespace backend", async () => {
    // 1. Refuses sealed namespace backend outright
    await assert.rejects(
      () =>
        runEpistemicLoop({
          causeBackend: { ...graph, namespace: SEALED_CLAIMS_NAMESPACE },
        }),
      (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
    );

    // 2. Strict per-run budget cap stops trials cleanly when diagnosis exhausts budgetUsd
    const ev = await graph.nodes.write(
      {
        type: EVIDENCE_TYPE,
        data: {
          id: evidenceId("ev-budget-cap-1"),
          name: "Budget test failure",
          content: "Budget test failure",
          evidence_status: "collected",
          evidence_mode: "observed",
          observed_at: 1798500200,
        },
      },
      "upsert",
    );
    const cl = await graph.nodes.write(
      {
        type: CLAIM_TYPE,
        data: { id: "cl-budget-cap-1", name: "Budget cap claim", claim_text: "Budget cap claim", belief_valid_from: 1798500000 },
      },
      "upsert",
    );
    await graph.edges.write({
      edge: CLAIM_EDGES.EVIDENCED_BY,
      source_ref_id: cl.ref_id,
      target_ref_id: ev.ref_id,
      properties: { strength: -1 },
    });

    const { cap: proposals, records } = createMemoryProposals();
    let trialCalled = false;

    const budgetRes = await runEpistemicLoop(
      {
        causeBackend: graph,
        diagnose: async () => ({
          costUsd: 0.25,
          chains: [
            {
              root: { name: "Budget cap root", root_kind: "concept", target_ref: "BudgetConcept" },
              symptom: { name: "Budget cap symptom" },
              caused: [{ ref_id: ev.ref_id }],
            },
          ],
        }),
        drafter: (ctx) => ({
          action: "fix",
          fix: {
            cause_id: ctx.summary.ref_id,
            lever: "concept",
            target_ref: "BudgetConcept",
            diff: { docs: "Updated docs" },
            summary: "Update docs",
          },
        }),
        runTrial: async () => {
          trialCalled = true;
          throw new Error("should not be called when budget is exhausted");
        },
        proposals,
      },
      {
        diagnosisRunId: "epistemic-budget-test",
        budgetUsd: 0.25,
        runClustering: false,
        generateCases: false,
      },
    );

    assert.equal(budgetRes.budget.stopped_by_budget, true);
    assert.equal(budgetRes.budget.spent_usd, 0.25);
    assert.equal(budgetRes.budget.remaining_usd, 0);
    assert.equal(trialCalled, false, "trials must not run once budgetUsd is exhausted");
    assert.equal(records.length, 0, "no proposals should be created when trials are skipped due to budget exhaustion");

    // 3. Per-run new-Cause cap stops excess Cause creation cleanly
    const capRes = await runEpistemicLoop(
      { causeBackend: graph },
      {
        diagnosisRunId: "epistemic-cap-test",
        maxNewCauses: 2,
        runClustering: false,
        generateCases: false,
        propose: false,
        diagnosedChains: [
          { root: { name: "Cap root A", root_kind: "concept", target_ref: "ConceptA" }, symptom: { name: "Cap symptom A" } },
          { root: { name: "Cap root B", root_kind: "concept", target_ref: "ConceptB" }, symptom: { name: "Cap symptom B" } },
          { root: { name: "Cap root C", root_kind: "concept", target_ref: "ConceptC" }, symptom: { name: "Cap symptom C" } },
        ],
      },
    );

    assert.equal(capRes.caps.max_new_causes, 2);
    assert.equal(capRes.caps.created_causes, 2, "must not exceed maxNewCauses per run");
    assert.equal(capRes.caps.capped_causes, 2, "remaining chains over cap must be reported in capped_causes");
  });
});
