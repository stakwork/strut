/**
 * What went wrong, and what caused and fixed it (./errors.ts): one `Error`
 * per distinct error, from a failed run, a page's crash and a pull request's
 * failed check; no test makes one; each `CAUSED` and `FIXED` rule, with the
 * cases that write nothing; and everything twice. On each graph engine.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manifestSchema } from "../apps/manifest.js";
import { STEP_RUN_TOOL } from "../apps/tools.js";
import { appIdentity, lookRequest } from "../auth.js";
import type { RunEvent, RunSummary } from "../core.js";
import { createStrut, type Strut } from "../createStrut.js";
import type { JobView } from "../job-index.js";
import { jobRoot, readJobRecord, touchJob } from "../jobs.js";
import type { PullRequestStatus } from "../steps/lib/git/_forge.js";
import { openCopy } from "../journeys/copy.js";
import { parseJourney } from "../journeys/journey.js";
import { Recorder } from "../journeys/recorded.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { p256Key, p256Sign } from "../test-util/public-door.js";
import { TEST_HEADER } from "../tests.js";
import { FileWorkspaceStore } from "../workspace.js";
import type { GraphBackend } from "./backend.js";
import { CRASH_KEY, ERRORS_PER_PLACE, SAMPLE_MAX_CHARS, errorName, errorsSettled, noteChecks, noteCrash, noteRun, noteUse, stripMessage, type ChecksRead } from "./errors.js";
import { importFileWorkspace } from "./fs-import.js";
import { composeNodeKey } from "./node-writer.js";
import { ensureJobNode, jobNodeRef, projectRunOnce, projectRuns, projectionsSettled } from "./projector.js";
import { seedStrutDomain } from "./schema-seed.js";
import { getStrutSchema } from "./strut-schemas.js";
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
    same("GET https://api.example.com/v1/x?id=1 took 502 ms", "GET https://api.example.com/v1/y took 30 ms");
    same("no account for ada@example.com", "no account for ben.c@mail.example.org");
  });

  it("different words are different errors", () => {
    two("fetch failed", "fetch timed out");
    two("github/fetch-pr is not granted", "github/merge-pr is not granted");
    two("Unknown step \"foo\"", "Unknown workflow \"foo\"");
    two("can't open it because it isn't there", "can't close it because it isn't there");
  });

  it("an HTTP status is what an error is", () => {
    for (const [a, b] of [["HTTP 401", "HTTP 500"], ["HTTP/1.1 401 from the shop", "HTTP/1.1 500 from the shop"], ["Request failed with status code 404", "Request failed with status code 503"], ['{"status":401,"error":"no"}', '{"status":500,"error":"no"}'], ["status: 429.", "status: 502."]] as const) two(a, b);
    assert.equal(stripMessage("HTTP 503 after 12 tries"), "HTTP 503 after <n> tries");
    same("status 5001 of 9", "status 4002 of 8");
  });

  it("its first line that says something, whatever comes after", () => {
    same("Command failed: npm test\n12 passed, 3 failed\n  at a.ts", "Command failed: npm test\r\nout of memory");
    same("\n\n  ---\nit broke", "it broke");
    two("it broke\nhere", "it fell over\nhere");
    assert.equal(stripMessage(" \n--\n"), "");
  });

  it("a message of any length, of anything, is read at once", () => {
    const N = 400_000;
    const long = ["a1", "abcdef0123456789", "deadbeef", "a", "a-", "a.", "a/", "/a", "a/b.", "a@", "a@b.", "1.", "1", "\"", "'", " '", "“", "`", "{", "{\"", "{ ", "http", "status ", "a:", "://", "\\a", "~/", " ", "é", "\n", "{ {\"message\":\"/a/b", "{\"path\":[", "{\"message\":\"", "[{\"", "{\"status\":"].map((unit) => unit.repeat(N / unit.length));
    const t = performance.now();
    for (const m of long) stripMessage(m);
    const took = performance.now() - t;
    assert.ok(took < 1000, `${long.length} messages of ${N} characters took ${Math.round(took)} ms`);
  });

  it("a provider's JSON error keeps its words, and loses its ids and numbers", () => {
    const body = (type: string, id: string) => `400 {"type":"error","error":{"type":"${type}","message":"Try again in 12 s"},"request_id":"${id}"}`;
    same(body("overloaded_error", "req_011CUabCdEfGh1234"), body("overloaded_error", "req_042ZZxyQqWwEe9876"));
    two(body("overloaded_error", "req_011CUabCdEfGh1234"), body("invalid_request_error", "req_011CUabCdEfGh1234"));
  });

  it("JSON over many lines is told by its messages and what they are about", () => {
    const zod = (...path: (string | number)[]) => JSON.stringify([{ expected: "number", code: "invalid_type", path, message: "Invalid input: expected number, received undefined" }], null, 2);
    two(zod("total"), zod("email"));
    two(`Input validation failed: ${zod("total")}`, `Input validation failed: ${zod("email")}`);
    same(zod("items", 3, "name"), zod("items", 12, "name"));
    assert.equal(stripMessage(`Input validation failed: ${zod("total")}`), "Input validation failed: total: Invalid input: expected number, received undefined");
    const http = (message: string) => `HTTP 400: ${JSON.stringify({ error: { message, type: "bad_request" }, id: "req_011CUabCdEfGh1234" }, null, 2)}`;
    two(http("No such model"), http("No such key"));
    same(http('No customer named "Ann"'), http('No customer named "Ben"'));
    two('HTTP 400: {\n  "error": "not found"\n}', 'HTTP 400: {\n  "error": "not allowed"\n}');
    two(JSON.stringify([{ path: ["a"], message: "Required" }, { path: ["b"], message: "Required" }]), JSON.stringify([{ path: ["a"], message: "Required" }]));
    // Cut off, or only what a failed command printed.
    two(`${zod("total").slice(0, -20)}`, `${zod("email").slice(0, -20)}`);
    same(`Command failed: npm test\n${zod("total")}`, `Command failed: npm test\n${zod("email")}`);
  });

  it("cut on a whole character, with none that cannot be kept", () => {
    for (let n = 195; n < 202; n++) {
      const m = stripMessage(`${"x".repeat(n)}😀😀`);
      assert.ok(m.isWellFormed() && m.length <= 200, m);
    }
    assert.equal(stripMessage("a\ud83d b\0c"), "a b c");
  });

  it("is one short line, and stripping it again changes nothing", () => {
    assert.equal(stripMessage(`it broke: ${"word ".repeat(500)}`).length, 200);
    for (const m of ["open '/a/b' failed 3 times for req_011CUabCdEfGh1234", 'say "hi" to ada@example.com']) assert.equal(stripMessage(stripMessage(m)), stripMessage(m));
  });

  it("errorName uses title and falls back to error_key when title is empty or missing", () => {
    assert.equal(errorName("order <n> not found", "abc123"), "order <n> not found");
    assert.equal(errorName("", "abc123"), "abc123");
    assert.equal(errorName("   ", "abc123"), "abc123");
    assert.equal(errorName(undefined, "abc123"), "abc123");
  });
});

for (const tb of testBackends()) describe(`errors on ${tb.name}`, { skip: tb.skip }, () => {
  let b: GraphBackend;
  let ws: GraphWorkspaceStore;
  let root: string;
  before(async () => {
    b = await tb.open();
    await tb.wipe(b);
    await seedStrutDomain(b);
    root = await mkdtemp(join(tmpdir(), "strut-errors-"));
  });
  after(async () => {
    await tb.close(b);
    await rm(root, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await projectionsSettled(b);
    await tb.clear(b); // the schema stays: seeding it takes longer than any test here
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
  /** A use a day that worked, `n` of them from `from` on: by default, the
   *  last is seven full days after the first. */
  const daily = async (workflow: string, version: string, from: number, n = 8) => {
    for (let i = 0; i < n; i++) await ran(workflow, version, from + i * DAY);
  };
  let ids = 0;
  const ran = (workflow: string, version: string | undefined, at: number, message?: string, more: { stepType?: string; stack?: string; success?: boolean } = {}) => {
    const { stepType = "http", stack, success = !message } = more;
    return noteRun(b, { workflow, runId: `r${++ids}`, ...(version ? { version } : {}), success, startedAt: at, ...(message ? { failure: { stepType, path: `${workflow}/a`, message, ...(stack ? { stack } : {}), at } } : {}) }, jobRef);
  };

  const FIELDS = ["ref_id", "error_key", "name", "title", "error_kind", "error_place", "step_type", "error_message", "error_sample", "log_ref", "first_seen_at", "last_seen_at", "seen_count", "first_version", "last_version"];
  const errors = async () => {
    const d = b.dialect;
    const rows = await b.query(`MATCH ${d.node("e", "Error")} WHERE ${d.live("e")} RETURN ${d.project("e", FIELDS)} AS e ORDER BY e.first_seen_at, e.title`);
    return rows.map((r) => Object.fromEntries(Object.entries(r["e"] as Record<string, unknown>).filter(([, v]) => v != null))) as Array<Record<string, any>>;
  };
  /** `CAUSED` or `FIXED`, each as [who, the error, how, at]. */
  const links = async (edge: string) =>
    (await b.query(`MATCH ${anyNode(b, "s")}-[r:${edge}]->${anyNode(b, "e")} RETURN coalesce(s.artifact_id, s.job_id) AS by, e.title AS error, r.how AS how, r.at AS at ORDER BY by, error`)).map((r) => [r["by"], r["error"], r["how"], Number(r["at"])]);
  /** Each error's own dates of its links, and of its last change (epoch ms). */
  const dates = async () => {
    const d = b.dialect;
    const rows = await b.query(`MATCH ${d.node("e", "Error")} WHERE ${d.live("e")} RETURN e.caused_at AS caused, e.fixed_at AS fixed, e.updated_at AS changed ORDER BY e.title`);
    await new Promise((r) => setTimeout(r, 5)); // whatever is written next is later
    return rows.map((r) => ({ caused: r["caused"] == null ? null : Number(r["caused"]), fixed: r["fixed"] == null ? null : Number(r["fixed"]), changed: Number(r["changed"]) }));
  };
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
      const { ref_id: _, error_key: __, log_ref, ...kept } = e!;
      assert.deepEqual(kept, {
        name: "order <n> not found in <path>",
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

    it("another message and another workflow are other errors, another step type is not; a late report moves nothing back", async () => {
      for (const n of ["one", "two"]) await publish("workflow", n, 1, T0);
      await ran("one", undefined, T0 + HOUR, "it broke");
      await ran("one", undefined, T0, "it broke");
      await ran("one", undefined, T0, "it fell over");
      await ran("one", undefined, T0, "it broke", { stepType: "agent" });
      await ran("two", undefined, T0, "it broke");
      const all = await errors();
      assert.equal(all.length, 3);
      const first = all.find((e) => e["seen_count"] === 3)!;
      assert.deepEqual([first["last_seen_at"], first["first_seen_at"], first["step_type"]], [T0 + HOUR, T0 + HOUR, "http"]);
    });

    it("a place holds so many, and counts any other on one more, that no job caused or fixed", async () => {
      const word = (i: number) => String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26));
      const v1 = await publish("workflow", "orders", 1, T0, "maker");
      await ran("orders", v1, T0);
      for (let i = 0; i < ERRORS_PER_PLACE + 3; i++) await ran("orders", v1, T0 + 60 + i, `No customer named ${word(i)} smith`);
      const all = await errors();
      assert.equal(all.length, ERRORS_PER_PLACE + 1);
      const rest = all.find((e) => e["title"] === "Other errors")!;
      assert.deepEqual([rest["seen_count"], rest["error_sample"]], [3, `orders/a: No customer named ${word(ERRORS_PER_PLACE)} smith`]);
      await ran("orders", v1, T0 + HOUR, `No customer named ${word(3)} smith`);
      assert.equal((await errors()).find((e) => e["error_message"] === "No customer named ad smith")!["seen_count"], 2, "one it holds is still its own");
      const v2 = await publish("workflow", "orders", 2, T0 + 2 * HOUR, "maker");
      await daily("orders", v2, T0 + 2 * HOUR);
      for (const edge of ["CAUSED", "FIXED"]) {
        const who = await links(edge);
        assert.equal(who.length, ERRORS_PER_PLACE, edge);
        assert.ok(!who.some((l) => l[1] === "Other errors"), edge);
      }
      // One forgotten: the next new one has its own record, and may have been among the rest.
      await b.nodes.deleteNode(all[0]!["ref_id"], { reason: "test" });
      await b.nodes.deleteNode(all[1]!["ref_id"], { reason: "test" });
      await ran("orders", v2, T0 + 2 * HOUR + 60, "never seen, as far as anyone knows");
      assert.deepEqual((await links("CAUSED")).filter((l) => String(l[1]).startsWith("never seen")), []);
    });

    it("in a full place, a new error takes the place of the oldest seen once; that one, back again, has no cause", async () => {
      const word = (i: number) => String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26));
      const held = async () => new Set((await errors()).map((e) => e["title"]));
      const v1 = await publish("workflow", "orders", 1, T0 - 9 * DAY);
      await ran("orders", v1, T0 - 9 * DAY);
      for (let i = 0; i < ERRORS_PER_PLACE; i++) await ran("orders", v1, T0 - 8 * DAY + i, `No customer named ${word(i)} smith`);
      await ran("orders", v1, T0 - 7 * DAY, `No customer named ${word(0)} smith`);
      const v2 = await publish("workflow", "orders", 2, T0, "maker");
      await ran("orders", v2, T0);
      for (let i = 0; i < 20; i++) await ran("orders", v2, T0 + 60 + i, "checkout is gone");
      assert.equal((await errors()).find((e) => e["title"] === "checkout is gone")!["seen_count"], 20);
      assert.deepEqual(await links("CAUSED"), [["maker", "checkout is gone", "first version", T0 + 60]]);
      const now = await held();
      assert.deepEqual([now.size, now.has("No customer named aa smith"), now.has("No customer named ab smith"), now.has("No customer named ac smith")], [ERRORS_PER_PLACE, true, false, true]);
      await ran("orders", v2, T0 + HOUR, "No customer named ab smith");
      assert.deepEqual([(await held()).size, (await links("CAUSED")).length], [ERRORS_PER_PLACE, 1]);
    });

    it("a long message with an emoji on the cut is one error, and loses its fix when it is back", async () => {
      const message = `it broke ${"x".repeat(189)}😀 and more`;
      const v1 = await publish("workflow", "orders", 1, T0);
      for (let i = 0; i < 3; i++) await ran("orders", v1, T0 + i, message);
      assert.deepEqual((await errors()).map((e) => [e["seen_count"], e["error_message"]]), [[3, stripMessage(message)]]);
      const v2 = await publish("workflow", "orders", 2, T0 + HOUR, "fixer");
      await daily("orders", v2, T0 + HOUR);
      assert.equal((await links("FIXED")).length, 1);
      await ran("orders", v2, T0 + 9 * DAY, message);
      assert.deepEqual([(await links("FIXED")).length, (await errors()).length], [0, 1]);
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
      assert.deepEqual([node?.node_type, node?.properties["name"], node?.properties["seen_count"]], ["Error", "it broke", 1]);
      const near = await b.reader.neighbors(e!["ref_id"], { limit: 10 });
      const edges = near.edges.map((x) => [x.edge_type, x.properties?.["how"], x.properties?.["at"]]).sort();
      assert.deepEqual(edges, [["ABOUT", undefined, undefined], ["CAUSED", "first version", T0 + HOUR]]);
      assert.deepEqual((await b.reader.search({ q: "broke", types: ["Error"] })).nodes.map((n) => n.ref_id), [e!["ref_id"]], "found by its words");
    });

    it("name is populated from title on create, restore, and update, falling back to error_key when title is empty", async () => {
      const v1 = await publish("workflow", "orders", 1, T0, "maker");
      await ran("orders", v1, T0 + HOUR, "order 17 failed");
      let [e] = await errors();
      assert.equal(e!["name"], "order <n> failed");
      const key = e!["error_key"] as string;

      // Legacy Error node without name: updated sighting backfills name from title.
      await b.nodes.update(e!["ref_id"], { remove: ["name"] });
      assert.equal((await errors())[0]!["name"], undefined);
      await ran("orders", v1, T0 + 2 * HOUR, "order 18 failed");
      [e] = await errors();
      assert.equal(e!["name"], "order <n> failed");

      // Blank title on an existing Error node: update falls back to error_key.
      await b.nodes.update(e!["ref_id"], { set: { title: "   " }, remove: ["name"] });
      await ran("orders", v1, T0 + 3 * HOUR, "order 19 failed");
      [e] = await errors();
      assert.equal(e!["name"], key);

      // Update via used() (clearing open_seen_at / marking fixed) also preserves/backfills name.
      await b.nodes.update(e!["ref_id"], { set: { title: "order <n> failed" }, remove: ["name"] });
      const v2 = await publish("workflow", "orders", 2, T0 + 4 * HOUR, "fixer");
      await daily("orders", v2, T0 + 4 * HOUR);
      [e] = await errors();
      assert.equal(e!["name"], "order <n> failed");

      // Restored after soft-delete via writeAnew also populates name.
      await b.nodes.deleteNode(e!["ref_id"], { reason: "test" });
      await ran("orders", v2, T0 + 12 * DAY, "order 20 failed");
      [e] = await errors();
      assert.equal(e!["name"], "order <n> failed");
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

    it("a trial, a check's run, a run another run started, a cancelled one and one that is nobody's use of its app make none, and are no use", async () => {
      await publish("workflow", "orders", 1, T0);
      const store = new MemoryRunStore();
      await finished(store, "1", { trial: { case: "c", claims: [] } });
      await finished(store, "2", { origin: "verify" });
      await finished(store, "3", { parentRunId: "0" });
      await finished(store, "4", {}, { status: "cancelled", error: undefined } as Partial<RunSummary>);
      await finished(store, "5", { origin: "app", app: { name: "shop", version: "v1", use: false } });
      for (const id of ["1", "2", "3", "4", "5"]) await projectRunOnce(b, store, "orders", id);
      assert.equal(await nodeCount(b, "Error"), 0);
      assert.equal(await nodeCount(b, "StrutRun"), 5, "each is projected as before");
    });
  });

  describe("a page's crash", () => {
    const crash = async (store: MemoryRunStore, runId: string, version: string, message: string, at = T0) => {
      await store.finalize(CRASH_KEY, runId, { runId, workflow: CRASH_KEY, startedAt: iso(at), finishedAt: iso(at), durationMs: 1, status: "success", input: {}, actor: "ada", app: { name: "shop", version }, output: { ok: true, message, stack: `Error: ${message}\n  at App.tsx` } } as RunSummary);
      await noteCrash(b, store, runId, jobRef);
    };

    it("is an error of its app, at the version that crashed; a preview's, a trial's or a load test's is none", async () => {
      await publish("app", "shop", 1, T0);
      const store = new MemoryRunStore();
      await crash(store, "1", "v1", "order 7 has no total");
      await crash(store, "2", "v1", "order 8 has no total", T0 + 60);
      await crash(store, "3", "preview-0123456789ab", "half a page");
      await store.finalize(CRASH_KEY, "4", { ...(await store.getRunSummary(CRASH_KEY, "1"))!, runId: "4", trial: { case: "c", claims: [] } } as RunSummary);
      await noteCrash(b, store, "4", jobRef);
      // Nobody's use: strut's own look at the page.
      await store.finalize(CRASH_KEY, "5", { ...(await store.getRunSummary(CRASH_KEY, "1"))!, runId: "5", app: { name: "shop", version: "v1", use: false } } as RunSummary);
      await noteCrash(b, store, "5", jobRef);
      await noteCrash(b, store, "1", jobRef, (actor) => actor === "ada");
      await noteCrash(b, store, "no-such-run", jobRef);
      const [e, ...rest] = await errors();
      assert.equal(rest.length, 0);
      assert.deepEqual([e!["name"], e!["error_kind"], e!["error_place"], e!["seen_count"], e!["first_version"], e!["log_ref"]], ["order <n> has no total", "page", "app:shop", 2, "v1", `${CRASH_KEY}/1`]);
      assert.equal(e!["error_sample"], "Error: order 7 has no total\n  at App.tsx");
      assert.deepEqual(await about(), ["shop"]);
    });

    it("the job whose new version first crashed caused it; a week on a later version without it, that version's job fixed it", async () => {
      await publish("app", "shop", 1, T0, "maker");
      const store = new MemoryRunStore();
      await noteUse(b, { name: "shop", version: "v1" }, T0, jobRef);
      await crash(store, "1", "v1", "no total", T0 + HOUR);
      assert.deepEqual(await links("CAUSED"), [["maker", "no total", "first version", T0 + HOUR]]);
      // The page goes on calling: that says nothing of what crashed it.
      await noteUse(b, { name: "shop", version: "v1" }, T0 + 2 * HOUR, jobRef);
      await publish("app", "shop", 2, T0 + 25 * HOUR, "fixer");
      for (const day of [0, 1, 2, 4, 5, 7]) await noteUse(b, { name: "shop", version: "v2" }, T0 + 25 * HOUR + day * DAY, jobRef);
      assert.deepEqual(await links("FIXED"), [], "six days of use are not seven");
      await noteUse(b, { name: "shop", version: "v2" }, T0 + 25 * HOUR + 8 * DAY, jobRef);
      assert.deepEqual(await links("FIXED"), [["fixer", "no total", "stopped after", T0 + 25 * HOUR + 8 * DAY]]);
    });

    it("one the page had before this version, in a report kept since then, is not this version's", async () => {
      const store = new MemoryRunStore();
      await noteUse(b, { name: "shop", version: await publish("app", "shop", 1, T0 - 40 * DAY, "first") }, T0 - 40 * DAY, jobRef);
      const report = { runId: "old", workflow: CRASH_KEY, startedAt: iso(T0 - 9 * DAY), finishedAt: iso(T0 - 9 * DAY), durationMs: 1, status: "success", input: {}, app: { name: "shop", version: "v1" }, output: { ok: true, message: "order 3 has no total" } } as RunSummary;
      await store.finalize(CRASH_KEY, "old", report);
      await store.finalize(CRASH_KEY, "older", { ...report, runId: "older", app: { name: "other", version: "v1" }, output: { message: "order 3 has no name" } } as RunSummary);
      await publish("app", "shop", 2, T0, "maker");
      await noteUse(b, { name: "shop", version: "v2" }, T0, jobRef);
      await crash(store, "1", "v2", "order 7 has no total", T0 + 60);
      await crash(store, "2", "v2", "order 7 has no name", T0 + 90);
      assert.deepEqual(await links("CAUSED"), [["maker", "order <n> has no name", "first version", T0 + 90]], "another app's says nothing");
    });

    it("a tab still open on the version before is not people going back: only that version made live again is", async () => {
      for (const [name, back] of [["shop", false], ["till", true]] as const) {
        const use = (version: string, at: number) => noteUse(b, { name, version }, at, jobRef);
        const store = new MemoryRunStore();
        await use(await publish("app", name, 1, T0 - 5 * DAY, "first"), T0 - 5 * DAY);
        await use(await publish("app", name, 2, T0, "breaker"), T0);
        await store.finalize(CRASH_KEY, "1", { runId: "1", workflow: CRASH_KEY, startedAt: iso(T0 + 60), finishedAt: iso(T0 + 60), durationMs: 1, status: "success", input: {}, app: { name, version: "v2" }, output: { ok: true, message: "no total" } } as RunSummary);
        await noteCrash(b, store, "1", jobRef);
        if (back) await ws.setActiveAppVersion(name, "v1");
        await use("v1", T0 + 120);
        await publish("app", name, 3, T0 + HOUR, "mender");
        for (let day = 0; day < 12; day++) await use("v3", T0 + HOUR + day * DAY);
        assert.deepEqual((await links("FIXED")).map((l) => l[0]), ["mender"], name);
      }
    });
  });

  /** Another version of the step `shop/fetch`, and version `v<n>` of a workflow that uses it. */
  const step = async (at: number, job?: string) => {
    await ws.publishStep("shop/fetch", `export default { type: "shop/fetch", description: "at ${at}" };\n`, undefined, undefined, job ? { job, runId: "1" } : {});
    const [row] = await b.query(`MATCH ${b.dialect.node("v", "StrutStepVersion", { step_type: "$t" })} WHERE v.description CONTAINS $at OR v.source CONTAINS $at RETURN v.ref_id AS ref`, { t: "shop/fetch", at: `at ${at}` });
    await b.nodes.update(row!["ref"] as string, { set: { published_at: at } });
  };
  const using = async (name: string, at: number, n = 1, job = "maker") => {
    await ws.publishWorkflowByContent(name, `name: ${name}\nsteps:\n  - { id: a${n}, type: shop/fetch, config: {} }\n`, undefined, undefined, undefined, { job, runId: "1" });
    const [row] = await b.query(`MATCH ${b.dialect.node("v", "StrutWorkflowVersion", { name: "$n", version_label: "$label" })} RETURN v.ref_id AS ref, v.content_hash AS hash`, { n: name, label: `v${n}` });
    await b.nodes.update(row!["ref"] as string, { set: { published_at: at } });
    return row!["hash"] as string;
  };

  describe("what caused it: the first version", () => {
    it("the first sighting ever, within a day of the version's first use; or the failure is that first use, the day it was published", async () => {
      const v1 = await publish("workflow", "orders", 1, T0);
      await ran("orders", v1, T0);
      const v2 = await publish("workflow", "orders", 2, T0 + 5 * DAY, "maker");
      await ran("orders", v2, T0 + 5 * DAY + HOUR);
      await ran("orders", v2, T0 + 6 * DAY, "it broke");
      await ran("orders", v2, T0 + 6 * DAY + 1, "it broke");
      const v3 = await publish("workflow", "orders", 3, T0 + 9 * DAY, "other");
      await ran("orders", v3, T0 + 9 * DAY + HOUR, "it fell over");
      assert.deepEqual(await links("CAUSED"), [["maker", "it broke", "first version", T0 + 6 * DAY], ["other", "it fell over", "first version", T0 + 9 * DAY + HOUR]], "written once");
    });

    it("nothing: a day later, a version with no job, a job that is gone, an older version's run, or an error seen before", async () => {
      const v1 = await publish("workflow", "orders", 1, T0);
      await ran("orders", v1, T0);
      await ran("orders", v1, T0, "from before");
      const v2 = await publish("workflow", "orders", 2, T0 + 2 * DAY, "maker");
      await ran("orders", v2, T0 + 2 * DAY);
      await ran("orders", v2, T0 + 2 * DAY, "from before");
      await ran("orders", v1, T0 + 2 * DAY + 1, "on the old one");
      await ran("orders", v2, T0 + 3 * DAY + 1, "too late");
      gone.add("deleted");
      const v3 = await publish("workflow", "orders", 3, T0 + 5 * DAY, "deleted");
      await ran("orders", v3, T0 + 5 * DAY, "whose job is gone");
      gone.clear();
      await ran("orders", undefined, T0 + 5 * DAY, "of no known version");
      assert.equal((await errors()).length, 5);
      assert.deepEqual(await links("CAUSED"), []);
    });

    it("nothing: a failure is no version's first use, so an app live for months has none new", async () => {
      const store = new MemoryRunStore();
      const crash = async (id: string, message: string, at: number) => {
        await store.finalize(CRASH_KEY, id, { runId: id, workflow: CRASH_KEY, startedAt: iso(at), finishedAt: iso(at), durationMs: 1, status: "success", input: {}, app: { name: "shop", version: "v1" }, output: { ok: true, message } } as RunSummary);
        await noteCrash(b, store, id, jobRef);
      };
      await publish("app", "shop", 1, T0 - 90 * DAY, "maker");
      await crash("1", "no total", T0);
      await crash("2", "no name", T0 + HOUR);
      assert.equal((await errors()).length, 2);
      assert.deepEqual(await links("CAUSED"), []);
    });

    it("published on Friday, first used on Monday, broken a minute later: a cause; not when a step it uses changed on Saturday", async () => {
      const v1 = await publish("workflow", "orders", 1, T0 - 9 * DAY, "first");
      await ran("orders", v1, T0 - 9 * DAY);
      const v2 = await publish("workflow", "orders", 2, T0, "maker");
      await ran("orders", v2, T0 + 3 * DAY);
      await ran("orders", v2, T0 + 3 * DAY + 60, "it broke");
      assert.deepEqual(await links("CAUSED"), [["maker", "it broke", "first version", T0 + 3 * DAY + 60]]);
      // The failure is itself the first use, days after the publish: who knows since when.
      const b1 = await publish("workflow", "bills", 1, T0, "maker");
      await ran("bills", b1, T0 + 3 * DAY, "it broke");
      await step(T0 - 9 * DAY, "maker");
      const c1 = await using("carts", T0);
      await step(T0 + DAY, "other");
      await ran("carts", c1, T0 + 3 * DAY);
      await ran("carts", c1, T0 + 3 * DAY + 60, "it broke");
      assert.equal((await errors()).length, 3);
      assert.equal((await links("CAUSED")).length, 1);
    });

    it("nothing: a run from before this version failed the same way, before errors were kept", async () => {
      const failedAt = (workflow: string, id: string, at: number, message: string) => b.nodes.write({ type: "StrutRun", data: { run_id: id, workflow_name: workflow, run_status: "error", started_at: at, error_message: message } }, "upsert");
      await ran("orders", await publish("workflow", "orders", 1, T0 - 40 * DAY, "first"), T0 - 40 * DAY);
      for (const [i, message] of ["order 3 not found", "the shop is closed", "it broke\nat a.ts"].entries()) await failedAt("orders", `old-${i}`, T0 - (30 - i) * DAY, message);
      await failedAt("bills", "old-9", T0 - DAY, "no total");
      const v2 = await publish("workflow", "orders", 2, T0, "maker");
      await ran("orders", v2, T0);
      await failedAt("orders", "new-1", T0 + 30, "no total");
      for (const message of ["order 7 not found", "it broke", "no total"]) await ran("orders", v2, T0 + 60, message);
      assert.equal((await errors()).length, 3);
      assert.deepEqual(await links("CAUSED"), [["maker", "no total", "first version", T0 + 60]], "another workflow's, or one of this version's own, says nothing");
    });

    it("nothing: another job's version came the same day, or came before it and was never used", async () => {
      const v1 = await publish("workflow", "orders", 1, T0, "one");
      await ran("orders", v1, T0 + 60);
      const v2 = await publish("workflow", "orders", 2, T0 + 600, "docs");
      await ran("orders", v2, T0 + 660);
      await ran("orders", v2, T0 + 700, "it broke");
      const b1 = await publish("workflow", "bills", 1, T0 - 9 * DAY, "one");
      await ran("bills", b1, T0 - 9 * DAY);
      await publish("workflow", "bills", 2, T0 - 5 * DAY, "two");
      const b3 = await publish("workflow", "bills", 3, T0, "docs");
      await ran("bills", b3, T0, "it broke");
      assert.deepEqual(await links("CAUSED"), []);
      // The same job's own versions are no doubt.
      const c1 = await publish("workflow", "carts", 1, T0, "one");
      await ran("carts", c1, T0);
      const c2 = await publish("workflow", "carts", 2, T0 + 600, "one");
      await ran("carts", c2, T0 + 700, "it broke");
      assert.deepEqual(await links("CAUSED"), [["one", "it broke", "first version", T0 + 700]]);
    });

    it("nothing: a step or a workflow it uses changed that day, by another job's hand", async () => {
      await step(T0, "other");
      await ran("orders", await using("orders", T0 + HOUR), T0 + 2 * HOUR, "it broke");
      assert.deepEqual(await links("CAUSED"), []);
      await ran("bills", await using("bills", T0 + 3 * DAY), T0 + 3 * DAY, "it broke");
      await step(T0 + 6 * DAY, "maker");
      await ran("carts", await using("carts", T0 + 6 * DAY), T0 + 6 * DAY, "it fell over");
      assert.deepEqual((await links("CAUSED")).map((l) => [l[0], l[3]]), [["maker", T0 + 3 * DAY], ["maker", T0 + 6 * DAY]], "one from days before, or its own, is no doubt");
    });

    it("nothing: the same failure from another step is the same error", async () => {
      const v1 = await publish("workflow", "orders", 1, T0);
      await ran("orders", v1, T0);
      await ran("orders", v1, T0 + 3 * DAY, "rate limited", { stepType: "http" });
      const v2 = await publish("workflow", "orders", 2, T0 + 3 * DAY + HOUR, "maker");
      await ran("orders", v2, T0 + 3 * DAY + HOUR);
      await ran("orders", v2, T0 + 3 * DAY + 2 * HOUR, "rate limited", { stepType: "shop/fetch" });
      await daily("orders", v2, T0 + 4 * DAY);
      assert.deepEqual((await errors()).map((e) => [e["seen_count"], e["step_type"]]), [[2, "http"]]);
      assert.deepEqual([await links("CAUSED"), await links("FIXED")], [[], []]);
    });

    it("nothing: one a person deleted, back again", async () => {
      const v1 = await publish("workflow", "orders", 1, T0, "maker");
      await ran("orders", v1, T0);
      await ran("orders", v1, T0 + 60, "it broke");
      assert.equal((await dates())[0]!.caused, T0 + 60);
      for (const [version, label, at] of [[v1, "v1", T0 + 120], [undefined, undefined, T0 + 180]] as const) {
        await b.nodes.deleteNode((await errors())[0]!["ref_id"], { reason: "test" });
        await ran("orders", version, at, "it broke");
        const [back, ...rest] = await errors();
        assert.deepEqual([rest.length, back!["seen_count"], back!["first_version"], back!["last_version"]], [0, 1, label, label], "nothing of the old one");
        assert.deepEqual([await links("CAUSED"), (await dates())[0]!.caused], [[], null]);
      }
    });

    it("nothing: people went back to a version that was there before, whoever made both, and whether the later one worked or only failed", async () => {
      for (const [name, how] of [["worked", undefined], ["failed", "the later one broke"], ["unused", null]] as const) {
        const v1 = await publish("workflow", name, 1, T0, "maker");
        await ran(name, v1, T0);
        const v2 = await publish("workflow", name, 2, T0 + HOUR, "maker");
        if (how !== null) await ran(name, v2, T0 + HOUR, how);
        await ws.setActiveVersion(name, "v1");
        await ran(name, v1, T0 + 2 * HOUR, `${name}: the first broke`);
      }
      assert.deepEqual((await links("CAUSED")).map((l) => l[1]).sort(), ["the later one broke", "unused: the first broke"], "one nobody used is no going back");
    });

    it("nothing: a job's version that was deleted, and published again by a person", async () => {
      for (const kind of ["workflow", "app"] as const) {
        const name = `back-${kind}`;
        const use = (v: string, at: number) => (kind === "app" ? noteUse(b, { name, version: v }, at, jobRef) : ran(name, v, at));
        await use(await publish(kind, name, 1, T0, "maker"), T0);
        await (kind === "app" ? ws.deleteApp(name) : ws.deleteWorkflow(name));
        const v1 = await publish(kind, name, 1, T0 + 3 * HOUR);
        await use(v1, T0 + 3 * HOUR);
        if (kind === "app") {
          const store = new MemoryRunStore();
          await store.finalize(CRASH_KEY, "1", { runId: "1", workflow: CRASH_KEY, startedAt: iso(T0 + 4 * HOUR), finishedAt: iso(T0 + 4 * HOUR), durationMs: 0, status: "success", input: {}, output: { message: "it broke" }, app: { name, version: v1 } } as unknown as RunSummary);
          await noteCrash(b, store, "1", jobRef);
        } else await ran(name, v1, T0 + 4 * HOUR, "it broke");
      }
      assert.equal((await errors()).length, 2);
      assert.deepEqual(await links("CAUSED"), []);
    });

    it("an imported version's job is read from the version, which no link leads to; one from long ago is not new today", async () => {
      const dir = join(root, "files");
      const fs = new FileWorkspaceStore(dir);
      for (const [name, at] of [["fresh", T0], ["old", T0 - 30 * DAY]] as const) {
        await fs.publishWorkflowByContent(name, flow(name, "m1"), undefined, undefined, undefined, { actor: "ann", job: "maker", runId: "1", publishedAt: iso(at) });
      }
      const report = await importFileWorkspace(dir, ws);
      assert.equal(report.status, "imported", report.error);
      assert.equal(await b.query(`MATCH ${anyNode(b, "a")}-[r:PUBLISHED]->${anyNode(b, "v")} RETURN count(r) AS n`).then((r) => Number(r[0]!["n"])), 0);
      for (const name of ["fresh", "old"]) await ran(name, (await ws.getWorkflowMetadata(name))!.versions["v1"]!.hash, T0 + HOUR, `${name} broke`);
      assert.deepEqual((await links("CAUSED")).map((l) => [l[0], l[1]]), [["maker", "fresh broke"]]);
    });

    it("a version keeps its earliest use that worked, and its first days of use", async () => {
      const v1 = await publish("workflow", "orders", 1, T0);
      const kept = async () => {
        const [r] = await b.query(`MATCH ${b.dialect.node("v", "StrutWorkflowVersion", { name: "$n" })} RETURN v.first_used_at AS at, v.used_days AS days`, { n: "orders" });
        return [r!["at"] ?? null, r!["days"] ?? null];
      };
      await ran("orders", v1, T0 + 60, "it broke");
      await ran("orders", v1, T0 + 60, undefined, { success: false });
      assert.deepEqual(await kept(), [null, null], "a failure, or a run stopped by hand, is no use");
      await ran("orders", v1, T0 + HOUR);
      await ran("orders", v1, T0 + 2 * HOUR);
      await ran("orders", v1, T0 + 120);
      assert.deepEqual(await kept(), [T0 + 120, ["2026-12-01"]]);
      await daily("orders", v1, T0 + DAY, 7);
      assert.deepEqual(await kept(), [T0 + 120, ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"]]);
    });
  });

  describe("what fixed it: it stopped after a later version", () => {
    /** An error of v1, live for days, last seen at T0. */
    const broken = async () => {
      const v1 = await publish("workflow", "orders", 1, T0 - 5 * DAY);
      await ran("orders", v1, T0 - 5 * DAY);
      await ran("orders", v1, T0, "it broke");
      return v1;
    };

    it("the first later version to be used, once a later one had seven days of use; once, whatever runs after", async () => {
      await broken();
      const v2 = await publish("workflow", "orders", 2, T0 + HOUR, "fixer");
      await ran("orders", v2, T0 + 2 * HOUR);
      const v3 = await publish("workflow", "orders", 3, T0 + 3 * DAY, "later");
      await daily("orders", v3, T0 + 3 * DAY, 5);
      assert.deepEqual(await links("FIXED"), []);
      await ran("orders", v3, T0 + 30 * DAY);
      await ran("orders", v3, T0 + 31 * DAY);
      assert.deepEqual(await links("FIXED"), [["fixer", "it broke", "stopped after", T0 + 30 * DAY]], "days in use, however far apart");
    });

    it("another job's mend, the same day it broke", async () => {
      const v1 = await publish("workflow", "orders", 1, T0 - 5 * DAY, "first");
      await ran("orders", v1, T0 - 5 * DAY);
      const v2 = await publish("workflow", "orders", 2, T0, "breaker");
      await ran("orders", v2, T0);
      await ran("orders", v2, T0 + 60, "it broke");
      // Someone still on the one before: it is not live again.
      await ran("orders", v1, T0 + HOUR);
      const v3 = await publish("workflow", "orders", 3, T0 + 2 * HOUR, "mender");
      await daily("orders", v3, T0 + 2 * HOUR, 12);
      assert.deepEqual(await links("CAUSED"), [["breaker", "it broke", "first version", T0 + 60]]);
      assert.deepEqual(await links("FIXED"), [["mender", "it broke", "stopped after", T0 + 2 * HOUR + 7 * DAY]]);
    });

    it("a nightly run's, whose next one comes a day later or a little more; not one last seen two days before", async () => {
      for (const [name, after] of [["orders", DAY], ["bills", DAY + 1], ["carts", 1.5 * DAY], ["dues", 1.5 * DAY + 1]] as const) {
        const v1 = await publish("workflow", name, 1, T0 - 5 * DAY);
        await ran(name, v1, T0 - 5 * DAY);
        await ran(name, v1, T0, `${name} broke`);
        const v2 = await publish("workflow", name, 2, T0 + 8 * HOUR, "fixer");
        await daily(name, v2, T0 + after);
      }
      assert.deepEqual((await links("FIXED")).map((l) => l[1]), ["bills broke", "carts broke", "orders broke"]);
    });

    it("seven days are seven full ones, not seven dates", async () => {
      await broken();
      const midnight = Date.UTC(2026, 11, 3) / 1000;
      const v2 = await publish("workflow", "orders", 2, T0 + HOUR, "fixer");
      // From 23:59 on the 1st to 00:01 on the 7th: seven dates, five days and two minutes.
      await ran("orders", v2, midnight - DAY - 60);
      for (let i = 0; i < 5; i++) await ran("orders", v2, midnight - DAY + 60 + i * DAY);
      await ran("orders", v2, midnight + 4 * DAY + 60);
      await ran("orders", v2, midnight - DAY - 60 + 7 * DAY - 1);
      assert.deepEqual(await links("FIXED"), []);
      await ran("orders", v2, midnight - DAY - 60 + 7 * DAY);
      assert.deepEqual((await links("FIXED")).map((l) => l[0]), ["fixer"]);
    });

    it("nothing: it stopped by itself, before the next version came or while both were in use", async () => {
      const v1 = await broken();
      for (let i = 1; i < 6; i++) await ran("orders", v1, T0 + i * HOUR);
      const v2 = await publish("workflow", "orders", 2, T0 + 6 * HOUR, "docs");
      await daily("orders", v2, T0 + 6 * HOUR, 12);
      const b1 = await publish("workflow", "bills", 1, T0 - 5 * DAY);
      await ran("bills", b1, T0 - 5 * DAY);
      await ran("bills", b1, T0, "it broke");
      const b2 = await publish("workflow", "bills", 2, T0 + HOUR, "docs");
      await ran("bills", b2, T0 + HOUR);
      await ran("bills", b1, T0 + 2 * HOUR);
      await daily("bills", b2, T0 + DAY, 12);
      assert.deepEqual(await links("FIXED"), []);
    });

    it("nothing: one that comes every ten days, quiet for no longer than that when another job's version came", async () => {
      const v1 = await publish("workflow", "orders", 1, T0 - 50 * DAY);
      await ran("orders", v1, T0 - 50 * DAY);
      for (const day of [-40, -30, -20, -10, 0]) await ran("orders", v1, T0 + day * DAY, "it broke");
      const v2 = await publish("workflow", "orders", 2, T0 + HOUR, "docs");
      await daily("orders", v2, T0 + HOUR, 3);
      const v3 = await publish("workflow", "orders", 3, T0 + 3 * DAY, "mender");
      await daily("orders", v3, T0 + 3 * DAY, 20);
      assert.deepEqual(await links("FIXED"), []);
      // With no other to doubt, it is fixed once quiet for longer than it ever was.
      for (const day of [-40, -30, -20, -10, 0]) await ran("bills", day === -40 ? await publish("workflow", "bills", 1, T0 - 50 * DAY) : (await ws.getWorkflowMetadata("bills"))!.versions["v1"]!.hash, T0 + day * DAY, "it broke");
      const b2 = await publish("workflow", "bills", 2, T0 + HOUR, "fixer");
      await daily("bills", b2, T0 + HOUR, 11);
      assert.deepEqual(await links("FIXED"), []);
      await ran("bills", b2, T0 + 11 * DAY + HOUR);
      assert.deepEqual((await links("FIXED")).map((l) => [l[0], l[3]]), [["fixer", T0 + 11 * DAY + HOUR]]);
    });

    it("one read a clean run tells there is no error it may have ended, however many there are", async () => {
      await broken();
      const word = (i: number) => String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26));
      const v2 = await publish("workflow", "orders", 2, T0 + HOUR);
      for (let i = 1; i < ERRORS_PER_PLACE; i++) await ran("orders", v2, T0 + HOUR + i, `No customer named ${word(i)} smith`);
      const v3 = await publish("workflow", "orders", 3, T0 + 2 * HOUR);
      await ran("orders", v3, T0 + 2 * HOUR);
      const query = b.query;
      let reads = 0;
      b.query = (...args) => (reads++, query.apply(b, args));
      try {
        await ran("orders", v3, T0 + 3 * HOUR);
      } finally {
        b.query = query;
      }
      assert.equal(reads, 2, "its version, and the open errors");
    });

    it("nothing: a step it uses changed too, by another job's hand, since the error was last seen", async () => {
      await step(T0 - 20 * DAY, "maker");
      for (const [name, at] of [["orders", T0], ["bills", T0 + 9 * DAY]] as const) {
        const v1 = await using(name, at - 5 * DAY);
        await ran(name, v1, at - 5 * DAY);
        await ran(name, v1, at, "it broke");
        const v2 = await using(name, at + 3 * HOUR, 2, "fixer");
        if (name === "orders") await step(at + HOUR, "other");
        await daily(name, v2, at + 3 * HOUR);
      }
      assert.deepEqual((await links("FIXED")).map((l) => [l[0], l[3]]), [["fixer", T0 + 9 * DAY + 3 * HOUR + 7 * DAY]], "the second time, it had changed long before");
    });

    it("nothing: a one-off error, long over when the next version came", async () => {
      const v1 = await broken();
      await daily("orders", v1, T0 + DAY, 3);
      const v2 = await publish("workflow", "orders", 2, T0 + 4 * DAY, "unrelated");
      await daily("orders", v2, T0 + 4 * DAY);
      assert.deepEqual(await links("FIXED"), []);
    });

    it("the newest version it was seen in, whichever saw it last: the job that broke it did not mend it", async () => {
      const v1 = await publish("workflow", "orders", 1, T0 - 5 * DAY, "first");
      await ran("orders", v1, T0 - 5 * DAY);
      const v2 = await publish("workflow", "orders", 2, T0, "breaker");
      await ran("orders", v2, T0);
      await ran("orders", v2, T0 + HOUR, "it broke");
      await ran("orders", v1, T0 + 40 * HOUR, "it broke");
      const v3 = await publish("workflow", "orders", 3, T0 + 41 * HOUR, "mender");
      await daily("orders", v3, T0 + 41 * HOUR);
      assert.deepEqual(await links("CAUSED"), [["breaker", "it broke", "first version", T0 + HOUR]]);
      assert.deepEqual((await links("FIXED")).map((l) => l[0]), ["mender"]);
    });

    it("nothing: people went back to the version before, for weeks or for an hour, and another came after", async () => {
      for (const [name, days, then] of [["orders", 2, 30 * DAY], ["bills", 1, 2 * DAY + 5 * HOUR]] as const) {
        const v1 = await publish("workflow", name, 1, T0 - 5 * DAY, "first");
        await ran(name, v1, T0 - 5 * DAY);
        const v2 = await publish("workflow", name, 2, T0, "breaker");
        await ran(name, v2, T0);
        await ran(name, v2, T0 + HOUR, "it broke");
        await ran(name, v2, T0 + 2 * DAY, "it broke");
        await ws.setActiveVersion(name, "v1");
        await daily(name, v1, T0 + 2 * DAY + HOUR, days);
        const v3 = await publish("workflow", name, 3, T0 + then, "unrelated");
        await daily(name, v3, T0 + then);
      }
      assert.deepEqual((await links("CAUSED")).map((l) => l[0]), ["breaker", "breaker"]);
      assert.deepEqual(await links("FIXED"), []);
    });

    it("nothing: seen after it, in a version nobody knows", async () => {
      await broken();
      const v2 = await publish("workflow", "orders", 2, T0 + HOUR, "fixer");
      await ran("orders", v2, T0 + HOUR);
      await ran("orders", "no-such-hash", T0 + 5 * HOUR, "it broke");
      await daily("orders", v2, T0 + DAY);
      assert.deepEqual(await links("FIXED"), []);
    });

    it("nothing: a week went by and nobody used it, it ran but failed otherwise, or only the old one ran", async () => {
      const v1 = await broken();
      const v2 = await publish("workflow", "orders", 2, T0 + 2 * HOUR, "fixer");
      await ran("orders", v2, T0 + 2 * HOUR);
      await ran("orders", v2, T0 + 40 * DAY);
      for (let i = 0; i < 5; i++) {
        await ran("orders", v2, T0 + (41 + i) * DAY, "something else broke");
        await ran("orders", v2, T0 + (41 + i) * DAY, undefined, { success: false });
        await ran("orders", v1, T0 + (41 + i) * DAY);
      }
      assert.deepEqual(await links("FIXED"), []);
    });

    it("nothing: no job made it, or another's version came the same day or in between", async () => {
      const plans: Array<[name: string, versions: Array<[at: number, job: string | undefined, used?: false]>]> = [
        ["by-hand", [[HOUR, undefined], [3 * DAY, "fixer"]]],
        ["same-day", [[HOUR, "one"], [5 * HOUR, "two"]]],
        ["in-between", [[600, "one", false], [HOUR, "two"]]],
      ];
      for (const [name, versions] of plans) {
        const v1 = await publish("workflow", name, 1, T0 - 5 * DAY);
        await ran(name, v1, T0 - 5 * DAY);
        await ran(name, v1, T0, "it broke");
        let last = v1;
        for (const [i, [at, job, use]] of versions.entries()) {
          last = await publish("workflow", name, i + 2, T0 + at, job);
          if (use !== false) await ran(name, last, T0 + at);
        }
        await daily(name, last, T0 + 4 * DAY);
      }
      assert.deepEqual(await links("FIXED"), []);
    });

    it("seen again, it loses its fix, and a later one gets its own, the same job's too", async () => {
      await broken();
      const v2 = await publish("workflow", "orders", 2, T0 + HOUR, "fixer");
      await daily("orders", v2, T0 + HOUR);
      assert.deepEqual((await links("FIXED")).map((l) => [l[0], l[3]]), [["fixer", T0 + HOUR + 7 * DAY]]);
      await ran("orders", v2, T0 + 9 * DAY, "it broke");
      assert.deepEqual(await links("FIXED"), []);
      const v3 = await publish("workflow", "orders", 3, T0 + 9 * DAY + HOUR, "fixer");
      await daily("orders", v3, T0 + 9 * DAY + HOUR, 11);
      const [e] = await errors();
      assert.deepEqual([e!["seen_count"], e!["last_seen_at"]], [2, T0 + 9 * DAY]);
      assert.deepEqual(await links("FIXED"), [["fixer", "it broke", "stopped after", T0 + 9 * DAY + HOUR + 10 * DAY]], "quiet for longer than the nine days it was before");
    });

    it("the error itself changes with its cause and its fix: seen on day one and fixed on day eight, it reads as changed on day eight", async () => {
      const v1 = await publish("workflow", "orders", 1, T0, "breaker");
      await ran("orders", v1, T0);
      await ran("orders", v1, T0 + HOUR, "it broke");
      await ran("orders", v1, T0 + 8 * HOUR, "it broke");
      const [one] = await dates();
      assert.deepEqual([one!.caused, one!.fixed], [T0 + HOUR, null]);
      const v2 = await publish("workflow", "orders", 2, T0 + 10 * HOUR, "fixer");
      await daily("orders", v2, T0 + 10 * HOUR, 7);
      assert.deepEqual(await dates(), [one], "days that only went by change nothing");
      const eighth = T0 + 10 * HOUR + 7 * DAY;
      assert.equal(new Date(eighth * 1000).getUTCDate() - new Date(T0 * 1000).getUTCDate(), 7);
      await ran("orders", v2, eighth);
      const [fixed] = await dates();
      assert.deepEqual([fixed!.caused, fixed!.fixed], [T0 + HOUR, eighth]);
      assert.ok(fixed!.changed > one!.changed);
      await ran("orders", v2, eighth + DAY);
      assert.deepEqual(await dates(), [fixed], "fixed once");
      await ran("orders", v2, eighth + 2 * DAY, "it broke");
      const [again] = await dates();
      assert.deepEqual([again!.caused, again!.fixed], [T0 + HOUR, null], "seen again: no longer fixed");
      assert.ok(again!.changed > fixed!.changed);
    });

    it("nothing: the version before live again, under its own name or as a new one", async () => {
      for (const name of ["orders", "bills"]) {
        const v1 = await publish("workflow", name, 1, T0 - 5 * DAY, "first");
        await ran(name, v1, T0 - 5 * DAY);
        const v2 = await publish("workflow", name, 2, T0, "breaker");
        await ran(name, v2, T0 + HOUR, "it broke");
        if (name === "orders") await ws.setActiveVersion(name, "v1");
        else await ws.publishWorkflow(name, "v3", (await ws.getWorkflowSource(name, "v1"))!, undefined, undefined, undefined, { job: "another", runId: "9" });
        await daily(name, v1, T0 + 2 * HOUR, 9);
      }
      assert.deepEqual((await links("CAUSED")).map((l) => l[0]), ["breaker", "breaker"]);
      assert.deepEqual(await links("FIXED"), []);
    });

    it("nothing: the workflow was deleted, and another made under its name", async () => {
      await broken();
      await ws.deleteWorkflow("orders");
      const v1 = await publish("workflow", "orders", 1, T0 + HOUR, "remaker");
      await ran("orders", v1, T0 + HOUR);
      const v2 = await publish("workflow", "orders", 2, T0 + 2 * HOUR, "remaker");
      await daily("orders", v2, T0 + 2 * HOUR);
      assert.deepEqual(await links("FIXED"), []);
    });

    it("an old tab that still has it after the fix does not hide the fix for good", async () => {
      const v1 = await broken();
      const v2 = await publish("workflow", "orders", 2, T0 + HOUR, "fixer");
      await daily("orders", v2, T0 + HOUR, 3);
      await ran("orders", v1, T0 + 3 * DAY, "it broke");
      await daily("orders", v2, T0 + 4 * DAY, 5);
      assert.deepEqual((await links("FIXED")).map((l) => l[0]), ["fixer"]);
    });
  });

  describe("a pull request's checks", () => {
    type Check = [name: string, status: "failed" | "running" | "passed" | "skipped", at?: number];
    const read = async (sha: string, checks: Check[], over: { job?: string; state?: PullRequestStatus["state"]; made?: Record<string, { at: number; fixing: boolean }> } = {}) => {
      const counts = { passed: 0, failed: 0, running: 0, skipped: 0, total: checks.length };
      for (const [, s] of checks) counts[s]++;
      const status = {
        url: PR, repo: "acme/shop", number: 7, title: "Fix it", state: over.state ?? "open", head: "fix", base: "main", headSha: sha, mergeable: true, counts,
        checks: checks.map(([name, s, at]) => ({ name, status: s, url: `https://ci.example.com/${name}`, ...(at ? { finishedAt: iso(at) } : {}) })),
      } as PullRequestStatus;
      await noteChecks(b, { job: over.job ?? "j1", artifact: "pr", status, made: async (job) => over.made?.[job] } satisfies ChecksRead, jobRef);
    };
    /** A run of the job, from `at` on, ended with the pull request among its artifacts. */
    const delivered = async (job: string, at: number) => {
      await ensureJobNode(b, jobs, job);
      const run = await b.nodes.write({ type: "StrutRun", data: { run_id: `run-${job}`, workflow_name: "job", run_status: "success", started_at: at } }, "upsert");
      const pr = await b.reader.getNodeByKey("StrutArtifact", composeNodeKey(getStrutSchema("StrutArtifact")!, { job_id: job, artifact_id: "pr" }));
      await b.edges.write({ edge: "DELIVERED", source_ref_id: run.ref_id, target_ref_id: pr!.ref_id });
    };
    /** `job` made the commit, at `at`; in its fix turn. */
    const made = (job: string, at: number, fixing = false) => ({ made: { [job]: { at, fixing } } });
    const [A, B, C] = ["aaaaaaa1111", "bbbbbbb2222", "ccccccc3333"] as const;
    beforeEach(() => delivered("j1", T0 - HOUR));

    it("a failed check is an error of the pull request, which it and the job that made the commit caused; read again, it is the same failure", async () => {
      const failing: Check[] = [["build", "failed", T0], ["lint", "passed", T0], ["test (1/2)", "failed", T0 + 5], ["test (2/2)", "failed", T0 + 9]];
      // One shard passing is not the check passing.
      const shard: Check[] = [["build", "failed", T0], ["test (1/2)", "passed", T0 + 5], ["test (2/2)", "failed", T0 + 9]];
      for (const checks of [failing, failing, shard, shard]) await read(A, checks, made("j1", T0 - 60));
      const all = await errors();
      assert.deepEqual(all.map((e) => [e["name"], e["title"], e["error_kind"], e["error_place"], e["error_message"], e["seen_count"], e["last_seen_at"], e["last_version"]]), [
        ["build failed on acme/shop#7", "build failed on acme/shop#7", "check", PR, "build failed", 1, T0, "aaaaaaa"],
        ["test (2/2) failed on acme/shop#7", "test (2/2) failed on acme/shop#7", "check", PR, "test (<n>/<n>) failed", 1, T0 + 9, "aaaaaaa"],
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

    it("the pull request alone, when the job did not make the commit that failed, or nothing says who delivered it first", async () => {
      await read(A, [["build", "failed", T0]]);
      assert.deepEqual((await links("CAUSED")).map((l) => l[0]), ["pr"]);
      await delivered("j2", T0 - HOUR);
      await read(B, [["lint", "failed", T0]], { made: { j1: { at: T0, fixing: false }, j2: { at: T0, fixing: false } } });
      assert.deepEqual((await links("CAUSED")).map((l) => l[0]), ["pr", "pr"], "two at once");
    });

    it("a job that only lists the pull request is never blamed, even read first", async () => {
      await delivered("j2", T0 - 60);
      const both = { made: { j1: { at: T0 - HOUR, fixing: false }, j2: { at: T0 - HOUR, fixing: false } } };
      await read(A, [["build", "failed", T0]], { ...both, job: "j2" });
      await read(A, [["build", "failed", T0]], { ...both, job: "j1" });
      assert.deepEqual((await links("CAUSED")).map((l) => l[0]), ["j1", "pr"]);
      assert.equal((await errors())[0]!["seen_count"], 1, "one failure, whoever's read");
    });

    it("failed again on a new commit, or by a re-run, is seen again; the links stay as they were", async () => {
      await read(A, [["build", "failed", T0]], made("j1", T0 - 60));
      await read(A, [["build", "failed", T0 + 60]], made("j1", T0 - 60));
      await read(B, [["build", "failed", T0 + 90]], made("j1", T0 + 70));
      const [e] = await errors();
      assert.deepEqual([e!["seen_count"], e!["first_version"], e!["last_version"], e!["last_seen_at"]], [3, "aaaaaaa", "bbbbbbb", T0 + 90]);
      assert.deepEqual((await links("CAUSED")).map((l) => [l[0], l[3]]), [["j1", T0], ["pr", T0]]);
    });

    it("failing already on a commit that was not the job's, it is not the job's when it fails on its next", async () => {
      await read(A, [["build", "failed", T0]]);
      await read(B, [["build", "failed", T0 + 90], ["lint", "failed", T0 + 90]], made("j1", T0 + 70));
      assert.deepEqual((await links("CAUSED")).map((l) => [l[0], l[1]]), [["j1", "lint failed on acme/shop#7"], ["pr", "build failed on acme/shop#7"], ["pr", "lint failed on acme/shop#7"]]);
    });

    it("a check with no time is one failure a commit", async () => {
      for (const sha of [A, A, B, B]) await read(sha, [["build", "failed"]]);
      assert.deepEqual((await errors()).map((e) => e["seen_count"]), [2]);
    });

    it("a flake: the same commit passes on a re-run, beside a check that fails or not: nobody caused it, and no later commit fixed it", async () => {
      await read(A, [["build", "failed", T0], ["lint", "failed", T0]], made("j1", T0 - 60));
      assert.equal((await links("CAUSED")).length, 4);
      await read(A, [["build", "passed", T0 + 60], ["lint", "failed", T0]], made("j1", T0 - 60));
      assert.deepEqual((await links("CAUSED")).map((l) => l[1]), ["lint failed on acme/shop#7", "lint failed on acme/shop#7"]);
      assert.deepEqual((await dates()).map((x) => x.caused), [null, T0], "nor does the record say it has one");
      await read(A, [["build", "failed", T0 + 90], ["lint", "failed", T0]], made("j1", T0 - 60));
      assert.equal((await links("CAUSED")).length, 2, "failing once more, that commit's is still a flake");
      await read(B, [["build", "passed", T0 + 200], ["lint", "passed", T0 + 200]], made("j1", T0 + 100, true));
      assert.deepEqual((await links("FIXED")).map((l) => [l[0], l[1]]), [["j1", "lint failed on acme/shop#7"]]);
      await read(C, [["build", "failed", T0 + 300], ["lint", "passed", T0 + 300]], made("j1", T0 + 250));
      assert.equal((await links("CAUSED")).length, 4, "on another commit it is a new failure");
    });

    it("green on a commit the job made in its fix turn: it fixed them, once; merged says so too; and failing again takes that back", async () => {
      await read(A, [["build", "failed", T0], ["lint", "failed", T0]]);
      await read(B, [["build", "passed", T0 + 90], ["lint", "failed", T0 + 80]], made("j1", T0 + 20, true));
      assert.deepEqual(await links("FIXED"), [], "not green while another check fails");
      await read(C, [["build", "passed", T0 + 200], ["lint", "passed", T0 + 210]], { state: "merged", ...made("j1", T0 + 100, true) });
      await read(C, [["build", "passed", T0 + 200], ["lint", "passed", T0 + 210]], made("j1", T0 + 100, true));
      assert.deepEqual(await links("FIXED"), [["j1", "build failed on acme/shop#7", "check", T0 + 200], ["j1", "lint failed on acme/shop#7", "check", T0 + 210]]);
      await read("ddddddd4444", [["build", "failed", T0 + 400]]);
      assert.deepEqual((await links("FIXED")).map((l) => l[1]), ["lint failed on acme/shop#7"]);
    });

    it("no fix: a person's commit, the job's own outside a fix turn or from before the failure, the check gone or skipped, still running, closed", async () => {
      await read(A, [["build", "failed", T0]]);
      const green: Check[] = [["build", "passed", T0 + 3 * DAY]];
      const fix = made("j1", T0 + 10, true);
      await read(B, green);
      await read(B, green, made("j1", T0 + 10));
      await read(B, green, made("j1", T0 - 60, true));
      await read(B, green, { ...fix, job: "j2" });
      await read(B, [], fix);
      await read(B, [["build", "skipped"], ["lint", "passed", T0 + 90]], fix);
      await read(B, [["build", "passed", T0 + 90], ["lint", "running"]], fix);
      await read(B, green, { state: "closed", ...fix });
      assert.deepEqual(await links("FIXED"), []);
      await read(B, [["build", "failed", T0 + 95]], { state: "merged" });
      await read(B, [["build", "failed", T0 + 95], ["lint", "running"]]);
      assert.equal((await errors())[0]!["seen_count"], 1, "a merged one's checks, or half-run ones, are no new failure");
    });

    it("a pull request the graph has no artifact of writes nothing", async () => {
      await tb.wipe(b);
      await seedStrutDomain(b);
      await read(A, [["build", "failed", T0]], { job: "j2" });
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
      assert.ok(!r.createdEdgeSchemas.some((e) => /-\[(CAUSED|FIXED)\]->Error$/.test(e)));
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
  const pageCall = (type: string, config: unknown, actor = "ada") =>
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...auth, "x-strut-actor": actor, "x-strut-ui": "1", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type, config, app: appIdentity("shop", "v1") } } }),
    });
  const sent = async (req: Request) => {
    const res = await strut.app.fetch(req);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('"isError":true'), text);
    return text;
  };
  const call = (type: string, config: unknown, actor?: string) => sent(pageCall(type, config, actor));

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
    // Its step has been there for days: only the workflow is new.
    const [step] = await b.query(`MATCH ${b.dialect.node("v", "StrutStepVersion", { step_type: "$t" })} RETURN v.ref_id AS ref`, { t: "test/fail" });
    await b.nodes.update(step!["ref"] as string, { set: { published_at: Math.floor(Date.now() / 1000) - 3 * DAY } });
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
    const app = await strut.app.request("/apps", { method: "POST", headers: auth, body: JSON.stringify({ name: "shop", files: { "app.yaml": "title: Shop\ngrants:\n  workflows: [broken]\n", "src/App.tsx": 'export default function App() { return <p className="p-2">hi</p>; }\n' } }) });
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

  it("strut's own browser looking at the page, in a test on a past job or not: no use, and neither its crash nor a run it starts is an error", async () => {
    const version = async () => (await b.query(`MATCH ${b.dialect.node("v", "StrutAppVersion", { name: "$n" })} RETURN v.first_used_at AS at, v.used_days AS days`, { n: "shop" }))[0]!;
    const before = [await errors(), await version()];
    for (const replay of [undefined, true]) {
      const look = (type: string, config: unknown) => sent(lookRequest(pageCall(type, config), "ada", undefined, replay));
      await look("app/report-error", { message: "cart 9 has no total" });
      await look("app/state", {});
      const runId = /runId\W+([\w-]+)/.exec(await look("run/launch", { workflow: "broken", input: {} }))![1]!;
      assert.equal((await until(async () => (await strut.store.getRunSummary("broken", runId)) ?? undefined, "the run's end")).status, "error");
      await until(async () => ((await nodeOf(runId)) ? true : undefined), `run ${runId} in the graph`);
      await projectionsSettled(b);
      await errorsSettled(b);
      assert.deepEqual([await errors(), await version()], before, replay ? "in a replay" : "in a look");
    }
  });

  it("a page's call is a use of its version; a load test's person's, or one marked nobody's use, is not, nor is their crash an error", async () => {
    const d = b.dialect;
    const version = async () => (await b.query(`MATCH ${d.node("v", "StrutAppVersion", { name: "$n" })} RETURN v.ref_id AS ref, v.first_used_at AS at`, { n: "shop" }))[0]!;
    assert.equal((await version())["at"] ?? null, null, "the crash above is no use of it");
    // A person who signs up with a running load test's token.
    const json = async (path: string, headers: Record<string, string>, body?: unknown) => {
      const res = await strut.app.request(path, body ? { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) } : { headers });
      assert.ok(res.ok, await res.clone().text());
      return (await res.json()) as Record<string, string>;
    };
    const on = await strut.app.request("/public-view", { method: "PUT", headers: auth, body: JSON.stringify({ visitors: { signIn: ["key"] } }) });
    assert.equal(on.status, 200, await on.clone().text());
    const { token } = await json("/tests", auth, { minutes: 5 });
    const { challenge } = await json("/visitors/challenge", {});
    const { actor } = await json("/visitors/session", { [TEST_HEADER]: token! }, { challenge, method: "key", ...(await p256Sign(await p256Key(), challenge!)) });
    const before = await errors();
    await call("app/report-error", { message: "the load test broke it" }, actor);
    const made = { app: "shop", version: "v1", type: "app/state", status: "ok" as const, ms: 1, bytes: 1 };
    strut.appMonitor.record({ ...made, viewer: actor! });
    strut.appMonitor.record({ ...made, viewer: "ada", use: false } as never);
    await projectionsSettled(b);
    await errorsSettled(b);
    assert.deepEqual([(await version())["at"] ?? null, await errors()], [null, before]);
    await call("app/state", {});
    await until(async () => (await version())["at"] ?? undefined, "the first use on the version");
  });

  it("a use is told once an hour, and at once after a write that may make another version live", async () => {
    const version = async () => (await b.query(`MATCH ${b.dialect.node("v", "StrutAppVersion", { name: "$n" })} RETURN v.ref_id AS ref, v.used_days AS days`, { n: "shop" }))[0]!;
    const use = () => strut.appMonitor.record({ app: "shop", version: "v1", type: "app/state", status: "ok", ms: 1, bytes: 1, viewer: "ada" });
    await b.nodes.update((await version())["ref"] as string, { remove: ["used_days"] });
    use();
    await errorsSettled(b);
    assert.equal((await version())["days"] ?? null, null);
    await strut.workspace.setActiveAppVersion("shop", "v1");
    use();
    await errorsSettled(b);
    assert.equal(((await version())["days"] as string[]).length, 1);
  });

  it("a pull request's failed check, and the fix turn that turned it green", async () => {
    const pass = async () => {
      const res = await strut.app.request("/steps/job%2Fpr-checks/run", { method: "POST", headers: auth, body: JSON.stringify({ config: {} }) });
      assert.equal(res.status, 200, await res.clone().text());
      const body = (await res.json()) as { output?: unknown };
      return body.output ?? body;
    };
    await launch("job", { job: "j-7", input: { prompt: "make the fix" }, conversation: "ada/c-1", wake: true });
    // The job's checkout, whose log of HEAD says what it committed.
    const root = jobRoot(strut.dataDir, "j-7");
    const app = join(root, "app");
    await mkdir(app, { recursive: true });
    await touchJob(root, "j-7", { dir: app, cache: join(root, "none.git"), ref: "main" });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: app, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
    const committed = async (text: string) => {
      await writeFile(join(app, "a.txt"), text);
      git("add", "a.txt");
      git("commit", "-qm", text);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q");
    await committed("as it was");
    const broke = await committed("a change");
    pr = { sha: broke, conclusion: "failure", at: new Date(Date.now() - 1000).toISOString() };
    assert.deepEqual(await pass(), { jobs: 1, sent: 1 });
    await until(async () => ((await readJobRecord(jobRoot(strut.dataDir, "j-7")))?.runs?.length === 2 ? true : undefined), "the fix turn");
    pr = { sha: await committed("mended"), conclusion: "success", at: new Date().toISOString() };
    await pass();
    await pass();
    const at = (rows: unknown[][]) => rows.filter((r) => r[1] === PR);
    assert.deepEqual((await errors()).find((e) => e["error_place"] === PR), { title: "build failed on acme/shop#7", error_place: PR, seen_count: 1, last_version: broke.slice(0, 7) });
    assert.deepEqual(at(await links("CAUSED")), [["j-7", PR, "check"], ["pr", PR, "check"]]);
    assert.deepEqual(at(await links("FIXED")), [["j-7", PR, "check"]]);
  });
});
