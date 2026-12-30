import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  isolateCandidateFix,
  type CandidateFix,
} from "./candidate-fix.js";
import {
  CandidateTrialError,
  determineDisposition,
  flattenCauseChain,
  formatCandidateFixDiff,
  runCandidateTrial,
  scoreCompareReport,
  type CandidateTrialRunRecord,
} from "./candidate-trial.js";
import { defineStep, withAccessedNodes } from "./core.js";
import { createStrut, type Strut } from "./createStrut.js";
import type { GraphBackend } from "./graph/backend.js";
import { openGraphBackend } from "./graph/backend.js";
import { writeCauseChain } from "./graph/causes.js";
import { clopperPearsonLow, fisherExactTwoSided } from "./graph/claim-stats.js";
import {
  CLAIM_EDGES,
  SEALED_CLAIMS_NAMESPACE,
  TESTCASE_TYPE,
  testCaseId,
} from "./graph/claims.js";
import { ClaimsWriter } from "./graph/claims-writer.js";
import { composeNodeKey } from "./graph/node-writer.js";
import { projectionsSettled } from "./graph/projector.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import { createRegistry } from "./steps/registry.js";
import { MemoryRunStore } from "./store.js";

// ── Unit tests: diff formatting, cause chain flattening, statistical scoring ──

describe("formatCandidateFixDiff", () => {
  it("formats readable diffs for all 5 levers including app diffs", () => {
    const conceptDiff = formatCandidateFixDiff({
      cause_id: "c1",
      lever: "concept",
      target_ref: "Guide",
      diff: { edits: [{ old: "say foo", new: "say bar" }] },
      summary: "Update Guide",
    });
    assert.match(conceptDiff, /- say foo/);
    assert.match(conceptDiff, /\+ say bar/);

    const promptDiff = formatCandidateFixDiff({
      cause_id: "c2",
      lever: "prompt",
      target_ref: "greet",
      diff: { params: { prefix: "Hello" } },
      summary: "Update prompt param",
    });
    assert.match(promptDiff, /workflow\/greet params/);
    assert.match(promptDiff, /\+ prefix: Hello/);

    const modelDiff = formatCandidateFixDiff({
      cause_id: "c3",
      lever: "model",
      target_ref: "builder",
      diff: { model: "tinker/wf-v1" },
      summary: "Switch model",
    });
    assert.match(modelDiff, /\+ model: tinker\/wf-v1/);

    const toolDiff = formatCandidateFixDiff({
      cause_id: "c4",
      lever: "tool",
      target_ref: "custom/score",
      diff: { edits: [{ old: "return 0;", new: "return 1;" }] },
      summary: "Fix scorer",
    });
    assert.match(toolDiff, /- return 0;/);
    assert.match(toolDiff, /\+ return 1;/);

    const appDiff = formatCandidateFixDiff({
      cause_id: "c5",
      lever: "workflow",
      target_ref: "demo-app",
      diff: { kind: "app", files: { "src/App.tsx": "export default () => null;" } },
      summary: "Update app",
    });
    assert.match(appDiff, /app\/demo-app/);
    assert.match(appDiff, /\+ file: src\/App\.tsx/);
  });
});

describe("flattenCauseChain", () => {
  it("orders CauseChainTreeNode top-down from Root to Symptom with why_level and tier_label", () => {
    const chain = flattenCauseChain({
      ref_id: "root-1",
      identity_key: "ik-root",
      name: "Concept lacks formatting rule",
      root_kind: "concept",
      target_ref: "Guide",
      children: [
        {
          ref_id: "mid-1",
          identity_key: "ik-mid",
          name: "Agent omitted required prefix",
          children: [
            {
              ref_id: "sym-1",
              identity_key: "ik-sym",
              name: "Output failed prefix check",
              children: [],
              about: [],
              caused: [{ edge_ref_id: "e1", ref_id: "ev-1", name: "missing prefix" }],
              sources: [{ edge_ref_id: "e2", ref_id: "run-99" }],
            },
          ],
          about: [],
          caused: [],
          sources: [],
        },
      ],
      about: [{ edge_ref_id: "e3", ref_id: "concept-1", name: "Guide" }],
      caused: [],
      sources: [],
    });

    assert.equal(chain.length, 3);
    assert.equal(chain[0]!.ref_id, "root-1");
    assert.equal(chain[0]!.why_level, 3);
    assert.equal(chain[0]!.tier_label, "Root Cause");
    assert.equal(chain[0]!.root_kind, "concept");
    assert.equal(chain[1]!.tier_label, "Intermediate");
    assert.equal(chain[1]!.why_level, 2);
    assert.equal(chain[2]!.ref_id, "sym-1");
    assert.equal(chain[2]!.why_level, 1);
    assert.equal(chain[2]!.tier_label, "Symptom");
    assert.equal(chain[2]!.evidence_excerpt, "missing prefix");
    assert.equal(chain[2]!.source_run, "run-99");
  });
});

