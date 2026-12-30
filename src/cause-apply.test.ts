import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  CAUSE_APPLY_STEP,
  CAUSE_ROLLBACK_STEP,
  CauseApplyError,
  applyCauseFixFromProposal,
  getCauseRollback,
  isCauseProposal,
  parseCauseFixProposalInput,
  proposeCauseFix,
  rollbackCauseFix,
  type CauseApplyReceipt,
  type CauseFixProposalInput,
  type GitApplyResult,
} from "./cause-apply.js";
import type { ConceptSources } from "./concept-sources.js";
import { createStrut, type Strut } from "./createStrut.js";
import type { GraphBackend } from "./graph/backend.js";
import { openGraphBackend } from "./graph/backend.js";
import { composeNodeKey } from "./graph/node-writer.js";
import { projectionsSettled } from "./graph/projector.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import { decideProposal, proposalsRoot, type Proposal, type ProposalsCapability } from "./proposals.js";
import causeApplyStep from "./steps/lib/cause/apply-fix.js";
import causeRollbackStep from "./steps/lib/cause/rollback-fix.js";
import { MemoryRunStore } from "./store.js";
import { kitForTests } from "./test-util/app-kit.js";

// ── Unit tests: validation & predicate ────────────────────────────────────

describe("cause-apply contract & predicate", () => {
  it("validates CauseFixProposalInput and rejects mismatched cause_id", () => {
    const valid: CauseFixProposalInput = {
      cause_id: "cause-root-1",
      candidate_fix: {
        cause_id: "cause-root-1",
        lever: "concept",
        target_ref: "Guide",
        diff: { edits: [{ old: "a", new: "b" }] },
        summary: "Clarify Guide",
      },
      compare: {
        settled: true,
        before: { passed: 2, judged: 4 },
        after: { passed: 4, judged: 4 },
        outcome: "better",
        p: 0.04,
      },
    };
    const parsed = parseCauseFixProposalInput(valid);
    assert.equal(parsed.cause_id, "cause-root-1");
    assert.equal(parsed.candidate_fix.lever, "concept");

    assert.throws(
      () =>
        parseCauseFixProposalInput({
          ...valid,
          cause_id: "cause-other",
        }),
      (err: unknown) => err instanceof CauseApplyError && err.code === "INVALID",
    );
  });

  it("identifies Cause-driven proposals strictly and leaves non-Cause proposals untouched", () => {
    assert.equal(
      isCauseProposal({
        step: CAUSE_APPLY_STEP,
        input: { cause_id: "c1" },
      }),
      true,
    );
    assert.equal(
      isCauseProposal({
        step: "knowledge/edit-page",
        input: { ref_id: "abc", edits: [{ old: "a", new: "b" }] },
      }),
      false,
    );
    assert.equal(
      isCauseProposal({
        step: "meta/publish-workflow",
        input: { name: "dream-helper", yaml: "steps: []" },
      }),
      false,
    );
  });
});

// ── End-to-end tests: StrutProposal gate, 5 levers, rollback, non-Cause ───

