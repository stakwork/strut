import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  FIX_LEVERS,
  CandidateFixError,
  applySourceEdits,
  isolateCandidateFix,
  parseCandidateFix,
  type CandidateFix,
} from "./candidate-fix.js";
import { defineStep } from "./core.js";
import { createStrut, type Strut } from "./createStrut.js";
import type { GraphBackend } from "./graph/backend.js";
import { openGraphBackend } from "./graph/backend.js";
import { composeNodeKey } from "./graph/node-writer.js";
import { projectionsSettled } from "./graph/projector.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import { createRegistry } from "./steps/registry.js";
import { MemoryRunStore } from "./store.js";
import { kitForTests } from "./test-util/app-kit.js";

// ── Unit tests: contract & source edits ───────────────────────────────────

describe("CandidateFix contract validation", () => {
  it("accepts valid CandidateFix payloads for all five levers and app diffs", () => {
    assert.deepEqual([...FIX_LEVERS], ["concept", "prompt", "tool", "workflow", "model"]);

    const cases: CandidateFix[] = [
      {
        cause_id: "cause-1",
        lever: "concept",
        target_ref: "Guide",
        diff: { edits: [{ old: "old text", new: "new text" }] },
        summary: "Clarify Guide rule",
      },
      {
        cause_id: "cause-2",
        lever: "prompt",
        target_ref: "greet",
        diff: { params: { system: "Be concise." } },
        summary: "Tighten system prompt",
      },
      {
        cause_id: "cause-3",
        lever: "model",
        target_ref: "builder",
        diff: { model: "tinker/wf-builder-v1" },
        summary: "Route builder to tuned checkpoint",
      },
      {
        cause_id: "cause-4",
        lever: "tool",
        target_ref: "custom/score",
        diff: { edits: [{ old: "return { ok: false };", new: "return { ok: true };" }] },
        summary: "Fix scorer return value",
      },
      {
        cause_id: "cause-5",
        lever: "workflow",
        target_ref: "pipeline",
        diff: { yaml: "name: pipeline\nsteps: []\n" },
        summary: "Update pipeline YAML",
      },
      {
        cause_id: "cause-6",
        lever: "workflow",
        target_ref: "demo-app",
        diff: { kind: "app", files: { "src/App.tsx": "export default function App() { return null; }" } },
        summary: "Update demo app UI",
      },
    ];

    for (const c of cases) {
      const parsed = parseCandidateFix(c);
      assert.equal(parsed.cause_id, c.cause_id);
      assert.equal(parsed.lever, c.lever);
      assert.equal(parsed.target_ref, c.target_ref);
    }
  });

  it("rejects malformed CandidateFix payloads", () => {
    assert.throws(() => parseCandidateFix({}), CandidateFixError);
    assert.throws(
      () =>
        parseCandidateFix({
          cause_id: "c1",
          lever: "unknown",
          target_ref: "x",
          diff: {},
          summary: "bad lever",
        }),
      CandidateFixError,
    );
    assert.throws(
      () =>
        parseCandidateFix({
          cause_id: "c1",
          lever: "prompt",
          target_ref: "wf",
          diff: { params: {} },
          summary: "empty params",
        }),
      CandidateFixError,
    );
    assert.throws(
      () =>
        parseCandidateFix({
          cause_id: "c1",
          lever: "tool",
          target_ref: "custom/x",
          diff: { code: "a", edits: [{ old: "a", new: "b" }] },
          summary: "both code and edits",
        }),
      CandidateFixError,
    );
    assert.throws(
      () =>
        parseCandidateFix({
          cause_id: "c1",
          lever: "concept",
          target_ref: "Guide",
          diff: {},
          summary: "empty concept diff",
        }),
      CandidateFixError,
    );
  });
});

describe("applySourceEdits", () => {
  it("applies exact-match edits in order", () => {
    const out = applySourceEdits("const a = 1;\nconst b = 2;\n", [
      { old: "const a = 1;", new: "const a = 10;" },
      { old: "const b = 2;", new: "const b = 20;" },
    ]);
    assert.equal(out, "const a = 10;\nconst b = 20;\n");
  });

  it("refuses missing or ambiguous matches", () => {
    assert.throws(() => applySourceEdits("hello", [{ old: "missing", new: "x" }]), CandidateFixError);
    assert.throws(() => applySourceEdits("dup dup", [{ old: "dup", new: "x" }]), CandidateFixError);
  });
});

// ── Integration tests: 5-lever isolation on graph-backed Strut ────────────

