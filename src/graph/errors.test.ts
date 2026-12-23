/**
 * What went wrong, and what caused and fixed it (./errors.ts): one `Error`
 * per distinct error, from a failed run, a page's crash and a pull request's
 * failed check; no test makes one; each `CAUSED` and `FIXED` rule, with the
 * cases that write nothing; and everything twice. On each graph engine.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manifestSchema } from "../apps/manifest.js";
import { STEP_RUN_TOOL } from "../apps/tools.js";
import { appIdentity } from "../auth.js";
import type { RunEvent, RunSummary } from "../core.js";
import { createStrut, type Strut } from "../createStrut.js";
import type { JobView } from "../job-index.js";
import { jobRoot, readJobRecord } from "../jobs.js";
import type { PullRequestStatus } from "../steps/lib/git/_forge.js";
import { openCopy } from "../journeys/copy.js";
import { parseJourney } from "../journeys/journey.js";
import { Recorder } from "../journeys/recorded.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import type { GraphBackend } from "./backend.js";
import { CRASH_KEY, SAMPLE_MAX_CHARS, noteChecks, noteCrash, noteRun, noteUse, stripMessage, type ChecksRead } from "./errors.js";
import { ensureJobNode, jobNodeRef, projectRunOnce, projectRuns, projectionsSettled } from "./projector.js";
import { seedStrutDomain } from "./schema-seed.js";
import { anyNode, nodeCount, testBackends } from "./test-util.js";
import { GraphWorkspaceStore } from "./workspace-store.js";

const HOUR = 3600;
const DAY = 24 * HOUR;
/** Epoch seconds. */
const T0 = Date.UTC(2026, 11, 1, 9) / 1000;
const iso = (secs: number) => new Date(secs * 1000).toISOString();

describe("one error or two (stripMessage)", () => {
  const same = (a: string, b: string) => assert.equal(stripMessage(a), stripMessage(b));
  const two = (a: string, b: string) => assert.notEqual(stripMessage(a), stripMessage(b), stripMessage(a));

  it("numbers, ids, paths and quoted values are not what an error is", () => {
    same("run 1792351234567 not found", "run 1792359999999 not found");
    same("no node 6f1c2f8e-0a5b-4c7d-9e21-0123456789ab", "no node 11111111-2222-3333-4444-555555555555");
    same("request req_011CUabCdEfGh1234 failed", "request req_042ZZxyQqWwEe9876 failed");
    same("cannot check out a1b2c3d", "cannot check out 99ffee0");
    same("ENOENT: no such file, open '/data/jobs/12/files/a.md'", "ENOENT: no such file, open '/data/jobs/13/files/notes/b.md'");
    same("cannot read /data/a/b.json", "cannot read /tmp/x.json");
    same("src/a/b.ts:12:3 is not a module", "src/other.ts:140:9 is not a module");
    same('Unknown step "foo"', 'Unknown step "bar"');
    same("Cannot read properties of undefined (reading 'push')", "Cannot read properties of undefined (reading 'map')");
    same("GET https://api.example.com/v1/x?id=1 answered 502", "GET https://api.example.com/v1/y answered 503");
    same("timed out after 30s\n   at 10:02:11", "timed out after 45s at 11:59:01");
    same("no account for ada@example.com", "no account for ben.c@mail.example.org");
  });

  it("different words are different errors", () => {
    two("fetch failed", "fetch timed out");
    two("github/fetch-pr is not granted", "github/merge-pr is not granted");
    two("Unknown step \"foo\"", "Unknown workflow \"foo\"");
    two("can't open it because it isn't there", "can't close it because it isn't there");
  });

  it("a provider's JSON error keeps its words, and loses its ids and numbers", () => {
    const body = (type: string, id: string) => `400 {"type":"error","error":{"type":"${type}","message":"Try again in 12 s"},"request_id":"${id}"}`;
    same(body("overloaded_error", "req_011CUabCdEfGh1234"), body("overloaded_error", "req_042ZZxyQqWwEe9876"));
    two(body("overloaded_error", "req_011CUabCdEfGh1234"), body("invalid_request_error", "req_011CUabCdEfGh1234"));
  });

  it("is one short line, and stripping it again changes nothing", () => {
    const long = stripMessage(`it broke\n${"word ".repeat(500)}`);
    assert.ok(long.length <= 500 && !long.includes("\n"));
    for (const m of ["open '/a/b' failed 3 times for req_011CUabCdEfGh1234", 'say "hi" to ada@example.com']) assert.equal(stripMessage(stripMessage(m)), stripMessage(m));
  });
});

