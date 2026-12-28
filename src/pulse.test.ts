import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { createPulse, fingerprint, ladybugPlan, neo4jPlan, pulse, readsEvery, type PulseSource } from "./pulse.js";
import { endsWith } from "./llm.js";
import { createStrut } from "./createStrut.js";
import { createRegistry } from "./steps/registry.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { openLadybug } from "./graph/ladybug/db.js";
import { testBackends } from "./graph/test-util.js";

const source = (dataDir: string, runs = { inFlight: 2, public: 1, publicMax: 10, wakesPending: 0 }): PulseSource => ({ dataDir, runs: () => runs });

describe("fingerprint", () => {
  it("strips literal values and folds whitespace, keeping names and parameters", () => {
    assert.equal(
      fingerprint("MATCH (n:Node {node_type: 'Concept', ns: \"x\"})\n  WHERE n.n1 > 42 AND n.k IN [1, 2, 3]\n  RETURN n LIMIT 5"),
      "MATCH (n:Node {node_type: ?, ns: ?}) WHERE n.n1 > ? AND n.k IN [?] RETURN n LIMIT ?",
    );
    assert.equal(fingerprint("MATCH (n:`Concept` {key: $key}) RETURN n"), "MATCH (n:`Concept` {key: $key}) RETURN n");
    assert.equal(fingerprint("RETURN 'it\\'s'"), "RETURN ?");
  });
});

describe("plans", () => {
  it("reads a LadybugDB EXPLAIN's boxes as operators, top down", () => {
    const text = [
      "┌──────────────┐",
      "│ PROJECTION[1] │",
      "└──────┬───────┘",
      "┌──────┴───────┐",
      "│   SCAN_NODE_TABLE[0]   │",
      "└──────────────┘",
    ].join("\n");
    assert.deepEqual(ladybugPlan([{ "explain result": text }]), ["PROJECTION", "SCAN_NODE_TABLE"]);
    assert.equal(readsEvery(["PROJECTION", "SCAN_NODE_TABLE"]), true);
    assert.equal(readsEvery(["PROJECTION", "PRIMARY_KEY_SCAN_NODE_TABLE"]), false);
  });

  it("keeps a plan's operators apart from the drawing they were read in", () => {
    // A name read out of a long text is a slice of it: kept as it is, each of
    // the pulse's plans kept its whole drawing (up to 2 MB for a wide statement).
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const drawing = (i: number) => `┌──┐\n│ RESULT_COLLECTOR[${i}] │\n│ SCAN_NODE_TABLE[0] │\n${"─".repeat(300_000)}`;
    gc();
    const before = process.memoryUsage().heapUsed;
    const plans = Array.from({ length: 100 }, (_, i) => ladybugPlan([{ "explain result": drawing(i) }]));
    gc();
    const kept = process.memoryUsage().heapUsed - before;
    assert.deepEqual(plans[7], ["RESULT_COLLECTOR", "SCAN_NODE_TABLE"]);
    assert.ok(kept < 5e6, `100 plans kept ${(kept / 1e6).toFixed(1)} MB`);
  });

  it("walks a Neo4j plan, dropping the runtime suffix", () => {
    const plan = { operatorType: "ProduceResults@neo4j", children: [{ operatorType: "Filter@neo4j", children: [{ operatorType: "NodeByLabelScan@neo4j", children: [] }] }] };
    assert.deepEqual(neo4jPlan(plan), ["ProduceResults", "Filter", "NodeByLabelScan"]);
    assert.equal(readsEvery(neo4jPlan(plan)), true);
    assert.equal(readsEvery(["ProduceResults", "NodeUniqueIndexSeek"]), false);
  });
});

