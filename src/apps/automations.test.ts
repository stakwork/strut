/**
 * `automation/*` from an app's page (./automations.ts): the grant, the viewer's
 * own rights, a package's schedule, and what a page is never served — over the
 * real policy layer and file workspace, no server.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { MemoryRunStore } from "../store.js";
import { FileWorkspaceStore } from "../workspace.js";
import { createAutomations, type Automations } from "../scheduler.js";
import { automationRefusal, runAppAutomation } from "./automations.js";
import { grantRefusal } from "./tools.js";
import { parseManifest, type AppManifest } from "./manifest.js";

const MINE = "acme/ops/digest";
const OTHER = "acme/ops/tidy";
const OUTSIDE = "elsewhere/tools/run";
const daily = { every: "day", at: ["09:00"], tz: "UTC" };
const steps = [{ id: "a", type: "log", config: { message: "hi" } }];

const manifest = (grants: string): AppManifest => {
  const r = parseManifest(`title: T\ngrants:\n${grants}`);
  assert.ok(r.ok, JSON.stringify(r));
  return r.manifest;
};
const GRANTED = manifest("  automations: ['acme/ops/*']\n");

describe("automation/* from an app's page", () => {
  let dir: string;
  let ws: FileWorkspaceStore;
  let api: Automations;

  beforeEach(async () => {
    dir = join(tmpdir(), `strut-app-autos-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    ws = new FileWorkspaceStore(dir);
    for (const wf of [MINE, OTHER, OUTSIDE]) await ws.publishWorkflow(wf, "v1", { steps });
    await ws.setWorkflowOwner(MINE, "alice");
    await ws.setWorkflowOwner(OTHER, "bob");
    await ws.setWorkflowOwner(OUTSIDE, "alice");
    api = createAutomations({ workspace: ws, store: new MemoryRunStore(), now: () => new Date("2026-09-20T08:00:00Z"), isInFlight: () => false, launch: () => "r" });
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const call = (type: string, config: Record<string, unknown>, viewer: { actor?: string; admin?: boolean }, m = GRANTED) =>
    runAppAutomation({ type, config, manifest: m, app: "acme/ops/crons", viewer, api, workspace: ws });
  const alice = { actor: "alice", admin: true };
  const failed = async (p: ReturnType<typeof call>, re: RegExp) => {
    const r = await p;
    assert.ok("error" in r, JSON.stringify(r));
    assert.match(r.error, re);
  };
  const made = async (workflow = MINE) => {
    const r = await call("automation/create", { workflow, name: "Morning", trigger: daily }, alice);
    assert.ok("result" in r, JSON.stringify(r));
    return (r.result as { automation: { id: string } }).automation.id;
  };

  it("an admin viewer who owns the workflow lists, creates, pauses, resumes, re-times and deletes", async () => {
    const id = await made();
    const list = (await call("automation/list", { workflow: MINE }, alice)) as { result: { automations: Array<{ id: string; enabled: boolean }> } };
    assert.deepEqual(list.result.automations.map((a) => a.id), [id]);
    const paused = (await call("automation/update", { workflow: MINE, id, enabled: false }, alice)) as { result: { automation: { enabled: boolean } } };
    assert.equal(paused.result.automation.enabled, false);
    const resumed = (await call("automation/update", { workflow: MINE, id, enabled: true }, alice)) as { result: { automation: { enabled: boolean } } };
    assert.equal(resumed.result.automation.enabled, true);
    const retimed = (await call("automation/update", { workflow: MINE, id, trigger: { every: "day", at: ["10:00"], tz: "UTC" } }, alice)) as { result: { automation: { summary: string } } };
    assert.match(retimed.result.automation.summary, /10:00/);
    assert.ok("result" in (await call("automation/delete", { workflow: MINE, id }, alice)));
    assert.deepEqual(await api.list(MINE), []);
  });

  it("list without a workflow shows only the granted workflows' schedules; `id` picks one; preview needs no workflow", async () => {
    const id = await made();
    await api.create(OUTSIDE, { name: "Not yours", trigger: daily });
    const all = (await call("automation/list", {}, alice)) as { result: { automations: Array<{ workflow: string }> } };
    assert.deepEqual(all.result.automations.map((a) => a.workflow), [MINE]);
    const one = (await call("automation/list", { id }, alice)) as { result: { automations: unknown[] } };
    assert.equal(one.result.automations.length, 1);
    const p = (await call("automation/preview", { trigger: daily }, alice)) as { result: { next: string[] } };
    assert.equal(p.result.next.length, 5);
  });

  it("a workflow outside the grant is refused, whatever the viewer is", async () => {
    await failed(call("automation/list", { workflow: OUTSIDE }, alice), /not in this app's grants\.automations/);
    await failed(call("automation/create", { workflow: OUTSIDE, name: "x", trigger: daily }, alice), /not in this app's grants/);
    assert.deepEqual(await api.list(OUTSIDE), []);
    // An exact name grants that workflow alone.
    const exact = manifest(`  automations: [${MINE}]\n`);
    await failed(call("automation/list", { workflow: OTHER }, alice, exact), /not in this app's grants/);
    assert.ok("result" in (await call("automation/list", { workflow: MINE }, alice, exact)));
  });

  it("a package's own app names its workflows bare", async () => {
    const bare = manifest("  automations: [digest]\n");
    assert.ok("result" in (await call("automation/list", { workflow: "digest" }, alice, bare)));
    await failed(call("automation/list", { workflow: "tidy" }, alice, bare), /not in this app's grants/);
  });

  it("a viewer who is not an admin may read and change nothing", async () => {
    const id = await made();
    const member = { actor: "alice", admin: false };
    assert.ok("result" in (await call("automation/list", { workflow: MINE }, member)), "reads are any signed-in person's, as GET /automations");
    for (const [type, config] of [
      ["automation/create", { workflow: MINE, name: "x", trigger: daily }],
      ["automation/update", { workflow: MINE, id, enabled: false }],
      ["automation/delete", { workflow: MINE, id }],
    ] as const) await failed(call(type, config, member), /an admin's/);
    assert.equal((await api.list(MINE)).length, 1);
    assert.equal((await api.list(MINE))[0]!.enabled, true);
  });

  it("a viewer who does not own the workflow never makes or re-times a schedule that would run as its owner", async () => {
    await failed(call("automation/create", { workflow: OTHER, name: "x", trigger: daily }, alice), /owned by bob.*run as its owner/);
    assert.deepEqual(await api.list(OTHER), []);
    const id = ((await api.create(OTHER, { name: "Bob's", trigger: daily })) as { automation: { id: string } }).automation.id;
    await failed(call("automation/update", { workflow: OTHER, id, trigger: { every: "day", at: ["10:00"], tz: "UTC" } }, alice), /owned by bob/);
    await failed(call("automation/update", { workflow: OTHER, id, input: { a: 1 } }, alice), /owned by bob/);
    // On or off keeps whom it runs as: an admin may pause and resume it.
    assert.ok("result" in (await call("automation/update", { workflow: OTHER, id, enabled: false }, alice)));
  });

  it("an ownerless workflow is adopted by the viewer who schedules it, as the route does", async () => {
    await ws.setWorkflowOwner(MINE, null);
    await made();
    assert.equal((await ws.getWorkflowMetadata(MINE))?.owner, "alice");
  });

  it("a package's shipped schedule can be paused and resumed, never edited or deleted", async () => {
    const sync = await api.syncPackageSchedules([
      { package: "acme/ops", name: "nightly", workflow: MINE, trigger: { type: "schedule", every: "interval", minutes: 60, anchor: "2026-09-20T08:00:00Z", tz: "UTC" }, input: {} },
    ]);
    assert.deepEqual(sync.made, [`${MINE}: nightly`]);
    const [shipped] = await api.list(MINE);
    const id = shipped!.id;
    assert.ok("result" in (await call("automation/update", { workflow: MINE, id, enabled: false }, alice)));
    assert.ok("result" in (await call("automation/update", { workflow: MINE, id, enabled: true }, alice)));
    await failed(call("automation/update", { workflow: MINE, id, trigger: daily }, alice), /the package acme\/ops's schedule/);
    await failed(call("automation/update", { workflow: MINE, id, name: "mine" }, alice), /the package acme\/ops's schedule/);
    await failed(call("automation/delete", { workflow: MINE, id }, alice), /made again at each release/);
    assert.equal((await api.list(MINE)).length, 1);
  });

  it("with no signed-in viewer a change or a read is refused", async () => {
    for (const type of ["automation/list", "automation/create", "automation/update", "automation/delete"]) {
      const config = type === "automation/create" ? { workflow: MINE, name: "x", trigger: daily } : { workflow: MINE, id: "a-00000000" };
      await failed(call(type, config, { admin: true }), /no signed-in viewer/);
    }
    assert.deepEqual(await api.list(MINE), []);
  });

  it("a sealed workflow is refused even when the grant reaches it", async () => {
    await ws.publishWorkflow("acme/ops/sealed", "v1", { steps, sealed: true } as never);
    await failed(call("automation/list", { workflow: "acme/ops/sealed" }, alice), /sealed/);
  });

  it("the pure check: no grant, no run-now, no callback, no chosen id, no template workflow", () => {
    const none = manifest("  steps: [automation/*]\n");
    assert.match(automationRefusal("automation/list", {}, none) ?? "", /needs grants\.automations/);
    assert.match(grantRefusal("automation/list", {}, none, {}) ?? "", /needs grants\.automations/);
    assert.match(automationRefusal("automation/run-now", { workflow: MINE }, GRANTED) ?? "", /off-schedule/);
    assert.match(automationRefusal("automation/create", { workflow: MINE, callback: { url: "http://x" } }, GRANTED) ?? "", /no callback/);
    assert.match(automationRefusal("automation/create", { workflow: MINE, id: "a-12345678" }, GRANTED) ?? "", /mint/);
    assert.match(automationRefusal("automation/update", { workflow: "{{ input.w }}" }, GRANTED) ?? "", /literal/);
    assert.equal(grantRefusal("automation/update", { workflow: MINE }, GRANTED, {}), null, "grants.automations alone is the grant: grants.steps is not needed");
  });

  it("an app's grants.automations takes names and prefixes, and a build checks the named ones", () => {
    assert.deepEqual(manifest("  automations: ['acme/ops/*', other]\n").grants.automations, ["acme/ops/*", "other"]);
  });
});
