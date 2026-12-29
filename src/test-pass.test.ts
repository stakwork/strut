/**
 * THE TEST PASS (plans/scale-tests.md item 5) on a real server: a live
 * load test's token, from the test's address, skips the per-address
 * budgets (requests, sign-in included; launches; calls; tool calls in
 * flight); from any other address, after `until` or once deleted, it lifts
 * nothing. Its people skip the per-person daily caps. The box's own limits
 * hold. Every refusal names its budget (`budget`), the name the pulse
 * counts, and a refusal inside `step_run` carries it as
 * `structuredContent.budget`.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createStrut, type Strut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { defineStep } from "./core.js";
import { createRegistry } from "./steps/registry.js";
import { httpCapability, type FetchLike } from "./capabilities.js";
import { kitForTests } from "./test-util/app-kit.js";
import { setEnv } from "./test-util/public-door.js";
import { TEST_HEADER } from "./tests.js";
import { pulse } from "./pulse.js";
import { visitorLaunchResult } from "./public-surface.js";
import { runSingleStep } from "./run-step.js";
import { mcpToolsFrom } from "./ai/mcp.js";
import { tool } from "ai";
import { createReplay } from "./scale/replay.js";
import type { JourneyCalls } from "./journeys/calls.js";

const KEY = "test-pass-key";
const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const json = { "content-type": "application/json" };
const HERE = "203.0.113.7";
const ELSEWHERE = "198.51.100.9";

/** Held until a test lets it go: a call or a run in flight. */
let gate: Promise<void> = Promise.resolve();
const held = defineStep({
  type: "tool/held",
  input: z.object({}).passthrough(),
  output: z.any(),
  async run() {
    await gate;
    return { ok: true };
  },
});
const HELD_YAML = "name: held\ninput:\n  q: { type: string, required: false }\nsteps:\n  - id: h\n    type: tool/held\n    config: {}\n";

/** The pulse's refusals since `at` (a `tick`'s), by budget. */
const refusedSince = (at: number): Record<string, number> => {
  pulse.tick();
  const out: Record<string, number> = {};
  for (const s of pulse.samples(at)) for (const [k, n] of Object.entries(s.refused)) out[k] = (out[k] ?? 0) + n;
  return out;
};
/** The `budget` fields of these answers, counted as the pulse counts. */
const named = (budgets: Array<string | undefined>): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const b of budgets) if (b) out[b] = (out[b] ?? 0) + 1;
  return out;
};