describe("isolateCandidateFix across all 5 levers", () => {
  let root = "";
  let backend: GraphBackend;
  let strut: Strut;

  const readConceptStep = defineStep({
    type: "test/read-concept",
    input: z.object({ name: z.string() }),
    output: z.any(),
    async run(cfg, ctx) {
      const g = (ctx.services as { graph?: GraphBackend } | undefined)?.graph;
      if (!g) return { docs: null };
      const schema = await g.schemas.schema("Concept");
      if (!schema) return { docs: null };
      const node = await g.reader.getNodeByKey("Concept", composeNodeKey(schema, { name: cfg.name }));
      return { docs: node?.properties["docs"] ?? null, branch: ctx.branch ?? "main" };
    },
  });

  const echoStep = defineStep({
    type: "test/echo",
    input: z.object({ value: z.any() }),
    output: z.any(),
    async run(cfg) {
      return { value: cfg.value };
    },
  });

  before(async () => {
    root = join(tmpdir(), `strut-candidate-fix-${randomUUID()}`);
    await mkdir(root, { recursive: true });
    backend = await openGraphBackend(
      { kind: "ladybug", path: join(root, "graph.lbug"), namespace: "default" },
      { embeddings: false },
    );
    await seedStrutDomain(backend);
    backend.schemas.invalidate();
  });

  after(async () => {
    await backend.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  beforeEach(async () => {
    const dataDir = join(root, `run-${randomUUID()}`);
    await mkdir(dataDir, { recursive: true });
    const workspace = new GraphWorkspaceStore(backend, {
      materializeDir: join(dataDir, "steps"),
      appsDir: join(dataDir, "apps"),
    });
    const registry = await createRegistry([readConceptStep, echoStep]);
    strut = await createStrut({
      workspace,
      dataDir,
      store: new MemoryRunStore(),
      registry,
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
  });

  afterEach(async () => {
    await projectionsSettled(backend);
    await strut.close();
  });

  it("isolates concept lever on a Strut Concept branch without mutating main", async () => {
    await backend.nodes.write(
      { type: "Concept", data: { name: "Guide", description: "Style guide", docs: "Original rule." } },
      "upsert",
    );
    await strut.workspace.publishWorkflowByContent(
      "read-guide",
      [
        "name: read-guide",
        "steps:",
        "  - id: read",
        "    type: test/read-concept",
        "    config:",
        '      name: "Guide"',
      ].join("\n"),
    );

    const handle = await isolateCandidateFix(
      {
        cause_id: "cause-concept-1",
        lever: "concept",
        target_ref: "Guide",
        diff: { edits: [{ old: "Original rule.", new: "Updated rule on branch." }] },
        summary: "Update Guide wording",
      },
      { strut, graph: backend },
    );

    try {
      assert.equal(handle.lever, "concept");
      assert.equal(handle.isolation, "concept_branch");
      assert.equal(handle.base_ref, "main:concept/Guide");
      assert.equal(handle.candidate_ref, `branch:${handle.branch_id}/concept/Guide`);

      const candidateRun = await handle.run("read-guide");
      assert.equal(candidateRun.status, "success");
      assert.deepEqual(candidateRun.output, { docs: "Updated rule on branch.", branch: handle.branch_id });

      // Live main is completely untouched
      const mainRun = await strut.run("read-guide", {});
      assert.equal(mainRun.status, "success");
      assert.deepEqual(mainRun.output, { docs: "Original rule.", branch: "main" });
    } finally {
      await handle.cleanup();
      await handle.cleanup(); // idempotent
    }

    const branches = await (strut.services as { branches: { list(): Promise<Array<{ name: string }>> } }).branches.list();
    assert.equal(branches.some((b) => b.name === handle.branch_id), false);
  });

  it("drops the Concept branch automatically if applying a concept edit fails", async () => {
    await backend.nodes.write(
      { type: "Concept", data: { name: "Guide", docs: "Original rule." } },
      "upsert",
    );

    await assert.rejects(
      () =>
        isolateCandidateFix(
          {
            cause_id: "cause-concept-bad",
            lever: "concept",
            target_ref: "Guide",
            diff: { edits: [{ old: "Non-existent text", new: "New text" }] },
            summary: "Bad edit should not leak branch",
          },
          { strut, graph: backend },
          { branchId: "fix-bad-edit" },
        ),
    );

    const branches = await (strut.services as { branches: { list(): Promise<Array<{ name: string }>> } }).branches.list();
    assert.equal(branches.some((b) => b.name === "fix-bad-edit"), false);
  });

  it("isolates prompt lever on a workflow params branch without mutating main", async () => {
    await strut.workspace.publishWorkflowByContent(
      "greet",
      [
        "name: greet",
        "params:",
        '  tone: "formal"',
        "steps:",
        "  - id: out",
        "    type: test/echo",
        "    config:",
        '      value: "{{ params.tone }}"',
      ].join("\n"),
    );

    const handle = await isolateCandidateFix(
      {
        cause_id: "cause-prompt-1",
        lever: "prompt",
        target_ref: "greet",
        diff: { params: { tone: "friendly" } },
        summary: "Use friendly greeting tone",
      },
      { strut },
    );

    try {
      assert.equal(handle.lever, "prompt");
      assert.equal(handle.isolation, "params_branch");
      assert.equal(handle.base_ref, "greet@v1");
      assert.equal(handle.candidate_ref, `branch:${handle.branch_id}/params/greet`);

      const candidateRun = await handle.run("greet");
      assert.equal(candidateRun.status, "success");
      assert.deepEqual(candidateRun.output, { value: "friendly" });

      // Live main is untouched
      const mainRun = await strut.run("greet", {});
      assert.equal(mainRun.status, "success");
      assert.deepEqual(mainRun.output, { value: "formal" });
      assert.equal((await strut.workspace.getWorkflowMetadata("greet"))?.active, "v1");
    } finally {
      await handle.cleanup();
    }
  });

  it("isolates model lever on a workflow params branch and refuses grant widening", async () => {
    await strut.workspace.publishWorkflowByContent(
      "classify",
      [
        "name: classify",
        "params:",
        '  model: "claude-haiku-4-5"',
        "steps:",
        "  - id: out",
        "    type: test/echo",
        "    config:",
        '      value: "{{ params.model }}"',
      ].join("\n"),
    );

    const handle = await isolateCandidateFix(
      {
        cause_id: "cause-model-1",
        lever: "model",
        target_ref: "classify",
        diff: { model: "tinker/wf-builder-v1" },
        summary: "Test tuned model checkpoint",
      },
      { strut },
    );

    try {
      assert.equal(handle.lever, "model");
      assert.equal(handle.isolation, "params_branch");
      assert.equal(handle.base_ref, "classify@v1");

      const candidateRun = await handle.run("classify");
      assert.equal(candidateRun.status, "success");
      assert.deepEqual(candidateRun.output, { value: "tinker/wf-builder-v1" });

      const mainRun = await strut.run("classify", {});
      assert.equal(mainRun.status, "success");
      assert.deepEqual(mainRun.output, { value: "claude-haiku-4-5" });
    } finally {
      await handle.cleanup();
    }

    // Grant-widening refusal check: an agent workflow whose tools param is widened must fail
    await strut.workspace.publishWorkflowByContent(
      "guarded-agent",
      [
        "name: guarded-agent",
        "params:",
        '  tools: ["log"]',
        "steps:",
        "  - id: a",
        "    type: agent",
        "    config:",
        '      prompt: "hi"',
        '      agentTools: "{{ params.tools }}"',
      ].join("\n"),
    );

    await assert.rejects(
      () =>
        isolateCandidateFix(
          {
            cause_id: "cause-prompt-widen",
            lever: "prompt",
            target_ref: "guarded-agent",
            diff: { params: { tools: ["log", "exec"] } },
            summary: "Attempt to widen tools",
          },
          { strut },
        ),
      CandidateFixError,
    );
  });

  it("isolates tool lever in a throwaway Strut without mutating live steps or registry", async () => {
    const v1Code = [
      'import { z, defineStep } from "strut";',
      "export default defineStep({",
      '  type: "custom/score",',
      "  input: z.object({}),",
      "  output: z.object({ score: z.number() }),",
      "  async run() {",
      "    return { score: 1 };",
      "  },",
      "});",
      "",
    ].join("\n");

    await strut.workspace.publishStep("custom/score", v1Code, "Initial scorer");
    await strut.workspace.publishWorkflowByContent(
      "run-score",
      [
        "name: run-score",
        "steps:",
        "  - id: s",
        "    type: custom/score",
        "    config: {}",
      ].join("\n"),
    );

    const handle = await isolateCandidateFix(
      {
        cause_id: "cause-tool-1",
        lever: "tool",
        target_ref: "custom/score",
        diff: { edits: [{ old: "return { score: 1 };", new: "return { score: 99 };" }] },
        summary: "Return updated score in custom/score",
      },
      { strut },
      { contextWorkflows: ["run-score"] },
    );

    const throwawayDir = handle.throwaway!.dataDir;
    try {
      assert.equal(handle.lever, "tool");
      assert.equal(handle.isolation, "throwaway");
      assert.equal(handle.base_ref, "custom/score@v1");
      assert.equal(handle.candidate_ref, `throwaway:${handle.branch_id}/step/custom/score`);

      // Isolated candidate step & workflow both execute the candidate v2 code
      assert.deepEqual(await handle.step!("custom/score", {}), { score: 99 });
      const candidateRun = await handle.run("run-score");
      assert.equal(candidateRun.status, "success");
      assert.deepEqual(candidateRun.output, { score: 99 });

      // Live workspace & live registry are 100% untouched (no v2 published live!)
      const liveMeta = await strut.workspace.getStepMetadata("custom/score");
      assert.equal(liveMeta?.active, "v1");
      assert.deepEqual(Object.keys(liveMeta?.versions ?? {}), ["v1"]);
      assert.equal(strut.getRegistry()["custom/score"], undefined);
    } finally {
      await handle.cleanup();
      await handle.cleanup(); // idempotent
    }

    assert.equal(existsSync(throwawayDir), false);
  });

  it("isolates workflow lever in a throwaway Strut without publishing live", async () => {
    await strut.workspace.publishWorkflowByContent(
      "pipeline",
      [
        "name: pipeline",
        "steps:",
        "  - id: out",
        "    type: test/echo",
        "    config:",
        '      value: "before"',
      ].join("\n"),
    );

    const handle = await isolateCandidateFix(
      {
        cause_id: "cause-wf-1",
        lever: "workflow",
        target_ref: "pipeline",
        diff: { edits: [{ old: 'value: "before"', new: 'value: "after"' }] },
        summary: "Update pipeline output",
      },
      { strut },
    );

    const throwawayDir = handle.throwaway!.dataDir;
    try {
      assert.equal(handle.lever, "workflow");
      assert.equal(handle.isolation, "throwaway");
      assert.equal(handle.base_ref, "pipeline@v1");
      assert.equal(handle.candidate_ref, `throwaway:${handle.branch_id}/workflow/pipeline`);

      const candidateRun = await handle.run("pipeline");
      assert.equal(candidateRun.status, "success");
      assert.deepEqual(candidateRun.output, { value: "after" });

      // Live workflow is untouched — still v1 returning "before"
      const liveMeta = await strut.workspace.getWorkflowMetadata("pipeline");
      assert.equal(liveMeta?.active, "v1");
      assert.deepEqual(Object.keys(liveMeta?.versions ?? {}), ["v1"]);
      const mainRun = await strut.run("pipeline", {});
      assert.equal(mainRun.status, "success");
      assert.deepEqual(mainRun.output, { value: "before" });
    } finally {
      await handle.cleanup();
    }

    assert.equal(existsSync(throwawayDir), false);
  });

  it("isolates app fixes (workflow lever kind: 'app') in a throwaway Strut without publishing live", async () => {
    const appFixture = join(root, `app-fixture-${randomUUID()}`);
    await mkdir(join(appFixture, "src"), { recursive: true });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(appFixture, "app.yaml"),
      ["title: Demo App", "description: Isolated app test", "grants:", "  steps: []", "  workflows: []", ""].join("\n"),
      "utf-8",
    );
    await writeFile(
      join(appFixture, "src", "App.tsx"),
      'export default function App() { return <div>Candidate App v2</div>; }\n',
      "utf-8",
    );

    const handle = await isolateCandidateFix(
      {
        cause_id: "cause-app-1",
        lever: "workflow",
        target_ref: "demo-app",
        diff: {
          kind: "app",
          appDir: appFixture,
          files: { "src/App.tsx": 'export default function App() { return <div>Patched Candidate App</div>; }\n' },
        },
        summary: "Patch demo-app UI in isolation",
      },
      { strut, kit: await kitForTests() },
    );

    const throwawayDir = handle.throwaway!.dataDir;
    try {
      assert.equal(handle.lever, "workflow");
      assert.equal(handle.isolation, "throwaway");
      assert.equal(handle.base_ref, "app:demo-app@new");
      assert.equal(handle.candidate_ref, `throwaway:${handle.branch_id}/app/demo-app`);

      // Published inside throwaway Strut only
      const isolatedApp = await handle.throwaway!.strut.workspace.getApp("demo-app");
      assert.ok(isolatedApp);
      assert.equal(isolatedApp.version, "v1");

      // Live Strut NEVER received the candidate app
      assert.equal(await strut.workspace.getApp("demo-app"), null);
    } finally {
      await handle.cleanup();
    }

    assert.equal(existsSync(throwawayDir), false);
  });
});