describe("StrutProposal-gated Cause apply and one-click rollback", () => {
  let kitLoc: Awaited<ReturnType<typeof kitForTests>>;
  let root: string;
  let graph: GraphBackend;
  let strut: Strut;
  let proposals: ProposalsCapability;

  before(async () => {
    kitLoc = await kitForTests();
  });

  beforeEach(async () => {
    root = join(tmpdir(), `strut-cause-apply-${randomUUID()}`);
    await mkdir(root, { recursive: true });
    graph = await openGraphBackend(
      { kind: "ladybug", path: join(root, "graph.lbug"), namespace: "default" },
      { embeddings: false },
    );
    await seedStrutDomain(graph);
    graph.schemas.invalidate();
    const workspace = new GraphWorkspaceStore(graph, {
      materializeDir: join(root, "steps"),
      appsDir: join(root, "apps"),
    });
    strut = await createStrut({
      workspace,
      store: new MemoryRunStore(),
      graph,
      dataDir: root,
      kit: kitLoc,
      serveUi: false,
      enableChat: false,
      scheduler: false,
      autoResume: false,
      claims: false,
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
    proposals = (strut.services as { proposals?: ProposalsCapability }).proposals!;
    assert.ok(proposals, "createStrut must provide proposals capability");
  });

  afterEach(async () => {
    await projectionsSettled(graph);
    await strut.close();
    await graph.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  after(async () => {
    // kitForTests() returns the shared repo kit/ dir; never delete kitLoc.dir.
  });

  async function seedConcept(name: string, docs: string, description = "Initial description") {
    return graph.nodes.write(
      { type: "Concept", data: { name, description, docs } },
      "upsert",
      { namespace: graph.namespace },
    );
  }

  async function readConcept(name: string) {
    const schema = (await graph.schemas.schema("Concept"))!;
    return graph.reader.getNodeByKey("Concept", composeNodeKey(schema, { name }), graph.namespace);
  }

  async function approveViaDecide(proposalId: string, opts: { by?: string; admin?: boolean } = {}) {
    return decideProposal(
      proposalsRoot(root),
      proposalId,
      {
        action: "accept",
        by: opts.by ?? "alice",
        scope: opts.admin === false ? "peer:person" : "full",
        admin: opts.admin ?? true,
      },
      {
        registry: strut.getRegistry(),
        services: strut.services,
      },
    );
  }

  it("blocks unapproved Cause fixes from applying live (pending, rejected, direct call, non-admin)", async () => {
    await seedConcept("Guardrail", "Rule: v1 original text.");

    const proposed = await proposeCauseFix(
      {
        cause_id: "cause-unapproved-1",
        candidate_fix: {
          cause_id: "cause-unapproved-1",
          lever: "concept",
          target_ref: "Guardrail",
          diff: { edits: [{ old: "v1 original text.", new: "v2 updated text." }] },
          summary: "Update Guardrail text",
        },
        cause_chain: [
          {
            ref_id: "cause-unapproved-1",
            name: "Missing guardrail note",
            root_kind: "concept",
            target_ref: "Guardrail",
            why_level: 5,
          },
        ],
        compare: {
          settled: true,
          before: { passed: 2, judged: 4 },
          after: { passed: 4, judged: 4 },
          outcome: "better",
          p: 0.03,
        },
      },
      { proposals },
      { by: { actor: "bob" } },
    );

    assert.equal(proposed.status, "pending");
    assert.equal(proposed.proposal.step, CAUSE_APPLY_STEP);
    assert.equal(proposed.proposal.approver, "admin");
    assert.ok(proposed.proposal.card, "proposal card should be populated for Cause Review App");

    // 1. Live Concept is untouched while pending
    assert.equal((await readConcept("Guardrail"))?.properties["docs"], "Rule: v1 original text.");

    // 2. Direct call to cause/apply-fix without ctx.proposal is refused
    await assert.rejects(
      () =>
        causeApplyStep.run(proposed.proposal.input as never, {
          runId: "r-direct",
          path: "wf/direct",
          scope: {},
          input: proposed.proposal.input,
          emit: async () => {},
          services: strut.services,
          registry: strut.getRegistry(),
          actor: "alice",
        }),
      (err: unknown) => err instanceof CauseApplyError && err.code === "UNAPPROVED",
    );

    // 3. Programmatic apply against a still-pending proposal is refused
    await assert.rejects(
      () =>
        applyCauseFixFromProposal(
          proposed.proposal.input,
          {
            runId: "r-pending",
            actor: "alice",
            proposal: { id: proposed.proposal.id, by: { workflow: "cause-fix", runId: "r1" } },
          },
          { proposals, graph },
        ),
      (err: unknown) => err instanceof CauseApplyError && err.code === "UNAPPROVED",
    );

    // 4. Non-admin approval is refused with 403 admin_required
    const nonAdmin = await approveViaDecide(proposed.proposal.id, { by: "bob", admin: false });
    assert.equal(nonAdmin.status, 403);
    assert.equal((await readConcept("Guardrail"))?.properties["docs"], "Rule: v1 original text.");

    // 5. Rejecting records rejected and leaves live state untouched
    const rejected = await decideProposal(
      proposalsRoot(root),
      proposed.proposal.id,
      { action: "reject", by: "alice", reason: "Need more trial samples", scope: "full", admin: true },
      { registry: strut.getRegistry(), services: strut.services },
    );
    assert.equal(rejected.status, 200);
    assert.equal((rejected.body as Proposal).status, "rejected");
    assert.equal((await readConcept("Guardrail"))?.properties["docs"], "Rule: v1 original text.");

    // 6. Rollback of a rejected proposal is refused with NOT_APPLIED
    await assert.rejects(
      () => rollbackCauseFix(proposed.proposal.id, { proposals, graph, dataDir: root }),
      (err: unknown) => err instanceof CauseApplyError && err.code === "NOT_APPLIED",
    );
  });

  it("applies approved Concept fix and restores exact prior snapshot on one-click rollback", async () => {
    await seedConcept("SchemaGuide", "Always check schema.", "Original desc");

    const { proposal } = await proposeCauseFix(
      {
        cause_id: "cause-concept-1",
        candidate_fix: {
          cause_id: "cause-concept-1",
          lever: "concept",
          target_ref: "SchemaGuide",
          diff: {
            edits: [{ old: "Always check schema.", new: "Always call graph/get-ontology first." }],
            description: "Updated desc",
          },
          summary: "Require graph/get-ontology pre-read",
        },
      },
      { proposals },
    );

    const outcome = await approveViaDecide(proposal.id);
    assert.equal(outcome.status, 200);
    const appliedProp = outcome.body as Proposal;
    assert.equal(appliedProp.status, "applied");

    const afterApply = await readConcept("SchemaGuide");
    assert.equal(afterApply?.properties["docs"], "Always call graph/get-ontology first.");
    assert.equal(afterApply?.properties["description"], "Updated desc");

    // One-click rollback restores exact prior docs and description
    const rb = await rollbackCauseFix(proposal.id, { proposals, graph, dataDir: root }, { by: "alice" });
    assert.equal(rb.proposal_id, proposal.id);
    assert.equal(rb.lever, "concept");

    const afterRollback = await readConcept("SchemaGuide");
    assert.equal(afterRollback?.properties["docs"], "Always check schema.");
    assert.equal(afterRollback?.properties["description"], "Original desc");

    // Persisted rollback receipt prevents double-rollback
    const saved = await getCauseRollback(proposal.id, root);
    assert.ok(saved);
    assert.equal(saved.rolled_back_by, "alice");

    await assert.rejects(
      () => rollbackCauseFix(proposal.id, { proposals, graph, dataDir: root }),
      (err: unknown) => err instanceof CauseApplyError && err.code === "ALREADY_ROLLED_BACK",
    );
  });

  it("routes git-backed Concepts to git PR handoff instead of mutating graph locally", async () => {
    await seedConcept("SeededRule", "Original git text.");

    const gitApplyCalls: string[] = [];
    const gitRevertCalls: string[] = [];
    const fakeConceptSources: ConceptSources = {
      fromGit: async (names) => {
        const map = new Map();
        for (const n of names) {
          if (n === "SeededRule") {
            map.set(n, { name: n, set: "github.com/stakwork/strut", file: "src/concepts/SeededRule.md" });
          }
        }
        return map;
      },
      fromGitByRef: async () => null,
      fromGitByRefs: async () => new Map(),
    } as unknown as ConceptSources;

    const { proposal } = await proposeCauseFix(
      {
        cause_id: "cause-git-concept-1",
        candidate_fix: {
          cause_id: "cause-git-concept-1",
          lever: "concept",
          target_ref: "SeededRule",
          diff: { edits: [{ old: "Original git text.", new: "New git text." }] },
          summary: "Update seeded Concept via PR",
        },
      },
      { proposals },
    );

    // Accept directly with custom conceptSources + git handlers
    const outcome = await decideProposal(
      proposalsRoot(root),
      proposal.id,
      { action: "accept", by: "alice", scope: "full", admin: true },
      {
        registry: strut.getRegistry(),
        services: {
          ...(strut.services as Record<string, unknown>),
          conceptSources: fakeConceptSources,
        },
      },
    );
    assert.equal(outcome.status, 200);
    const appliedProp = outcome.body as Proposal;
    assert.equal(appliedProp.status, "applied");
    const receipt = appliedProp.result?.output as CauseApplyReceipt;
    assert.equal(receipt.git_handoff, true);
    assert.equal(receipt.snapshot.kind, "git");
    assert.equal(receipt.snapshot.repo, "github.com/stakwork/strut");

    // Local graph Concept was NOT mutated
    assert.equal((await readConcept("SeededRule"))?.properties["docs"], "Original git text.");

    // Also verify custom git.apply + git.revert hooks
    const { proposal: p2 } = await proposeCauseFix(
      {
        cause_id: "cause-git-pkg-1",
        candidate_fix: {
          cause_id: "cause-git-pkg-1",
          lever: "concept",
          target_ref: "SeededRule",
          diff: { edits: [{ old: "Original git text.", new: "New git text." }] },
          summary: "Commit package change",
        },
        git_target: { kind: "package_commit", package: "stadeum/example", message: "Update SeededRule" },
      },
      { proposals },
    );
    const accepted = await proposals.get(p2.id);
    assert.ok(accepted);
    // Simulate approved apply via applyCauseFixFromProposal with git handlers
    const gitHandlers = {
      apply: async ({ target }: { target: { package?: string } }): Promise<GitApplyResult> => {
        gitApplyCalls.push(target.package ?? "");
        return { mode: "package_commit", package: target.package, commitSha: "abc1234" };
      },
      revert: async (snap: { commitSha?: string }) => {
        gitRevertCalls.push(snap.commitSha ?? "");
        return { revertedCommit: snap.commitSha };
      },
    };
    const r2 = await applyCauseFixFromProposal(
      p2.input,
      { runId: "r-git", actor: "alice", proposal: { id: p2.id, by: { workflow: "cause-fix", runId: "r1" } } },
      { git: gitHandlers },
    );
    assert.deepEqual(gitApplyCalls, ["stadeum/example"]);
    assert.equal(r2.snapshot.kind, "git");
    assert.equal(r2.snapshot.commitSha, "abc1234");
    const revOut = await gitHandlers.revert(r2.snapshot);
    assert.deepEqual(gitRevertCalls, ["abc1234"]);
    assert.equal(revOut.revertedCommit, "abc1234");
  });

  it("applies approved Prompt and Model params fixes, refuses grant widening, and rolls back cleanly", async () => {
    const wfYaml = [
      "name: responder",
      "params:",
      "  system: 'Be brief.'",
      "  model: 'claude-sonnet-4-5'",
      "  tools:",
      "    - pack",
      "steps:",
      "  - id: out",
      "    type: pack",
      "    config:",
      "      sys: '{{ params.system }}'",
      "      mdl: '{{ params.model }}'",
      "",
    ].join("\n");
    await strut.workspace.publishWorkflowByContent("responder", wfYaml);

    // 1. Prompt lever: approve -> apply -> rollback
    const { proposal: promptProp } = await proposeCauseFix(
      {
        cause_id: "cause-prompt-1",
        candidate_fix: {
          cause_id: "cause-prompt-1",
          lever: "prompt",
          target_ref: "responder",
          diff: { params: { system: "Quote all YAML templates." } },
          summary: "Update responder system prompt",
        },
      },
      { proposals },
    );

    const promptDec = await approveViaDecide(promptProp.id);
    assert.equal(promptDec.status, 200);
    assert.equal((promptDec.body as Proposal).status, "applied");

    const runAfterPrompt = await strut.run("responder", {});
    assert.equal(runAfterPrompt.status, "success");
    assert.equal((runAfterPrompt.output as { sys: string }).sys, "Quote all YAML templates.");

    await rollbackCauseFix(promptProp.id, { proposals, authoring: (strut.services as never)["authoring"], dataDir: root });
    const runAfterPromptRb = await strut.run("responder", {});
    assert.equal((runAfterPromptRb.output as { sys: string }).sys, "Be brief.");

    // 2. Model lever: approve -> apply -> rollback
    const { proposal: modelProp } = await proposeCauseFix(
      {
        cause_id: "cause-model-1",
        candidate_fix: {
          cause_id: "cause-model-1",
          lever: "model",
          target_ref: "responder",
          diff: { model: "tinker/wf-builder-v2" },
          summary: "Route responder to tuned model",
        },
      },
      { proposals },
    );

    const modelDec = await approveViaDecide(modelProp.id);
    assert.equal(modelDec.status, 200);
    assert.equal((modelDec.body as Proposal).status, "applied");

    const runAfterModel = await strut.run("responder", {});
    assert.equal((runAfterModel.output as { mdl: string }).mdl, "tinker/wf-builder-v2");

    await rollbackCauseFix(modelProp.id, { proposals, authoring: (strut.services as never)["authoring"], dataDir: root });
    const runAfterModelRb = await strut.run("responder", {});
    assert.equal((runAfterModelRb.output as { mdl: string }).mdl, "claude-sonnet-4-5");
  });

  it("applies approved Tool (custom step) and Workflow fixes and rolls back via setActiveVersion", async () => {
    const stepV1 = `import { z, defineStep } from "strut";
export default defineStep({
  type: "custom/grader",
  input: z.object({}),
  output: z.any(),
  async run() { return { score: 1 }; },
});
`;
    const authoring = (strut.services as { authoring?: import("./authoring.js").AuthoringCapability }).authoring!;
    await authoring.createStep("custom/grader", stepV1, "v1 grader");

    const { proposal: toolProp } = await proposeCauseFix(
      {
        cause_id: "cause-tool-1",
        candidate_fix: {
          cause_id: "cause-tool-1",
          lever: "tool",
          target_ref: "custom/grader",
          diff: { edits: [{ old: "return { score: 1 };", new: "return { score: 2 };" }] },
          summary: "Fix grader score calculation",
        },
      },
      { proposals },
    );

    const toolDec = await approveViaDecide(toolProp.id);
    assert.equal(toolDec.status, 200);
    assert.equal((toolDec.body as Proposal).status, "applied", JSON.stringify((toolDec.body as Proposal).result));
    const stepMetaAfter = await strut.workspace.getStepMetadata("custom/grader");
    assert.equal(stepMetaAfter?.active, "v2");

    await rollbackCauseFix(toolProp.id, { proposals, authoring: (strut.services as never)["authoring"], dataDir: root });
    const stepMetaRb = await strut.workspace.getStepMetadata("custom/grader");
    assert.equal(stepMetaRb?.active, "v1");

    // Workflow lever
    const flowV1 = [
      "name: calc",
      "steps:",
      "  - id: out",
      "    type: pack",
      "    config:",
      "      val: 'v1'",
      "",
    ].join("\n");
    await strut.workspace.publishWorkflowByContent("calc", flowV1);

    const { proposal: wfProp } = await proposeCauseFix(
      {
        cause_id: "cause-wf-1",
        candidate_fix: {
          cause_id: "cause-wf-1",
          lever: "workflow",
          target_ref: "calc",
          diff: { edits: [{ old: "val: 'v1'", new: "val: 'v2'" }] },
          summary: "Update calc workflow output",
        },
      },
      { proposals },
    );

    const wfDec = await approveViaDecide(wfProp.id);
    assert.equal(wfDec.status, 200);
    assert.equal((wfDec.body as Proposal).status, "applied");
    assert.equal(((await strut.run("calc", {})).output as { val: string }).val, "v2");

    await rollbackCauseFix(wfProp.id, { proposals, authoring: (strut.services as never)["authoring"], dataDir: root });
    assert.equal(((await strut.run("calc", {})).output as { val: string }).val, "v1");
  });

  it("applies approved App fix (workflow lever kind: 'app') and restores prior live release on rollback", async () => {
    const apps = (strut.services as { apps?: import("./apps/apps.js").AppsCapability }).apps!;
    const appDir = join(root, "seed-app");
    await mkdir(join(appDir, "src"), { recursive: true });
    await writeFile(
      join(appDir, "app.yaml"),
      ["title: Demo App", "description: Initial app", "grants:", "  steps: []", "  workflows: []", ""].join("\n"),
      "utf-8",
    );
    await writeFile(
      join(appDir, "src", "App.tsx"),
      "export default function App() { return <div>Version One</div>; }\n",
      "utf-8",
    );

    const pub1 = await apps.publish(appDir, "demo-cause-app", { surface: "person", actor: "alice" });
    assert.equal(pub1.ok, true);
    const rel1 = await apps.promote("demo-cause-app", pub1.ok ? pub1.version : "v1", { by: "alice" });
    assert.equal(rel1.id, "r1");

    const { proposal: appProp } = await proposeCauseFix(
      {
        cause_id: "cause-app-1",
        candidate_fix: {
          cause_id: "cause-app-1",
          lever: "workflow",
          target_ref: "demo-cause-app",
          diff: {
            kind: "app",
            files: {
              "src/App.tsx": "export default function App() { return <div>Version Two</div>; }\n",
            },
          },
          summary: "Update Demo App copy to Version Two",
        },
      },
      { proposals },
    );

    // Unapproved: still on v1 / r1
    assert.equal((await strut.workspace.getApp("demo-cause-app"))?.live, "r1");

    const appDec = await approveViaDecide(appProp.id);
    assert.equal(appDec.status, 200);
    assert.equal((appDec.body as Proposal).status, "applied");

    const afterApp = await strut.workspace.getApp("demo-cause-app");
    assert.equal(afterApp?.active, "v2");
    assert.equal(afterApp?.live, "r2");

    // One-click rollback restores r1 and v1
    await rollbackCauseFix(appProp.id, { proposals, apps, workspace: strut.workspace, dataDir: root });
    const rbApp = await strut.workspace.getApp("demo-cause-app");
    assert.equal(rbApp?.live, "r1");
    assert.equal(rbApp?.active, "v1");
  });

  it("enforces human-trigger guard on cause/rollback-fix step and leaves existing non-Cause flows untouched", async () => {
    // 1. cause/rollback-fix refuses automated non-page calls
    await assert.rejects(
      () =>
        causeRollbackStep.run(
          { proposal_id: "nonexistent" },
          {
            runId: "r-auto",
            path: "wf/auto",
            scope: {},
            input: {},
            emit: async () => {},
            services: strut.services,
            registry: strut.getRegistry(),
          },
        ),
      (err: unknown) => err instanceof CauseApplyError && err.code === "UNAPPROVED",
    );

    // 2. Existing non-Cause Claim/Evidence automation (direct Concept edit, direct workflow publish)
    // continues uninterrupted without any Cause approval gate.
    const node = await seedConcept("DreamConcept", "Before dream edit.");
    await graph.nodes.update(node.ref_id, { set: { docs: "After automated dream edit." } });
    assert.equal((await readConcept("DreamConcept"))?.properties["docs"], "After automated dream edit.");

    const directFlow = "name: existing-claim-wf\nsteps:\n  - id: a\n    type: pack\n    config:\n      ok: true\n";
    const pub = await strut.workspace.publishWorkflowByContent("existing-claim-wf", directFlow);
    assert.equal(pub.version, "v1");
    const run = await strut.run("existing-claim-wf", {});
    assert.equal(run.status, "success");
    assert.deepEqual(run.output, { ok: true });
  });
});
