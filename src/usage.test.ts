/**
 * The usage lines (src/usage.ts): each day of an app and of a workflow summed
 * from what strut keeps, nobody's use left out, a visitor a number; the pass
 * run twice; the days it catches up and the ones it erases; no member's name
 * in the graph; and the sentence. On each graph engine.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunEvent, RunSummary } from "./core.js";
import { emptyUsage } from "./pricing.js";
import { MemoryObjectStore } from "./object-store.js";
import { FileRunStore, MemoryRunStore, type RunStore } from "./store.js";
import { manifestSchema } from "./apps/manifest.js";
import { createAppMonitor, type AppCall, type AppDay, type AppMonitor } from "./apps/monitor.js";
import type { GraphBackend } from "./graph/backend.js";
import { projectRunOnce } from "./graph/projector.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { nodeCount, testBackends } from "./graph/test-util.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import type { LadybugBackend } from "./graph/backend.js";
import neighborsStep from "./steps/lib/graph/graph-neighbors.js";
import { runWalk, type WalkReader } from "./steps/lib/graph/walk.js";
import { readMemory } from "./steps/lib/home/_memory.js";
import { USAGE_KEEP_DAYS, countedRun, createUsagePass, launcherOf, usageLine, usageSentence, usageWeek, type UsagePass, type UsageWeek } from "./usage.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const summary = (over: Partial<RunSummary> & { at?: number } = {}): RunSummary => {
  const { at = T0, ...rest } = over;
  return { runId: String(at), workflow: "wf", startedAt: new Date(at).toISOString(), finishedAt: new Date(at + 1000).toISOString(), durationMs: 1000, status: "success", input: {}, ...rest };
};
const nobody = () => false;

describe("the usage lines, pure", () => {
  it("nobody's use is no run: parked, a child, a trial, a check, a load test's person or token, strut's own look at an app", () => {
    const counted = (over: Partial<RunSummary> = {}, test = nobody as (a: string) => boolean) => countedRun(summary(over), "person", test);
    assert.ok(counted());
    assert.equal(counted({ status: "waiting" }), null);
    assert.equal(counted({ parentRunId: "1" }), null);
    assert.equal(counted({ trial: { id: "t" } as unknown as NonNullable<RunSummary["trial"]> }), null);
    assert.equal(counted({ origin: "verify" }), null);
    assert.equal(counted({ origin: "public", via: { app: "shop", test: true } }), null);
    assert.equal(counted({ origin: "app", app: { name: "shop", version: "v1", use: false } }), null);
    assert.equal(counted({ actor: "load-1" }, (a) => a.startsWith("load-")), null);
    assert.equal(counted({ origin: "public", via: { app: "shop" } })!.app, "shop", "a visitor's run is its page's app's");
  });

  it("who launched it: a person only when they did themself; a schedule, an app, another server, the public; else no one", () => {
    const by = (over: Partial<RunEvent> = {}) => launcherOf({ ts: "", runId: "1", path: "wf", type: "run.start", ...over });
    assert.deepEqual([by({ origin: "schedule", actor: "ann" }), by({ origin: "app", actor: "ann" }), by({ origin: "public" }), by({ origin: "peer" })], ["schedule", "app", "public", "peer"]);
    assert.deepEqual([by({ actor: "ann" }), by({ origin: "host", actor: "ann" }), by({ origin: "peer", peerPerson: true, actor: "ann" })], ["person", "person", "person"]);
    // A wake, a run another run started, a package's `on:`, a host's own, one with no name on it, one whose log is gone.
    const marks = [{ wake: {} }, { startedBy: {} }, { onWrite: {} }] as unknown as Array<Partial<RunEvent>>;
    for (const m of marks) assert.deepEqual([by({ actor: "ann", ...m }), by({ origin: "app", actor: "ann", ...m })], ["other", "other"], JSON.stringify(m));
    assert.deepEqual([by({ origin: "host" }), by(), launcherOf(null)], ["other", "other", "other"]);
  });

  it("a day nobody used has no line; money is whole micro-dollars whichever way it was added", () => {
    assert.equal(usageLine({ kind: "app", name: "a" }, "2026-12-14", [], null), null);
    assert.equal(usageLine({ kind: "app", name: "a" }, "2026-12-14", [], { calls: 0, failed: 0, minutes: 0, people: [], opens: 0, visitorOpens: 0, crashes: 0, visitorCrashes: 0, visitorErrors: [] }), null);
    const run = (cost: number) => ({ runId: "1", workflow: "w", by: "app" as const, failed: false, cost });
    const there = usageLine({ kind: "workflow", name: "w" }, "2026-12-14", [run(0.1), run(0.2), run(0.3)])!;
    const back = usageLine({ kind: "workflow", name: "w" }, "2026-12-14", [run(0.3), run(0.2), run(0.1)])!;
    assert.deepEqual(there, back);
    assert.equal(there.data["cost_usd"], 0.6);
  });

  it("the sentence: people and days first, the public after, never a count of calls", () => {
    const week = (over: Partial<UsageWeek>): UsageWeek => ({ people: 0, peopleDays: 0, loads: 0, loadDays: 0, days: 0, ...over });
    assert.equal(usageSentence(week({ people: 14, peopleDays: 6, loads: 212, loadDays: 7, days: 7 })), "14 people opened it or did something in it on 6 of the last 7 days; public page loaded 212 times");
    assert.equal(usageSentence(week({ people: 1, peopleDays: 1, days: 1 })), "1 person opened it or did something in it on 1 of the last 7 days");
    assert.equal(usageSentence(week({ loads: 1, loadDays: 1, days: 1 })), "public page loaded 1 time on 1 of the last 7 days");
    assert.equal(usageSentence(week({ loads: 1200, loadDays: 7, days: 7 })), "public page loaded 1,200 times on 7 of the last 7 days");
    assert.equal(usageSentence(week({ days: 3 })), "used on 3 of the last 7 days", "used, by nobody it can name");
    assert.equal(usageSentence(week({})), null);
  });

  it("the week off its days: a member who came on two of them is one person, a day with none of its files is nothing", () => {
    const day = (over: Partial<AppDay>): AppDay => ({ calls: 0, failed: 0, minutes: 0, people: [], opens: 0, visitorOpens: 0, crashes: 0, visitorCrashes: 0, visitorErrors: [], ...over });
    assert.deepEqual(
      usageWeek([day({ people: ["ann", "bob"], opens: 3 }), null, day({ people: ["ann"], visitorOpens: 4 }), day({ opens: 1 }), day({ calls: 900 })]),
      { people: 2, peopleDays: 2, loads: 4, loadDays: 1, days: 3 },
    );
    assert.equal(usageSentence(usageWeek([null, null])), null);
  });
});

for (const tb of testBackends()) describe(`the usage lines on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let ws: GraphWorkspaceStore;
  let store: RunStore;
  let monitor: AppMonitor;
  let pass: UsagePass;
  let root: string;
  let at = T0;

  const call = (over: Partial<AppCall> = {}) => monitor.record({ app: "shop", version: "v1", type: "run/launch", config: {}, viewer: "ann", from: "member", did: true, status: "ok", ms: 5, bytes: 10, ...over });
  let ids = 0;
  const spent = (cost: number) => ({ modelCalls: 1, usage: emptyUsage(), cost });
  /** A run ended now, its start on its log and its node in the graph, as strut leaves one. */
  const ran = async (over: Partial<RunSummary> = {}, workflow = "order", start: Partial<RunEvent> = {}) => {
    const s = summary({ at: at + ++ids, workflow, ...over });
    const { origin, actor, app, visitor, via, trial } = s;
    await store.append(workflow, s.runId, { ts: s.startedAt, runId: s.runId, path: workflow, type: "run.start", ...(JSON.parse(JSON.stringify({ origin, actor, app, visitor, via, trial })) as object), ...start });
    await store.finalize(workflow, s.runId, s);
    await projectRunOnce(backend, store, workflow, s.runId);
    return s.runId;
  };
  const count = (type: string) => nodeCount(backend, type);
  const lines = async () => {
    const d = backend.dialect;
    const fields = Object.keys((await backend.schemas.schema("Usage"))!.attributes);
    const rows = await backend.query(`MATCH ${d.node("u", "Usage")}-[:ABOUT]->(a) WHERE ${d.live("u")} RETURN ${d.project("u", fields)} AS p ORDER BY u.usage_day, u.usage_subject`);
    return rows.map((r) => Object.fromEntries(Object.entries(r["p"] as Record<string, unknown>).filter(([k, v]) => v !== null && v !== undefined && k !== "usage_key").map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v])));
  };
  const week = async (name = "shop") => (await ws.getApp(name))?.usageWeek;

  before(async () => {
    backend = await tb.open();
  });
  after(async () => {
    await tb.close(backend);
  });
  beforeEach(async () => {
    await tb.wipe(backend);
    await seedStrutDomain(backend);
    at = T0;
    ids = 0;
    root = await mkdtemp(join(tmpdir(), "strut-usage-"));
    ws = new GraphWorkspaceStore(backend);
    store = new MemoryRunStore();
    monitor = createAppMonitor({ now: () => at, flushEveryMs: 0, root });
    pass = createUsagePass({
      backend, workspace: ws, store, monitor, now: () => at,
      isTestPerson: (a) => a.startsWith("load-"),
    });
    await ws.publishApp("shop", "h1", manifestSchema.parse({ title: "Shop" }));
    await ws.publishApp("idle", "h2", manifestSchema.parse({ title: "Idle" }));
    await ws.publishWorkflowByContent("order", "name: order\nsteps:\n  - id: s\n    type: log\n    config: { message: hi }\n");
    await ws.publishWorkflowByContent("report", "name: report\nsteps:\n  - id: s\n    type: log\n    config: { message: hi }\n");
  });
  const done = async () => {
    await monitor.close();
    await rm(root, { recursive: true, force: true });
  };

  it("sums a day of an app and of its workflows from each record; a second pass writes nothing; the day grows", async () => {
    for (let i = 0; i < 5; i++) call();
    call({ viewer: "bob", status: "error", bytes: 0 });
    call({ viewer: "bob", type: "app/report-error", config: { message: "boom" } });
    call({ from: "visitor", viewer: "secp:visitor", type: "app/report-error", config: { message: "x is undefined" } });
    call({ viewer: "load-1", use: false });
    monitor.opened({ app: "shop", from: "member", viewer: "cat" });
    monitor.opened({ app: "shop", from: "visitor" });
    monitor.opened({ app: "shop", from: "visitor" });
    await ran({ app: { name: "shop", version: "v1" } as RunSummary["app"], origin: "app", actor: "ann", totals: spent(0.25) });
    await ran({ origin: "public", via: { app: "shop" }, visitor: "visit-1", totals: spent(0.1) });
    await ran({ origin: "public", via: { app: "shop" }, visitor: "visit-1", status: "error" });
    await ran({ origin: "schedule" });
    await ran({ actor: "ann" }, "report");
    // Nobody's use, each as the run would say it.
    await ran({ origin: "verify" });
    await ran({ actor: "load-1" });
    await ran({ origin: "public", via: { app: "shop", test: true } });
    await ran({ origin: "app", app: { name: "shop", version: "v1", use: false }, actor: "ann" });

    const first = await pass.run();
    assert.deepEqual({ ...first, days: first.days }, { days: ["2026-12-14"], lines: 3, erased: 0 });
    assert.deepEqual(await lines(), [
      {
        usage_day: "2026-12-14", name: "shop 2026-12-14", usage_subject: "app:shop",
        call_count: 8, failed_count: 1, minutes_used: 1, people_count: 3, open_count: 1, visitor_open_count: 2, crash_count: 1, visitor_crash_count: 1,
        run_count: 3, cost_usd: 0.35, runs_by_json: '{"app":1,"public":2}', cost_by_json: '{"app":0.25,"public":0.1}', visit_count: 1,
      },
      {
        usage_day: "2026-12-14", name: "order 2026-12-14", usage_subject: "workflow:order",
        call_count: 4, failed_count: 1,
        run_count: 4, cost_usd: 0.35, runs_by_json: '{"app":1,"public":2,"schedule":1}', cost_by_json: '{"app":0.25,"public":0.1}', visit_count: 1,
      },
      {
        usage_day: "2026-12-14", name: "report 2026-12-14", usage_subject: "workflow:report",
        call_count: 1, failed_count: 0,
        run_count: 1, cost_usd: 0, runs_by_json: '{"person":1}', cost_by_json: "{}", visit_count: 0,
      },
    ]);
    assert.equal(await week(), "3 people opened it or did something in it on 1 of the last 7 days; public page loaded 2 times");
    assert.equal(await week("idle"), undefined);

    // Again: nothing to say, nothing written.
    assert.deepEqual(await pass.run(), { days: ["2026-12-14"], lines: 0, erased: 0 });
    assert.equal(await count("Usage"), 3);

    // Later the same day.
    at += 3 * 60 * 60_000;
    call({ viewer: "dan" });
    assert.deepEqual(await pass.run(), { days: ["2026-12-14"], lines: 1, erased: 0 }, "the app's line alone, rewritten");
    const [app] = await lines();
    assert.deepEqual([app!["call_count"], app!["people_count"], app!["minutes_used"]], [9, 4, 2]);
    assert.equal(await count("Usage"), 3, "the same node");
    await done();
  });

  it("a day that ended between two passes is finished, days strut was down are caught up, and the week moves on", async () => {
    call();
    await pass.run();
    // After the last pass of the 14th, and on the 16th; nothing on the 15th.
    at += 14 * 60 * 60_000;
    call({ viewer: "bob" });
    await ran({ origin: "schedule" });
    at = T0 + 2 * DAY;
    call();
    const r = await pass.run();
    assert.deepEqual(r, { days: ["2026-12-14", "2026-12-15", "2026-12-16"], lines: 3, erased: 0 });
    assert.deepEqual((await lines()).map((l) => [l["usage_subject"], l["usage_day"], l["call_count"]]), [["app:shop", "2026-12-14", 2], ["workflow:order", "2026-12-14", 1], ["app:shop", "2026-12-16", 1]]);
    assert.equal(await week(), "2 people opened it or did something in it on 2 of the last 7 days");
    // Six days on, the 14th is out of the week; bob's link stays.
    at = T0 + 7 * DAY;
    await pass.run();
    assert.equal(await week(), "1 person opened it or did something in it on 1 of the last 7 days");
    // And with nobody in the week, nothing is said.
    at = T0 + 12 * DAY;
    await pass.run();
    assert.equal(await week(), undefined);
    await done();
  });

  it("the first pass starts today: nothing is made up for the days before it", async () => {
    call();
    await ran();
    at += DAY;
    assert.deepEqual(await pass.run(), { days: ["2026-12-15"], lines: 0, erased: 0 });
    assert.equal(await count("Usage"), 0);
    await done();
  });

  it(`lines are erased past ${USAGE_KEEP_DAYS} days; the person's link stays`, async () => {
    call();
    await pass.run();
    at = T0 + USAGE_KEEP_DAYS * DAY;
    call({ viewer: "bob" });
    assert.equal((await pass.run()).erased, 0, "ninety days old: kept");
    at += DAY;
    assert.equal((await pass.run()).erased, 1);
    assert.deepEqual((await lines()).map((l) => l["usage_day"]), ["2027-03-14"]);
    assert.equal(await count("Usage"), 1, "erased, not hidden");
    await done();
  });

  it("a graph whose Usage is not strut's gets no lines", async () => {
    const other = Object.create(backend.schemas) as typeof backend.schemas;
    other.schema = async (type: string) => (type === "Usage" ? null : backend.schemas.schema(type));
    const theirs = Object.create(backend, { schemas: { value: other } }) as GraphBackend;
    call();
    const r = await createUsagePass({ backend: theirs, workspace: ws, store, monitor, now: () => at, isTestPerson: nobody }).run();
    assert.deepEqual(r, { days: [], lines: 0, erased: 0 });
    await done();
  });

  it("a page left open all week with nobody there is not used; the day someone does something in it is", async () => {
    monitor.opened({ app: "shop", from: "member", viewer: "ann" });
    for (let i = 0; i < 7; i++) {
      call({ type: "run/list", did: undefined });
      await pass.run();
      if (i < 6) at += DAY;
    }
    assert.equal(await week(), "1 person opened it or did something in it on 1 of the last 7 days", "the day it was opened");
    call();
    await pass.run();
    assert.equal(await week(), "1 person opened it or did something in it on 2 of the last 7 days");
    await done();
  });

  it("a run counts on the day it ended however long it waited, and as a person's only when one launched it", async () => {
    await ran();
    await pass.run();
    at += 12 * DAY;
    const waited = { finishedAt: new Date(at).toISOString(), totals: spent(2) };
    await ran({ at: T0 + DAY, actor: "ann", ...waited });
    await ran({ actor: "ann" }, "order", { wake: {} } as unknown as Partial<RunEvent>);
    await ran({}, "order", { onWrite: {} } as unknown as Partial<RunEvent>);
    await pass.run();
    const last = (await lines()).at(-1)!;
    assert.deepEqual([last["usage_day"], last["run_count"], last["cost_usd"], last["runs_by_json"]], ["2026-12-26", 3, 2, '{"other":2,"person":1}']);
    await done();
  });

  it("a run whose log is in the archive is counted, and its log stays there", async () => {
    const objects = new MemoryObjectStore();
    const read: string[] = [];
    const get = objects.get.bind(objects);
    objects.get = (key) => (read.push(key.split("/").at(-2)!), get(key));
    const files = new FileRunStore(root);
    files.useArchive({ objects, prefix: "box", label: "s3://test/box" });
    store = files;
    pass = createUsagePass({ backend, workspace: ws, store, monitor, now: () => at, isTestPerson: () => false });
    const mine = await ran({ actor: "ann" });
    const runs = [mine, await ran({ origin: "schedule", actor: "ann" }), await ran({ origin: "public" }), await ran({ parentRunId: mine })];
    for (const id of runs) {
      assert.ok(await files.archiveRun("order", id, new Date(at).toISOString()));
      assert.equal(await files.evictRun("order", id, new Date(at).toISOString()), true);
    }
    await pass.run();
    const [line] = await lines();
    assert.deepEqual([line!["run_count"], line!["runs_by_json"]], [3, '{"person":1,"public":1,"schedule":1}']);
    for (const id of runs) assert.equal(await stat(join(root, "workflows", "order", "runs", id, "events.jsonl")).then(() => true, () => false), false, `run ${id}'s log came back`);
    // A child is nobody's use, and a summary names a schedule and the public.
    assert.deepEqual(read, [mine]);
    await done();
  });

  it("yesterday is written again, so what reached its records late is counted; never a day before the first line", async () => {
    call();
    await pass.run();
    at += DAY;
    call();
    assert.deepEqual((await pass.run()).days, ["2026-12-14", "2026-12-15"]);
    // Of yesterday, and written only now.
    await ran({ at: at - 12 * 60 * 60_000 });
    assert.deepEqual(await pass.run(), { days: ["2026-12-14", "2026-12-15"], lines: 1, erased: 0 });
    at += DAY;
    assert.deepEqual((await pass.run()).days, ["2026-12-15", "2026-12-16"]);
    await done();
  });

  it("an app deleted and made again the same day has no people on no days", async () => {
    monitor.opened({ app: "shop", from: "member", viewer: "ann" });
    await ran({ origin: "app", app: { name: "shop", version: "v1" }, actor: "ann" });
    await pass.run();
    assert.equal(await week(), "1 person opened it or did something in it on 1 of the last 7 days");
    await ws.deleteApp("shop");
    monitor.forget("shop");
    await ws.publishApp("shop", "h3", manifestSchema.parse({ title: "Shop" }));
    await pass.run();
    assert.doesNotMatch((await week()) ?? "", /people|person|on 0 of/);
    await done();
  });

  it("an app deleted takes its lines with it: one made again under the name starts with nobody, and another app keeps its own", async () => {
    for (const app of ["shop", "idle"]) {
      monitor.opened({ app, from: "member", viewer: "ann" });
      monitor.opened({ app, from: "visitor" });
    }
    await pass.run();
    at += DAY;
    await ws.deleteApp("shop");
    await monitor.forget("shop");
    await ws.publishApp("shop", "h3", manifestSchema.parse({ title: "Shop" }));
    assert.deepEqual((await lines()).map((l) => l["usage_subject"]), ["app:idle"]);
    await pass.run();
    assert.equal(await week(), undefined, "nobody has used the new one");
    assert.equal(await week("idle"), "1 person opened it or did something in it on 1 of the last 7 days; public page loaded 1 time");
    await done();
  });

  it("nothing in the graph says who used an app: no node, link or value names a member, however it is read", async () => {
    monitor.opened({ app: "shop", from: "member", viewer: "zoe-who-opened-it" });
    call({ viewer: "yan-who-clicked" });
    await pass.run();
    at += DAY;
    call({ viewer: "yan-who-clicked" });
    await pass.run();
    assert.equal(await week(), "2 people opened it or did something in it on 2 of the last 7 days", "each once, whichever days they came");
    const everything = [...(await backend.query("MATCH (n) RETURN n")), ...(await backend.query("MATCH (a)-[r]->(b) RETURN a, r, b"))];
    assert.ok(everything.length > 50);
    const text = JSON.stringify(everything, (_, v) => (typeof v === "bigint" ? Number(v) : v));
    assert.match(text, /shop 2026-12-14/, "the lines are in what was read");
    assert.doesNotMatch(text, /zoe-who|yan-who/);
    assert.equal(await count("Person"), 0, "and using an app makes no Person");
    await done();
  });

  it("nothing an app earned is on its line, its sentence or the type", async () => {
    assert.deepEqual(Object.keys((await backend.schemas.schema("Usage"))!.attributes).filter((k) => /earn|paid|charge/.test(k)), []);
    await done();
  });

  it("sixty days of lines hide nothing about an app: neighbors and the walk leave them out unless asked for by type", async () => {
    const app = (await backend.query(`MATCH ${backend.dialect.node("a", "StrutApp", { name: "$n" })} RETURN a.ref_id AS ref`, { n: "shop" }))[0]!["ref"] as string;
    monitor.opened({ app: "shop", from: "member", viewer: "ann" });
    await pass.run();
    const more = Array.from({ length: 59 }, (_, i) => usageLine({ kind: "app", name: "shop" }, `2026-10-${String((i % 30) + 1).padStart(2, "0")}`.replace("-10-", i < 30 ? "-10-" : "-11-"), [{ runId: "1", workflow: "order", by: "app", failed: false, cost: 0 }])!);
    const refs = await backend.nodes.writeMany(more, "upsert");
    await backend.edges.writeMany(refs.map((r) => ({ edge: "ABOUT", source_ref_id: r.ref_id, target_ref_id: app })));
    const ctx = { services: { graph: backend } } as never;
    const types = async (cfg: object) => ((await neighborsStep.run({ ref_id: app, ...cfg } as never, ctx)) as Array<{ node_type: string }>).map((n) => n.node_type).sort();
    assert.deepEqual(await types({}), ["StrutAppVersion"]);
    assert.deepEqual(new Set(await types({ node_type: ["Usage"] })), new Set(["Usage"]));
    assert.deepEqual(new Set(await types({ node_type: ["usage"] })), new Set(["Usage"]), "in any case, as other types");
    const offered: string[] = [];
    const walk = (node_type?: string[]) =>
      runWalk({ goal: "who uses the shop", start: [app], maxHops: 2, maxNodes: 5, threshold: 0.5, ...(node_type ? { node_type } : {}) } as never, {
        reader: backend.reader as WalkReader,
        evaluate: async ({ state, questions }: { state: unknown; questions: Record<string, { type: string }> }) => {
          offered.push(...(state as { candidates: Array<{ type: string }> }).candidates.map((c) => c.type));
          return { answers: Object.fromEntries(Object.entries(questions).map(([k, q]) => [k, q.type === "choice" ? { type: "choice", choice: "c0", value: "c0", probabilities: { c0: 1 } } : { type: "boolean", value: false, probability: 0.1 }])), usage: {} };
        },
      } as never);
    await walk();
    assert.deepEqual(offered.sort(), ["StrutApp", "StrutAppVersion"]);
    offered.length = 0;
    await walk(["Usage"]);
    assert.ok(offered.includes("Usage"), offered.join());
    await done();
  });

  it("home sync sends no usage: another hour of it moves nothing of the person's memory", { skip: tb.kind === "ladybug" ? false : "home sync is a Ladybug file's" }, async () => {
    monitor.opened({ app: "shop", from: "member", viewer: "ann" });
    await pass.run();
    const first = await readMemory(backend as LadybugBackend);
    assert.ok(!first.memory.nodes.some((n) => n["node_type"] === "Usage") && !first.memory.types.some((t) => t["type"] === "Usage"));
    at += 60 * 60_000;
    call();
    await pass.run();
    assert.equal((await readMemory(backend as LadybugBackend)).content_hash, first.content_hash);
    await done();
  });
});