describe("the test pass: per-address budgets (plans/scale-tests.md item 5)", () => {
  let dir: string;
  let restoreEnv: () => void;
  let strut: Strut;
  /** A request from `address`, through a proxy on loopback that names it. */
  const from = (address: string, path: string, init: RequestInit = {}, token?: string) =>
    strut.app.request(
      `http://strut.test${path}`,
      { ...init, headers: { ...(init.headers as Record<string, string> | undefined), "x-forwarded-for": address, ...(token ? { [TEST_HEADER]: token } : {}) } },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
  /** Statuses and `budget` fields of `n` requests. */
  const many = async (n: number, go: () => Promise<Response>) => {
    const out: Array<{ status: number; budget?: string }> = [];
    for (let i = 0; i < n; i++) {
      const res = await go();
      const body = (await res.json().catch(() => ({}))) as { budget?: string };
      out.push({ status: res.status, ...(body.budget ? { budget: body.budget } : {}) });
    }
    return out;
  };
  const boot = async (o: { publicRequestsPerMinute?: number; maxInFlight?: number } = {}) => {
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      serveUi: false,
      scheduler: false,
      autoResume: false,
      registry: await createRegistry([held]),
      ...(o.publicRequestsPerMinute ? { publicRequestsPerMinute: o.publicRequestsPerMinute } : {}),
      ...(o.maxInFlight ? { publicRuns: { maxInFlight: o.maxInFlight } } : {}),
    });
    await strut.workspace.createWorkflow("held", HELD_YAML);
    const view = await strut.app.request("/public-view", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ visitors: { signIn: ["key"] }, runnable: [{ kind: "step", name: "tool/held" }, { kind: "workflow", name: "held" }] }),
    });
    assert.equal(view.status, 200, await view.clone().text());
    // Started from HERE, naming no address: the test takes the POST's own.
    const res = await from(HERE, "/tests", { method: "POST", headers: auth, body: JSON.stringify({ minutes: 10 }) });
    assert.equal(res.status, 201, await res.clone().text());
    const test = (await res.json()) as { id: string; token: string; address: string };
    assert.equal(test.address, HERE);
    return test;
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-test-pass-"));
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_TRUSTED_PROXIES: undefined });
    gate = Promise.resolve();
  });
  afterEach(async () => {
    await strut?.close?.().catch(() => {});
    restoreEnv();
    await rm(dir, { recursive: true, force: true });
  });

  it("requests a minute, sign-in included: the token from the test's address passes; from another it does not; after DELETE it does not", async () => {
    const { id, token } = await boot({ publicRequestsPerMinute: 5 });
    const mark = pulse.tick().at;
    const reads = await many(12, () => from(HERE, "/public", {}, token));
    assert.deepEqual(reads.map((r) => r.status), Array(12).fill(200));
    const signIns = await many(12, () => from(HERE, "/visitors/challenge", {}, token));
    assert.deepEqual(signIns.map((r) => r.status), Array(12).fill(200));
    // A leaked token, sent from anywhere else, lifts nothing.
    const elsewhere = await many(7, () => from(ELSEWHERE, "/public", {}, token));
    assert.deepEqual(elsewhere.map((r) => r.status), [200, 200, 200, 200, 200, 429, 429]);
    assert.deepEqual(elsewhere.slice(5).map((r) => r.budget), ["address.requests", "address.requests"]);
    const signInElsewhere = await many(1, () => from(ELSEWHERE, "/visitors/challenge", {}, token));
    assert.deepEqual(signInElsewhere, [{ status: 429, budget: "address.requests" }]);
    // Deleted: the budget holds again at once, for the address's own requests.
    const del = await strut.app.request(`/tests/${id}`, { method: "DELETE", headers: auth });
    assert.equal(del.status, 200, await del.clone().text());
    const afterDelete = await many(6, () => from(HERE, "/public", {}, token));
    assert.deepEqual(afterDelete.map((r) => r.status), [200, 200, 200, 200, 200, 429]);
    // The pulse counted each refusal under the name its answer carried.
    assert.deepEqual(refusedSince(mark), named([...elsewhere, ...signInElsewhere, ...afterDelete].map((r) => r.budget)));
  });

  it("launches and calls a minute: lifted from the test's address alone", async () => {
    const { token } = await boot();
    const mark = pulse.tick().at;
    // A workflow nobody may run answers 404 once the budget has let it by.
    const launch = (address: string, t?: string) => from(address, "/public/workflows/nobody/run", { method: "POST", headers: json, body: "{}" }, t);
    const launches = await many(65, () => launch(HERE, token));
    assert.deepEqual(new Set(launches.map((r) => r.status)), new Set([404]));
    const launchesElsewhere = await many(61, () => launch(ELSEWHERE, token));
    assert.deepEqual(launchesElsewhere[60], { status: 429, budget: "address.launches" });
    const call = (address: string, t?: string) => from(address, "/public/steps/tool/nobody/run", { method: "POST", headers: json, body: "{}" }, t);
    const calls = await many(125, () => call(HERE, token));
    assert.ok(calls.every((r) => r.status !== 429), JSON.stringify(calls.filter((r) => r.status === 429)));
    const callsElsewhere = await many(121, () => call(ELSEWHERE, token));
    assert.deepEqual(callsElsewhere[120], { status: 429, budget: "address.calls" });
    assert.deepEqual(refusedSince(mark), named([...launchesElsewhere, ...callsElsewhere].map((r) => r.budget)));
  });

  it("tool calls in flight from one address: lifted from the test's address; the box's public runs are not", async () => {
    const { token } = await boot({ maxInFlight: 1 });
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    const mark = pulse.tick().at;
    const call = (address: string, t?: string) => from(address, "/public/steps/tool/held/run", { method: "POST", headers: json, body: JSON.stringify({ config: {} }) }, t);
    // Five held from elsewhere: the sixth is the address's share.
    const elsewhere = Array.from({ length: 5 }, () => call(ELSEWHERE, token));
    await new Promise((r) => setTimeout(r, 200));
    const sixth = await call(ELSEWHERE, token);
    const sixthBody = (await sixth.json()) as { budget?: string };
    assert.equal(sixth.status, 429);
    assert.equal(sixthBody.budget, "public-tools.address");
    // Seven held from the test's address, with its token: all in.
    const here = Array.from({ length: 7 }, () => call(HERE, token));
    await new Promise((r) => setTimeout(r, 200));
    // A public run holds the box's one slot; a second is refused, pass or no pass.
    const first = await from(HERE, "/public/workflows/held/run", { method: "POST", headers: json, body: "{}" }, token);
    assert.equal(first.status, 202, await first.clone().text());
    const second = await from(HERE, "/public/workflows/held/run", { method: "POST", headers: json, body: "{}" }, token);
    const secondBody = (await second.json()) as { budget?: string };
    assert.equal(second.status, 429);
    assert.equal(secondBody.budget, "public-runs.full");
    release();
    assert.deepEqual((await Promise.all([...elsewhere, ...here])).map((r) => r.status), Array(12).fill(200));
    assert.deepEqual(refusedSince(mark), named([sixthBody.budget, secondBody.budget]));
  });
});

/** A journey: one person launches `mine` twice from the app's page. */
const twoLaunches = (target: string): JourneyCalls => ({
  app: "game",
  version: "v1",
  journey: "launch-twice",
  recordedOn: target,
  untraced: 0,
  calls: [
    { t: 0, as: "player", app: "game", public: true, type: "run/launch", config: { workflow: "mine", input: {} }, ms: 5, ok: true, bytes: 30 },
    // Carries the first's answer, so it goes once the first was counted.
    { t: 10, as: "player", app: "game", public: true, type: "run/launch", config: { workflow: "mine", input: {}, key: { from: 0, path: "runId" } }, ms: 5, ok: true, bytes: 30 },
  ],
});