describe("scoreCompareReport and determineDisposition", () => {
  const mkBudget = (overrides: Partial<{ capUsd: number; spentUsd: number; remainingUsd: number; stoppedByBudget: boolean }> = {}) => ({
    capUsd: 1.0,
    spentUsd: 0.12,
    remainingUsd: 0.88,
    stoppedByBudget: false,
    ...overrides,
  });

  it("computes Clopper-Pearson lower bounds, Fisher p-value, observed/asserted split, and cost delta", () => {
    const samples: CandidateTrialRunRecord[] = [];
    for (let i = 0; i < 4; i++) {
      samples.push({
        side: "baseline",
        caseId: "case-1",
        sampleIndex: i,
        workflow: "wf",
        runId: `b-${i}`,
        status: "success",
        costUsd: 0.01,
        verdicts: [
          { claimId: "cl-obs", supports: false, mode: "observed", checkId: "chk-exec" },
          { claimId: "cl-asr", supports: false, mode: "asserted", checkId: "chk-llm" },
        ],
      });
      samples.push({
        side: "candidate",
        caseId: "case-1",
        sampleIndex: i,
        workflow: "wf",
        runId: `c-${i}`,
        status: "success",
        costUsd: 0.015,
        verdicts: [
          { claimId: "cl-obs", supports: true, mode: "observed", checkId: "chk-exec" },
          { claimId: "cl-asr", supports: true, mode: "asserted", checkId: "chk-llm" },
        ],
      });
    }

    const { compare, disposition } = scoreCompareReport({
      testId: "ct-1",
      branch: "fix-1",
      isolation: "concept_branch",
      concept: "Guide",
      claims: [
        { id: "cl-obs", text: "Deterministic format check", concept: "Guide" },
        { id: "cl-asr", text: "Tone check", concept: "Guide" },
      ],
      samples,
      budget: mkBudget({ spentUsd: 0.1 }),
    });

    assert.equal(disposition, "promote");
    assert.equal(compare.outcome, "better");
    assert.equal(compare.before.passed, 0);
    assert.equal(compare.before.judged, 8);
    assert.equal(compare.after.passed, 8);
    assert.equal(compare.after.judged, 8);
    assert.equal(compare.after.low, clopperPearsonLow(8, 8));
    assert.equal(compare.p, fisherExactTwoSided(0, 8, 8, 8));
    assert.ok(compare.p !== null && compare.p < 0.05);

    // Observed vs asserted split
    assert.equal(compare.before.observedPassed, 0);
    assert.equal(compare.before.observedJudged, 4);
    assert.equal(compare.before.assertedPassed, 0);
    assert.equal(compare.before.assertedJudged, 4);
    assert.equal(compare.after.observedPassed, 4);
    assert.equal(compare.after.observedJudged, 4);
    assert.equal(compare.after.assertedPassed, 4);
    assert.equal(compare.after.assertedJudged, 4);

    // Cost delta: candidate (4 * 0.015 = 0.06) - baseline (4 * 0.01 = 0.04) = +0.02
    assert.equal(compare.before.costUsd, 0.04);
    assert.equal(compare.after.costUsd, 0.06);
    assert.equal(compare.costDeltaUsd, 0.02);

    const obsRow = compare.claims.find((c) => c.id === "cl-obs")!;
    const asrRow = compare.claims.find((c) => c.id === "cl-asr")!;
    assert.equal(obsRow.mode, "observed");
    assert.equal(asrRow.mode, "asserted");
  });

  it("drops fixes that tie baseline or regress on any claim", () => {
    const tied: CandidateTrialRunRecord[] = [];
    for (let i = 0; i < 4; i++) {
      tied.push({
        side: "baseline",
        caseId: "c1",
        sampleIndex: i,
        workflow: "wf",
        status: "success",
        costUsd: 0,
        verdicts: [{ claimId: "cl-1", supports: true, mode: "observed" }],
      });
      tied.push({
        side: "candidate",
        caseId: "c1",
        sampleIndex: i,
        workflow: "wf",
        status: "success",
        costUsd: 0,
        verdicts: [{ claimId: "cl-1", supports: true, mode: "observed" }],
      });
    }
    const tiedRes = scoreCompareReport({
      testId: "ct-tied",
      branch: "fix-tied",
      isolation: "params_branch",
      claims: [{ id: "cl-1", text: "Holds" }],
      samples: tied,
      budget: mkBudget(),
    });
    assert.equal(tiedRes.disposition, "drop");

    // Regression on one claim drops even if another claim improved
    const mixed: CandidateTrialRunRecord[] = [];
    for (let i = 0; i < 5; i++) {
      mixed.push({
        side: "baseline",
        caseId: "c1",
        sampleIndex: i,
        workflow: "wf",
        status: "success",
        costUsd: 0,
        verdicts: [
          { claimId: "cl-good", supports: false, mode: "observed" },
          { claimId: "cl-bad", supports: true, mode: "observed" },
        ],
      });
      mixed.push({
        side: "candidate",
        caseId: "c1",
        sampleIndex: i,
        workflow: "wf",
        status: "success",
        costUsd: 0,
        verdicts: [
          { claimId: "cl-good", supports: true, mode: "observed" },
          { claimId: "cl-bad", supports: false, mode: "observed" },
        ],
      });
    }
    const regRes = scoreCompareReport({
      testId: "ct-reg",
      branch: "fix-reg",
      isolation: "concept_branch",
      claims: [
        { id: "cl-good", text: "Improved" },
        { id: "cl-bad", text: "Regressed" },
      ],
      samples: mixed,
      budget: mkBudget(),
    });
    assert.equal(regRes.disposition, "drop");
    assert.match(regRes.dispositionReason, /Regressed/);
  });

  it("flags directional improvement that stopped early under budget cap before reaching significance", () => {
    const samples: CandidateTrialRunRecord[] = [
      {
        side: "baseline",
        caseId: "c1",
        sampleIndex: 0,
        workflow: "wf",
        status: "success",
        costUsd: 0.03,
        verdicts: [{ claimId: "cl-1", supports: false, mode: "observed" }],
      },
      {
        side: "candidate",
        caseId: "c1",
        sampleIndex: 0,
        workflow: "wf",
        status: "success",
        costUsd: 0.03,
        verdicts: [{ claimId: "cl-1", supports: true, mode: "observed" }],
      },
    ];
    const { compare, disposition, dispositionReason } = scoreCompareReport({
      testId: "ct-flag",
      branch: "fix-flag",
      isolation: "params_branch",
      claims: [{ id: "cl-1", text: "Pass" }],
      samples,
      budget: mkBudget({ capUsd: 0.05, spentUsd: 0.06, remainingUsd: 0, stoppedByBudget: true }),
    });
    assert.equal(compare.outcome, "same"); // 0/1 vs 1/1 has p = 1.0
    assert.equal(disposition, "flag");
    assert.match(dispositionReason, /budget cap/i);
    assert.equal(determineDisposition(compare, { requireSignificance: false }).disposition, "promote");
  });
});

