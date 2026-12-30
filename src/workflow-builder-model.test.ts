import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStrut, type Strut } from "./createStrut.js";
import type { AuthoringCapability } from "./authoring.js";
import { buildTools } from "./ai/tools.js";
import { buildRegistry } from "./steps/registry.js";
import { MemoryRunStore } from "./store.js";
import { FileWorkspaceStore, UNKNOWN_BUILDER_MODEL } from "./workspace.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { testBackends } from "./graph/test-util.js";
import { importFileWorkspace } from "./graph/fs-import.js";
import { proposeCall, type ProposalsCapability } from "./proposals.js";
import publishWorkflowStep from "./steps/lib/meta/publish-workflow.js";
import editWorkflowStep from "./steps/lib/meta/edit-workflow.js";
import getWorkflowStep from "./steps/lib/meta/get-workflow.js";
import listWorkflowsStep from "./steps/lib/meta/list-workflows.js";
import type { StepContext } from "./core.js";

const DEFAULT_MODEL = "anthropic/claude-sonnet-5-5";
const TINKER_MODEL =
  "tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://065d1a02-1004-5f4a-a1b2-751e20f1b423:train:0/sampler_weights/strut-work-cycle2-sft";
const ACP_MODEL = "claude-opus-4-6";

const FLOW_V1 = (name: string) => `name: ${name}\nsteps:\n  - id: say\n    type: log\n    config:\n      message: hello\n`;
const FLOW_V2 = (name: string) => `name: ${name}\nsteps:\n  - id: say\n    type: log\n    config:\n      message: updated\n`;

function stepCtx(services: unknown, extra: Partial<StepContext> = {}): StepContext {
  return {
    runId: "run-1",
    path: "wf/agent/001-publish",
    workflow: "builder",
    scope: {},
    input: {},
    emit: async () => {},
    services,
    agentTool: true,
    actor: "ada",
    job: "job-1",
    ...extra,
  };
}

const silentStrutOpts = (dataDir: string) => ({
  dataDir,
  store: new MemoryRunStore(),
  serveUi: false,
  scheduler: false,
  enableChat: false,
  systemWorkflows: false,
  browserWorkflows: false,
  privacyWorkflows: false,
  mediaWorkflows: false,
  job: false,
  orchestrator: false,
  builder: false,
  views: false,
  concepts: false,
  stt: false,
});

