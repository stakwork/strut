/**
 * A server's memory on by default (`serverConcepts`, src/server.ts): what the
 * update that brings it does to a server already in use.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { normalizeTrigger } from "../automations.js";
import { defineStep } from "../core.js";
import { createStrut, type StrutOptions } from "../createStrut.js";
import type { AutomationView } from "../scheduler.js";
import { serverConcepts } from "../server.js";
import { createRegistry } from "../steps/registry.js";
import { MemoryRunStore } from "../store.js";
import type { GraphBackend } from "./backend.js";
import { projectionsSettled } from "./projector.js";
import { seedStrutDomain } from "./schema-seed.js";
import { testBackends } from "./test-util.js";
import { GraphWorkspaceStore } from "./workspace-store.js";

/** What a server whose host names no root asks for. */
const BY_DEFAULT = serverConcepts({ claims: false }, false);

for (const tb of testBackends()) describe(`a server's memory by default, on ${tb.name}`, { skip: tb.skip }, () => {
  let b: GraphBackend;
  let dir = "";
  let strut: Awaited<ReturnType<typeof createStrut>> | undefined;
  let prompts: string[] = [];
  const store = new MemoryRunStore();
  const KEYS = ["STRUT_API_KEY", "GOOGLE_API_KEY", "TYPESAFE_AI_API_KEY", "STRUT_MOTHERSHIP_REQUIRED"];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

  before(async () => {
    for (const k of KEYS) delete process.env[k];
    b = await tb.open();
  });
  after(async () => {
    for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
    await tb.close(b);
  });
  beforeEach(async () => {
    await tb.wipe(b);
    if (b.kind === "neo4j") await seedStrutDomain(b);
    b.schemas.invalidate();
    dir = await mkdtemp(join(tmpdir(), "strut-default-root-"));
    prompts = [];
  });
  afterEach(async () => {
    delete process.env["STRUT_MOTHERSHIP_REQUIRED"];
    await projectionsSettled(b);
    await strut?.close();
    strut = undefined;
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Stands in for the `agent` step: what it was asked. */
  const agent = defineStep({
    type: "agent",
    input: z.object({ prompt: z.string() }).passthrough(),
    output: z.any(),
    async run(cfg) {
      prompts.push(cfg.prompt);
      return { result: "ok", object: { text: "ok", artifacts: [] }, steps: 1, usage: {}, cost: 0 };
    },
  });
  /** The server as it starts after an update, on what it had. */
  async function boot(concepts: StrutOptions["concepts"]) {
    await projectionsSettled(b);
    await strut?.close();
    strut = await createStrut({
      workspace: new GraphWorkspaceStore(b, { materializeDir: join(dir, "steps") }),
      store,
      dataDir: dir,
      registry: await createRegistry([agent]),
      serveUi: false, enableChat: false, scheduler: false, stt: false, autoResume: false, history: false,
      job: false, builder: false, orchestrator: {}, views: false, jamie: false, knowledge: false, earnings: false,
      browserWorkflows: false, journeyWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
      concepts,
    });
  }
  /** A run through the server's door, to its end. */
  async function run(workflow: string, input: Record<string, unknown> = {}) {
    const res = await strut!.app.request(`/workflows/${workflow}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input }) });
    return ended(workflow, ((await res.json()) as { runId: string }).runId);
  }
  async function ended(workflow: string, runId: string) {
    for (let i = 0; i < 1500; i++) {
      const s = await store.getRunSummary(workflow, runId);
      if (s) {
        assert.equal(s.status, "success", JSON.stringify(s.error));
        return s;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`${workflow} never finished`);
  }
  /** A turn of a conversation: what the assistant was sent. */
  const turn = async () => {
    await run("orchestrator", { prompt: "hello", session: "s-1" });
    return prompts.findLast((p) => p.endsWith("hello"))!;
  };
  const dreamed = () => prompts.filter((p) => p.includes("THE TREE YOU TEND")).length;
  const page = async (name: string) => (await b.reader.namesLike("Concept", name, 5)).find((n) => n.name === name)?.ref_id;
  const propsOf = async (name: string) => (await b.reader.getNode((await page(name))!))!.properties as Record<string, unknown>;
  const under = async (name: string) => {
    const at = (await page(name))!;
    const { nodes, edges } = await b.reader.neighbors(at, { edge_types: ["PARENT_OF"], direction: "forward" });
    return edges.map((e) => String((nodes.find((n) => n.ref_id === e.target)?.properties as Record<string, unknown>)["name"])).sort();
  };
  const schedule = async (workflow = "dream"): Promise<AutomationView> => (await strut!.automations.list(workflow))[0]!;
  const schedules = async () => (await strut!.automations.list()).filter((a) => a.enabled).map((a) => a.workflow);
  /** The schedule as a strut from before `setBy` made it: every night. */
  const asBefore = async () => {
    const list = (await strut!.workspace.getWorkflowMetadata("dream"))!.automations!;
    await strut!.workspace.setWorkflowAutomations("dream", list.map(({ setBy: _, ...a }) => ({ ...a, trigger: normalizeTrigger({ every: "day", at: ["04:00"] }, new Date()) })));
  };

  it("the update adds the pages, hands them over beside the lists, and switches the dream on; a quiet dream calls no model", async () => {
    await boot(undefined);
    await asBefore();
    assert.ok(!(await turn()).includes("Under \"Organization\""));
    assert.deepEqual([await page("Organization"), await schedules()], [undefined, []]);
    const mine = (await b.nodes.write({ type: "Concept", data: { name: "Refunds", docs: "Within 30 days." } })).ref_id;

    await boot(BY_DEFAULT);
    assert.deepEqual(await under("Organization"), ["Goals", "Recent Events"]);
    assert.equal(await page("Refunds"), mine, "what was there is as it was");
    const said = await turn();
    for (const s of ["[Memory: this server's notes", 'Under "Organization":', "- Goals — ", "- Recent Events — ", "\nRecent Work:\n"]) assert.ok(said.includes(s), s);
    assert.ok(said.endsWith("hello"));
    const { enabled, setBy, summary, nextRunAt } = await schedule();
    assert.match(summary, /^Every hour/, "the rhythm strut ships now");
    assert.deepEqual([enabled, setBy, await schedules()], [true, "strut", ["dream"]], "that one alone");
    assert.ok(Date.parse(nextRunAt!) - Date.now() <= 60 * 60_000);

    // The first dream reads what was said before the update too, and the next has nothing to read.
    const first = (await run("dream")).output as { root: string; turns: number };
    assert.deepEqual([first.root, first.turns, dreamed()], ["Organization", 2, 1]);
    const quiet = (await run("dream")).output as { turns: number; changes: number; cost: number };
    assert.deepEqual([quiet.turns, quiet.changes, quiet.cost, dreamed()], [0, 0, 0, 1], "nothing happened since: no model");
  });

  it("switched off by a person it stays off, update after update, whether that was before strut kept who set it or since", async () => {
    await boot(undefined);
    await asBefore();
    // It fired once: somebody had switched it on, and it is off now.
    const { id } = await schedule();
    await store.append("dream", "1-a", { ts: "2026-12-01T00:00:00.000Z", runId: "1-a", path: "dream", type: "run.start", automation: { id } } as never);
    await store.finalize("dream", "1-a", { runId: "1-a", workflow: "dream", status: "success", startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:00:01.000Z", durationMs: 1000, output: {}, automation: { id } } as never);
    await boot(BY_DEFAULT);
    const a = await schedule();
    assert.deepEqual([a.id, a.enabled, a.setBy], [id, false, "person"]);
    await strut!.automations.update("dream", id, { enabled: true });
    await strut!.automations.update("dream", id, { enabled: false });
    await boot(BY_DEFAULT);
    assert.equal((await schedule()).enabled, false);
  });

  it("where every model call needs somebody to bill, it is on, says it has nobody to run as and launches nothing until the workflow has an owner", async () => {
    await boot(BY_DEFAULT);
    process.env["STRUT_MOTHERSHIP_REQUIRED"] = "1";
    const { id, enabled, nobodyToRunAs } = await schedule();
    assert.equal(enabled, true);
    assert.match(nobodyToRunAs!, /nobody to run as: the automation "Dream" runs as the owner of the workflow "dream"/);
    const refused = await strut!.automations.fire("dream", id);
    assert.ok("error" in refused && /nobody to run as/.test(refused.error), JSON.stringify(refused));

    await strut!.workspace.setWorkflowOwner("dream", "ada");
    const fired = await strut!.automations.fire("dream", id);
    assert.ok("runId" in fired, JSON.stringify(fired));
    assert.equal((await ended("dream", fired.runId)).principal, "ada");
    await boot(BY_DEFAULT);
    assert.equal((await strut!.workspace.getWorkflowMetadata("dream"))!.owner, "ada", "an update keeps the owner");
  });

  it("a Concept somebody made here named Organization or Goals is left as it is, and the server starts", async () => {
    await b.nodes.write({ type: "Concept", data: { name: "Goals", docs: "Ours: ship the store." } });
    await boot(BY_DEFAULT);
    assert.equal((await propsOf("Goals"))["docs"], "Ours: ship the store.");
    assert.deepEqual(await under("Organization"), ["Recent Events"], "theirs is not moved under the root");
    assert.ok((await turn()).includes('Under "Organization":'));
    assert.deepEqual(await schedules(), ["dream"]);

    await tb.wipe(b);
    if (b.kind === "neo4j") await seedStrutDomain(b);
    b.schemas.invalidate();
    await b.nodes.write({ type: "Concept", data: { name: "Organization", docs: "Ours: who does what." } });
    await boot(BY_DEFAULT);
    const theirs = await propsOf("Organization");
    assert.deepEqual([theirs["docs"], theirs["unique_source_id"]], ["Ours: who does what.", undefined]);
    const said = await turn();
    assert.ok(!said.includes('Under "Organization"') && said.includes("\nRecent Work:\n"), "not strut's root, so not the memory; the lists are there");
    assert.deepEqual(await schedules(), [], "and no dream to fail each hour with no tree to tend");
  });
});