describe("the test pass: a test's people and the per-person caps", () => {
  const TARGET = "http://moon.game";
  let root: string;
  let restore: () => void;
  let strut: Strut;
  let http: ReturnType<typeof httpCapability>;

  before(async () => {
    restore = setEnv({ STRUT_API_KEY: KEY });
    root = await mkdtemp(join(tmpdir(), "strut-test-pass-app-"));
    const workspace = new WorkspaceManager(join(root, "ws"));
    const quick = defineStep({ type: "test/quick", input: z.object({}).passthrough(), output: z.any(), run: async () => ({ ok: true }) });
    strut = await createStrut({
      workspace, store: new MemoryRunStore(), kit: await kitForTests(), registry: await createRegistry([quick]),
      scheduler: false, serveUi: false, views: false, jamie: false, knowledge: false,
      job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
    await workspace.publishWorkflowByContent("mine", "name: mine\nsteps:\n  - id: q\n    type: test/quick\n    config: {}\n");
    const dir = join(root, "apps", "game");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "app.yaml"), "title: game\ngrants:\n  workflows: [mine]\n");
    await writeFile(join(dir, "src", "App.tsx"), 'export default function App() { return <p className="p-2">game</p>; }\n');
    const r = await strut.apps.publish(dir, "game", { surface: "person" });
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    // One launch a day for one visitor.
    const view = await strut.app.request("/public-view", { method: "PUT", headers: auth, body: JSON.stringify({ apps: [{ name: "game" }], visitors: { signIn: ["key"], limits: { launchesPerDay: 1 } } }) });
    assert.equal(view.status, 200, await view.text());
    const fetch: FetchLike = async (url, init) => strut.app.request(url, init);
    http = httpCapability(fetch);
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true });
    restore();
  });

  it("an ordinary visitor meets person.day, named in step_run's error result, and replay sorts it by that name; a test person does not", async () => {
    const mark = pulse.tick().at;
    const plain = await createReplay({ http, target: TARGET }).play(twoLaunches(TARGET), 1);
    assert.deepEqual(plain.people[0]!.calls.map((c) => [c.end, c.refused]), [["ok", undefined], ["refused", "person.day"]], JSON.stringify(plain.people));
    assert.deepEqual(plain.errors, { "person.day": 1 });
    assert.deepEqual(refusedSince(mark), { "person.day": 1 });

    const started = await strut.app.request("/tests", { method: "POST", headers: auth, body: JSON.stringify({ minutes: 5 }) });
    assert.equal(started.status, 201, await started.clone().text());
    const { token } = (await started.json()) as { token: string };
    // What the day's use came to: a load test's opens and calls add nothing to it.
    const used = async () => {
      await strut.appMonitor.flush();
      return strut.appMonitor.day("game", new Date().toISOString().slice(0, 10));
    };
    const before = await used();
    assert.ok(before!.calls >= 2, JSON.stringify(before));
    const tested = await createReplay({ http, target: TARGET, testToken: token }).play(twoLaunches(TARGET), 2);
    assert.deepEqual(tested.errors, {}, JSON.stringify(tested.people));
    for (const p of tested.people) assert.deepEqual(p.calls.map((c) => c.end), ["ok", "ok"]);
    assert.equal((await strut.app.request("/public/apps/game/document", { headers: { [TEST_HEADER]: token } })).status, 200);
    assert.deepEqual(await used(), before, "nobody's use");
    assert.ok(strut.appMonitor.report("game").day.calls > before!.calls, "load all the same");
  });
});

describe("a budget's name survives the way back from a step", () => {
  it("a launch refused by a budget throws with its name; a single-step run keeps it; the MCP door answers it as structuredContent", async () => {
    let thrown: unknown;
    try {
      visitorLaunchResult({ status: 429, body: { error: "too many launches: 60 a minute", budget: "address.launches" }, headers: { "retry-after": "60" } });
    } catch (err) {
      thrown = err;
    }
    assert.equal((thrown as { budget?: string }).budget, "address.launches");
    assert.match((thrown as Error).message, /too many launches: 60 a minute \(try again in 60 s\)/);

    const refusing = defineStep({
      type: "test/refused",
      input: z.object({}).passthrough(),
      output: z.any(),
      run: async () => {
        throw Object.assign(new Error("too many public runs in flight on this server (1)"), { budget: "public-runs.full" });
      },
    });
    const ran = await runSingleStep("test/refused", await createRegistry([refusing]), {});
    assert.equal(ran.status, "error");
    assert.equal(ran.error?.budget, "public-runs.full");

    const door = mcpToolsFrom({
      refuses: tool({
        inputSchema: z.object({}),
        execute: async () => {
          throw Object.assign(new Error("visitor_limit: 1 launches a day"), { budget: "person.day" });
        },
      }),
    });
    const answer = await door.call("refuses", {});
    assert.equal(answer.isError, true);
    assert.deepEqual(answer.structuredContent, { error: "refuses failed: visitor_limit: 1 launches a day", budget: "person.day" });
  });
});