describe("workflow builderModel tracking and retroactive unknown backfill (FileWorkspaceStore)", () => {
  let dir: string;
  let ws: FileWorkspaceStore;
  let strut: Strut;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-builder-model-fs-"));
    ws = new FileWorkspaceStore(dir);
    // Simulate workflows created BEFORE builderModel tracking existed.
    await ws.createWorkflow("legacy-flow", FLOW_V1("legacy-flow"), "created before tracking", undefined, "ai", {
      source: "agent",
      actor: "ada",
    });
    await ws.publishWorkflowByContent("legacy-flow", FLOW_V2("legacy-flow"), "v2 before tracking", undefined, "ai", {
      source: "builder",
      actor: "ada",
    });
    // Boot createStrut: backfill runs once before seeders and marks existing workflows "unknown".
    strut = await createStrut({ workspace: ws, ...silentStrutOpts(join(dir, "data")) });
  });

  after(async () => {
    await strut?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("retroactively marks pre-existing workflows and versions as 'unknown' and surfaces them across API and meta steps", async () => {
    const meta = (await (await strut.app.request("/workflows/legacy-flow")).json()) as any;
    assert.equal(meta.versions.v1.builderModel, UNKNOWN_BUILDER_MODEL);
    assert.equal(meta.versions.v2.builderModel, UNKNOWN_BUILDER_MODEL);

    const list = (await (await strut.app.request("/workflows")).json()) as any[];
    assert.equal(list.find((w) => w.name === "legacy-flow")?.builderModel, UNKNOWN_BUILDER_MODEL);

    const versionsRes = (await (await strut.app.request("/workflows/legacy-flow/versions")).json()) as any;
    assert.deepEqual(
      versionsRes.versions.map((v: any) => [v.version, v.builderModel]),
      [
        ["v2", UNKNOWN_BUILDER_MODEL],
        ["v1", UNKNOWN_BUILDER_MODEL],
      ],
    );

    const got = (await getWorkflowStep.run({ name: "legacy-flow" }, stepCtx(strut.services))) as any;
    assert.equal(got.builderModel, UNKNOWN_BUILDER_MODEL);
    const gotV1 = (await getWorkflowStep.run({ name: "legacy-flow", version: "v1" }, stepCtx(strut.services))) as any;
    assert.equal(gotV1.builderModel, UNKNOWN_BUILDER_MODEL);

    const listed = (await listWorkflowsStep.run({}, stepCtx(strut.services))) as any;
    assert.equal(listed.workflows.find((w: any) => w.name === "legacy-flow")?.builderModel, UNKNOWN_BUILDER_MODEL);
  });

  it("records actual model ID for meta/publish-workflow and meta/edit-workflow (default, Tinker, and ACP models)", async () => {
    // 1. Default model via agent turn (`ctx.turnModel`)
    const pub = (await publishWorkflowStep.run(
      { name: "agent-built", yaml: FLOW_V1("agent-built"), description: "default built" },
      stepCtx(strut.services, { turnModel: DEFAULT_MODEL }),
    )) as any;
    assert.equal(pub.ok, true);
    assert.equal(pub.version, "v1");

    // 2. Edit with opt-in Tinker workflow-builder model (`STRUT_WORKFLOW_BUILDER_MODEL`)
    const edited = (await editWorkflowStep.run(
      { name: "agent-built", edits: [{ old: "message: hello", new: "message: tinker-edit" }], description: "tinker edit" },
      stepCtx(strut.services, { turnModel: TINKER_MODEL }),
    )) as any;
    assert.equal(edited.ok, true);
    assert.equal(edited.version, "v2");

    // 3. Edit with an ACP coding agent model (`ctx.acpModel`)
    const acpEdited = (await editWorkflowStep.run(
      { name: "agent-built", edits: [{ old: "message: tinker-edit", new: "message: acp-edit" }] },
      stepCtx(strut.services, { turnModel: undefined, acpModel: ACP_MODEL }),
    )) as any;
    assert.equal(acpEdited.ok, true);
    assert.equal(acpEdited.version, "v3");

    const meta = (await (await strut.app.request("/workflows/agent-built")).json()) as any;
    assert.equal(meta.versions.v1.builderModel, DEFAULT_MODEL);
    assert.equal(meta.versions.v2.builderModel, TINKER_MODEL);
    assert.equal(meta.versions.v3.builderModel, ACP_MODEL);

    // meta/get-workflow reads the version's builderModel
    const authoring = (strut.services as unknown as { authoring: AuthoringCapability }).authoring;
    assert.equal((await authoring.getWorkflow("agent-built", "v1") as any).builderModel, DEFAULT_MODEL);
    assert.equal((await authoring.getWorkflow("agent-built", "v2") as any).builderModel, TINKER_MODEL);
    assert.equal((await authoring.getWorkflow("agent-built") as any).builderModel, ACP_MODEL);
  });

  it("records actual model ID for AI Builder flyout tools (create_workflow and edit_workflow)", async () => {
    const { registry } = await buildRegistry();
    const store = new MemoryRunStore();
    const defaultTools = buildTools({
      workspace: ws,
      registry,
      store,
      actor: "ada",
      model: DEFAULT_MODEL,
      getRegistry: async () => registry,
    });
    const created = (await (defaultTools["create_workflow"] as any).execute({
      name: "flyout-built",
      yaml: FLOW_V1("flyout-built"),
      description: "built in flyout",
    })) as any;
    assert.equal(created.ok, true);

    const tinkerTools = buildTools({
      workspace: ws,
      registry,
      store,
      actor: "ada",
      model: TINKER_MODEL,
      getRegistry: async () => registry,
    });
    const updated = (await (tinkerTools["edit_workflow"] as any).execute({
      name: "flyout-built",
      yaml: FLOW_V2("flyout-built"),
      description: "edited with tinker",
    })) as any;
    assert.equal(updated.ok, true);

    const gotV1 = (await (tinkerTools["get_workflow"] as any).execute({ name: "flyout-built", version: "v1" })) as any;
    const gotV2 = (await (tinkerTools["get_workflow"] as any).execute({ name: "flyout-built", version: "v2" })) as any;
    assert.equal(gotV1.builderModel, DEFAULT_MODEL);
    assert.equal(gotV2.builderModel, TINKER_MODEL);

    const listed = (await (tinkerTools["list_workflows"] as any).execute({ query: "flyout-built" })) as any;
    assert.equal(listed.workflows[0].builderModel, TINKER_MODEL);
  });

  it("preserves builderModel when a gated meta/publish-workflow proposal is accepted", async () => {
    const proposals = (strut.services as Record<string, unknown>)["proposals"] as ProposalsCapability;
    const proposed = await proposeCall(
      "meta/publish-workflow",
      publishWorkflowStep,
      { name: "proposed-flow", yaml: FLOW_V1("proposed-flow"), description: "proposed" },
      "publish after approval",
      stepCtx(strut.services, { turnModel: TINKER_MODEL }),
    );
    const decided = await proposals.decide(proposed.proposal, { action: "accept", by: "ada" });
    assert.equal(decided.status, 200);
    assert.equal((decided.body as { status?: string }).status, "applied");
    const meta = await ws.getWorkflowMetadata("proposed-flow");
    assert.equal(meta?.versions["v1"]?.builderModel, TINKER_MODEL);
  });

  it("re-booting createStrut does not overwrite newly recorded models or mark new non-AI publishes as unknown", async () => {
    const manualRes = await strut.app.request("/workflows", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "manual-ui-flow", yaml: FLOW_V1("manual-ui-flow"), source: "ui" }),
    });
    assert.equal(manualRes.status, 201);

    // Second boot on the same workspace.
    const second = await createStrut({ workspace: ws, ...silentStrutOpts(join(dir, "data2")) });
    try {
      assert.equal((await ws.getWorkflowMetadata("legacy-flow"))?.versions["v1"]?.builderModel, UNKNOWN_BUILDER_MODEL);
      assert.equal((await ws.getWorkflowMetadata("agent-built"))?.versions["v2"]?.builderModel, TINKER_MODEL);
      assert.equal((await ws.getWorkflowMetadata("manual-ui-flow"))?.versions["v1"]?.builderModel, undefined);
    } finally {
      await second.close();
    }
  });
});