describe("createPulse", () => {
  it("counts nothing until a strut watches, and stops when the last one goes", () => {
    const p = createPulse({ intervalMs: 0 });
    p.graphQueried("MATCH (n) RETURN n", 5);
    p.waited("q", 50);
    p.refused("address.requests");
    p.httpStarted()(200);
    const unwatch = p.watch(source("/tmp"));
    const s = p.tick(1000);
    assert.equal(s.graph.count, 0);
    assert.deepEqual(s.waits, {});
    assert.deepEqual(s.refused, {});
    assert.deepEqual(s.http.done, {});
    unwatch();
    p.refused("address.requests");
    assert.equal(p.samples().length, 1, "no sampler, no more samples");
  });

  it("closes each second into a sample, and starts the next one empty", () => {
    const p = createPulse({ intervalMs: 0 });
    const unwatch = p.watch(source("/tmp"));
    for (const ms of [10, 20, 30]) p.graphQueried("MATCH (n:Node {key: $k}) RETURN n", ms);
    p.graphQueried("MATCH (n:Node) WHERE n.title = 'x' RETURN n", 100);
    p.waited("ladybug-writes", 40);
    p.waited("ladybug-writes", 60);
    p.waited("ladybug-writes", 0.2);
    p.refused("public-runs.full");
    p.refused("public-runs.full");
    const ok = p.httpStarted();
    const slow = p.httpStarted();
    const open = p.httpStarted();
    ok(200);
    ok(500);
    slow(429);
    const call = p.modelCall();
    const s = p.tick(2000);

    assert.equal(s.at, 2000);
    assert.equal(s.graph.count, 4);
    assert.equal(s.graph.ms, 160);
    assert.deepEqual(s.graph.queries[0], { query: "MATCH (n:Node) WHERE n.title = ? RETURN n", count: 1, ms: 100, max: 100 });
    assert.deepEqual(s.graph.queries[1], { query: "MATCH (n:Node {key: $k}) RETURN n", count: 3, ms: 60, max: 30 });
    assert.deepEqual(s.graph.slowest.map((q) => q.ms), [100, 30, 20], "the slowest three statements");
    assert.deepEqual(s.waits, { "ladybug-writes": { count: 2, ms: 100, max: 60 } }, "under a millisecond is no wait");
    assert.deepEqual(s.refused, { "public-runs.full": 2 });
    assert.deepEqual(s.http.done, { "2xx": 1, "4xx": 1 }, "a request ends once");
    assert.equal(s.http.inFlight, 1);
    assert.equal(s.models.inFlight, 1);
    assert.deepEqual(s.runs, { inFlight: 2, public: 1, publicMax: 10, wakesPending: 0 });
    assert.ok(s.memory.heapUsed > 0 && s.memory.heapLimit > s.memory.heapUsed && s.memory.rss > 0);
    assert.ok(s.cpu >= 0);
    assert.ok(s.loop.p50 >= 0 && s.loop.max >= s.loop.p50);

    open(200);
    call();
    call();
    const next = p.tick(3000);
    assert.equal(next.graph.count, 0);
    assert.deepEqual(next.waits, {});
    assert.deepEqual(next.refused, {});
    assert.deepEqual(next.http.done, { "2xx": 1 });
    assert.equal(next.http.inFlight, 0);
    assert.deepEqual([next.models.inFlight, next.models.done], [0, 1], "a call ends once");
    unwatch();
  });

  it("keeps the last `keep` samples and answers those after `since`", () => {
    const p = createPulse({ intervalMs: 0, keep: 3 });
    const unwatch = p.watch(source("/tmp"));
    for (let t = 1; t <= 5; t++) p.tick(t * 1000);
    assert.deepEqual(p.samples().map((s) => s.at), [3000, 4000, 5000]);
    assert.deepEqual(p.samples(4000).map((s) => s.at), [5000]);
    assert.deepEqual(p.samples(9000), []);
    unwatch();
  });

  it("EXPLAINs a slow statement once per fingerprint and flags one that reads every record", async () => {
    const p = createPulse({ intervalMs: 0, slowMs: 200 });
    const unwatch = p.watch(source("/tmp"));
    let asked = 0;
    const explain = async () => {
      asked++;
      return ["ProduceResults", "Filter", "NodeByLabelScan"];
    };
    p.graphQueried("MATCH (n:Concept) WHERE n.x = 1 RETURN n", 50, explain);
    assert.equal(asked, 0, "a fast one is not explained");
    p.graphQueried("MATCH (n:Concept) WHERE n.x = 2 RETURN n", 250, explain);
    p.graphQueried("MATCH (n:Concept) WHERE n.x = 3 RETURN n", 300, explain);
    await delay(5);
    assert.equal(asked, 1, "once per fingerprint");
    p.graphQueried("MATCH (n:Concept) WHERE n.x = 4 RETURN n", 400, explain);
    const s = p.tick(1000);
    assert.equal(asked, 1);
    assert.equal(s.graph.queries[0]!.readsEvery, true);
    assert.deepEqual(s.graph.slowest[0], { query: "MATCH (n:Concept) WHERE n.x = ? RETURN n", ms: 400, plan: ["ProduceResults", "Filter", "NodeByLabelScan"], readsEvery: true });

    // A statement EXPLAIN refuses is not asked about again.
    let refusedAsks = 0;
    const failing = async (): Promise<string[]> => {
      refusedAsks++;
      throw new Error("not explainable");
    };
    p.graphQueried("CREATE INDEX x", 500, failing);
    await delay(5);
    p.graphQueried("CREATE INDEX x", 500, failing);
    const t = p.tick(2000);
    assert.equal(refusedAsks, 1);
    assert.equal(t.graph.slowest[0]!.plan, undefined);
    unwatch();
  });

  it("reads the free bytes under the data dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-pulse-disk-"));
    try {
      const p = createPulse({ intervalMs: 0 });
      const unwatch = p.watch(source(dir));
      await delay(50);
      const s = p.tick();
      assert.ok(typeof s.disk.free === "number" && s.disk.free > 0, JSON.stringify(s.disk));
      unwatch();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("endsWith (a model call's stream)", () => {
  const chunks = (n: number) =>
    new ReadableStream<number>({
      start(c) {
        for (let i = 0; i < n; i++) c.enqueue(i);
        c.close();
      },
    });

  it("passes every part through and ends once at the last", async () => {
    let ended = 0;
    const got: number[] = [];
    for await (const v of endsWith(chunks(3), () => ended++) as unknown as AsyncIterable<number>) got.push(v);
    assert.deepEqual(got, [0, 1, 2]);
    assert.equal(ended, 1);
  });

  it("ends when its reader cancels", async () => {
    let ended = 0;
    const reader = endsWith(chunks(3), () => ended++).getReader();
    await reader.read();
    await reader.cancel();
    assert.equal(ended, 1);
  });
});

const ladybugSkip = testBackends().find((b) => b.kind === "ladybug")!.skip;

/** Every sample since `since` closes, merged: the pulse's own timer ticks
 *  each second while anyone watches, so a test slower than a second (a
 *  graph opened on a busy CI runner) spreads over several samples. */
function since(at: number): { queries: Array<{ query: string; count: number }>; waits: Record<string, { count: number; max: number }> } {
  pulse.tick();
  const queries = new Map<string, number>();
  const waits: Record<string, { count: number; max: number }> = {};
  for (const s of pulse.samples(at)) {
    for (const q of s.graph.queries) queries.set(q.query, (queries.get(q.query) ?? 0) + q.count);
    for (const [k, w] of Object.entries(s.waits)) {
      const m = (waits[k] ??= { count: 0, max: 0 });
      m.count += w.count;
      m.max = Math.max(m.max, w.max);
    }
  }
  return { queries: [...queries].map(([query, count]) => ({ query, count })), waits };
}

describe("the graph's statements in the pulse (LadybugDB)", { skip: ladybugSkip }, () => {
  it("times every statement, says how long writes waited on each other, and reads a full scan in a plan", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-pulse-lbug-"));
    const unwatch = pulse.watch(source(dir));
    const h = await openLadybug(join(dir, "graph.lbug"));
    try {
      const at = pulse.tick().at;
      await h.query("MATCH (n:Node {key: $k}) RETURN n.title", { k: "x" });
      const first = h.withWrite(async (tx) => {
        await tx.run("MATCH (n:Node {ref_id: $r}) SET n.title = 'a'", { r: "nobody" });
        await delay(30);
      });
      const second = h.withWrite((tx) => tx.run("MATCH (n:Node {ref_id: $r}) SET n.title = 'b'", { r: "nobody" }));
      await Promise.all([first, second]);
      const s = since(at);
      const q = s.queries.find((x) => x.query === "MATCH (n:Node {key: $k}) RETURN n.title");
      assert.ok(q && q.count === 1, JSON.stringify(s.queries));
      assert.ok(s.queries.some((x) => x.query === "MATCH (n:Node {ref_id: $r}) SET n.title = ?"));
      assert.ok((s.waits["ladybug-writes"]?.count ?? 0) >= 1, JSON.stringify(s.waits));
      assert.ok((s.waits["ladybug-writes"]?.max ?? 0) >= 20);

      // What the pulse reads when one is slow: a match on a plain column
      // scans the one Node table; a match on the primary key does not.
      assert.equal(readsEvery(ladybugPlan(await h.query("EXPLAIN MATCH (n:Node {key: $k}) RETURN n.title", { k: "x" }))), true);
      assert.equal(readsEvery(ladybugPlan(await h.query("EXPLAIN MATCH (n:Node {ref_id: $r}) RETURN n.title", { r: "x" }))), false);
    } finally {
      unwatch();
      await h.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

const neo4j = testBackends().find((b) => b.kind === "neo4j")!;

describe("the graph's statements in the pulse (Neo4j)", { skip: neo4j.skip }, () => {
  it("times auto-commit and transaction statements, and reads a label scan in a plan", async () => {
    const b = await neo4j.open();
    const unwatch = pulse.watch(source(tmpdir()));
    try {
      if (b.kind !== "neo4j") throw new Error("not neo4j");
      const at = pulse.tick().at;
      await b.bolt.run("MATCH (n:PulseProbe {name: $n}) RETURN n", { n: "x" });
      await b.tx((tx) => tx.run("MATCH (n:PulseProbe {name: $n}) RETURN count(n) AS c", { n: "y" }));
      const fps = since(at).queries.map((q) => q.query);
      assert.ok(fps.includes("MATCH (n:PulseProbe {name: $n}) RETURN n"), JSON.stringify(fps));
      assert.ok(fps.includes("MATCH (n:PulseProbe {name: $n}) RETURN count(n) AS c"), JSON.stringify(fps));

      const scan = await b.bolt.explain("MATCH (n:PulseProbe) WHERE n.name = $n RETURN n", { n: "x" });
      assert.equal(readsEvery(scan), true, JSON.stringify(scan));
      assert.equal(readsEvery(await b.bolt.explain("MATCH (n) WHERE n.pulse_probe = 1 RETURN n")), true);
    } finally {
      unwatch();
      await neo4j.close(b);
    }
  });
});

describe("GET /health/pulse", () => {
  const KEYS = ["STRUT_API_KEY", "STRUT_PEER_KEY"];
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  let strut: Awaited<ReturnType<typeof createStrut>>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-pulse-route-"));
    for (const k of KEYS) saved[k] = process.env[k];
    process.env["STRUT_API_KEY"] = "api";
    process.env["STRUT_PEER_KEY"] = "peer";
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      dataDir: dir,
      registry: await createRegistry([]),
      store: new MemoryRunStore(),
      serveUi: false, enableChat: false, scheduler: false, systemWorkflows: false, job: false, orchestrator: false, builder: false,
    });
  });
  afterEach(async () => {
    await strut?.close();
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("is behind the gate: the key or a peer's credential reads it, nobody else", async () => {
    assert.equal((await strut.app.request("/health/pulse")).status, 401);
    assert.equal((await strut.app.request("/health")).status, 200, "/health itself stays open");
    for (const key of ["api", "peer"]) {
      const res = await strut.app.request("/health/pulse", { headers: { authorization: `Bearer ${key}` } });
      assert.equal(res.status, 200, key);
      assert.ok(Array.isArray(((await res.json()) as { samples: unknown[] }).samples));
    }
  });

  it("answers the samples after `since`, with this strut's requests and runs in them", async () => {
    const auth = { authorization: "Bearer api" };
    pulse.tick();
    await strut.app.request("/health", { headers: auth });
    await strut.app.request("/workflows/nope", { headers: auth });
    const sample = pulse.tick();
    assert.ok((sample.http.done["2xx"] ?? 0) >= 1, JSON.stringify(sample.http));
    assert.ok((sample.http.done["4xx"] ?? 0) >= 1, JSON.stringify(sample.http));
    assert.equal(sample.runs.publicMax, 10, "the public runs' limit (STRUT_PUBLIC_RUNS_MAX's default)");

    const all = (await (await strut.app.request("/health/pulse", { headers: auth })).json()) as { samples: Array<{ at: number }> };
    assert.ok(all.samples.some((s) => s.at === sample.at));
    const after = (await (await strut.app.request(`/health/pulse?since=${sample.at}`, { headers: auth })).json()) as { samples: Array<{ at: number }> };
    assert.ok(after.samples.every((s) => s.at > sample.at));
    assert.equal((await strut.app.request("/health/pulse?since=soon", { headers: auth })).status, 400);
  });
});
