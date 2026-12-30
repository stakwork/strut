import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStrut, type Strut } from "./createStrut.js";
import type { AuthoringCapability } from "./authoring.js";
import { buildTools } from "./ai/tools.js";
import { buildRegistry } from "./steps/registry.js";
import { MemoryRunStore } from "./store.js";
import { MemorySecretStore } from "./secret-store.js";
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

const SAMPLE_USAGE = {
  inputTokens: 1500,
  cacheReadTokens: 3200,
  cacheWriteTokens: 400,
  outputTokens: 650,
  totalTokens: 5750,
};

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

/** Mock OpenAI-compatible Chat Completions SSE server: on the first call for a
 *  request (no tool-result message yet), invokes `toolName(toolArgs)` with the
 *  configured usage/cost; on the follow-up call (after tool result), responds
 *  with plain text `"done"`. */
async function startMockModelServer(spec: {
  toolName: string;
  toolArgs: Record<string, unknown>;
  usage: { prompt_tokens: number; completion_tokens: number; cached_tokens: number; cache_write_tokens?: number; cost?: number };
}) {
  const seen: Array<{ model: string; reasoning_effort?: unknown }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body);
      seen.push({ model: json.model, reasoning_effort: json.reasoning_effort });
      const hasToolResult = Array.isArray(json.messages) && json.messages.some((m: any) => m.role === "tool");
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: Record<string, unknown>) =>
        `data: ${JSON.stringify({
          id: "c1",
          object: "chat.completion.chunk",
          created: 0,
          model: json.model,
          choices: delta ? [{ index: 0, delta, finish_reason: finish }] : [],
          ...(usage ? { usage } : {}),
        })}\n\n`;
      if (!hasToolResult) {
        res.write(
          chunk({
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_pub_1",
                type: "function",
                function: { name: spec.toolName, arguments: JSON.stringify(spec.toolArgs) },
              },
            ],
          }),
        );
        res.write(chunk({}, "tool_calls"));
        res.write(
          chunk(null as any, null, {
            prompt_tokens: spec.usage.prompt_tokens,
            completion_tokens: spec.usage.completion_tokens,
            total_tokens: spec.usage.prompt_tokens + spec.usage.completion_tokens,
            prompt_tokens_details: {
              cached_tokens: spec.usage.cached_tokens,
              ...(spec.usage.cache_write_tokens ? { cache_write_tokens: spec.usage.cache_write_tokens } : {}),
            },
            ...(spec.usage.cost !== undefined ? { cost: spec.usage.cost } : {}),
          }),
        );
      } else {
        res.write(chunk({ role: "assistant", content: "done" }));
        res.write(chunk({}, "stop"));
        res.write(
          chunk(null as any, null, {
            prompt_tokens: 100,
            completion_tokens: 10,
            total_tokens: 110,
            ...(spec.usage.cost !== undefined ? { cost: 0.001 } : {}),
          }),
        );
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("workflow builderModel, reasoning, cost, and token usage tracking (FileWorkspaceStore)", () => {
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
    assert.equal(meta.versions.v1.builderReasoning, undefined);
    assert.equal(meta.versions.v1.builderCostUsd, undefined);
    assert.equal(meta.versions.v1.builderUsage, undefined);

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

  it("records model, reasoning, cost, and detailed token usage for meta/publish-workflow and meta/edit-workflow", async () => {
    const published: Array<{ name: string; version: string }> = [];
    const onWorkflowPublished = (p: { name: string; version: string }) => published.push(p);

    // 1. Default model via agent turn (`ctx.turnModel` + `ctx.turnReasoning`)
    const pub = (await publishWorkflowStep.run(
      { name: "agent-built", yaml: FLOW_V1("agent-built"), description: "default built" },
      stepCtx(strut.services, { turnModel: DEFAULT_MODEL, turnReasoning: "medium", onWorkflowPublished }),
    )) as any;
    assert.equal(pub.ok, true);
    assert.equal(pub.version, "v1");
    assert.deepEqual(published, [{ name: "agent-built", version: "v1" }]);

    const authoring = (strut.services as unknown as { authoring: AuthoringCapability }).authoring;
    await authoring.recordWorkflowBuildMetrics?.("agent-built", "v1", { costUsd: 0.0315, usage: SAMPLE_USAGE });

    // 2. Edit with opt-in Tinker workflow-builder model at high reasoning effort
    const edited = (await editWorkflowStep.run(
      { name: "agent-built", edits: [{ old: "message: hello", new: "message: tinker-edit" }], description: "tinker edit" },
      stepCtx(strut.services, { turnModel: TINKER_MODEL, turnReasoning: "high", onWorkflowPublished }),
    )) as any;
    assert.equal(edited.ok, true);
    assert.equal(edited.version, "v2");
    const tinkerUsage = { inputTokens: 900, cacheReadTokens: 2100, cacheWriteTokens: 0, outputTokens: 420, totalTokens: 3420 };
    await authoring.recordWorkflowBuildMetrics?.("agent-built", "v2", { costUsd: 0.0082, usage: tinkerUsage });

    // 3. Edit with an ACP coding agent model (`ctx.acpModel`)
    const acpEdited = (await editWorkflowStep.run(
      { name: "agent-built", edits: [{ old: "message: tinker-edit", new: "message: acp-edit" }] },
      stepCtx(strut.services, { turnModel: undefined, acpModel: ACP_MODEL }),
    )) as any;
    assert.equal(acpEdited.ok, true);
    assert.equal(acpEdited.version, "v3");

    const meta = (await (await strut.app.request("/workflows/agent-built")).json()) as any;
    assert.equal(meta.versions.v1.builderModel, DEFAULT_MODEL);
    assert.equal(meta.versions.v1.builderReasoning, "medium");
    assert.equal(meta.versions.v1.builderCostUsd, 0.0315);
    assert.deepEqual(meta.versions.v1.builderUsage, SAMPLE_USAGE);

    assert.equal(meta.versions.v2.builderModel, TINKER_MODEL);
    assert.equal(meta.versions.v2.builderReasoning, "high");
    assert.equal(meta.versions.v2.builderCostUsd, 0.0082);
    assert.deepEqual(meta.versions.v2.builderUsage, tinkerUsage);

    assert.equal(meta.versions.v3.builderModel, ACP_MODEL);

    // meta/get-workflow & GET /workflows/:name/versions surface all builder fields
    const gotV1 = (await authoring.getWorkflow("agent-built", "v1")) as any;
    assert.deepEqual(
      [gotV1.builderModel, gotV1.builderReasoning, gotV1.builderCostUsd, gotV1.builderUsage],
      [DEFAULT_MODEL, "medium", 0.0315, SAMPLE_USAGE],
    );
    const versionsRes = (await (await strut.app.request("/workflows/agent-built/versions")).json()) as any;
    const v2Row = versionsRes.versions.find((v: any) => v.version === "v2");
    assert.equal(v2Row.builderModel, TINKER_MODEL);
    assert.equal(v2Row.builderReasoning, "high");
    assert.equal(v2Row.builderCostUsd, 0.0082);
    assert.deepEqual(v2Row.builderUsage, tinkerUsage);
  });

  it("records model, reasoning, cost, and token usage for AI Builder flyout tools (create_workflow and edit_workflow)", async () => {
    const { registry } = await buildRegistry();
    const store = new MemoryRunStore();
    const seen: Array<{ name: string; version: string }> = [];
    const defaultTools = buildTools({
      workspace: ws,
      registry,
      store,
      actor: "ada",
      model: DEFAULT_MODEL,
      reasoning: "provider-default",
      onWorkflowPublished: (p) => seen.push(p),
      getRegistry: async () => registry,
    });
    const created = (await (defaultTools["create_workflow"] as any).execute({
      name: "flyout-built",
      yaml: FLOW_V1("flyout-built"),
      description: "built in flyout",
    })) as any;
    assert.equal(created.ok, true);
    assert.deepEqual(seen, [{ name: "flyout-built", version: "v1" }]);
    await ws.setWorkflowVersionBuildMetrics("flyout-built", "v1", { costUsd: 0.025, usage: SAMPLE_USAGE });

    const tinkerTools = buildTools({
      workspace: ws,
      registry,
      store,
      actor: "ada",
      model: TINKER_MODEL,
      reasoning: "high",
      onWorkflowPublished: (p) => seen.push(p),
      getRegistry: async () => registry,
    });
    const updated = (await (tinkerTools["edit_workflow"] as any).execute({
      name: "flyout-built",
      yaml: FLOW_V2("flyout-built"),
      description: "edited with tinker",
    })) as any;
    assert.equal(updated.ok, true);
    assert.deepEqual(seen[1], { name: "flyout-built", version: "v2" });
    const v2Usage = { inputTokens: 800, cacheReadTokens: 1600, cacheWriteTokens: 200, outputTokens: 300, totalTokens: 2900 };
    await ws.setWorkflowVersionBuildMetrics("flyout-built", "v2", { costUsd: 0.011, usage: v2Usage });

    const gotV1 = (await (tinkerTools["get_workflow"] as any).execute({ name: "flyout-built", version: "v1" })) as any;
    const gotV2 = (await (tinkerTools["get_workflow"] as any).execute({ name: "flyout-built", version: "v2" })) as any;
    assert.equal(gotV1.builderModel, DEFAULT_MODEL);
    assert.equal(gotV1.builderReasoning, "provider-default");
    assert.equal(gotV1.builderCostUsd, 0.025);
    assert.deepEqual(gotV1.builderUsage, SAMPLE_USAGE);
    assert.equal(gotV2.builderModel, TINKER_MODEL);
    assert.equal(gotV2.builderReasoning, "high");
    assert.equal(gotV2.builderCostUsd, 0.011);
    assert.deepEqual(gotV2.builderUsage, v2Usage);

    const listed = (await (tinkerTools["list_workflows"] as any).execute({ query: "flyout-built" })) as any;
    assert.equal(listed.workflows[0].builderModel, TINKER_MODEL);
    assert.equal(listed.workflows[0].builderReasoning, "high");
    assert.equal(listed.workflows[0].builderCostUsd, 0.011);
    assert.deepEqual(listed.workflows[0].builderUsage, v2Usage);
  });

  it("preserves builderModel and builderReasoning when a gated meta/publish-workflow proposal is accepted", async () => {
    const proposals = (strut.services as Record<string, unknown>)["proposals"] as ProposalsCapability;
    const proposed = await proposeCall(
      "meta/publish-workflow",
      publishWorkflowStep,
      { name: "proposed-flow", yaml: FLOW_V1("proposed-flow"), description: "proposed" },
      "publish after approval",
      stepCtx(strut.services, { turnModel: TINKER_MODEL, turnReasoning: "high" }),
    );
    const decided = await proposals.decide(proposed.proposal, { action: "accept", by: "ada" });
    assert.equal(decided.status, 200);
    assert.equal((decided.body as { status?: string }).status, "applied");
    const meta = await ws.getWorkflowMetadata("proposed-flow");
    assert.equal(meta?.versions["v1"]?.builderModel, TINKER_MODEL);
    assert.equal(meta?.versions["v1"]?.builderReasoning, "high");
  });

  it("re-booting createStrut does not overwrite newly recorded models or mark new non-AI publishes as unknown", async () => {
    const manualRes = await strut.app.request("/workflows", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "manual-ui-flow", yaml: FLOW_V1("manual-ui-flow"), source: "ui" }),
    });
    assert.equal(manualRes.status, 201);

    const second = await createStrut({ workspace: ws, ...silentStrutOpts(join(dir, "data2")) });
    try {
      assert.equal((await ws.getWorkflowMetadata("legacy-flow"))?.versions["v1"]?.builderModel, UNKNOWN_BUILDER_MODEL);
      assert.equal((await ws.getWorkflowMetadata("agent-built"))?.versions["v2"]?.builderModel, TINKER_MODEL);
      assert.equal((await ws.getWorkflowMetadata("agent-built"))?.versions["v2"]?.builderReasoning, "high");
      assert.equal((await ws.getWorkflowMetadata("agent-built"))?.versions["v2"]?.builderCostUsd, 0.0082);
      assert.equal((await ws.getWorkflowMetadata("manual-ui-flow"))?.versions["v1"]?.builderModel, undefined);
    } finally {
      await second.close();
    }
  });
});

