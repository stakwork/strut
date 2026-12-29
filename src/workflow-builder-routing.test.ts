import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { createStrut } from "./createStrut.js";
import { createRegistry } from "./steps/registry.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { MemorySecretStore } from "./secret-store.js";
import { BUILD_KIND, isWorkflowBuilderJob } from "./jobs.js";
import jobStart from "./steps/lib/job/start.js";
import jobContinue from "./steps/lib/job/continue.js";

const TINKER_CKPT =
  "tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://065d1a02-1004-5f4a-a1b2-751e20f1b423:train:0/sampler_weights/strut-work-cycle2-sft";
const TINKER_CKPT_V2 =
  "tinker/Qwen/Qwen4-35B-A3B:peft:262144:serving;tinker://99999999-1111-2222-3333-444444444444:train:0/sampler_weights/strut-work-cycle3-rl";
const USER_MODEL = "google/gemini-4-neon";

/** Stand-in `orchestrator` that runs on `params.model` and delegates to `job/start` or `job/continue`. */
const ORCH_YAML = `
name: orchestrator
input:
  prompt: { type: string }
  kind: { type: string, required: false }
  continueJob: { type: string, required: false }
  workflow: { type: string, required: false }
  agent: { type: string, required: false }
  peer: { type: string, required: false }
params:
  model: anthropic/claude-sonnet-5-5
  wake: "wake"
steps:
  - id: is_continue
    type: if
    config:
      cond: "{{ !!input.continueJob }}"
  - id: cont
    type: job/continue
    depends: is_continue
    when: true
    config:
      job: "{{ input.continueJob }}"
      prompt: "{{ input.prompt }}"
  - id: started
    type: job/start
    depends: is_continue
    when: false
    config:
      prompt: "{{ input.prompt }}"
      title: "test job"
      kind: "{{ input.kind }}"
      workflow: "{{ input.workflow }}"
      peer: "{{ input.peer }}"
      agent: "{{ input.agent }}"
  - id: out
    type: pack
    depends: [cont, started]
    config:
      orchestratorModel: "{{ params.model }}"
      job: "{{ cont?.job || started?.job }}"
      jobRunId: "{{ cont?.runId || started?.runId }}"
      jobWorkflow: "{{ cont?.workflow || started?.workflow }}"
`;

/** Stand-in `job` that echoes its resolved `params.model` and `input.kind`. */
const JOB_YAML = `
name: job
input:
  prompt: { type: string }
  kind: { type: string, required: false }
  workspace: { type: string, required: false }
  agent: { type: string, required: false }
  model: { type: string, required: false }
params:
  model: anthropic/claude-sonnet-5-5
steps:
  - id: out
    type: pack
    config:
      model: "{{ params.model }}"
      kind: "{{ input.kind }}"
      text: "done"
      artifacts: []
`;

/** Stand-in `builder` that echoes its resolved `params.model`. */
const BUILDER_YAML = `
name: builder
input:
  prompt: { type: string }
  workspace: { type: string, required: false }
  peer: { type: string, required: false }
params:
  model: anthropic/claude-sonnet-5-5
steps:
  - id: out
    type: pack
    config:
      model: "{{ params.model }}"
      text: "built"
      artifacts: []
`;

async function waitRun(store: MemoryRunStore, workflow: string, runId: string) {
  for (let i = 0; i < 200; i++) {
    const s = await store.getRunSummary(workflow, runId);
    if (s && s.status !== "running") return s;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`run ${workflow}/${runId} did not finish`);
}

describe("isWorkflowBuilderJob", () => {
  it("matches only local Workflow Builder jobs and excludes orchestrator, other kinds, peers, and ACP agents", () => {
    assert.equal(isWorkflowBuilderJob("job", { kind: BUILD_KIND }), true);
    assert.equal(isWorkflowBuilderJob("builder", { prompt: "make one" }), true);
    assert.equal(isWorkflowBuilderJob("orchestrator", { prompt: "hi" }), false);
    assert.equal(isWorkflowBuilderJob("job", { kind: "Code Change" }), false);
    assert.equal(isWorkflowBuilderJob("job", { kind: "Canvas Planning" }), false);
    assert.equal(isWorkflowBuilderJob("job", { prompt: "general" }), false);
    assert.equal(isWorkflowBuilderJob("builder", { peer: "other-box" }), false);
    assert.equal(isWorkflowBuilderJob("job", { kind: BUILD_KIND, agent: "claude" }), false);
  });
});