for (const tb of testBackends()) describe(`errors on ${tb.name}`, { skip: tb.skip }, () => {
  let b: GraphBackend;
  let ws: GraphWorkspaceStore;
  let root: string;
  before(async () => {
    b = await tb.open();
    root = await mkdtemp(join(tmpdir(), "strut-errors-"));
  });
  after(async () => {
    await tb.close(b);
    await rm(root, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await projectionsSettled(b);
    await tb.wipe(b);
    await seedStrutDomain(b);
    ws = new GraphWorkspaceStore(b, { materializeDir: join(root, "steps"), appsDir: join(root, "apps") });
  });

  const PR = "https://github.com/acme/shop/pull/7";
  const gone = new Set<string>();
  const jobs = {
    get: async (id: string) =>
      gone.has(id)
        ? null
        : ({ job: id, title: `Job ${id}`, usedAt: iso(T0), runs: [], artifacts: [{ id: "pr", kind: "pull_request", title: "Fix it", url: PR, runId: "1" }], files: [], holds: [], urls: {}, repos: [], sessions: [] } as unknown as JobView),
  };
  const jobRef = (id: string) => jobNodeRef(b, jobs, id);

  const flow = (name: string, n: string) => `name: ${name}\nsteps:\n  - { id: a, type: log, config: { message: ${n} } }\n`;
  /** Version `v<n>` of a workflow or an app, live since `at`, made by `job`.
   *  What `version` takes is its hash, or its label. */
  const publish = async (kind: "workflow" | "app", name: string, n: number, at: number, job?: string): Promise<string> => {
    const by = job ? { job, runId: "1" } : {};
    if (kind === "workflow") await ws.publishWorkflowByContent(name, flow(name, `m${n}`), undefined, undefined, undefined, by);
    else await ws.publishApp(name, `hash-${n}`, manifestSchema.parse({ title: `${name} ${n}` }), by);
    const d = b.dialect;
    const [row] = await b.query(`MATCH ${d.node("v", kind === "workflow" ? "StrutWorkflowVersion" : "StrutAppVersion", { name: "$name", version_label: "$label" })} RETURN v.ref_id AS ref, v.content_hash AS hash`, { name, label: `v${n}` });
    await b.nodes.update(row!["ref"] as string, { set: { published_at: at } });
    return kind === "workflow" ? (row!["hash"] as string) : `v${n}`;
  };
  let ids = 0;
  const ran = (workflow: string, version: string | undefined, at: number, message?: string, more: { stepType?: string; stack?: string; success?: boolean } = {}) => {
    const { stepType = "http", stack, success = !message } = more;
    return noteRun(b, { workflow, runId: `r${++ids}`, ...(version ? { version } : {}), success, startedAt: at, ...(message ? { failure: { stepType, path: `${workflow}/a`, message, ...(stack ? { stack } : {}), at } } : {}) }, jobRef);
  };

  const FIELDS = ["ref_id", "title", "error_kind", "error_place", "step_type", "error_message", "error_sample", "log_ref", "first_seen_at", "last_seen_at", "seen_count", "first_version", "last_version"];
  const errors = async () => {
    const d = b.dialect;
    const rows = await b.query(`MATCH ${d.node("e", "Error")} WHERE ${d.live("e")} RETURN ${d.project("e", FIELDS)} AS e ORDER BY e.first_seen_at, e.title`);
    return rows.map((r) => Object.fromEntries(Object.entries(r["e"] as Record<string, unknown>).filter(([, v]) => v != null))) as Array<Record<string, any>>;
  };
  /** `CAUSED` or `FIXED`, each as [who, the error, how, at]. */
  const links = async (edge: string) =>
    (await b.query(`MATCH ${anyNode(b, "s")}-[r:${edge}]->${anyNode(b, "e")} RETURN coalesce(s.artifact_id, s.job_id) AS by, e.title AS error, r.how AS how, r.at AS at ORDER BY by, error`)).map((r) => [r["by"], r["error"], r["how"], Number(r["at"])]);
  const about = async () => (await b.query(`MATCH ${anyNode(b, "e")}-[:ABOUT]->${anyNode(b, "t")} WHERE e.error_key IS NOT NULL RETURN DISTINCT coalesce(t.artifact_id, t.name) AS name ORDER BY name`)).map((r) => r["name"]);

  describe("a failed run", () => {
    it("one error however often it happens, with when and in which versions; its workflow is what it is about", async () => {
      const v1 = await publish("workflow", "orders", 1, T0);
      const v2 = await publish("workflow", "orders", 2, T0 + DAY);
      await ran("orders", v1, T0 + HOUR, "order 17 not found in /data/a.json", { stack: "Error: order 17 not found in /data/a.json\n    at x.ts:1" });
      await ran("orders", v1, T0 + 2 * HOUR, "order 99 not found in /data/b.json");
      await ran("orders", v2, T0 + 2 * DAY, "order 3 not found in /data/c.json");
      const [e, ...rest] = await errors();
      assert.equal(rest.length, 0);
      const { ref_id: _, log_ref, ...kept } = e!;
      assert.deepEqual(kept, {
        title: "order <n> not found in <path>",
        error_kind: "run",
        error_place: "workflow:orders",
        step_type: "http",
        error_message: "order <n> not found in <path>",
        error_sample: "orders/a: Error: order 17 not found in /data/a.json\n    at x.ts:1",
        first_seen_at: T0 + HOUR,
        last_seen_at: T0 + 2 * DAY,
        seen_count: 3,
        first_version: "v1",
        last_version: "v2",
      });
      assert.match(log_ref, /^orders\/r\d+$/);
      assert.deepEqual(await about(), ["orders"]);
    });

    it("another message, another step type and another workflow are other errors; a late report moves nothing back", async () => {
      for (const n of ["one", "two"]) await publish("workflow", n, 1, T0);
      await ran("one", undefined, T0 + HOUR, "it broke");
      await ran("one", undefined, T0, "it broke");
      await ran("one", undefined, T0, "it fell over");
      await ran("one", undefined, T0, "it broke", { stepType: "agent" });
      await ran("two", undefined, T0, "it broke");
      const all = await errors();
      assert.equal(all.length, 4);
      const first = all.find((e) => e["seen_count"] === 2)!;
      assert.deepEqual([first["last_seen_at"], first["first_seen_at"]], [T0 + HOUR, T0 + HOUR]);
    });

    it("many at once are all counted", async () => {
      await publish("workflow", "orders", 1, T0);
      await Promise.all(Array.from({ length: 8 }, (_, i) => ran("orders", undefined, T0 + i, `order ${i} not found`)));
      assert.deepEqual((await errors()).map((e) => e["seen_count"]), [8]);
    });

    it("a long sample is cut; a workflow the graph does not hold has no error", async () => {
      await publish("workflow", "orders", 1, T0);
      await ran("orders", undefined, T0, `it broke: ${"x y ".repeat(5000)}`);
      await ran("nowhere", undefined, T0, "it broke");
      const all = await errors();
      assert.equal(all.length, 1);
      assert.equal(all[0]!["error_sample"].length, SAMPLE_MAX_CHARS);
    });

    it("it and its links read through the ordinary graph reads", async () => {
      const v1 = await publish("workflow", "orders", 1, T0, "maker");
      await ran("orders", v1, T0 + HOUR, "it broke");
      const [e] = await errors();
      const node = await b.reader.getNode(e!["ref_id"]);
      assert.deepEqual([node?.node_type, node?.properties["seen_count"]], ["Error", 1]);
      const near = await b.reader.neighbors(e!["ref_id"], { limit: 10 });
      const edges = near.edges.map((x) => [x.edge_type, x.properties?.["how"], x.properties?.["at"]]).sort();
      assert.deepEqual(edges, [["ABOUT", undefined, undefined], ["CAUSED", "first version", T0 + HOUR]]);
      assert.deepEqual((await b.reader.search({ q: "broke", types: ["Error"] })).nodes.map((n) => n.ref_id), [e!["ref_id"]], "found by its words");
    });
  });

  describe("the projector writes a run's error once", () => {
    const events = (runId: string, start: Partial<RunEvent> = {}): RunEvent[] => [
      { type: "run.start", runId, path: "orders", ts: iso(T0), input: {}, ...start },
      { type: "step.start", runId, path: "orders/look", stepType: "subflow", ts: iso(T0) },
      { type: "step.error", runId, path: "orders/look/fetch/tool", stepType: "tool:web", ts: iso(T0), error: { message: "a tool failed, and the agent went on" } },
      { type: "step.error", runId, path: "orders/look/fetch", stepType: "http", ts: iso(T0 + 5), error: { message: "502 from the shop" } },
      { type: "step.error", runId, path: "orders/look", stepType: "subflow", ts: iso(T0 + 5), error: { message: "502 from the shop" } },
      { type: "run.error", runId, path: "orders", ts: iso(T0 + 6), error: { message: "502 from the shop" } },
    ] as RunEvent[];
    const finished = async (store: MemoryRunStore, runId: string, start: Partial<RunEvent> = {}, over: Partial<RunSummary> = {}) => {
      for (const e of events(runId, start)) await store.append("orders", runId, e);
      await store.finalize("orders", runId, { runId, workflow: "orders", startedAt: iso(T0), finishedAt: iso(T0 + 6), durationMs: 6000, status: "error", input: {}, error: { message: "502 from the shop" }, ...over } as RunSummary);
    };

    it("its deepest failing step's; projected again, or by a pass over old runs, it is counted no more", async () => {
      await publish("workflow", "orders", 1, T0);
      const store = new MemoryRunStore();
      await finished(store, "1");
      await projectRunOnce(b, store, "orders", "1");
      const [e] = await errors();
      assert.deepEqual([e!["step_type"], e!["error_sample"], e!["seen_count"], e!["last_seen_at"], e!["log_ref"]], ["http", "orders/look/fetch: 502 from the shop", 1, T0 + 5, "orders/1"]);
      await projectRunOnce(b, store, "orders", "1");
      await projectRuns(b, store, { workflows: ["orders"], skipSettled: false });
      await finished(store, "2");
      await projectRuns(b, store, { workflows: ["orders"] });
      assert.deepEqual((await errors()).map((x) => x["seen_count"]), [1], "a run from before errors were kept makes none");
    });

    it("a trial, a check's run, a run another run started and a cancelled one make none, and are no use", async () => {
      await publish("workflow", "orders", 1, T0);
      const store = new MemoryRunStore();
      await finished(store, "1", { trial: { case: "c", claims: [] } });
      await finished(store, "2", { origin: "verify" });
      await finished(store, "3", { parentRunId: "0" });
      await finished(store, "4", {}, { status: "cancelled", error: undefined } as Partial<RunSummary>);
      for (const id of ["1", "2", "3", "4"]) await projectRunOnce(b, store, "orders", id);
      assert.equal(await nodeCount(b, "Error"), 0);
      assert.equal(await nodeCount(b, "StrutRun"), 4, "each is projected as before");
    });
  });

  describe("a page's crash", () => {
    const crash = async (store: MemoryRunStore, runId: string, version: string, message: string, at = T0) => {
      await store.finalize(CRASH_KEY, runId, { runId, workflow: CRASH_KEY, startedAt: iso(at), finishedAt: iso(at), durationMs: 1, status: "success", input: {}, actor: "ada", app: { name: "shop", version }, output: { ok: true, message, stack: `Error: ${message}\n  at App.tsx` } } as RunSummary);
      await noteCrash(b, store, runId, jobRef);
    };

    it("is an error of its app, at the version that crashed; a preview's is none", async () => {
      await publish("app", "shop", 1, T0);
      const store = new MemoryRunStore();
      await crash(store, "1", "v1", "order 7 has no total");
      await crash(store, "2", "v1", "order 8 has no total", T0 + 60);
      await crash(store, "3", "preview-0123456789ab", "half a page");
      await noteCrash(b, store, "no-such-run", jobRef);
      const [e, ...rest] = await errors();
      assert.equal(rest.length, 0);
      assert.deepEqual([e!["error_kind"], e!["error_place"], e!["seen_count"], e!["first_version"], e!["log_ref"]], ["page", "app:shop", 2, "v1", `${CRASH_KEY}/1`]);
      assert.equal(e!["error_sample"], "Error: order 7 has no total\n  at App.tsx");
      assert.deepEqual(await about(), ["shop"]);
    });

    it("the job whose new version first crashed caused it; a week on a later version without it, that version's job fixed it", async () => {
      await publish("app", "shop", 1, T0, "maker");
      const store = new MemoryRunStore();
      await noteUse(b, { name: "shop", version: "v1" }, T0, jobRef);
      await crash(store, "1", "v1", "no total", T0 + HOUR);
      assert.deepEqual(await links("CAUSED"), [["maker", "no total", "first version", T0 + HOUR]]);
      await publish("app", "shop", 2, T0 + DAY, "fixer");
      await noteUse(b, { name: "shop", version: "v2" }, T0 + DAY, jobRef);
      await noteUse(b, { name: "shop", version: "v2" }, T0 + 7 * DAY, jobRef);
      assert.deepEqual(await links("FIXED"), [], "six days in use is not a week");
      await noteUse(b, { name: "shop", version: "v2" }, T0 + 8 * DAY, jobRef);
      assert.deepEqual(await links("FIXED"), [["fixer", "no total", "stopped after", T0 + 8 * DAY]]);
    });
  });

  describe("what caused it: the first version", () => {
    it("within a day of the first use of a version that records its job, however long that version waited", async () => {
      const v1 = await publish("workflow", "orders", 1, T0);
      await ran("orders", v1, T0);
      const v2 = await publish("workflow", "orders", 2, T0 + DAY, "maker");
      await ran("orders", v2, T0 + 5 * DAY);
      await ran("orders", v2, T0 + 6 * DAY, "it broke");
      await ran("orders", v2, T0 + 6 * DAY + 1, "it broke");
      assert.deepEqual(await links("CAUSED"), [["maker", "it broke", "first version", T0 + 6 * DAY]], "written once");
    });

    it("nothing: a day later, a version with no job, a job that is gone, an older version's run, or an error seen before", async () => {
      const v1 = await publish("workflow", "orders", 1, T0);
      await ran("orders", v1, T0, "from before");
      const v2 = await publish("workflow", "orders", 2, T0 + DAY, "maker");
      await ran("orders", v2, T0 + DAY, "from before");
      await ran("orders", v1, T0 + DAY + 1, "on the old one");
      await ran("orders", v2, T0 + 2 * DAY + 1, "too late");
      gone.add("deleted");
      const v3 = await publish("workflow", "orders", 3, T0 + 3 * DAY, "deleted");
      await ran("orders", v3, T0 + 3 * DAY, "whose job is gone");
      gone.clear();
      await ran("orders", undefined, T0 + 3 * DAY, "of no known version");
      assert.equal((await errors()).length, 5);
      assert.deepEqual(await links("CAUSED"), []);
    });

    it("a version's first use is stamped once, by its earliest use", async () => {
      const v1 = await publish("workflow", "orders", 1, T0);
      await ran("orders", v1, T0 + HOUR);
      await ran("orders", v1, T0 + 2 * HOUR);
      const first = async () => (await b.query(`MATCH ${b.dialect.node("v", "StrutWorkflowVersion", { name: "$n" })} RETURN v.first_used_at AS at`, { n: "orders" }))[0]!["at"];
      assert.equal(await first(), T0 + HOUR);
      await ran("orders", v1, T0 + 60, "a long one, started before and ended after");
      assert.equal(await first(), T0 + 60);
      await ws.publishWorkflowByContent("orders", flow("orders", "m1"), undefined, undefined, undefined, { stamp: true });
      assert.equal(await first(), T0 + 60, "a publish of the same content keeps it");
      assert.equal((await ws.getWorkflowMetadata("orders"))!.versions["v1"]?.hash, v1);
    });
  });

  describe("what fixed it: it stopped after a later version", () => {
    /** An error last seen on v1 at T0. */
    const broken = async () => {
      const v1 = await publish("workflow", "orders", 1, T0 - DAY);
      await ran("orders", v1, T0, "it broke");
      return v1;
    };

    it("the first later version to be used, a week in; once, whatever runs after", async () => {
      await broken();
      const v2 = await publish("workflow", "orders", 2, T0 + HOUR, "fixer");
      await ran("orders", v2, T0 + 2 * HOUR);
      const v3 = await publish("workflow", "orders", 3, T0 + DAY, "later");
      await ran("orders", v3, T0 + 2 * DAY);
      await ran("orders", v3, T0 + 2 * HOUR + 7 * DAY);
      await ran("orders", v3, T0 + 2 * HOUR + 8 * DAY);
      assert.deepEqual(await links("FIXED"), [["fixer", "it broke", "stopped after", T0 + 2 * HOUR + 7 * DAY]]);
    });

    it("nothing: no later version, less than a week, used once, a run that failed otherwise, or a later version no job made", async () => {
      const v1 = await broken();
      await ran("orders", v1, T0 + 9 * DAY);
      const v2 = await publish("workflow", "orders", 2, T0 + 10 * DAY, "fixer");
      await ran("orders", v2, T0 + 10 * DAY);
      await ran("orders", v2, T0 + 16 * DAY);
      await ran("orders", v2, T0 + 18 * DAY, "something else broke");
      await ran("orders", v2, T0 + 18 * DAY, undefined, { success: false });
      await ran("orders", v1, T0 + 18 * DAY);
      assert.deepEqual(await links("FIXED"), [], "v1's own quiet weeks say nothing of v2");

      const p1 = await publish("workflow", "bills", 1, T0);
      await ran("bills", p1, T0, "it broke too");
      const p2 = await publish("workflow", "bills", 2, T0 + DAY);
      await ran("bills", p2, T0 + DAY);
      const p3 = await publish("workflow", "bills", 3, T0 + 2 * DAY, "fixer");
      await ran("bills", p3, T0 + 2 * DAY);
      await ran("bills", p3, T0 + 20 * DAY);
      assert.deepEqual(await links("FIXED"), [], "a person's version came first: they fixed it, not the job after");
    });

    it("going back to the version before is no later version", async () => {
      const v1 = await publish("workflow", "orders", 1, T0 - DAY, "first");
      await ran("orders", v1, T0 - DAY);
      const v2 = await publish("workflow", "orders", 2, T0, "maker");
      await ran("orders", v2, T0, "it broke");
      await ran("orders", v1, T0 + 9 * DAY);
      assert.deepEqual(await links("CAUSED"), [["maker", "it broke", "first version", T0]]);
      assert.deepEqual(await links("FIXED"), []);
    });

    it("an error that came back keeps its first fix, and the next one gets its own", async () => {
      await broken();
      const v2 = await publish("workflow", "orders", 2, T0 + HOUR, "fixer");
      await ran("orders", v2, T0 + HOUR);
      await ran("orders", v2, T0 + 8 * DAY);
      await ran("orders", v2, T0 + 9 * DAY, "it broke");
      const v3 = await publish("workflow", "orders", 3, T0 + 10 * DAY, "again");
      await ran("orders", v3, T0 + 10 * DAY);
      await ran("orders", v3, T0 + 18 * DAY);
      const [e] = await errors();
      assert.deepEqual([e!["seen_count"], e!["last_seen_at"]], [2, T0 + 9 * DAY]);
      assert.deepEqual(await links("FIXED"), [["again", "it broke", "stopped after", T0 + 18 * DAY], ["fixer", "it broke", "stopped after", T0 + 8 * DAY]]);
    });
  });

  describe("a pull request's checks", () => {
    type Check = [name: string, status: "failed" | "running" | "passed" | "skipped", at?: number];
    const read = async (sha: string, checks: Check[], over: { job?: string; state?: PullRequestStatus["state"]; fixTurn?: number } = {}) => {
      const counts = { passed: 0, failed: 0, running: 0, skipped: 0, total: checks.length };
      for (const [, s] of checks) counts[s]++;
      const status = {
        url: PR, repo: "acme/shop", number: 7, title: "Fix it", state: over.state ?? "open", head: "fix", base: "main", headSha: sha, mergeable: true, counts,
        checks: checks.map(([name, s, at]) => ({ name, status: s, url: `https://ci.example.com/${name}`, ...(at ? { finishedAt: iso(at) } : {}) })),
      } as PullRequestStatus;
      await noteChecks(b, { job: over.job ?? "j1", artifact: "pr", status, fixTurn: async () => (over.fixTurn === undefined ? undefined : over.fixTurn * 1000) } satisfies ChecksRead, jobRef);
    };
    const [A, B, C] = ["aaaaaaa1111", "bbbbbbb2222", "ccccccc3333"];
    beforeEach(async () => void (await ensureJobNode(b, jobs, "j1")));

    it("a failed check is an error of the pull request, which it and its job caused; read again, it is the same failure", async () => {
      const failing: Check[] = [["build", "failed", T0], ["lint", "passed", T0], ["test (1/2)", "failed", T0 + 5], ["test (2/2)", "failed", T0 + 9]];
      for (let i = 0; i < 3; i++) await read(A!, failing);
      const all = await errors();
      assert.deepEqual(all.map((e) => [e["title"], e["error_kind"], e["error_place"], e["error_message"], e["seen_count"], e["last_seen_at"], e["last_version"]]), [
        ["build failed on acme/shop#7", "check", PR, "build failed", 1, T0, "aaaaaaa"],
        ["test (2/2) failed on acme/shop#7", "check", PR, "test (<n>/<n>) failed", 1, T0 + 9, "aaaaaaa"],
      ]);
      assert.equal(all[0]!["error_sample"], `build failed on acme/shop#7, at ${A}\nhttps://ci.example.com/build`);
      assert.deepEqual(await links("CAUSED"), [
        ["j1", "build failed on acme/shop#7", "check", T0],
        ["j1", "test (2/2) failed on acme/shop#7", "check", T0 + 9],
        ["pr", "build failed on acme/shop#7", "check", T0],
        ["pr", "test (2/2) failed on acme/shop#7", "check", T0 + 9],
      ]);
      assert.deepEqual(await about(), ["pr"]);
    });

    it("failed again on a new commit, or by a re-run, is seen again; the links stay as they were", async () => {
      await read(A!, [["build", "failed", T0]]);
      await read(A!, [["build", "failed", T0 + 60]]);
      await read(B!, [["build", "failed", T0 + 90]]);
      const [e] = await errors();
      assert.deepEqual([e!["seen_count"], e!["first_version"], e!["last_version"], e!["last_seen_at"]], [3, "aaaaaaa", "bbbbbbb", T0 + 90]);
      assert.equal((await links("CAUSED")).length, 2);
    });

    it("a check with no time is one failure a commit", async () => {
      for (const sha of [A!, A!, B!, B!]) await read(sha, [["build", "failed"]]);
      assert.deepEqual((await errors()).map((e) => e["seen_count"]), [2]);
    });

    it("green on another commit after a fix turn: the job fixed it, once; merged says so too", async () => {
      await read(A!, [["build", "failed", T0], ["lint", "failed", T0]]);
      await read(B!, [["build", "passed", T0 + 90], ["lint", "failed", T0 + 80]], { fixTurn: T0 + 10 });
      assert.deepEqual(await links("FIXED"), [], "not green while another check fails");
      await read(C!, [["build", "passed", T0 + 200], ["lint", "passed", T0 + 210]], { state: "merged", fixTurn: T0 + 100 });
      await read(C!, [["build", "passed", T0 + 200], ["lint", "passed", T0 + 210]], { fixTurn: T0 + 300 });
      assert.deepEqual(await links("FIXED"), [["j1", "build failed on acme/shop#7", "check", T0 + 200], ["j1", "lint failed on acme/shop#7", "check", T0 + 210]]);
    });

    it("no fix: no fix turn, one from before the failure, the same commit re-run, the check gone or skipped, still running, closed", async () => {
      await read(A!, [["build", "failed", T0]]);
      const green: Check[] = [["build", "passed", T0 + 90]];
      await read(B!, green);
      await read(B!, green, { fixTurn: T0 - 60 });
      await read(A!, green, { fixTurn: T0 + 10 });
      await read(B!, [], { fixTurn: T0 + 10 });
      await read(B!, [["build", "skipped"], ["lint", "passed", T0 + 90]], { fixTurn: T0 + 10 });
      await read(B!, [["build", "passed", T0 + 90], ["lint", "running"]], { fixTurn: T0 + 10 });
      await read(B!, green, { state: "closed", fixTurn: T0 + 10 });
      assert.deepEqual(await links("FIXED"), []);
      await read(B!, [["build", "failed", T0 + 95]], { state: "merged" });
      await read(B!, [["build", "failed", T0 + 95], ["lint", "running"]]);
      assert.equal((await errors())[0]!["seen_count"], 1, "a merged one's checks, or half-run ones, are no new failure");
    });

    it("a job the graph has no pull request of writes nothing", async () => {
      gone.add("j2");
      await read(A!, [["build", "failed", T0]], { job: "j2" });
      gone.clear();
      assert.equal(await nodeCount(b, "Error"), 0);
    });
  });
});

for (const tb of testBackends().filter((t) => t.name === "neo4j")) describe("a graph with an Error type of its own", { skip: tb.skip }, () => {
  it("keeps it, and gets none of strut's", async () => {
    const b = await tb.open();
    const root = await mkdtemp(join(tmpdir(), "strut-errors-own-"));
    try {
      await tb.wipe(b);
      await b.tx((tx) => tx.run(`CREATE (:Schema {ref_id: "own-error", type: "Error", parent: "Thing", node_key: "error-name", name: "string", is_deleted: false})`));
      const r = await seedStrutDomain(b);
      assert.match(r.foreign["Error"] ?? "", /keyed by error-name/);
      assert.ok(!r.createdEdgeSchemas.some((e) => /-\[(CAUSED|FIXED)\]->/.test(e)));
      const ws = new GraphWorkspaceStore(b, { materializeDir: join(root, "steps"), appsDir: join(root, "apps") });
      await ws.publishWorkflowByContent("orders", "name: orders\nsteps: []\n");
      await noteRun(b, { workflow: "orders", runId: "1", success: false, startedAt: T0, failure: { message: "it broke", at: T0 } }, async () => null);
      assert.equal(await nodeCount(b, "Error"), 0);
    } finally {
      await tb.wipe(b);
      await tb.close(b);
      await rm(root, { recursive: true, force: true });
    }
  });
});

const KEY = "errors-key";
const PR = "https://github.com/acme/shop/pull/7";

for (const tb of testBackends()) describe(`errors through a whole strut, on ${tb.name}`, { skip: tb.skip }, () => {
  let b: GraphBackend;
  let root: string;
  let strut: Strut;
  const saved: Record<string, string | undefined> = {};
  const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json", "x-strut-actor": "ada" };
  const until = async <T>(find: () => Promise<T | undefined>, what: string): Promise<T> => {
    for (let i = 0; i < 1500; i++) {
      const v = await find();
      if (v !== undefined) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`${what} never happened`);
  };
  const errors = async () => {
    const d = b.dialect;
    const rows = await b.query(`MATCH ${d.node("e", "Error")} RETURN ${d.project("e", ["title", "error_place", "seen_count", "last_version"])} AS e ORDER BY e.error_place`);
    return rows.map((r) => r["e"] as Record<string, unknown>);
  };
  const links = async (edge: string) => (await b.query(`MATCH ${anyNode(b, "s")}-[r:${edge}]->${anyNode(b, "e")} RETURN coalesce(s.artifact_id, s.job_id) AS by, e.error_place AS place, r.how AS how ORDER BY by, place`)).map((r) => [r["by"], r["place"], r["how"]]);
  /** What the shop's page sends for a tool call. */
  const pageCall = (type: string, config: unknown) =>
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...auth, "x-strut-ui": "1", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type, config, app: appIdentity("shop", "v1") } } }),
    });
  const call = async (type: string, config: unknown) => {
    const res = await strut.app.fetch(pageCall(type, config));
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('"isError":true'), text);
  };

  /** GitHub's API, answered here: what #7 is now. */
  let pr = { sha: "", conclusion: "failure", at: "" };
  const realFetch = globalThis.fetch;
  const github = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.github.com/")) return realFetch(input, init);
    const path = new URL(url).pathname;
    const body = path.endsWith("/pulls/7")
      ? { html_url: PR, number: 7, title: "Fix it", state: "open", draft: false, merged: false, mergeable: true, user: { login: "bob" }, head: { ref: "fix", sha: pr.sha }, base: { ref: "main" } }
      : path.endsWith("/check-runs")
        ? { total_count: 1, check_runs: [{ id: 11, name: "build", status: "completed", conclusion: pr.conclusion, completed_at: pr.at, html_url: "https://github.com/acme/shop/runs/11", app: { slug: "github-actions" } }] }
        : { state: "success", statuses: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };

  before(async () => {
    for (const [k, v] of Object.entries({ STRUT_API_KEY: KEY, GITHUB_TOKEN: "gh-test-token" })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    globalThis.fetch = github as typeof fetch;
    b = await tb.open();
    await tb.wipe(b);
    await seedStrutDomain(b);
    root = await mkdtemp(join(tmpdir(), "strut-errors-e2e-"));
    const ws = new GraphWorkspaceStore(b, { materializeDir: join(root, "steps"), appsDir: join(root, "apps") });
    await ws.publishWorkflowByContent("maker", `name: maker\nsteps:\n  - { id: flow, type: meta/publish-workflow, config: { name: broken, yaml: "name: broken\\nsteps:\\n  - { id: x, type: test/fail, config: {} }\\n" } }\n`);
    await ws.publishStep("test/fail", `import { z } from ${JSON.stringify(import.meta.resolve("zod"))};\nexport default { type: "test/fail", description: "fails", input: z.object({}), output: z.any(), run: async () => { throw new Error("no shop 12"); } };\n`);
    await ws.publishWorkflowByContent("job", `name: job\nsteps:\n  - id: result\n    type: pack\n    config:\n      text: "{{ input.prompt }}"\n      artifacts: [{ id: pr, kind: pull_request, title: Fix it, url: "${PR}" }]\n`);
    strut = await createStrut({
      workspace: ws,
      dataDir: join(root, "data"),
      store: new MemoryRunStore(),
      kit: await kitForTests(),
      // The chat is on for its /mcp door, which a page calls through.
      serveUi: false, scheduler: false, systemWorkflows: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
      job: false, orchestrator: false, builder: false, views: false, concepts: false, stt: false, autoResume: false,
    });
  });
  after(async () => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await strut?.close();
    await projectionsSettled(b);
    await tb.close(b);
    await rm(root, { recursive: true, force: true });
  });

  const launch = async (workflow: string, body: Record<string, unknown>) => {
    const res = await strut.app.request(`/workflows/${workflow}/run`, { method: "POST", headers: auth, body: JSON.stringify(body) });
    assert.equal(res.status, 202, await res.clone().text());
    const { runId } = (await res.json()) as { runId: string };
    await until(async () => (await strut.store.getRunSummary(workflow, runId)) ?? undefined, `run ${workflow}/${runId}'s end`);
    await until(async () => ((await nodeOf(runId)) ? true : undefined), `run ${runId} in the graph`);
    await projectionsSettled(b);
    return runId;
  };
  const nodeOf = async (runId: string) => (await b.query(`MATCH ${b.dialect.node("r", "StrutRun", { run_id: "$id" })} RETURN r.ref_id AS ref`, { id: runId }))[0];

  it("a run that fails on the version a job just made: an error of the workflow, which that job caused; its trial is none", async () => {
    await launch("maker", { job: "job-1", input: {} });
    await strut.run("broken", {}, { trial: { case: "c1", claims: [] } } as never);
    await projectionsSettled(b);
    assert.deepEqual(await errors(), [], "a trial that fails is a test");
    await launch("broken", { input: {} });
    await launch("broken", { input: {} });
    const [e, ...rest] = await errors();
    assert.equal(rest.length, 0);
    assert.deepEqual([e!["title"], e!["error_place"], e!["seen_count"], e!["last_version"]], ["no shop <n>", "workflow:broken", 2, "v1"]);
    assert.deepEqual(await links("CAUSED"), [["job-1", "workflow:broken", "first version"]]);
  });

  it("a page's crash, sent through the page's own door", async () => {
    const app = await strut.app.request("/apps", { method: "POST", headers: auth, body: JSON.stringify({ name: "shop", files: { "app.yaml": "title: Shop\n", "src/App.tsx": 'export default function App() { return <p className="p-2">hi</p>; }\n' } }) });
    assert.equal(app.status, 201, await app.clone().text());
    await call("app/report-error", { message: "cart 9 has no total", stack: "Error: cart 9 has no total" });
    const e = await until(async () => (await errors()).find((x) => x["error_place"] === "app:shop"), "the crash as an error");
    assert.deepEqual([e["title"], e["seen_count"], e["last_version"]], ["cart <n> has no total", 1, "v1"]);
  });

  it("a crash while a journey plays is none: it plays on a copy of the server, which has no part of this graph", async () => {
    const before = await errors();
    const copy = await openCopy(
      { workspace: strut.workspace, apps: strut.apps, registry: () => strut.getRegistry(), request: async (path, init) => strut.app.request(path, { ...init, headers: auth }), kit: await kitForTests() },
      { journey: parseJourney("claim: The shop opens\nsteps:\n  - open: shop\n", "opens"), apps: [{ name: "shop" }], fixtures: root, recorder: await Recorder.open(join(root, "opens.json"), "free") },
    );
    try {
      const res = await copy.fetch(pageCall("app/report-error", { message: "cart 9 has no total" }), copy.persona("admin")!.actor);
      const text = await res.text();
      assert.ok(res.status === 200 && !text.includes('"isError":true'), text);
    } finally {
      await copy.close();
    }
    await projectionsSettled(b);
    assert.deepEqual(await errors(), before);
  });

  it("a page's call is a use of its version", async () => {
    const d = b.dialect;
    const version = async () => (await b.query(`MATCH ${d.node("v", "StrutAppVersion", { name: "$n" })} RETURN v.ref_id AS ref, v.first_used_at AS at`, { n: "shop" }))[0]!;
    // The crash above stamped it: cleared, so the call's own stamp shows.
    await b.nodes.update((await version())["ref"] as string, { remove: ["first_used_at"] });
    await call("app/state", {});
    await until(async () => (await version())["at"] ?? undefined, "the first use on the version");
  });

  it("a pull request's failed check, and the fix turn that turned it green", async () => {
    const pass = async () => {
      const res = await strut.app.request("/steps/job%2Fpr-checks/run", { method: "POST", headers: auth, body: JSON.stringify({ config: {} }) });
      assert.equal(res.status, 200, await res.clone().text());
      const body = (await res.json()) as { output?: unknown };
      return body.output ?? body;
    };
    await launch("job", { job: "j-7", input: { prompt: "make the fix" }, conversation: "ada/c-1", wake: true });
    pr = { sha: "aaaaaaa1", conclusion: "failure", at: new Date(Date.now() - 1000).toISOString() };
    assert.deepEqual(await pass(), { jobs: 1, sent: 1 });
    await until(async () => ((await readJobRecord(jobRoot(strut.dataDir, "j-7")))?.runs?.length === 2 ? true : undefined), "the fix turn");
    pr = { sha: "bbbbbbb2", conclusion: "success", at: new Date().toISOString() };
    await pass();
    await pass();
    const at = (rows: unknown[][]) => rows.filter((r) => r[1] === PR);
    assert.deepEqual((await errors()).find((e) => e["error_place"] === PR), { title: "build failed on acme/shop#7", error_place: PR, seen_count: 1, last_version: "aaaaaaa" });
    assert.deepEqual(at(await links("CAUSED")), [["j-7", PR, "check"], ["pr", PR, "check"]]);
    assert.deepEqual(at(await links("FIXED")), [["j-7", PR, "check"]]);
  });
});