// ── End-to-end integration tests on real graph-backed Strut ────────────────

describe("runCandidateTrial end-to-end (Concept branch, params branch, throwaway, budget cap, sealed exclusion)", () => {
  let root = "";
  let backend: GraphBackend;
  let strut: Strut;

  const readConceptStep = defineStep({
    type: "test/read-concept",
    input: z.object({ name: z.string() }),
    output: z.any(),
    async run(cfg, ctx) {
      const g = (ctx.services as { graph?: GraphBackend }).graph!;
      const schema = await g.schemas.schema("Concept");
      const key = composeNodeKey(schema!, { name: cfg.name });
      const node = await g.reader.getNodeByKey("Concept", key, g.namespace);
      const docs = String(node?.properties["docs"] ?? "");
      if (node) {
        return withAccessedNodes({ docs }, [
          {
            ref_id: node.ref_id,
            node_type: "Concept",
            name: cfg.name,
            version: typeof node.properties["version"] === "string" ? (node.properties["version"] as string) : undefined,
          },
        ]);
      }
      return { docs };
    },
  });

  before(async () => {
    root = join(tmpdir(), `strut-candidate-trial-${randomUUID()}`);
    await mkdir(root, { recursive: true });
    backend = await openGraphBackend(
      { kind: "ladybug", path: join(root, "graph.lbug"), namespace: "default" },
      { embeddings: false },
    );
    await seedStrutDomain(backend);
    backend.schemas.invalidate();
  });

  after(async () => {
    await backend.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  });

  beforeEach(async () => {
    const dataDir = join(root, `run-${randomUUID()}`);
    await mkdir(dataDir, { recursive: true });
    const workspace = new GraphWorkspaceStore(backend, {
      materializeDir: join(dataDir, "steps"),
      appsDir: join(dataDir, "apps"),
    });
    const registry = await createRegistry([readConceptStep]);
    strut = await createStrut({
      workspace,
      store: new MemoryRunStore(),
      registry,
      dataDir,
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
  });

  afterEach(async () => {
    await projectionsSettled(backend);
    await strut.close().catch(() => undefined);
  });

  async function seedConcept(name: string, docs: string): Promise<string> {
    const res = await backend.nodes.write({ type: "Concept", data: { name, docs } }, "upsert");
    return res.ref_id;
  }

  async function readMainConceptDocs(name: string): Promise<string> {
    const schema = await backend.schemas.schema("Concept");
    const node = await backend.reader.getNodeByKey("Concept", composeNodeKey(schema!, { name }), backend.namespace);
    return String(node?.properties["docs"] ?? "");
  }

  it("runs a real Concept branch trial end-to-end with observed checks, Cause chain, and ReviewCard promotion", async () => {
    const conceptRef = await seedConcept("ReplyRule", "Always reply with LEGACY.");
    await strut.workspace.publishWorkflowByContent(
      "use-reply-rule",
      `name: use-reply-rule
steps:
  - id: read
    type: test/read-concept
    config:
      name: ReplyRule
`,
    );

    // Seed a real open Claim + deterministic `exec` (observed) check on the workflow
    const writer = new ClaimsWriter(backend);
    const authored = await writer.addClaim({
      subjects: [{ kind: "workflow", name: "use-reply-rule" }],
      text: "use-reply-rule reads ReplyRule containing MODERN",
      speaker: "human",
      checks: [
        {
          name: "modern-check",
          step_type: "exec",
          run_when: "run",
          policy: "always",
          step_config: JSON.stringify({
            cmd: "node",
            args: [
              "-e",
              "const d = process.argv[1] || ''; process.exit(d.includes('MODERN') ? 0 : 1);",
              "{{ input.output.docs }}",
            ],
          }),
        },
      ],
    });
    const claimId = authored.id;

    // Link a time-cut TestCase to the Claim
    const cut = new Date(Date.now() + 60_000).toISOString();
    const tcId = testCaseId("use-reply-rule", {}, undefined, cut);
    const tcNode = await backend.nodes.write(
      {
        type: TESTCASE_TYPE,
        data: {
          name: tcId,
          id: tcId,
          case_workflow: "use-reply-rule",
          case_input: JSON.stringify({}),
          case_cut: cut,
          case_read: JSON.stringify(["ReplyRule"]),
        },
      },
      "upsert",
    );
    const claimRow = await strut.verifier!.reader.getClaim(claimId, { includeSealed: false });
    assert.ok(claimRow);
    await backend.edges.write({
      edge: CLAIM_EDGES.TESTS,
      source_ref_id: tcNode.ref_id,
      target_ref_id: claimRow.ref_id,
    });

    // Write a real 2-rung Cause chain in the graph so runCandidateTrial loads it into the ReviewCard
    const writtenCause = await writeCauseChain(backend, {
      diagnosis_run_id: "diag-trial-1",
      root: {
        root_kind: "concept",
        target_ref: "ReplyRule",
        target_node_ref_id: conceptRef,
        name: "ReplyRule still prescribes LEGACY instead of MODERN",
        description: "Outdated Concept text",
      },
      symptom: {
        name: "modern-check refuted on use-reply-rule",
      },
    });

    const fix: CandidateFix<"concept"> = {
      cause_id: writtenCause.root.ref_id,
      lever: "concept",
      target_ref: "ReplyRule",
      diff: { edits: [{ old: "LEGACY", new: "MODERN" }] },
      summary: "Update ReplyRule from LEGACY to MODERN",
    };

    const result = await runCandidateTrial(
      { fix },
      {
        strut,
        reader: strut.verifier!.reader,
        verifier: strut.verifier!,
        causeBackend: backend,
      },
      {
        claimIds: [claimId],
        samplesPerCase: 4,
        budgetUsd: 0.5,
      },
    );

    // Live main Concept must remain untouched!
    assert.equal(await readMainConceptDocs("ReplyRule"), "Always reply with LEGACY.");

    // Statistical Compare & ReviewCard assertions
    assert.equal(result.isolation, "concept_branch");
    assert.equal(result.executedPairs, 4);
    assert.equal(result.compare.before.passed, 0);
    assert.equal(result.compare.before.judged, 4);
    assert.equal(result.compare.after.passed, 4);
    assert.equal(result.compare.after.judged, 4);
    assert.equal(result.compare.outcome, "better");
    assert.ok(result.compare.p !== null && result.compare.p < 0.05);
    assert.equal(result.compare.after.low, clopperPearsonLow(4, 4));
    assert.equal(result.compare.before.observedJudged, 4);
    assert.equal(result.compare.after.observedPassed, 4);
    assert.equal(result.compare.after.assertedJudged, 0);

    assert.equal(result.disposition, "promote");
    assert.equal(result.dropped, false);
    assert.ok(result.reviewCard);
    assert.equal(result.reviewCard.root_lever, "concept");
    assert.equal(result.reviewCard.cause_id, writtenCause.root.ref_id);
    assert.equal(result.reviewCard.cause_chain.length, 2);
    assert.equal(result.reviewCard.cause_chain[0]!.tier_label, "Root Cause");
    assert.equal(result.reviewCard.cause_chain[1]!.tier_label, "Symptom");
    assert.match(result.reviewCard.diff, /- LEGACY/);
    assert.match(result.reviewCard.diff, /\+ MODERN/);

    // Branch was cleaned up automatically
    assert.equal(await strut.services.branches!.get(result.branch_id), null);
  });

  it("runs a real workflow params branch trial under a low dollar budget cap and stops cleanly", async () => {
    await strut.workspace.publishWorkflowByContent(
      "tone-reply",
      `name: tone-reply
params:
  prefix: "OLD"
steps:
  - id: out
    type: pack
    config:
      text: "{{ params.prefix }}: {{ input.msg }}"
`,
    );

    const fix: CandidateFix<"prompt"> = {
      cause_id: "cause-prompt-1",
      lever: "prompt",
      target_ref: "tone-reply",
      diff: { params: { prefix: "NEW" } },
      summary: "Switch tone-reply prefix from OLD to NEW",
    };

    // Each run reports $0.02 cost; budget cap is $0.05 -> only 1 full pair ($0.04) plus
    // 1 baseline run ($0.02 -> $0.06 >= $0.05) can start before budget halts remaining pairs.
    const result = await runCandidateTrial(
      { fix },
      {
        strut,
        evaluateRun: async ({ runResult }) => {
          const text = String((runResult.output as { text?: string } | undefined)?.text ?? "");
          return [{ claimId: "cl-prefix", supports: text.startsWith("NEW:"), mode: "observed" }];
        },
        costOfRun: () => 0.02,
      },
      {
        claims: [{ id: "cl-prefix", text: "Reply starts with NEW:" }],
        testCases: [
          { workflow: "tone-reply", input: { msg: "a" }, cut: new Date().toISOString() },
          { workflow: "tone-reply", input: { msg: "b" }, cut: new Date().toISOString() },
        ],
        samplesPerCase: 4,
        budgetUsd: 0.05,
      },
    );

    assert.equal(result.isolation, "params_branch");
    assert.equal(result.plannedPairs, 8);
    assert.equal(result.executedPairs, 1);
    assert.equal(result.budget.stoppedByBudget, true);
    assert.equal(result.budget.capUsd, 0.05);
    assert.ok(result.budget.spentUsd >= 0.05);
    assert.equal(result.budget.remainingUsd, 0);
    // Directional improvement (0/2 vs 1/1) stopped early by budget -> flagged
    assert.equal(result.disposition, "flag");
    assert.equal(result.dropped, false);
    assert.ok(result.reviewCard);

    // Live main workflow params remain unchanged
    const mainRun = await strut.run("tone-reply", { msg: "verify-main" });
    assert.equal((mainRun.output as { text: string }).text, "OLD: verify-main");
  });

  it("drops a params branch fix that fails to beat baseline (reviewCard is null)", async () => {
    await strut.workspace.publishWorkflowByContent(
      "noop-wf",
      `name: noop-wf
params:
  tag: "v1"
steps:
  - id: out
    type: pack
    config:
      tag: "{{ params.tag }}"
`,
    );

    const fix: CandidateFix<"prompt"> = {
      cause_id: "cause-noop",
      lever: "prompt",
      target_ref: "noop-wf",
      diff: { params: { tag: "v1-alt" } },
      summary: "Change tag without fixing failure",
    };

    const result = await runCandidateTrial(
      { fix },
      {
        strut,
        evaluateRun: async () => [{ claimId: "cl-fail", supports: false, mode: "observed" }],
      },
      {
        claims: [{ id: "cl-fail", text: "Always fails" }],
        testCases: [{ workflow: "noop-wf", input: {} }],
        samplesPerCase: 4,
        budgetUsd: 0.5,
      },
    );

    assert.equal(result.disposition, "drop");
    assert.equal(result.dropped, true);
    assert.equal(result.reviewCard, null);
    assert.equal(result.compare.before.passed, 0);
    assert.equal(result.compare.after.passed, 0);
  });

  it("runs paired baseline vs. throwaway candidate trials for workflow lever without mutating live workspace", async () => {
    await strut.workspace.publishWorkflowByContent(
      "calc-wf",
      `name: calc-wf
steps:
  - id: out
    type: pack
    config:
      ok: false
`,
    );

    const fix: CandidateFix<"workflow"> = {
      cause_id: "cause-wf-1",
      lever: "workflow",
      target_ref: "calc-wf",
      diff: { edits: [{ old: "ok: false", new: "ok: true" }] },
      summary: "Flip ok to true in calc-wf",
    };

    const handle = await isolateCandidateFix(fix, { strut });
    const result = await runCandidateTrial(
      { handle },
      {
        strut,
        evaluateRun: async ({ runResult }) => {
          const ok = (runResult.output as { ok?: boolean } | undefined)?.ok === true;
          return [{ claimId: "cl-ok", supports: ok, mode: "observed" }];
        },
      },
      {
        claims: [{ id: "cl-ok", text: "calc-wf outputs ok: true" }],
        testCases: [{ workflow: "calc-wf", input: {} }],
        samplesPerCase: 4,
        budgetUsd: 1.0,
        cleanupHandle: true,
      },
    );

    assert.equal(result.isolation, "throwaway");
    assert.equal(result.disposition, "promote");
    assert.equal(result.compare.before.passed, 0);
    assert.equal(result.compare.after.passed, 4);
    assert.ok(result.reviewCard);

    // Live workspace still has v1 (`ok: false`)
    const liveRun = await strut.run("calc-wf", {});
    assert.equal((liveRun.output as { ok: boolean }).ok, false);
  });

  it("strictly refuses sealed Claims and stops immediately when budgetUsd is 0", async () => {
    await strut.workspace.publishWorkflowByContent(
      "sealed-wf",
      `name: sealed-wf
steps:
  - id: out
    type: pack
    config:
      ok: true
`,
    );

    // Author a sealed Claim directly in SEALED_CLAIMS_NAMESPACE
    const writer = new ClaimsWriter(backend);
    const sealed = await writer.addClaim({
      subjects: [{ kind: "workflow", name: "sealed-wf" }],
      text: "Hidden eval claim",
      speaker: "human",
      sealed: true,
      checks: [{ name: "c", step_type: "exec", run_when: "run", policy: "always", step_config: JSON.stringify({ cmd: "true" }) }],
    });
    const reader = strut.verifier!.reader;
    const sealedCheck = await reader.getClaim(sealed.id, { includeSealed: true });
    assert.equal(sealedCheck?.sealed, true);
    assert.equal(SEALED_CLAIMS_NAMESPACE, "sealed");

    const fix: CandidateFix<"prompt"> = {
      cause_id: "cause-sealed",
      lever: "prompt",
      target_ref: "sealed-wf",
      diff: { params: { x: 1 } },
      summary: "Attempt trial on sealed claim",
    };

    await assert.rejects(
      () =>
        runCandidateTrial(
          { fix },
          { strut, reader },
          {
            claimIds: [sealed.id],
            testCases: [{ workflow: "sealed-wf", input: {} }],
            samplesPerCase: 1,
            budgetUsd: 1.0,
          },
        ),
      (err: unknown) => err instanceof CandidateTrialError && /sealed/i.test(err.message),
    );

    // Zero budget stops immediately with 0 pairs run
    const zeroRes = await runCandidateTrial(
      { fix },
      { strut },
      {
        claims: [{ id: "open-1", text: "Open claim" }],
        testCases: [{ workflow: "sealed-wf", input: {} }],
        samplesPerCase: 2,
        budgetUsd: 0,
      },
    );
    assert.equal(zeroRes.executedPairs, 0);
    assert.equal(zeroRes.budget.stoppedByBudget, true);
    assert.equal(zeroRes.disposition, "flag");
  });
});