for (const tb of testBackends()) {
  describe(`workflow builderModel on ${tb.name}`, { skip: tb.skip }, () => {
    let dir: string;
    let backend: Awaited<ReturnType<typeof tb.open>>;
    let ws: GraphWorkspaceStore;
    let strut: Strut;

    before(async () => {
      dir = await mkdtemp(join(tmpdir(), `strut-builder-model-${tb.kind}-`));
      backend = await tb.open();
      await tb.wipe(backend);
      await seedStrutDomain(backend);
      ws = new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps"), appsDir: join(dir, "apps") });

      // Pre-existing workflow before backfill.
      await ws.createWorkflow("graph-legacy", FLOW_V1("graph-legacy"), "old v1", undefined, "ai", { source: "agent", actor: "ada" });
      await ws.publishWorkflowByContent("graph-legacy", FLOW_V2("graph-legacy"), "old v2", undefined, "ai", { source: "builder", actor: "ada" });

      strut = await createStrut({ workspace: ws, ...silentStrutOpts(join(dir, "data")) });
    });

    after(async () => {
      await strut?.close();
      await tb.close(backend);
      await rm(dir, { recursive: true, force: true });
    });

    it("backfills pre-existing StrutWorkflow and StrutWorkflowVersion nodes as 'unknown' and records future builder models", async () => {
      const d = backend.dialect;
      const wfRows = await backend.query(
        `MATCH ${d.node("w", "StrutWorkflow", { name: "$name" })} WHERE ${d.live("w")} RETURN w.builder_model AS model`,
        { name: "graph-legacy" },
      );
      assert.equal(wfRows[0]?.["model"], UNKNOWN_BUILDER_MODEL);

      const verRows = await backend.query(
        `MATCH ${d.node("v", "StrutWorkflowVersion", { name: "$name" })} WHERE ${d.live("v")} RETURN v.version_label AS label, v.builder_model AS model`,
        { name: "graph-legacy" },
      );
      assert.equal(verRows.length, 2);
      for (const r of verRows) assert.equal(r["model"], UNKNOWN_BUILDER_MODEL);

      // Publish a new version with Tinker model via meta/edit-workflow
      const edited = (await editWorkflowStep.run(
        { name: "graph-legacy", edits: [{ old: "message: updated", new: "message: tinker-v3" }] },
        stepCtx(strut.services, { turnModel: TINKER_MODEL }),
      )) as any;
      assert.equal(edited.ok, true);
      assert.equal(edited.version, "v3");

      const wfAfter = await backend.query(
        `MATCH ${d.node("w", "StrutWorkflow", { name: "$name" })} WHERE ${d.live("w")} RETURN w.builder_model AS model`,
        { name: "graph-legacy" },
      );
      assert.equal(wfAfter[0]?.["model"], TINKER_MODEL);

      // Rollback to v1 updates StrutWorkflow.builder_model back to "unknown"
      await ws.setActiveVersion("graph-legacy", "v1");
      const wfRolledBack = await backend.query(
        `MATCH ${d.node("w", "StrutWorkflow", { name: "$name" })} WHERE ${d.live("w")} RETURN w.builder_model AS model`,
        { name: "graph-legacy" },
      );
      assert.equal(wfRolledBack[0]?.["model"], UNKNOWN_BUILDER_MODEL);

      // HTTP surfaces show the exact per-version models
      const versionsRes = (await (await strut.app.request("/workflows/graph-legacy/versions")).json()) as any;
      const byVer = Object.fromEntries(versionsRes.versions.map((v: any) => [v.version, v.builderModel]));
      assert.deepEqual(byVer, { v1: UNKNOWN_BUILDER_MODEL, v2: UNKNOWN_BUILDER_MODEL, v3: TINKER_MODEL });
    });

    it("preserves builderModel on importFileWorkspace", async () => {
      const fsDir = await mkdtemp(join(tmpdir(), "strut-builder-model-import-"));
      try {
        const fsWs = new FileWorkspaceStore(fsDir);
        await fsWs.createWorkflow("imported-wf", FLOW_V1("imported-wf"), "from fs", undefined, "ai", {
          source: "agent",
          builderModel: TINKER_MODEL,
        });
        const rep = await importFileWorkspace(fsDir, ws);
        assert.equal(rep.status, "imported");
        const meta = await ws.getWorkflowMetadata("imported-wf");
        assert.equal(meta?.versions["v1"]?.builderModel, TINKER_MODEL);
      } finally {
        await rm(fsDir, { recursive: true, force: true });
      }
    });
  });
}