describe("Workflow Builder opt-in internal Tinker model routing", () => {
  let dir = "";
  let savedWbModel: string | undefined;
  let savedTinkerKey: string | undefined;

  beforeEach(async () => {
    dir = join(tmpdir(), `strut-wb-routing-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    savedWbModel = process.env["STRUT_WORKFLOW_BUILDER_MODEL"];
    savedTinkerKey = process.env["TINKER_API_KEY"];
    delete process.env["STRUT_WORKFLOW_BUILDER_MODEL"];
    delete process.env["TINKER_API_KEY"];
  });

  afterEach(async () => {
    if (savedWbModel === undefined) delete process.env["STRUT_WORKFLOW_BUILDER_MODEL"];
    else process.env["STRUT_WORKFLOW_BUILDER_MODEL"] = savedWbModel;
    if (savedTinkerKey === undefined) delete process.env["TINKER_API_KEY"];
    else process.env["TINKER_API_KEY"] = savedTinkerKey;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function setup(secretsInit: Record<string, string> = {}) {
    const store = new MemoryRunStore();
    const secrets = new MemorySecretStore();
    for (const [k, v] of Object.entries(secretsInit)) await secrets.set(k, v);
    const workspace = new WorkspaceManager(join(dir, "ws"));
    const registry = await createRegistry([]);
    const strut = await createStrut({
      workspace,
      store,
      secretStore: secrets,
      registry,
      dataDir: dir,
      serveUi: false,
      enableChat: true,
      scheduler: false,
      job: false,
      orchestrator: false,
      builder: false,
      concepts: false,
      jamie: false,
      knowledge: false,
      views: false,
      earnings: false,
      selling: false,
    });
    for (const [name, yaml] of [
      ["orchestrator", ORCH_YAML],
      ["job", JOB_YAML],
      ["builder", BUILDER_YAML],
    ] as const) {
      const r = await strut.app.request("/workflows", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, yaml }),
      });
      assert.equal(r.status, 201, `publish ${name}: ${await r.text()}`);
    }
    return { strut, store, secrets };
  }

  async function launch(strut: Awaited<ReturnType<typeof createStrut>>, workflow: string, body: Record<string, unknown>) {
    const res = await strut.app.request(`/workflows/${workflow}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, 202, `launch ${workflow} failed: ${text}`);
    return JSON.parse(text) as { runId: string };
  }

  it("default off: orchestrator and Workflow Builder jobs stay on the user's selected model even when STRUT_WORKFLOW_BUILDER_MODEL is set", async () => {
    const { strut, store } = await setup({ STRUT_WORKFLOW_BUILDER_MODEL: TINKER_CKPT });
    const { runId } = await launch(strut, "orchestrator", {
      input: { prompt: "build a workflow", kind: BUILD_KIND },
      params: { model: USER_MODEL },
    });
    const orch = await waitRun(store, "orchestrator", runId);
    assert.equal(orch.status, "success");
    const out = orch.output as { orchestratorModel: string; jobRunId: string; jobWorkflow: string };
    assert.equal(out.orchestratorModel, USER_MODEL);
    const job = await waitRun(store, out.jobWorkflow, out.jobRunId);
    assert.equal(job.status, "success");
    assert.equal((job.output as { model: string }).model, USER_MODEL, "Workflow Builder stays on user's model when opt-in is off");
  });

  it("opt-in ON: orchestrator and non-Workflow-Builder jobs stay on user's model while Workflow Builder jobs (start + continue) route to STRUT_WORKFLOW_BUILDER_MODEL", async () => {
    const { strut, store, secrets } = await setup({ STRUT_WORKFLOW_BUILDER_MODEL: TINKER_CKPT });

    // 1. Workflow Builder job started from orchestrator → routes to Tinker checkpoint; orchestrator stays on USER_MODEL.
    const wbStart = await launch(strut, "orchestrator", {
      input: { prompt: "create a daily digest workflow", kind: BUILD_KIND },
      params: { model: USER_MODEL, useWorkflowBuilderModel: true },
    });
    const wbOrch = await waitRun(store, "orchestrator", wbStart.runId);
    assert.equal(wbOrch.status, "success");
    const wbOut = wbOrch.output as { orchestratorModel: string; job: string; jobRunId: string; jobWorkflow: string };
    assert.equal(wbOut.orchestratorModel, USER_MODEL, "orchestrator stays on user's selected model");
    const wbJob = await waitRun(store, wbOut.jobWorkflow, wbOut.jobRunId);
    assert.equal(wbJob.status, "success");
    assert.equal((wbJob.output as { model: string }).model, TINKER_CKPT, "Workflow Builder job routes to active Tinker checkpoint");

    // 2. Swapping the active checkpoint in server settings takes effect immediately on the next turn (job/continue) with no restart.
    await secrets.set("STRUT_WORKFLOW_BUILDER_MODEL", TINKER_CKPT_V2);
    const wbCont = await launch(strut, "orchestrator", {
      input: { prompt: "add a Slack step", continueJob: wbOut.job },
      params: { model: USER_MODEL, useWorkflowBuilderModel: true },
    });
    const wbContOrch = await waitRun(store, "orchestrator", wbCont.runId);
    const wbContOut = wbContOrch.output as { orchestratorModel: string; jobRunId: string; jobWorkflow: string };
    assert.equal(wbContOut.orchestratorModel, USER_MODEL);
    const wbContJob = await waitRun(store, wbContOut.jobWorkflow, wbContOut.jobRunId);
    assert.equal((wbContJob.output as { model: string }).model, TINKER_CKPT_V2, "continued Workflow Builder job picks up swapped checkpoint");

    // 3. Non-Workflow-Builder jobs (Code Change, Canvas Planning, general job) stay on USER_MODEL.
    for (const kind of ["Code Change", "Canvas Planning", undefined]) {
      const other = await launch(strut, "orchestrator", {
        input: { prompt: "do other work", ...(kind ? { kind } : {}) },
        params: { model: USER_MODEL, useWorkflowBuilderModel: true },
      });
      const otherOrch = await waitRun(store, "orchestrator", other.runId);
      const otherOut = otherOrch.output as { orchestratorModel: string; jobRunId: string; jobWorkflow: string };
      assert.equal(otherOut.orchestratorModel, USER_MODEL);
      const otherJob = await waitRun(store, otherOut.jobWorkflow, otherOut.jobRunId);
      assert.equal((otherJob.output as { model: string }).model, USER_MODEL, `${kind ?? "general"} job stays on user's model`);
    }
  });

  it("direct launches of `job` (Workflow Builder) and `builder` respect opt-in and fall back gracefully when unset", async () => {
    const { strut, store, secrets } = await setup({ STRUT_WORKFLOW_BUILDER_MODEL: TINKER_CKPT });

    // Direct `builder` with opt-in ON -> Tinker checkpoint.
    const b1 = await launch(strut, "builder", {
      input: { prompt: "make a workflow" },
      params: { model: USER_MODEL, useWorkflowBuilderModel: true },
    });
    assert.equal(((await waitRun(store, "builder", b1.runId)).output as { model: string }).model, TINKER_CKPT);

    // Direct `job` with kind Workflow Builder + opt-in ON -> Tinker checkpoint.
    const j1 = await launch(strut, "job", {
      input: { prompt: "make a workflow", kind: BUILD_KIND },
      params: { model: USER_MODEL, useWorkflowBuilderModel: true },
    });
    assert.equal(((await waitRun(store, "job", j1.runId)).output as { model: string }).model, TINKER_CKPT);

    // Direct `job` with kind Code Change + opt-in ON -> stays on user's model.
    const j2 = await launch(strut, "job", {
      input: { prompt: "fix bug", kind: "Code Change" },
      params: { model: USER_MODEL, useWorkflowBuilderModel: true },
    });
    assert.equal(((await waitRun(store, "job", j2.runId)).output as { model: string }).model, USER_MODEL);

    // When STRUT_WORKFLOW_BUILDER_MODEL is unset, opt-in falls back cleanly to user's model.
    await secrets.delete("STRUT_WORKFLOW_BUILDER_MODEL");
    const j3 = await launch(strut, "job", {
      input: { prompt: "make a workflow", kind: BUILD_KIND },
      params: { model: USER_MODEL, useWorkflowBuilderModel: true },
    });
    assert.equal(((await waitRun(store, "job", j3.runId)).output as { model: string }).model, USER_MODEL);
  });

  it("GET /llm/models exposes workflowBuilderModel only when STRUT_WORKFLOW_BUILDER_MODEL is configured", async () => {
    const { strut, secrets } = await setup();
    const r1 = (await (await strut.app.request("/llm/models")).json()) as { workflowBuilderModel?: string };
    assert.equal("workflowBuilderModel" in r1, false);

    await secrets.set("STRUT_WORKFLOW_BUILDER_MODEL", TINKER_CKPT);
    const r2 = (await (await strut.app.request("/llm/models")).json()) as { workflowBuilderModel?: string };
    assert.equal(r2.workflowBuilderModel, TINKER_CKPT);
  });

  it("POST /chat with useWorkflowBuilderModel routes to STRUT_WORKFLOW_BUILDER_MODEL and records it on the chat", async () => {
    const { strut } = await setup({
      STRUT_WORKFLOW_BUILDER_MODEL: TINKER_CKPT,
      TINKER_API_KEY: "test-tinker-key",
      GOOGLE_API_KEY: "test-google-key",
    });
    const res = await strut.app.request("/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "build a workflow", model: USER_MODEL, useWorkflowBuilderModel: true }),
    });
    assert.equal(res.status, 202);
    const { chatId } = (await res.json()) as { chatId: string };
    // Cancel immediately so no network call hangs.
    await strut.app.request(`/chat/${chatId}/cancel`, { method: "POST" });
    const meta = (await (await strut.app.request(`/chat/${chatId}`)).json()) as { meta: { model?: string } };
    assert.equal(meta.meta.model, TINKER_CKPT, "builder chat recorded the active Tinker checkpoint");
  });
});
