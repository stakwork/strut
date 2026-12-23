/**
 * The usage lines (src/usage.ts): each day of an app and of a workflow summed
 * from what strut keeps, nobody's use left out, a visitor a number; the pass
 * run twice; the days it catches up and the ones it erases; a member's link
 * to the apps they use; and the sentence. On each graph engine.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunSummary } from "./core.js";
import { MemoryRunStore } from "./store.js";
import { manifestSchema } from "./apps/manifest.js";
import { createAppMonitor, type AppCall, type AppMonitor } from "./apps/monitor.js";
import type { GraphBackend } from "./graph/backend.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { nodeCount, testBackends } from "./graph/test-util.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import { USAGE_KEEP_DAYS, countedRun, createUsagePass, usageLine, usageSentence, type UsagePass, type UsageWeek } from "./usage.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const summary = (over: Partial<RunSummary> & { at?: number } = {}): RunSummary => {
  const { at = T0, ...rest } = over;
  return { runId: String(at), workflow: "wf", startedAt: new Date(at).toISOString(), finishedAt: new Date(at + 1000).toISOString(), durationMs: 1000, status: "success", input: {}, ...rest };
};
const nobody = () => false;

describe("the usage lines, pure", () => {
  it("nobody's use is no run: parked, a child, a trial, a check, a load test's person or token", () => {
    assert.ok(countedRun(summary(), nobody));
    assert.equal(countedRun(summary({ status: "waiting" }), nobody), null);
    assert.equal(countedRun(summary({ parentRunId: "1" }), nobody), null);
    assert.equal(countedRun(summary({ trial: { id: "t" } as unknown as NonNullable<RunSummary["trial"]> }), nobody), null);
    assert.equal(countedRun(summary({ origin: "verify" }), nobody), null);
    assert.equal(countedRun(summary({ origin: "public", via: { app: "shop", test: true } }), nobody), null);
    assert.equal(countedRun(summary({ actor: "load-1" }), (a) => a.startsWith("load-")), null);
  });

  it("who launched it: a schedule, an app, another server, the public, else a person", () => {
    const by = (origin?: string) => countedRun(summary(origin ? { origin: origin as NonNullable<RunSummary["origin"]> } : {}), nobody)!.by;
    assert.deepEqual([by("schedule"), by("app"), by("peer"), by("public"), by()], ["schedule", "app", "peer", "public", "person"]);
    assert.equal(countedRun(summary({ origin: "public", via: { app: "shop" } }), nobody)!.app, "shop", "a visitor's run is its page's app's");
  });

  it("a day nobody used has no line; money is whole micro-dollars whichever way it was added", () => {
    assert.equal(usageLine({ kind: "app", name: "a" }, "2026-12-14", [], null), null);
    assert.equal(usageLine({ kind: "app", name: "a" }, "2026-12-14", [], { calls: 0, failed: 0, minutes: 0, people: [], opens: 0, visitorOpens: 0, crashes: 0, visitorCrashes: 0, visitorErrors: [] }), null);
    const run = (cost: number) => ({ runId: "1", workflow: "w", by: "app" as const, failed: false, cost, earned: 0 });
    const there = usageLine({ kind: "workflow", name: "w" }, "2026-12-14", [run(0.1), run(0.2), run(0.3)])!;
    const back = usageLine({ kind: "workflow", name: "w" }, "2026-12-14", [run(0.3), run(0.2), run(0.1)])!;
    assert.deepEqual(there, back);
    assert.equal(there.data["cost_usd"], 0.6);
  });

  it("the sentence: people and days first, the public after, never a count of calls", () => {
    const week = (over: Partial<UsageWeek>): UsageWeek => ({ people: 0, peopleDays: 0, visits: 0, visitDays: 0, earned: 0, days: 0, ...over });
    assert.equal(usageSentence(week({ people: 14, peopleDays: 6, visits: 212, visitDays: 7, earned: 18.2, days: 7 })), "14 people on 6 of the last 7 days; public, 212 visits, $18 earned");
    assert.equal(usageSentence(week({ people: 1, peopleDays: 1, days: 1 })), "1 person on 1 of the last 7 days");
    assert.equal(usageSentence(week({ visits: 1, visitDays: 1, days: 1 })), "public, 1 visit on 1 of the last 7 days");
    assert.equal(usageSentence(week({ visits: 1200, visitDays: 7, earned: 0.5, days: 7 })), "public, 1,200 visits on 7 of the last 7 days, $0.50 earned");
    assert.equal(usageSentence(week({ days: 3 })), "used on 3 of the last 7 days", "used, by nobody it can name");
    assert.equal(usageSentence(week({})), null);
  });
});

for (const tb of testBackends()) describe(`the usage lines on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let ws: GraphWorkspaceStore;
  let store: MemoryRunStore;
  let monitor: AppMonitor;
  let pass: UsagePass;
  let root: string;
  let at = T0;
  const charges = new Map<string, number>();

  const call = (over: Partial<AppCall> = {}) => monitor.record({ app: "shop", version: "v1", type: "run/get", config: {}, viewer: "ann", from: "member", status: "ok", ms: 5, bytes: 10, ...over });
  let ids = 0;
  const ran = async (over: Partial<RunSummary> = {}, workflow = "order") => {
    const s = summary({ at: at + ++ids, workflow, ...over });
    await store.finalize(workflow, s.runId, s);
    return s.runId;
  };
  const count = (type: string) => nodeCount(backend, type);
  const lines = async () => {
    const d = backend.dialect;
    const fields = Object.keys((await backend.schemas.schema("Usage"))!.attributes);
    const rows = await backend.query(`MATCH ${d.node("u", "Usage")}-[:ABOUT]->(a) WHERE ${d.live("u")} RETURN ${d.project("u", fields)} AS p ORDER BY u.usage_day, u.usage_subject`);
    return rows.map((r) => Object.fromEntries(Object.entries(r["p"] as Record<string, unknown>).filter(([k, v]) => v !== null && v !== undefined && k !== "usage_key").map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v])));
  };
  const used = async () => {
    const d = backend.dialect;
    const rows = await backend.query(`MATCH ${d.node("p", "Person")}-[r:USED]->${d.node("a", "StrutApp")} RETURN p.actor AS actor, a.name AS app, r.last_day AS last, r.days AS days ORDER BY actor`);
    return rows.map((r) => [r["actor"], r["app"], r["last"], Number(r["days"])]);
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
    charges.clear();
    root = await mkdtemp(join(tmpdir(), "strut-usage-"));
    ws = new GraphWorkspaceStore(backend);
    store = new MemoryRunStore();
    monitor = createAppMonitor({ now: () => at, flushEveryMs: 0, root });
    pass = createUsagePass({
      backend, workspace: ws, store, monitor, now: () => at,
      ledger: async () => ({ chargeOf: async (runId, subject) => (charges.has(runId) && subject === "workflow:order" ? { seq: 1, at, kind: "charge", usd: charges.get(runId)! } : undefined) }),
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
    await ran({ app: { name: "shop", version: "v1" } as RunSummary["app"], origin: "app", actor: "ann", totals: { modelCalls: 1, cost: 0.25 } as RunSummary["totals"] });
    const paid = await ran({ origin: "public", via: { app: "shop" }, visitor: "visit-1", totals: { modelCalls: 1, cost: 0.1 } as RunSummary["totals"] });
    charges.set(paid, 1_500_000);
    await ran({ origin: "public", via: { app: "shop" }, visitor: "visit-1", status: "error" });
    await ran({ origin: "schedule" });
    await ran({ actor: "ann" }, "report");
    // Nobody's use, each as the run would say it.
    await ran({ origin: "verify" });
    await ran({ actor: "load-1" });
    await ran({ origin: "public", via: { app: "shop", test: true } });

    const first = await pass.run();
    assert.deepEqual({ ...first, days: first.days }, { days: ["2026-12-14"], lines: 3, used: 3, erased: 0 });
    assert.deepEqual(await lines(), [
      {
        usage_day: "2026-12-14", name: "shop 2026-12-14", usage_subject: "app:shop",
        call_count: 8, failed_count: 1, minutes_used: 1, people_count: 3, open_count: 1, visitor_open_count: 2, crash_count: 1, visitor_crash_count: 1,
        run_count: 3, cost_usd: 0.35, runs_by_json: '{"app":1,"public":2}', cost_by_json: '{"app":0.25,"public":0.1}', earned_usd: 1.5, visit_count: 1,
      },
      {
        usage_day: "2026-12-14", name: "order 2026-12-14", usage_subject: "workflow:order",
        call_count: 4, failed_count: 1,
        run_count: 4, cost_usd: 0.35, runs_by_json: '{"app":1,"public":2,"schedule":1}', cost_by_json: '{"app":0.25,"public":0.1}', earned_usd: 1.5, visit_count: 1,
      },
      {
        usage_day: "2026-12-14", name: "report 2026-12-14", usage_subject: "workflow:report",
        call_count: 1, failed_count: 0,
        run_count: 1, cost_usd: 0, runs_by_json: '{"person":1}', cost_by_json: "{}", earned_usd: 0, visit_count: 0,
      },
    ]);
    assert.deepEqual(await used(), [["ann", "shop", "2026-12-14", 1], ["bob", "shop", "2026-12-14", 1], ["cat", "shop", "2026-12-14", 1]], "members, by link; no visitor");
    assert.equal(await count("Person"), 3, "a visitor and a load test's person are nobody");
    assert.equal(await week(), "3 people on 1 of the last 7 days; public, 2 visits, $1.50 earned");
    assert.equal(await week("idle"), undefined);

    // Again: nothing to say, nothing written.
    assert.deepEqual(await pass.run(), { days: ["2026-12-14"], lines: 0, used: 0, erased: 0 });
    assert.equal(await count("Usage"), 3);

    // Later the same day.
    at += 3 * 60 * 60_000;
    call({ viewer: "dan" });
    assert.deepEqual(await pass.run(), { days: ["2026-12-14"], lines: 1, used: 1, erased: 0 }, "the app's line alone, rewritten");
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
    assert.deepEqual(r, { days: ["2026-12-14", "2026-12-15", "2026-12-16"], lines: 3, used: 2, erased: 0 });
    assert.deepEqual((await lines()).map((l) => [l["usage_subject"], l["usage_day"], l["call_count"]]), [["app:shop", "2026-12-14", 2], ["workflow:order", "2026-12-14", 1], ["app:shop", "2026-12-16", 1]]);
    assert.deepEqual(await used(), [["ann", "shop", "2026-12-16", 2], ["bob", "shop", "2026-12-14", 1]]);
    assert.equal(await week(), "2 people on 2 of the last 7 days");
    // Six days on, the 14th is out of the week; bob's link stays.
    at = T0 + 7 * DAY;
    await pass.run();
    assert.equal(await week(), "1 person on 1 of the last 7 days");
    assert.equal((await used()).length, 2);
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
    assert.deepEqual(await pass.run(), { days: ["2026-12-15"], lines: 0, used: 0, erased: 0 });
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
    assert.deepEqual((await used()).map((u) => u[0]), ["ann", "bob"]);
    await done();
  });

  it("a graph whose Usage is not strut's gets no lines", async () => {
    const other = Object.create(backend.schemas) as typeof backend.schemas;
    other.schema = async (type: string) => (type === "Usage" ? null : backend.schemas.schema(type));
    const theirs = Object.create(backend, { schemas: { value: other } }) as GraphBackend;
    call();
    const r = await createUsagePass({ backend: theirs, workspace: ws, store, monitor, now: () => at, ledger: async () => null, isTestPerson: nobody }).run();
    assert.deepEqual(r, { days: [], lines: 0, used: 0, erased: 0 });
    await done();
  });
});
