import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegistry } from "./steps/registry.js";
import { validateWorkflowYaml } from "./validate.js";
import { WorkspaceManager, flowFromYaml } from "./workspace.js";
import { createStrut } from "./createStrut.js";
import { createAutomations } from "./scheduler.js";
import { FileRunStore, MemoryRunStore } from "./store.js";
import { SYSTEM_DIR, installSystemWorkflow, installSystemWorkflows, isSystemWorkflow, shippedVersionLabel } from "./system-workflows.js";

const yamlV = (n: number) => `name: sys\ndescription: A system workflow.\nsteps:\n  - id: out\n    type: pack\n    config: { n: ${n} }\n`;
const automationJson = { name: "Sys", trigger: { every: "day", at: ["12:30"] } };

describe("system workflows", () => {
  let dir: string;
  let ws: WorkspaceManager;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-system-"));
    ws = new WorkspaceManager(dir);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("tidy-memory is a valid workflow: one agent over graph/duplicates, the reads and graph/merge, no model, output { text, cost }", async () => {
    const text = await readFile(join(SYSTEM_DIR, "tidy-memory", "workflow.yaml"), "utf-8");
    const v = validateWorkflowYaml(text, { registry: await createRegistry([]) });
    assert.equal(v.ok, true, JSON.stringify(v.errors, null, 2));
    const flow = flowFromYaml("tidy-memory", "v1", text);
    assert.deepEqual(flow.steps.map((s) => s.type), ["agent", "pack"]);
    const cfg = flow.steps[0]!.config as Record<string, unknown>;
    assert.deepEqual(cfg["agentTools"], ["graph/duplicates", "graph/graph-get", "graph/graph-neighbors", "graph/merge"]);
    assert.deepEqual(cfg["toolFilter"], ["none"]);
    assert.equal(cfg["model"], undefined);
    assert.equal(cfg["maxSteps"], 60);
    assert.deepEqual(flow.steps[1]!.config, { text: "{{ tidy.result }}", cost: "{{ tidy.cost }}" });
    assert.ok(isSystemWorkflow("tidy-memory"));
    assert.ok(!isSystemWorkflow("job"));
  });

  it("prd-choice-points is a valid workflow: one llm step with structured pros/cons schema and pack", async () => {
    const text = await readFile(join(SYSTEM_DIR, "prd-choice-points", "workflow.yaml"), "utf-8");
    const v = validateWorkflowYaml(text, { registry: await createRegistry([]) });
    assert.equal(v.ok, true, JSON.stringify(v.errors, null, 2));
    const flow = flowFromYaml("prd-choice-points", "v1", text);
    assert.deepEqual(flow.steps.map((s) => s.type), ["llm", "pack"]);
    assert.ok(isSystemWorkflow("prd-choice-points"));
  });

  it("epistemic-loop is a valid sealed system workflow installed off by default with no live-edit tools", async () => {
    const text = await readFile(join(SYSTEM_DIR, "epistemic-loop", "workflow.yaml"), "utf-8");
    const v = validateWorkflowYaml(text, { registry: await createRegistry([]) });
    assert.equal(v.ok, true, JSON.stringify(v.errors, null, 2));
    const flow = flowFromYaml("epistemic-loop", "v1", text);
    assert.equal(flow.sealed, true);
    assert.ok(isSystemWorkflow("epistemic-loop"));
    const agentStep = flow.steps.find((s) => s.type === "agent");
    assert.ok(agentStep, "epistemic-loop has a diagnosis agent step");
    const tools = (flow.params?.["tools"] ?? []) as string[];
    assert.ok(tools.includes("knowledge/upsert-cause"));
    assert.ok(tools.includes("cause/route-causes"));
    assert.equal(tools.includes("knowledge/edit-page"), false, "must not bypass Cause Review App approval gate");
    assert.equal(tools.includes("meta/publish-workflow"), false, "must not bypass Cause Review App approval gate");
  });

  it("stand-in is a valid sealed workflow: one llm step answering { say? } over what the person knows and the thread, no model", async () => {
    const text = await readFile(join(SYSTEM_DIR, "stand-in", "workflow.yaml"), "utf-8");
    const v = validateWorkflowYaml(text, { registry: await createRegistry([]) });
    assert.equal(v.ok, true, JSON.stringify(v.errors, null, 2));
    const flow = flowFromYaml("stand-in", "v1", text);
    assert.deepEqual(flow.steps.map((s) => s.type), ["llm", "pack"]);
    assert.equal(flow.sealed, true, "its runs carry what the person knows");
    const cfg = flow.steps[0]!.config as { model?: string; prompt: string; schema: { properties: Record<string, unknown>; required?: string[] } };
    assert.equal(cfg.model, undefined);
    assert.deepEqual(Object.keys(cfg.schema.properties), ["say"]);
    assert.equal(cfg.schema.required, undefined, "saying nothing is an answer");
    assert.match(cfg.prompt, /\{\{ input\.knows \}\}/);
    assert.match(cfg.prompt, /\{\{ input\.thread \}\}/);
    assert.ok(isSystemWorkflow("stand-in"));
  });

  it("a fresh workspace gets the workflow at its shipped version, category system, with its automation off", async () => {
    const r = await installSystemWorkflow(ws, "sys", yamlV(1), automationJson);
    assert.equal(r.action, "created");
    const meta = (await ws.getWorkflowMetadata("sys"))!;
    assert.equal(meta.active, shippedVersionLabel(yamlV(1)));
    assert.match(meta.active, /^s-[0-9a-f]{8}$/);
    assert.equal(meta.category, "system");
    assert.equal(meta.automations?.length, 1);
    const [a] = meta.automations!;
    assert.equal(a!.id, r.automation);
    assert.equal(a!.enabled, false);
    assert.deepEqual({ every: a!.trigger.every, at: (a!.trigger as { at: string[] }).at }, { every: "day", at: ["12:30"] });

    assert.equal((await installSystemWorkflow(ws, "sys", yamlV(1), automationJson)).action, "unchanged");
    assert.deepEqual((await ws.getWorkflowMetadata("sys"))!.automations, meta.automations);
  });

  it("an older shipped version moves forward; the automation's enabled flag and trigger are left alone", async () => {
    await installSystemWorkflow(ws, "sys", yamlV(1), automationJson);
    const [a] = (await ws.getWorkflowMetadata("sys"))!.automations!;
    const mine = { ...a!, enabled: true, trigger: { ...a!.trigger, at: ["08:00"] } as typeof a.trigger, setBy: "person" as const };
    await ws.setWorkflowAutomations("sys", [mine]);

    const r = await installSystemWorkflow(ws, "sys", yamlV(2), automationJson);
    assert.equal(r.action, "updated");
    const meta = (await ws.getWorkflowMetadata("sys"))!;
    assert.equal(meta.active, shippedVersionLabel(yamlV(2)));
    assert.deepEqual(meta.automations, [mine]);
  });

  it("a seed always matches git: over a version edited in strut, the shipped one is active again, new or known; the edit stays in the history", async () => {
    await installSystemWorkflow(ws, "sys", yamlV(1), automationJson);
    await ws.publishWorkflow("sys", "v1", yamlV(99), undefined, undefined, undefined, { source: "ui" });

    const r = await installSystemWorkflow(ws, "sys", yamlV(2), automationJson);
    assert.equal(r.action, "updated");
    const meta = (await ws.getWorkflowMetadata("sys"))!;
    assert.equal(meta.active, shippedVersionLabel(yamlV(2)));
    assert.ok(meta.versions["v1"], "the edit is kept");

    await ws.setActiveVersion("sys", "v1");
    const again = await installSystemWorkflow(ws, "sys", yamlV(2), automationJson);
    assert.equal(again.action, "updated");
    assert.equal((await ws.getWorkflowMetadata("sys"))!.active, shippedVersionLabel(yamlV(2)), "a known shipped version is made active again");
  });

  it("an automation still carrying a former shipped name takes the new one; a name the user chose is left alone", async () => {
    const renamed = { ...automationJson, name: "Merge duplicates", formerNames: ["Tidy memory"] };
    await installSystemWorkflow(ws, "sys", yamlV(1), { ...automationJson, name: "Tidy memory" });
    const [a] = (await ws.getWorkflowMetadata("sys"))!.automations!;
    const mine = { ...a!, enabled: true, trigger: { ...a!.trigger, at: ["08:00"] } as typeof a.trigger, setBy: "person" as const };
    await ws.setWorkflowAutomations("sys", [mine]);

    await installSystemWorkflow(ws, "sys", yamlV(1), renamed);
    assert.deepEqual((await ws.getWorkflowMetadata("sys"))!.automations, [{ ...mine, name: "Merge duplicates" }]);

    await ws.setWorkflowAutomations("sys", [{ ...mine, name: "My cleanup" }]);
    await installSystemWorkflow(ws, "sys", yamlV(1), renamed);
    assert.deepEqual((await ws.getWorkflowMetadata("sys"))!.automations, [{ ...mine, name: "My cleanup" }]);
  });

  it("a deleted automation is recreated, off", async () => {
    await installSystemWorkflow(ws, "sys", yamlV(1), automationJson);
    const [before] = (await ws.getWorkflowMetadata("sys"))!.automations!;
    await ws.setWorkflowAutomations("sys", []);

    const r = await installSystemWorkflow(ws, "sys", yamlV(1), automationJson);
    assert.equal(r.action, "unchanged");
    const [after] = (await ws.getWorkflowMetadata("sys"))!.automations!;
    assert.equal(after!.id, r.automation);
    assert.notEqual(after!.id, before!.id);
    assert.equal(after!.enabled, false);
  });

  it("one that is on by default is made on, and off again where it no longer is; a person's change is the last word, and one they deleted comes back off", async () => {
    const dream = async () => (await ws.getWorkflowMetadata("sys"))!.automations![0]!;
    const install = (on: boolean) => installSystemWorkflow(ws, "sys", yamlV(1), automationJson, { on, store: new MemoryRunStore() });
    const made = await install(true);
    assert.deepEqual([(await dream()).enabled, (await dream()).setBy, made.on], [true, "strut", true]);
    assert.equal((await install(true)).automation, undefined, "nothing done, nothing said");
    assert.deepEqual([(await install(false)).on, (await dream()).enabled], [false, false]);
    assert.deepEqual([(await install(true)).on, (await dream()).enabled], [true, true]);

    const autos = createAutomations({ workspace: ws, store: new MemoryRunStore(), isInFlight: () => false, launch: () => "r" });
    assert.ok("ok" in (await autos.update("sys", (await dream()).id, { enabled: false })));
    await install(true);
    assert.deepEqual([(await dream()).enabled, (await dream()).setBy], [false, "person"]);
    // On, at their own hour: strut switches it off no more than on.
    const theirs = { type: "schedule" as const, every: "day" as const, at: ["08:00"], tz: "UTC" };
    await autos.update("sys", (await dream()).id, { enabled: true, trigger: theirs });
    await install(false);
    assert.deepEqual([(await dream()).enabled, (await dream()).trigger], [true, theirs]);

    await autos.remove("sys", (await dream()).id);
    for (let i = 0; i < 2; i++) {
      await install(true);
      assert.deepEqual([(await dream()).enabled, (await dream()).setBy], [false, "person"]);
    }
  });

  it("one from before strut kept who set it is switched on only when nothing on record shows a person's hand", async () => {
    await installSystemWorkflow(ws, "sys", yamlV(1), automationJson);
    const { setBy: _, ...before } = (await ws.getWorkflowMetadata("sys"))!.automations![0]!;
    let n = 0;
    /** A run of the automation `id`: over, its log evicted since, or dead with its process. */
    const ran = (id: string, over: boolean) => async (s: FileRunStore) => {
      await s.append("sys", "1-a", { ts: "2026-12-01T00:00:00.000Z", runId: "1-a", path: "sys", type: "run.start", automation: { id } } as never);
      if (!over) return;
      await s.finalize("sys", "1-a", { runId: "1-a", workflow: "sys", status: "error", startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:00:01.000Z", automation: { id } } as never);
      await s.evictRun("sys", "1-a");
      assert.deepEqual(await s.getRunEvents("sys", "1-a"), []);
    };
    /** What it is after an update: `did`, what happened to it; `runs`, what ran. */
    const after = async (did: object = {}, runs?: (s: FileRunStore) => Promise<unknown>, more: object[] = []) => {
      const store = new FileRunStore(join(dir, `runs-${n++}`));
      await runs?.(store);
      await ws.setWorkflowAutomations("sys", [{ ...before, ...did }, ...more] as never);
      await installSystemWorkflow(ws, "sys", yamlV(2), automationJson, { on: true, store });
      const [a] = (await ws.getWorkflowMetadata("sys"))!.automations!;
      return [a!.enabled, a!.setBy];
    };
    assert.deepEqual(await after(), [true, "strut"]);
    assert.deepEqual(await after({}, ran("a-other", true)), [true, "strut"], "a run by hand is not the schedule's");
    const theirs = [false, "person"];
    assert.deepEqual(await after({}, ran(before.id, true)), theirs, "it fired, so it was on");
    assert.deepEqual(await after({}, ran(before.id, false)), theirs, "and died with its process");
    assert.deepEqual(await after({ trigger: { ...before.trigger, at: ["08:00"] } }), theirs);
    assert.deepEqual(await after({ input: { review: true } }), theirs);
    assert.deepEqual(await after({ name: "Mine" }), theirs);
    assert.deepEqual(await after({}, undefined, [{ ...before, id: "a-second", name: "Second", enabled: true }]), theirs, "one of their own beside it");
    assert.deepEqual(await after({ enabled: true }), [true, "person"]);

    // One strut has since given another rhythm: as it was shipped then is untouched too, and takes the new one.
    const hourly = { ...automationJson, trigger: { every: "interval", minutes: 60 }, formerTriggers: [automationJson.trigger] };
    for (const [did, was] of [[{}, "strut"], [{ trigger: { ...before.trigger, at: ["08:00"] } }, "person"]] as const) {
      await ws.setWorkflowAutomations("sys", [{ ...before, ...did } as never]);
      for (let i = 0; i < 2; i++) await installSystemWorkflow(ws, "sys", yamlV(2), hourly, { on: true, store: new MemoryRunStore() });
      const [a] = (await ws.getWorkflowMetadata("sys"))!.automations!;
      assert.deepEqual([a!.enabled, a!.setBy, a!.trigger.every], was === "strut" ? [true, "strut", "interval"] : [false, "person", "day"]);
    }

    // Not on by default here: nothing to decide, and nothing written.
    await ws.setWorkflowAutomations("sys", [before]);
    await installSystemWorkflow(ws, "sys", yamlV(2), automationJson, { store: new MemoryRunStore() });
    assert.deepEqual((await ws.getWorkflowMetadata("sys"))!.automations, [before]);
  });

  it("a same-named workflow strut never shipped is the user's own and is left alone", async () => {
    await ws.publishWorkflow("sys", "v1", yamlV(7), undefined, "mine");
    const r = await installSystemWorkflow(ws, "sys", yamlV(1), automationJson);
    assert.equal(r.action, "skipped");
    const meta = (await ws.getWorkflowMetadata("sys"))!;
    assert.deepEqual(Object.keys(meta.versions), ["v1"]);
    assert.equal(meta.category, "mine");
    assert.equal(meta.automations, undefined);
  });

  it("a system workflow strut no longer ships has its automations switched off at boot", async () => {
    await installSystemWorkflow(ws, "gone", yamlV(1), automationJson);
    const [a] = (await ws.getWorkflowMetadata("gone"))!.automations!;
    await ws.setWorkflowAutomations("gone", [{ ...a!, enabled: true }]);
    await ws.publishWorkflow("mine", "v1", yamlV(2));
    await ws.setWorkflowAutomations("mine", [{ ...a!, id: "a-mine", enabled: true }]);

    await installSystemWorkflows(ws);
    assert.equal((await ws.getWorkflowMetadata("gone"))!.automations![0]!.enabled, false);
    assert.equal((await ws.getWorkflowMetadata("mine"))!.automations![0]!.enabled, true, "not a system workflow: untouched");
    assert.equal((await ws.getWorkflowMetadata("tidy-memory"))!.automations![0]!.enabled, false, "shipped, installed off");
  });

  it("createStrut installs tidy-memory at boot, and GET /automations carries each workflow's category", async () => {
    const strut = await createStrut({ workspace: ws, store: new MemoryRunStore(), serveUi: false, enableChat: false, scheduler: false, stt: false });
    try {
      await ws.publishWorkflow("mine", "v1", yamlV(1));
      await strut.app.request("/workflows/mine/automations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Mine", trigger: { every: "day", at: ["09:00"] } }),
      });
      const res = await strut.app.request("/automations");
      const { automations } = (await res.json()) as { automations: Array<{ workflow: string; name: string; enabled: boolean; category?: string }> };
      const tidy = automations.find((a) => a.workflow === "tidy-memory")!;
      assert.deepEqual({ name: tidy.name, enabled: tidy.enabled, category: tidy.category }, { name: "Merge duplicates", enabled: false, category: "system" });
      assert.equal(automations.find((a) => a.workflow === "mine")!.category, undefined);
      const one = (await (await strut.app.request("/automations?workflow=tidy-memory")).json()) as { automations: Array<{ category?: string }> };
      assert.equal(one.automations[0]!.category, "system");
    } finally {
      await strut.close();
    }
  });
});
