/**
 * Epistemic Graph Wave 3 tests — Route diagnosed Root Causes across the five
 * controllable fix levers (`concept`, `prompt`, `tool`, `workflow`, `model`),
 * respecting Root-Cause-only targeting, `sealed` namespace exclusion,
 * "Edit Repo-Backed Concepts in Git", multi-lever & no-op / human-only routing,
 * isolated budgeted before/after trials (`runCandidateTrial`), and
 * `proposeCauseFix` approval gating — on BOTH LadybugDB and Neo4j.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { CandidateFix } from "../candidate-fix.js";
import type { CandidateTrialResult, CompareSummary } from "../candidate-trial.js";
import { CAUSE_APPLY_STEP, isCauseProposal, type CauseFixProposalInput } from "../cause-apply.js";
import type { StrutCapabilities } from "../capabilities.js";
import type { PageSource } from "../concept-sources.js";
import type { StepContext } from "../core.js";
import { createStrut } from "../createStrut.js";
import type { NewProposal, Proposal, ProposalsCapability } from "../proposals.js";
import routeCausesStep from "../steps/lib/cause/route-causes.js";
import { MemoryRunStore } from "../store.js";
import type { GraphBackend } from "./backend.js";
import { openGraphBackend } from "./backend.js";
import {
  CauseError,
  upsertDeduplicatedCauseChain,
} from "./cause-dedup.js";
import {
  artifactKindFromNodeType,
  buildConceptGitTarget,
  defaultLeverForArtifactKind,
  isTargetKindCompatibleWithLever,
  routeRootCause,
  routeRootCauses,
  stripTargetPrefix,
  type CauseFixDrafter,
} from "./cause-router.js";
import {
  CAUSE_EDGES,
  type RootKind,
} from "./causes.js";
import {
  CLAIM_EDGES,
  CLAIM_TYPE,
  EVIDENCE_TYPE,
  SEALED_CLAIMS_NAMESPACE,
  evidenceId,
} from "./claims.js";
import { seedStrutDomain } from "./schema-seed.js";
import { CONCEPT_TYPE } from "./seed-types.js";
import { testBackends } from "./test-util.js";
import { GraphWorkspaceStore } from "./workspace-store.js";

// ── In-Memory Proposals Stub (tracks proposed Cause fixes) ─────────────────

function createMemoryProposals(): {
  cap: ProposalsCapability;
  records: Proposal[];
} {
  const records: Proposal[] = [];
  const cap: ProposalsCapability = {
    async propose(p: NewProposal): Promise<Proposal> {
      const rec: Proposal = {
        id: `prop-${records.length + 1}-${randomUUID().slice(0, 8)}`,
        status: "pending",
        createdAt: new Date().toISOString(),
        ...p,
      };
      records.push(rec);
      return rec;
    },
    async get(id: string): Promise<Proposal | null> {
      return records.find((r) => r.id === id) ?? null;
    },
    async list(): Promise<Proposal[]> {
      return [...records];
    },
  };
  return { cap, records };
}

function makeFakeTrialResult(
  fix: CandidateFix,
  disposition: "promote" | "flag" | "drop",
  spentUsd = 0.02,
): CandidateTrialResult {
  const beforePassed = disposition === "drop" ? 3 : 0;
  const afterPassed = disposition === "promote" ? 4 : disposition === "flag" ? 2 : 1;
  const outcome = disposition === "promote" ? "better" : disposition === "drop" ? "worse" : "inconclusive";
  const compare: CompareSummary = {
    testId: `ct-test-${randomUUID().slice(0, 6)}`,
    branch: `fix-branch-${fix.lever}`,
    isolation: fix.lever === "concept" ? "concept_branch" : fix.lever === "prompt" || fix.lever === "model" ? "params_branch" : "throwaway",
    settled: true,
    before: {
      passed: beforePassed,
      judged: 4,
      passRate: beforePassed / 4,
      low: 0,
      costUsd: spentUsd / 2,
      observedPassed: beforePassed,
      observedJudged: 4,
      assertedPassed: 0,
      assertedJudged: 0,
    },
    after: {
      passed: afterPassed,
      judged: 4,
      passRate: afterPassed / 4,
      low: disposition === "promote" ? 0.47 : 0,
      costUsd: spentUsd / 2,
      observedPassed: afterPassed,
      observedJudged: 4,
      assertedPassed: 0,
      assertedJudged: 0,
    },
    outcome,
    p: disposition === "promote" ? 0.0286 : disposition === "flag" ? 0.4286 : 0.4857,
    shareDelta: (afterPassed - beforePassed) / 4,
    costDeltaUsd: 0,
    budget: {
      capUsd: 1.0,
      spentUsd,
      remainingUsd: Math.max(0, 1.0 - spentUsd),
      stoppedByBudget: false,
    },
    claims: [],
  };

  return {
    testId: compare.testId,
    branch_id: compare.branch,
    isolation: compare.isolation,
    base_ref: `main:${fix.target_ref}`,
    candidate_ref: `branch:${compare.branch}/${fix.target_ref}`,
    fix,
    compare,
    disposition,
    dispositionReason: `Mock trial outcome: ${disposition}`,
    dropped: disposition === "drop",
    reviewCard:
      disposition === "drop"
        ? null
        : {
            cause_id: fix.cause_id,
            cause_chain: [],
            root_lever: fix.lever,
            target_ref: fix.target_ref,
            summary: fix.summary,
            diff: `@@ ${fix.lever}/${fix.target_ref} @@\n+ mock diff`,
            candidate_fix: fix,
            compare,
            branch_ref: `branch:${compare.branch}/${fix.target_ref}`,
            disposition,
            disposition_reason: `Mock trial outcome: ${disposition}`,
          },
    samples: [],
    plannedPairs: 4,
    executedPairs: 4,
    budget: compare.budget,
  };
}

// ── Pure Unit Tests ────────────────────────────────────────────────────────

describe("cause-router pure target & lever helpers", () => {
  it("strips known artifact prefixes cleanly", () => {
    assert.deepEqual(stripTargetPrefix("Concept: Code Change "), { prefix: "concept", name: "Code Change" });
    assert.deepEqual(stripTargetPrefix("workflow:my-flow"), { prefix: "workflow", name: "my-flow" });
    assert.deepEqual(stripTargetPrefix("step:acme/fetch"), { prefix: "step", name: "acme/fetch" });
    assert.deepEqual(stripTargetPrefix("app:cause-review"), { prefix: "app", name: "cause-review" });
    assert.deepEqual(stripTargetPrefix("plain-target"), { name: "plain-target" });
  });

  it("maps graph node types to artifact kinds, default levers, and compatibility", () => {
    assert.equal(artifactKindFromNodeType("Concept"), "concept");
    assert.equal(artifactKindFromNodeType("StrutWorkflow"), "workflow");
    assert.equal(artifactKindFromNodeType("StrutStep"), "step");
    assert.equal(artifactKindFromNodeType("StrutApp"), "app");
    assert.equal(artifactKindFromNodeType("Other"), "unknown");

    assert.equal(defaultLeverForArtifactKind("concept"), "concept");
    assert.equal(defaultLeverForArtifactKind("step"), "tool");
    assert.equal(defaultLeverForArtifactKind("workflow"), "workflow");
    assert.equal(defaultLeverForArtifactKind("app"), "workflow");
    assert.equal(defaultLeverForArtifactKind("unknown"), undefined);

    assert.equal(isTargetKindCompatibleWithLever("concept", "concept"), true);
    assert.equal(isTargetKindCompatibleWithLever("concept", "tool"), false);
    assert.equal(isTargetKindCompatibleWithLever("workflow", "prompt"), true);
    assert.equal(isTargetKindCompatibleWithLever("workflow", "model"), true);
    assert.equal(isTargetKindCompatibleWithLever("workflow", "workflow"), true);
    assert.equal(isTargetKindCompatibleWithLever("app", "workflow"), true);
    assert.equal(isTargetKindCompatibleWithLever("step", "tool"), true);
    assert.equal(isTargetKindCompatibleWithLever("step", "concept"), false);
  });

  it("builds PR git targets for repo-backed Concepts and package_commit targets for opened package repos", () => {
    const strutPage: PageSource = {
      name: "Dream",
      set: "strut/concepts/",
      file: "Dream.md",
      repository: "github.com/stakwork/strut",
    };
    assert.deepEqual(buildConceptGitTarget(strutPage, "Clarify 5 Whys"), {
      kind: "pr",
      repo: "github.com/stakwork/strut",
      file: "Dream.md",
      message: "Clarify 5 Whys",
    });

    const pkgPage: PageSource = {
      name: "Code Change",
      set: "pkg/stadeum/code/",
      file: "Code Change.md",
      checkout: "stadeum/code",
      repository: "github.com/stakwork/strut-code",
    };
    assert.deepEqual(buildConceptGitTarget(pkgPage, "Update Code Change"), {
      kind: "package_commit",
      package: "stadeum/code",
      repo: "github.com/stakwork/strut-code",
      file: "Code Change.md",
      message: "Update Code Change",
    });
  });
});

// ── LadybugDB + Neo4j Dual-Backend Tests ───────────────────────────────────

for (const tb of testBackends()) {
  describe(`cause-router (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;

    before(async () => {
      b = await tb.open();
      if (b.kind === "neo4j") {
        await tb.wipe(b);
        await seedStrutDomain(b.bolt);
      }
    });

    beforeEach(async () => {
      await tb.clear(b);
    });

    after(async () => {
      await tb.close(b);
    });

    async function seedRefutedEvidence(claimId: string, evId: string, sealed = false): Promise<string> {
      const nsOpts = sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined;
      const claim = await b.nodes.write(
        {
          type: CLAIM_TYPE,
          data: {
            id: claimId,
            name: `Claim ${claimId}`,
            claim_text: `Claim ${claimId}`,
            belief_valid_from: 1798500000,
          },
        },
        "upsert",
        nsOpts,
      );
      const ev = await b.nodes.write(
        {
          type: EVIDENCE_TYPE,
          data: {
            id: evId,
            name: `Refuted ${evId}`,
            content: `Refuted observation ${evId}`,
            evidence_status: "collected",
            evidence_mode: "observed",
            observed_at: 1798500100,
          },
        },
        "upsert",
        nsOpts,
      );
      await b.edges.write({
        edge: CLAIM_EDGES.EVIDENCED_BY,
        source_ref_id: claim.ref_id,
        target_ref_id: ev.ref_id,
        properties: { strength: -1 },
      });
      return ev.ref_id;
    }

    async function seedTargetNode(
      type: "Concept" | "StrutWorkflow" | "StrutStep" | "StrutApp",
      name: string,
    ): Promise<string> {
      const data: Record<string, unknown> =
        type === "Concept"
          ? { name, description: `Desc for ${name}`, docs: `Original docs for ${name}` }
          : type === "StrutWorkflow"
            ? { name, active_version: "v1" }
            : type === "StrutStep"
              ? { step_type: name, tier: "custom" }
              : { name, active_version: "v1" };
      const node = await b.nodes.write({ type, data }, "upsert");
      return node.ref_id;
    }

    it("routes sample Root Causes accurately across all five controllable levers and hands passing fixes to proposeCauseFix", async () => {
      const conceptRef = await seedTargetNode(CONCEPT_TYPE, "Pre-Read Guide");
      const promptWfRef = await seedTargetNode("StrutWorkflow", "triage-wf");
      const toolStepRef = await seedTargetNode("StrutStep", "acme/fetch-item");
      const workflowWfRef = await seedTargetNode("StrutWorkflow", "deploy-wf");
      const modelWfRef = await seedTargetNode("StrutWorkflow", "builder-wf");

      const fixtures: Array<{
        lever: RootKind;
        targetRef: string;
        targetNodeRefId: string;
        statement: string;
        diff: CandidateFix["diff"];
      }> = [
        {
          lever: "concept",
          targetRef: "Concept:Pre-Read Guide",
          targetNodeRefId: conceptRef,
          statement: "Pre-Read Guide omits required check",
          diff: { edits: [{ old: "Original docs", new: "Updated docs with check" }] },
        },
        {
          lever: "prompt",
          targetRef: "workflow:triage-wf",
          targetNodeRefId: promptWfRef,
          statement: "triage-wf prompt param lacks JSON format instruction",
          diff: { params: { systemPrompt: "Always return strict JSON." } },
        },
        {
          lever: "tool",
          targetRef: "step:acme/fetch-item",
          targetNodeRefId: toolStepRef,
          statement: "acme/fetch-item fails to retry on 429",
          diff: { edits: [{ old: "fetchOnce()", new: "fetchWithRetry()" }] },
        },
        {
          lever: "workflow",
          targetRef: "workflow:deploy-wf",
          targetNodeRefId: workflowWfRef,
          statement: "deploy-wf skips health check step before publish",
          diff: { edits: [{ old: "depends: []", new: "depends: [health]" }] },
        },
        {
          lever: "model",
          targetRef: "workflow:builder-wf",
          targetNodeRefId: modelWfRef,
          statement: "builder-wf uses weak default model for YAML generation",
          diff: { model: "tinker/workflow-builder-v2" },
        },
      ];

      for (let i = 0; i < fixtures.length; i++) {
        const f = fixtures[i]!;
        const evRef = await seedRefutedEvidence(`cl-${i}`, evidenceId(`ev-seed-${i}`));
        await upsertDeduplicatedCauseChain(b, {
          diagnosis_run_id: "diag-5levers",
          root: {
            name: f.statement,
            root_kind: f.lever,
            target_ref: f.targetRef,
            target_node_ref_id: f.targetNodeRefId,
            cause_type: "missing_guard",
          },
          symptom: { name: `Observed failure ${i}` },
          caused: [{ ref_id: evRef }],
        });
      }

      const { cap: proposals, records } = createMemoryProposals();
      const diffByLever = new Map(fixtures.map((f) => [f.lever, f.diff]));

      const drafter: CauseFixDrafter = (ctx) => ({
        action: "fix",
        fix: {
          cause_id: ctx.summary.ref_id,
          lever: ctx.lever,
          target_ref: ctx.target_ref,
          diff: diffByLever.get(ctx.lever)!,
          summary: `Fix ${ctx.lever} target ${ctx.target_ref}`,
        } as CandidateFix,
      });

      const batch = await routeRootCauses(
        {
          causeBackend: b,
          drafter,
          runTrial: async (input) => makeFakeTrialResult(input.fix!, "promote", 0.01),
          proposals,
        },
        { budgetUsd: 0.5 },
      );

      assert.equal(batch.total_examined, 5);
      assert.equal(batch.proposed_count, 5);
      assert.equal(batch.dropped_count, 0);
      assert.equal(batch.human_only_count, 0);
      assert.equal(batch.rejected_non_root_count, 0);
      assert.equal(batch.total_trial_cost_usd, 0.05);

      const seenLevers = new Set(batch.routed.map((r) => r.lever));
      assert.deepEqual(seenLevers, new Set(["concept", "prompt", "tool", "workflow", "model"]));

      // Every passing fix produced a pending cause/apply-fix StrutProposal gated by admin approval.
      assert.equal(records.length, 5);
      for (const prop of records) {
        assert.equal(prop.step, CAUSE_APPLY_STEP);
        assert.equal(prop.status, "pending");
        assert.equal(prop.approver, "admin");
        assert.equal(isCauseProposal(prop), true);
        const inp = prop.input as CauseFixProposalInput;
        assert.ok(inp.cause_chain && inp.cause_chain.length === 2);
        assert.ok(inp.compare);
      }
    });

    it("strictly rejects leaf symptoms and intermediate causes (targets Root Causes only)", async () => {
      const conceptRef = await seedTargetNode(CONCEPT_TYPE, "Target Guide");
      const evRef = await seedRefutedEvidence("cl-sym", evidenceId("ev-sym-1"));
      const written = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-root-only",
        root: {
          name: "Target Guide lacks rule",
          root_kind: "concept",
          target_ref: "Target Guide",
          target_node_ref_id: conceptRef,
        },
        intermediates: [{ name: "Agent skipped validation" }],
        symptom: { name: "Output JSON invalid" },
        caused: [{ ref_id: evRef }],
      });

      const { cap: proposals, records } = createMemoryProposals();
      let trialCalls = 0;

      // Attempt to route the leaf Symptom Cause directly
      const symptomRes = await routeRootCause(written.symptom!.ref_id, {
        causeBackend: b,
        runTrial: async (input) => {
          trialCalls++;
          return makeFakeTrialResult(input.fix!, "promote");
        },
        proposals,
      });
      assert.ok(symptomRes);
      assert.equal(symptomRes.action, "rejected_non_root");
      assert.equal(symptomRes.fixes.length, 0);

      // Attempt to route the Intermediate Cause directly
      const interRes = await routeRootCause(written.intermediates[0]!.ref_id, {
        causeBackend: b,
        proposals,
      });
      assert.ok(interRes);
      assert.equal(interRes.action, "rejected_non_root");

      assert.equal(trialCalls, 0);
      assert.equal(records.length, 0);
    });

    it("strictly refuses sealed namespace routing and excludes sealed Causes", async () => {
      const sealedBackend = { ...b, namespace: SEALED_CLAIMS_NAMESPACE };
      await assert.rejects(
        () => routeRootCauses({ causeBackend: sealedBackend }),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );
      await assert.rejects(
        () => routeRootCause(randomUUID(), { causeBackend: sealedBackend }),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );

      // Seed a sealed Cause directly in the sealed namespace and verify default batch ignores it
      await b.nodes.write(
        {
          type: "Cause",
          data: {
            identity_key: "sealed-root-cause-1",
            name: "Sealed root cause",
            root_kind: "concept",
            target_ref: "Secret Concept",
          },
        },
        "upsert",
        { namespace: SEALED_CLAIMS_NAMESPACE },
      );

      const batch = await routeRootCauses({ causeBackend: b });
      assert.equal(batch.total_examined, 0);
    });

    it("respects Edit Repo-Backed Concepts in Git by attaching git_target to routed fixes and proposals", async () => {
      const conceptRef = await seedTargetNode(CONCEPT_TYPE, "Dream");
      const evRef = await seedRefutedEvidence("cl-git", evidenceId("ev-git-1"));
      const written = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-git",
        root: {
          name: "Dream concept needs clearer 5 Whys rule",
          root_kind: "concept",
          target_ref: "Dream",
          target_node_ref_id: conceptRef,
        },
        symptom: { name: "Dream stopped at Why 1" },
        caused: [{ ref_id: evRef }],
      });

      const gitSource: PageSource = {
        name: "Dream",
        set: "strut/concepts/",
        file: "Dream.md",
        repository: "github.com/stakwork/strut",
      };
      const conceptSources = {
        fromGit: async (names: Iterable<string>) => {
          const map = new Map<string, PageSource>();
          for (const n of names) if (n === "Dream") map.set(n, gitSource);
          return map;
        },
        fromGitByRef: async (refId: string) => (refId === conceptRef ? gitSource : null),
      };

      const { cap: proposals, records } = createMemoryProposals();
      const res = await routeRootCause(written.root.ref_id, {
        causeBackend: b,
        conceptSources,
        drafter: (ctx) => {
          assert.equal(ctx.git_backed, true);
          assert.equal(ctx.git_target?.kind, "pr");
          assert.equal(ctx.git_target?.repo, "github.com/stakwork/strut");
          return {
            action: "fix",
            fix: {
              cause_id: ctx.summary.ref_id,
              lever: "concept",
              target_ref: ctx.target_ref,
              diff: { edits: [{ old: "Original docs", new: "Updated 5 Whys docs" }] },
              summary: "Require 5 Whys in Dream.md",
            },
          };
        },
        runTrial: async (input) => makeFakeTrialResult(input.fix!, "promote"),
        proposals,
      });

      assert.ok(res);
      assert.equal(res.action, "routed");
      assert.equal(res.git_backed, true);
      assert.equal(res.git_target?.kind, "pr");
      assert.equal(res.fixes[0]?.status, "proposed");
      assert.equal(res.fixes[0]?.git_backed, true);
      assert.equal(res.fixes[0]?.git_target?.file, "Dream.md");

      assert.equal(records.length, 1);
      const propInput = records[0]!.input as CauseFixProposalInput;
      assert.deepEqual(propInput.git_target, {
        kind: "pr",
        repo: "github.com/stakwork/strut",
        file: "Dream.md",
        message: "Dream concept needs clearer 5 Whys rule",
      });
    });

    it("supports multi-lever, noop, and human-only routing (including target-lever mismatch)", async () => {
      const conceptRef = await seedTargetNode(CONCEPT_TYPE, "Shared Policy");
      const wfRef = await seedTargetNode("StrutWorkflow", "policy-wf");
      const stepRef = await seedTargetNode("StrutStep", "acme/only-step");

      const ev1 = await seedRefutedEvidence("cl-multi", evidenceId("ev-multi-1"));
      const multi = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-multi",
        root: {
          name: "Policy mismatch between Concept and workflow",
          root_kind: "concept",
          target_ref: "Shared Policy",
          target_node_ref_id: conceptRef,
        },
        symptom: { name: "Workflow violates policy" },
        caused: [{ ref_id: ev1 }],
      });
      // Link a second ABOUT target (StrutWorkflow) so the Root Cause spans two artifacts.
      await b.edges.write({
        edge: CAUSE_EDGES.ABOUT,
        source_ref_id: multi.root.ref_id,
        target_ref_id: wfRef,
      });

      // 1. Plan-only mode identifies multi_lever + both suggested levers
      const planRes = await routeRootCause(multi.root.ref_id, { causeBackend: b });
      assert.ok(planRes);
      assert.equal(planRes.action, "multi_lever");
      assert.equal(planRes.multi_artifact, true);
      assert.deepEqual(new Set(planRes.suggested_levers), new Set(["concept", "workflow"]));

      // 2. Multi-lever drafter produces two CandidateFixes: one promotes, one drops
      const { cap: proposals, records } = createMemoryProposals();
      const multiRes = await routeRootCause(multi.root.ref_id, {
        causeBackend: b,
        drafter: (ctx) => ({
          action: "multi_lever",
          reason: "Update both Shared Policy concept and policy-wf",
          fixes: [
            {
              fix: {
                cause_id: ctx.summary.ref_id,
                lever: "concept",
                target_ref: "Shared Policy",
                diff: { edits: [{ old: "Original", new: "Clarified" }] },
                summary: "Clarify Shared Policy",
              },
            },
            {
              fix: {
                cause_id: ctx.summary.ref_id,
                lever: "workflow",
                target_ref: "policy-wf",
                diff: { edits: [{ old: "a", new: "b" }] },
                summary: "Align policy-wf",
              },
            },
          ],
        }),
        runTrial: async (input) =>
          makeFakeTrialResult(input.fix!, input.fix!.lever === "concept" ? "promote" : "drop"),
        proposals,
      });
      assert.ok(multiRes);
      assert.equal(multiRes.action, "multi_lever");
      assert.equal(multiRes.fixes.length, 2);
      assert.equal(multiRes.fixes[0]!.status, "proposed");
      assert.equal(multiRes.fixes[1]!.status, "dropped");
      assert.equal(records.length, 1);

      // 3. No-op drafter outcome
      const noopRes = await routeRootCause(multi.root.ref_id, {
        causeBackend: b,
        drafter: () => ({ action: "noop", reason: "Already fixed by recent PR" }),
        proposals,
      });
      assert.equal(noopRes?.action, "noop");
      assert.equal(noopRes?.reason, "Already fixed by recent PR");

      // 4. Target-lever mismatch automatically routes to human_only without invoking drafter or trials
      const evMismatch = await seedRefutedEvidence("cl-mis", evidenceId("ev-mis-1"));
      const mismatch = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-mis",
        root: {
          name: "Concept root pointing at a step",
          root_kind: "concept",
          target_ref: "acme/only-step",
          target_node_ref_id: stepRef,
        },
        symptom: { name: "Step failed" },
        caused: [{ ref_id: evMismatch }],
      });
      let drafterCalled = false;
      const mismatchRes = await routeRootCause(mismatch.root.ref_id, {
        causeBackend: b,
        drafter: () => {
          drafterCalled = true;
          return { action: "noop", reason: "should not be called" };
        },
      });
      assert.equal(drafterCalled, false);
      assert.equal(mismatchRes?.action, "human_only");
      assert.match(mismatchRes?.reason ?? "", /does not match/i);
    });

    it("drops failing fixes, holds flagged fixes by default, and enforces batch totalBudgetUsd", async () => {
      const wf1 = await seedTargetNode("StrutWorkflow", "wf-budget-1");
      const wf2 = await seedTargetNode("StrutWorkflow", "wf-budget-2");
      const ev1 = await seedRefutedEvidence("cl-b1", evidenceId("ev-b1"));
      const ev2 = await seedRefutedEvidence("cl-b2", evidenceId("ev-b2"));

      const c1 = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-b",
        root: { name: "Root 1", root_kind: "prompt", target_ref: "wf-budget-1", target_node_ref_id: wf1 },
        symptom: { name: "S1" },
        caused: [{ ref_id: ev1 }],
      });
      await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-b",
        root: { name: "Root 2", root_kind: "prompt", target_ref: "wf-budget-2", target_node_ref_id: wf2 },
        symptom: { name: "S2" },
        caused: [{ ref_id: ev2 }],
      });

      const { cap: proposals, records } = createMemoryProposals();

      // Flagged fix is NOT proposed by default
      const flagRes = await routeRootCause(
        c1.root.ref_id,
        {
          causeBackend: b,
          drafter: (ctx) => ({
            action: "fix",
            fix: {
              cause_id: ctx.summary.ref_id,
              lever: "prompt",
              target_ref: ctx.target_ref,
              diff: { params: { hint: "be concise" } },
              summary: "Add hint",
            },
          }),
          runTrial: async (input) => makeFakeTrialResult(input.fix!, "flag", 0.05),
          proposals,
        },
        { proposeFlagged: false },
      );
      assert.equal(flagRes?.fixes[0]?.status, "flagged_not_proposed");
      assert.equal(records.length, 0);

      // Batch totalBudgetUsd cap stops after first root spends $0.10
      const batch = await routeRootCauses(
        {
          causeBackend: b,
          drafter: (ctx) => ({
            action: "fix",
            fix: {
              cause_id: ctx.summary.ref_id,
              lever: "prompt",
              target_ref: ctx.target_ref,
              diff: { params: { hint: "be concise" } },
              summary: "Add hint",
            },
          }),
          runTrial: async (input) => makeFakeTrialResult(input.fix!, "promote", 0.1),
          proposals,
        },
        { totalBudgetUsd: 0.1 },
      );
      assert.equal(batch.total_examined, 1);
      assert.equal(batch.stopped_by_total_budget, true);
      assert.equal(batch.proposed_count, 1);
      assert.equal(batch.total_trial_cost_usd, 0.1);
    });

    it("exposes cause/route-causes lib step for plan-only and proposal modes", async () => {
      const wfRef = await seedTargetNode("StrutWorkflow", "step-route-wf");
      const evRef = await seedRefutedEvidence("cl-step", evidenceId("ev-step-1"));
      const written = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-step",
        root: {
          name: "step-route-wf needs better model",
          root_kind: "model",
          target_ref: "step-route-wf",
          target_node_ref_id: wfRef,
        },
        symptom: { name: "Malformed YAML" },
        caused: [{ ref_id: evRef }],
      });

      const { cap: proposals, records } = createMemoryProposals();
      const ctx = {
        runId: "run-route-step-1",
        workflow: "cause-router-wf",
        actor: "alice",
        services: { graph: b, proposals },
      } as unknown as StepContext<StrutCapabilities>;

      // Plan-only call
      const plan = (await routeCausesStep.run(
        { root: written.root.ref_id, limit: 50, propose: false },
        ctx,
      )) as { found: boolean; result: { action: string; lever: string; target_ref: string } };
      assert.equal(plan.found, true);
      assert.equal(plan.result.action, "routed");
      assert.equal(plan.result.lever, "model");
      assert.equal(plan.result.target_ref, "step-route-wf");
      assert.equal(records.length, 0);

      // Proposal call with drafted fix
      const proposed = (await routeCausesStep.run(
        {
          root: written.root.ref_id,
          limit: 50,
          propose: true,
          fixes: [
            {
              cause_id: written.root.ref_id,
              fix: {
                cause_id: written.root.ref_id,
                lever: "model",
                target_ref: "step-route-wf",
                diff: { model: "tinker/yaml-v2" },
                summary: "Route step-route-wf to tinker/yaml-v2",
              },
            },
          ],
        },
        ctx,
      )) as { found: boolean; result: { fixes: Array<{ status: string }> } };
      assert.equal(proposed.found, true);
      assert.equal(proposed.result.fixes[0]?.status, "proposed");
      assert.equal(records.length, 1);
      assert.equal(records[0]!.step, CAUSE_APPLY_STEP);
    });
  });
}

// ── End-to-End Integration Test (Real Strut + runCandidateTrial + proposeCauseFix) ──

describe("cause-router end-to-end with real runCandidateTrial and proposeCauseFix (LadybugDB)", () => {
  let tmpDir: string;
  let graph: GraphBackend;

  before(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "strut-cause-router-e2e-"));
    graph = await openGraphBackend({ kind: "ladybug", path: join(tmpDir, "graph.lbug") });
  });

  after(async () => {
    await graph.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("isolates a prompt fix on a real params branch, proves statistical improvement, proposes to cause-review, and leaves main untouched", async () => {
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
      const wfName = "e2e-prompt-wf";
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

      const wfRows = await graph.query(
        `MATCH ${graph.dialect.node("w", "StrutWorkflow", { name: "$name" })} WHERE w.namespace = $ns AND ${graph.dialect.live("w")} RETURN w.ref_id AS ref_id LIMIT 1`,
        { name: wfName, ns: graph.namespace },
      );
      const wfRefId = String(wfRows[0]!["ref_id"]);
      const claim = await graph.nodes.write(
        {
          type: CLAIM_TYPE,
          data: { id: "cl-e2e-1", name: "e2e-prompt-wf returns fixed mode", claim_text: "e2e-prompt-wf returns fixed mode", belief_valid_from: 1798500000 },
        },
        "upsert",
      );
      const ev = await graph.nodes.write(
        {
          type: EVIDENCE_TYPE,
          data: { id: evidenceId("ev-e2e-1"), name: "Returned broken", content: "Returned broken", evidence_status: "collected", evidence_mode: "observed", observed_at: 1798500100 },
        },
        "upsert",
      );
      await graph.edges.write({ edge: CLAIM_EDGES.EVIDENCED_BY, source_ref_id: claim.ref_id, target_ref_id: ev.ref_id, properties: { strength: -1 } });

      const written = await upsertDeduplicatedCauseChain(graph, {
        diagnosis_run_id: "diag-e2e",
        root: {
          name: "Default mode param is broken",
          root_kind: "prompt",
          target_ref: wfName,
          target_node_ref_id: wfRefId,
        },
        symptom: { name: "Workflow output mode is broken" },
        caused: [{ ref_id: ev.ref_id }],
      });

      const { cap: proposals, records } = createMemoryProposals();

      const routed = await routeRootCause(
        written.root.ref_id,
        {
          causeBackend: graph,
          drafter: (ctx) => ({
            action: "fix",
            fix: {
              cause_id: ctx.summary.ref_id,
              lever: "prompt",
              target_ref: ctx.target_ref,
              diff: { params: { mode: "fixed" } },
              summary: "Switch e2e-prompt-wf default mode param to fixed",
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
            costOfRun: () => 0.001,
          },
          proposals,
        },
        {
          budgetUsd: 0.5,
          trialOpts: {
            samplesPerCase: 4,
            claims: [{ id: "cl-e2e-1", text: "e2e-prompt-wf returns fixed mode" }],
            testCases: [{ workflow: wfName, input: {} }],
          },
        },
      );

      assert.ok(routed);
      assert.equal(routed.action, "routed");
      assert.equal(routed.fixes.length, 1);
      assert.equal(routed.fixes[0]!.status, "proposed");
      assert.equal(routed.fixes[0]!.disposition, "promote");
      assert.equal(routed.fixes[0]!.trial?.compare.before.passed, 0);
      assert.equal(routed.fixes[0]!.trial?.compare.after.passed, 4);
      assert.equal(routed.fixes[0]!.trial?.compare.outcome, "better");

      // Pending proposal created for cause-review
      assert.equal(records.length, 1);
      assert.equal(records[0]!.status, "pending");
      assert.equal(records[0]!.step, CAUSE_APPLY_STEP);

      // Live main workflow was NEVER mutated before human approval!
      const liveRun = await strut.run(wfName, {});
      assert.equal((liveRun.output as { mode?: string } | undefined)?.mode, "broken");
    } finally {
      await strut.close().catch(() => undefined);
    }
  });
});