describe("live agent step and AI Builder chat automatically capture model, reasoning, cost, and detailed token usage", () => {
  it("captures builderModel, builderReasoning (high for Tinker, configured for non-Tinker), builderCostUsd, and builderUsage end-to-end", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-builder-metrics-e2e-"));
    const mockAgentTinker = await startMockModelServer({
      toolName: "meta_publish_workflow",
      toolArgs: { name: "tinker-agent-wf", yaml: FLOW_V1("tinker-agent-wf"), description: "built by tinker agent" },
      usage: { prompt_tokens: 4000, completion_tokens: 500, cached_tokens: 2500, cache_write_tokens: 300, cost: 0.0175 },
    });
    const mockAgentStandard = await startMockModelServer({
      toolName: "meta_publish_workflow",
      toolArgs: { name: "std-agent-wf", yaml: FLOW_V1("std-agent-wf"), description: "built by standard agent" },
      usage: { prompt_tokens: 2200, completion_tokens: 400, cached_tokens: 1000, cost: 0.0095 },
    });
    const mockChatTinker = await startMockModelServer({
      toolName: "create_workflow",
      toolArgs: { name: "tinker-chat-wf", yaml: FLOW_V1("tinker-chat-wf"), description: "built in tinker chat" },
      usage: { prompt_tokens: 5000, completion_tokens: 750, cached_tokens: 3500, cache_write_tokens: 500, cost: 0.024 },
    });
    const secrets = new MemorySecretStore();
    await secrets.set("TINKER_API_KEY", "tinker-tk");
    await secrets.set("TINKER_BASE_URL", `${mockAgentTinker.url}/prod/oai/api/v1`);
    await secrets.set("TOKENFACTORY_API_KEY", "tf-tk");
    await secrets.set("TOKENFACTORY_BASE_URL", `${mockAgentStandard.url}/v1`);
    await secrets.set("STRUT_WORKFLOW_BUILDER_MODEL", TINKER_MODEL);

    const store = new MemoryRunStore();
    const ws = new FileWorkspaceStore(dir);
    const strut = await createStrut({
      workspace: ws,
      store,
      secretStore: secrets,
      dataDir: join(dir, "data"),
      serveUi: false,
      scheduler: false,
      enableChat: true,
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

    const waitRun = async (workflow: string, runId: string) => {
      for (let i = 0; i < 400; i++) {
        const s = await store.getRunSummary(workflow, runId);
        if (s && s.status !== "running") return s;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`run ${workflow}/${runId} timed out`);
    };

    try {
      const driverYaml = `
name: build-driver
params:
  model: tokenfactory/glm-5.3
  reasoning: low
steps:
  - id: work
    type: agent
    config:
      system: "publish the requested workflow"
      prompt: "build it"
      model: "{{ params.model }}"
      reasoning: "{{ params.reasoning }}"
      maxSteps: 3
      toolFilter: ["none"]
      agentTools: ["meta/publish-workflow"]
`;
      await ws.publishWorkflow("build-driver", "v1", driverYaml);

      // 1. Agent run on Tinker model (even with reasoning: "medium", stored reasoning is "high")
      const r1 = await strut.app.request("/workflows/build-driver/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {}, params: { model: TINKER_MODEL, reasoning: "medium" } }),
      });
      assert.equal(r1.status, 202);
      const run1 = await waitRun("build-driver", ((await r1.json()) as { runId: string }).runId);
      assert.equal(run1.status, "success", JSON.stringify(run1.error));

      const tinkerWf = (await ws.getWorkflowMetadata("tinker-agent-wf"))?.versions["v1"];
      assert.equal(tinkerWf?.builderModel, TINKER_MODEL);
      assert.equal(tinkerWf?.builderReasoning, "high", "Tinker agent runs record high reasoning effort");
      assert.equal(tinkerWf?.builderCostUsd, 0.0175);
      assert.deepEqual(tinkerWf?.builderUsage, {
        inputTokens: 1200,
        cacheReadTokens: 2500,
        cacheWriteTokens: 300,
        outputTokens: 500,
        totalTokens: 4500,
      });

      // 2. Agent run on non-Tinker model at reasoning: "low"
      const r2 = await strut.app.request("/workflows/build-driver/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {}, params: { model: "tokenfactory/glm-5.3", reasoning: "low" } }),
      });
      assert.equal(r2.status, 202);
      const run2 = await waitRun("build-driver", ((await r2.json()) as { runId: string }).runId);
      assert.equal(run2.status, "success", JSON.stringify(run2.error));

      const stdWf = (await ws.getWorkflowMetadata("std-agent-wf"))?.versions["v1"];
      assert.equal(stdWf?.builderModel, "tokenfactory/glm-5.3");
      assert.equal(stdWf?.builderReasoning, "low");
      assert.equal(stdWf?.builderCostUsd, 0.0095);
      assert.deepEqual(stdWf?.builderUsage, {
        inputTokens: 1200,
        cacheReadTokens: 1000,
        cacheWriteTokens: 0,
        outputTokens: 400,
        totalTokens: 2600,
      });

      // 3. AI Builder flyout (`POST /chat` with `useWorkflowBuilderModel: true` → Tinker at high effort)
      await secrets.set("TINKER_BASE_URL", `${mockChatTinker.url}/prod/oai/api/v1`);
      const chatRes = await strut.app.request("/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "create tinker-chat-wf", useWorkflowBuilderModel: true }),
      });
      const chatBody = await chatRes.text();
      assert.equal(chatRes.status, 202, chatBody);
      const { chatId } = JSON.parse(chatBody) as { chatId: string };
      for (let i = 0; i < 400; i++) {
        const st = (await (await strut.app.request(`/chat/${chatId}`)).json()) as { meta: { status: string } };
        if (st.meta.status !== "live") break;
        await new Promise((r) => setTimeout(r, 15));
      }

      const chatWf = (await ws.getWorkflowMetadata("tinker-chat-wf"))?.versions["v1"];
      assert.equal(chatWf?.builderModel, TINKER_MODEL);
      assert.equal(chatWf?.builderReasoning, "high");
      assert.equal(chatWf?.builderCostUsd, 0.024);
      assert.deepEqual(chatWf?.builderUsage, {
        inputTokens: 1000,
        cacheReadTokens: 3500,
        cacheWriteTokens: 500,
        outputTokens: 750,
        totalTokens: 5750,
      });
    } finally {
      await strut.close();
      await Promise.all([mockAgentTinker.close(), mockAgentStandard.close(), mockChatTinker.close()]);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

for (const tb of testBackends()) {
  describe(`workflow builderModel, reasoning, cost, and usage on ${tb.name}`, { skip: tb.skip }, () => {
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

    it("backfills pre-existing StrutWorkflow and StrutWorkflowVersion nodes as 'unknown' and records future builder metrics", async () => {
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

      // Publish a new version with Tinker model, high reasoning, cost, and detailed token usage
      const edited = (await editWorkflowStep.run(
        { name: "graph-legacy", edits: [{ old: "message: updated", new: "message: tinker-v3" }] },
        stepCtx(strut.services, { turnModel: TINKER_MODEL, turnReasoning: "high" }),
      )) as any;
      assert.equal(edited.ok, true);
      assert.equal(edited.version, "v3");
      await ws.setWorkflowVersionBuildMetrics("graph-legacy", "v3", { costUsd: 0.042, usage: SAMPLE_USAGE });

      const wfAfter = await backend.query(
        `MATCH ${d.node("w", "StrutWorkflow", { name: "$name" })} WHERE ${d.live("w")}
         RETURN w.builder_model AS model, w.builder_reasoning AS reasoning, w.builder_cost_usd AS cost,
                w.builder_input_tokens AS inp, w.builder_cache_read_tokens AS cr, w.builder_cache_write_tokens AS cw,
                w.builder_output_tokens AS out, w.builder_total_tokens AS tot`,
        { name: "graph-legacy" },
      );
      assert.deepEqual(wfAfter[0], {
        model: TINKER_MODEL,
        reasoning: "high",
        cost: 0.042,
        inp: SAMPLE_USAGE.inputTokens,
        cr: SAMPLE_USAGE.cacheReadTokens,
        cw: SAMPLE_USAGE.cacheWriteTokens,
        out: SAMPLE_USAGE.outputTokens,
        tot: SAMPLE_USAGE.totalTokens,
      });

      // Rollback to v1 updates StrutWorkflow back to "unknown" and clears v3's reasoning/cost/usage
      await ws.setActiveVersion("graph-legacy", "v1");
      const wfRolledBack = await backend.query(
        `MATCH ${d.node("w", "StrutWorkflow", { name: "$name" })} WHERE ${d.live("w")}
         RETURN w.builder_model AS model, w.builder_reasoning AS reasoning, w.builder_cost_usd AS cost`,
        { name: "graph-legacy" },
      );
      assert.equal(wfRolledBack[0]?.["model"], UNKNOWN_BUILDER_MODEL);
      assert.equal(wfRolledBack[0]?.["reasoning"] ?? null, null);
      assert.equal(wfRolledBack[0]?.["cost"] ?? null, null);

      // HTTP surfaces show the exact per-version builder fields
      const versionsRes = (await (await strut.app.request("/workflows/graph-legacy/versions")).json()) as any;
      const byVer = Object.fromEntries(versionsRes.versions.map((v: any) => [v.version, v]));
      assert.equal(byVer["v1"].builderModel, UNKNOWN_BUILDER_MODEL);
      assert.equal(byVer["v2"].builderModel, UNKNOWN_BUILDER_MODEL);
      assert.equal(byVer["v3"].builderModel, TINKER_MODEL);
      assert.equal(byVer["v3"].builderReasoning, "high");
      assert.equal(byVer["v3"].builderCostUsd, 0.042);
      assert.deepEqual(byVer["v3"].builderUsage, SAMPLE_USAGE);
    });

    it("preserves builderModel, builderReasoning, builderCostUsd, and builderUsage on importFileWorkspace", async () => {
      const fsDir = await mkdtemp(join(tmpdir(), "strut-builder-model-import-"));
      try {
        const fsWs = new FileWorkspaceStore(fsDir);
        await fsWs.createWorkflow("imported-wf", FLOW_V1("imported-wf"), "from fs", undefined, "ai", {
          source: "agent",
          builderModel: TINKER_MODEL,
          builderReasoning: "high",
          builderCostUsd: 0.033,
          builderUsage: SAMPLE_USAGE,
        });
        const rep = await importFileWorkspace(fsDir, ws);
        assert.equal(rep.status, "imported");
        const v1 = (await ws.getWorkflowMetadata("imported-wf"))?.versions["v1"];
        assert.equal(v1?.builderModel, TINKER_MODEL);
        assert.equal(v1?.builderReasoning, "high");
        assert.equal(v1?.builderCostUsd, 0.033);
        assert.deepEqual(v1?.builderUsage, SAMPLE_USAGE);
      } finally {
        await rm(fsDir, { recursive: true, force: true });
      }
    });
  });
}
