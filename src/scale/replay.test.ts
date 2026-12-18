/**
 * Replay (plans/scale-tests.md item 3) against an in-process strut: a
 * recording played as N new people, each signing up through the real
 * sign-up, carrying their own answers and getting fresh page-made values; a
 * copy's recording with untraced values refused; and a per-address budget
 * met, sorted by the budget its answer names (`budget`), and lifted by a
 * load test's token from the test's address (item 5).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createStrut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { defineStep } from "../core.js";
import { createRegistry } from "../steps/registry.js";
import { httpCapability, type FetchLike } from "../capabilities.js";
import { kitForTests } from "../test-util/app-kit.js";
import { setEnv } from "../test-util/public-door.js";
import type { JourneyCalls } from "../journeys/calls.js";
import { ReplayRefused, createReplay, percentile, sortHttp } from "./replay.js";

const KEY = "replay-test-key";
const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const TARGET = "http://moon.game";
const RECORDED_ID = "3f2a9c1e-0b7d-4e5f-8a6b-1c2d3e4f5a6b";
const RECORDED_AT = "2026-12-01T10:00:00.000Z";

/** Who launched its run, beside who the input says. */
const launcher = defineStep({
  type: "test/launcher",
  input: z.object({ claimed: z.string().optional() }),
  output: z.any(),
  async run(cfg, ctx) {
    return { actor: ctx?.actor ?? null, claimed: cfg.claimed ?? null };
  },
});
const mineYaml = 'name: mine\ninput:\n  actor: { type: string, default: "" }\nsteps:\n  - id: who\n    type: test/launcher\n    config:\n      claimed: "{{ input.actor }}"\n';

/** A journey's calls as item 2 keeps them: a page keeps a made-up id and a
 *  time, launches a run as its person, reads it back, then reads its state. */
const recording = (recordedOn: string): JourneyCalls => ({
  app: "game",
  version: "v1",
  journey: "play-a-round",
  recordedOn,
  untraced: 2,
  calls: [
    { t: 0, as: "worker", app: "game", public: true, type: "app/state", config: { set: { who: { person: "actor" }, round: RECORDED_ID, at: RECORDED_AT, note: "a long note" } }, ms: 5, ok: true, bytes: 40, untraced: ["config.set.round", "config.set.at"] },
    { t: 15, as: "worker", app: "game", public: true, type: "run/launch", config: { workflow: "mine", input: { actor: { person: "actor" } } }, ms: 5, ok: true, bytes: 30 },
    { t: 40, as: "worker", app: "game", public: true, type: "run/get", config: { workflow: "mine", runId: { from: 1, path: "runId" }, wait: 2000 }, ms: 50, ok: true, bytes: 200 },
    // Calls go at their `t` whether or not an earlier one has answered, and
    // wait only for the answers they carry: this read carries the write's
    // answer, so it never overtakes the write on a slow box (CI did).
    { t: 400, as: "worker", app: "game", public: true, type: "app/state", config: { set: { read: { from: 0, path: "state.note" } } }, ms: 5, ok: true, bytes: 40 },
  ],
});

/** A strut with one public app, `game`, and what its page reaches. */
async function openTarget(o: { publicRequestsPerMinute?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "strut-replay-"));
  const workspace = new WorkspaceManager(join(root, "ws"));
  const strut = await createStrut({
    workspace, store: new MemoryRunStore(), kit: await kitForTests(), registry: await createRegistry([launcher]),
    scheduler: false, serveUi: false, views: false, jamie: false, knowledge: false,
    job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    ...o,
  });
  await workspace.publishWorkflowByContent("mine", mineYaml);
  const dir = join(root, "apps", "game");
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "app.yaml"), "title: game\ngrants:\n  workflows: [mine]\n");
  await writeFile(join(dir, "src", "App.tsx"), 'export default function App() { return <p className="p-2">game</p>; }\n');
  const r = await strut.apps.publish(dir, "game", { surface: "person" });
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  const view = await strut.app.request("/public-view", { method: "PUT", headers: auth, body: JSON.stringify({ apps: [{ name: "game" }], visitors: { signIn: ["key"] } }) });
  assert.equal(view.status, 200, await view.text());
  /** Every request the replay sent, and what came back. */
  const sent: Array<{ method: string; path: string; headers: Record<string, string>; body?: string; answer: string }> = [];
  const fetch: FetchLike = async (url, init) => {
    const res = await strut.app.request(url, init);
    const answer = await res.clone().text();
    sent.push({ method: init?.method ?? "GET", path: new URL(url).pathname, headers: init?.headers ?? {}, ...(init?.body ? { body: init.body } : {}), answer });
    return res;
  };
  return { strut, root, sent, http: httpCapability(fetch) };
}

/** The step_run arguments and answer of each `/public/mcp` request, by the bearer that sent it. */
const mcpCalls = (sent: Awaited<ReturnType<typeof openTarget>>["sent"]) =>
  sent
    .filter((s) => s.path === "/public/mcp")
    .map((s) => {
      const args = (JSON.parse(s.body!) as { params: { arguments: { type: string; config: Record<string, any>; app: string } } }).params.arguments;
      const data = s.answer.split("\n").find((l) => l.startsWith("data: "));
      const rpc = JSON.parse(data ? data.slice(6) : s.answer) as { result?: { content: Array<{ text: string }> } };
      return { token: s.headers["authorization"]!, visit: s.headers["x-strut-visit"], ...args, answer: rpc.result ? (JSON.parse(rpc.result.content[0]!.text) as Record<string, any>) : undefined };
    });

describe("replay: a recording played as new people (plans/scale-tests.md item 3)", () => {
  let t: Awaited<ReturnType<typeof openTarget>>;
  let restore: () => void;

  before(async () => {
    restore = setEnv({ STRUT_API_KEY: KEY });
    t = await openTarget();
  });
  after(async () => {
    await t.strut?.close?.().catch(() => {});
    await rm(t.root, { recursive: true, force: true });
    restore();
  });

  it("plays N copies at once, each a new person signed up with a key, carrying their own answers and fresh page-made values", async () => {
    const replay = createReplay({ http: t.http, target: TARGET, rampMs: 30 });
    const out = await replay.play(recording(TARGET), 3);
    assert.deepEqual(out.errors, {}, JSON.stringify(out.people, null, 2));
    assert.equal(out.copies, 3);
    assert.equal(out.calls, 12);
    assert.equal(out.people.length, 3, "one person per persona per copy");
    const actors = out.people.map((p) => p.actor!);
    for (const a of actors) assert.match(a, /^p256:/);
    assert.equal(new Set(actors).size, 3, "each copy is a new person");
    assert.deepEqual(out.people.map((p) => p.copy), [0, 1, 2]);
    assert.ok(out.people[2]!.start >= 15, `copies start across the ramp: ${out.people.map((p) => p.start)}`);
    for (const p of out.people) {
      assert.deepEqual(p.calls.map((c) => [c.i, c.end]), [[0, "ok"], [1, "ok"], [2, "ok"], [3, "ok"]]);
      assert.equal(p.signUp.end, "ok");
      for (const c of p.calls) assert.ok(c.at >= c.t, `call ${c.i} went at ${c.at}, not before its t ${c.t}`);
    }
    assert.ok(out.p95 >= out.p50 && out.p50 > 0);

    // The real sign-up: a challenge, then a key's session, for each person.
    assert.equal(t.sent.filter((s) => s.path === "/visitors/challenge").length, 3);
    const sessions = t.sent.filter((s) => s.path === "/visitors/session").map((s) => JSON.parse(s.body!) as Record<string, string>);
    assert.deepEqual(sessions.map((b) => b["method"]), ["key", "key", "key"]);
    // The target's own identity, read once from its public page.
    assert.equal(t.sent.filter((s) => s.path === "/public/apps/game/document").length, 1);

    const calls = mcpCalls(t.sent);
    assert.equal(calls.length, 12);
    assert.ok(calls.every((c) => c.app.startsWith("app:") || c.app.includes("game")), "the target's identity for the app");
    const byToken = new Map<string, typeof calls>();
    for (const c of calls) byToken.set(c.token, [...(byToken.get(c.token) ?? []), c]);
    assert.equal(byToken.size, 3);
    const rounds = new Set<string>();
    for (const mine of byToken.values()) {
      assert.equal(new Set(mine.map((c) => c.visit)).size, 1, "one visit per person");
      const [set, launch, get, read] = [mine.find((c) => c.type === "app/state" && c.config["set"]?.["who"])!, mine.find((c) => c.type === "run/launch")!, mine.find((c) => c.type === "run/get")!, mine.find((c) => c.type === "app/state" && c.config["set"]?.["read"])!];
      const actor = get.answer!["output"]["actor"] as string;
      assert.ok(actors.includes(actor), "the run is this person's");
      // `{ person: "actor" }` is this person's id, in the config and the input.
      assert.equal(set.config["set"]["who"], actor);
      assert.equal(launch.config["input"]["actor"], actor);
      assert.equal(get.answer!["output"]["claimed"], actor);
      // `{ from, path }`: this person's own earlier answer.
      assert.equal(get.config["runId"], launch.answer!["runId"]);
      // Page-made values: fresh, of the same shape; anything else as recorded.
      const round = set.config["set"]["round"] as string;
      assert.match(round, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      assert.notEqual(round, RECORDED_ID);
      rounds.add(round);
      assert.notEqual(set.config["set"]["at"], RECORDED_AT);
      assert.ok(Math.abs(Date.parse(set.config["set"]["at"]) - Date.now()) < 60_000, "now");
      assert.equal(set.config["set"]["note"], "a long note");
      assert.equal(read.config["set"]["read"], "a long note", "the read carried the write's answer");
      assert.equal(read.answer!["state"]["round"], round, "kept for this person");
    }
    assert.equal(rounds.size, 3, "each person gets their own");
  });

  it("a member's call (not public) is refused to a person who just signed up with a key, and says why", async () => {
    const member: JourneyCalls = { ...recording(TARGET), untraced: 0, calls: [{ t: 0, as: "worker", app: "game", type: "app/state", config: {}, ms: 5, ok: true, bytes: 40 }] };
    const out = await createReplay({ http: t.http, target: TARGET }).play(member, 1);
    const [call] = out.people[0]!.calls;
    assert.equal(call!.end, "step", JSON.stringify(call));
    assert.match(call!.error ?? "", /game's page is not served to a new person here/);
    assert.deepEqual(out.errors, { step: 1 });
  });

  it("refuses a copy's recording with untraced values, naming the paths, and sends nothing", async () => {
    const before = t.sent.length;
    const replay = createReplay({ http: t.http, target: TARGET });
    await assert.rejects(replay.play(recording("copy"), 2), (err: unknown) => {
      assert.ok(err instanceof ReplayRefused);
      assert.deepEqual(err.paths, ["calls.0.config.set.round", "calls.0.config.set.at"]);
      assert.match(err.message, /throwaway copy.*calls\.0\.config\.set\.round.*record it again on http:\/\/moon\.game/);
      return true;
    });
    // Recorded on another box: its page-made values are no more this one's.
    await assert.rejects(replay.play(recording("https://other.box"), 1), /recorded on https:\/\/other\.box/);
    assert.equal(t.sent.length, before);
  });
});

describe("replay meets a per-address budget", () => {
  it("sorts a refusal by the budget the pulse names", async () => {
    const restore = setEnv({ STRUT_API_KEY: KEY });
    // A challenge, a session, the page, then two calls: the third is over.
    const t = await openTarget({ publicRequestsPerMinute: 5 });
    try {
      const out = await createReplay({ http: t.http, target: TARGET }).play(recording(TARGET), 1);
      const [person] = out.people;
      assert.equal(person!.signUp.end, "ok");
      const refused = person!.calls.filter((c) => c.end === "refused");
      assert.ok(refused.length >= 1, JSON.stringify(person!.calls));
      for (const c of refused) {
        assert.equal(c.refused, "address.requests");
        assert.equal(c.status, 429);
      }
      assert.equal(out.errors["address.requests"], refused.length);
      assert.ok(person!.calls.some((c) => c.end === "ok"), "the calls under the budget went");
      // A load test started from here (its address the POST's own) lifts it.
      const started = await t.strut.app.request("/tests", { method: "POST", headers: auth, body: JSON.stringify({ minutes: 5 }) });
      assert.equal(started.status, 201, await started.clone().text());
      const { token } = (await started.json()) as { token: string };
      const passed = await createReplay({ http: t.http, target: TARGET, testToken: token }).play(recording(TARGET), 2);
      assert.deepEqual(passed.errors, {}, JSON.stringify(passed.people, null, 2));
    } finally {
      await t.strut?.close?.().catch(() => {});
      await rm(t.root, { recursive: true, force: true });
      restore();
    }
  });
});

describe("replay's sorting", () => {
  const answer = (status: number, body: unknown) => ({ status, ok: status < 400, headers: {}, body });
  const rpc = (result: Record<string, unknown>) => `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`;
  it("names a refusal by the budget its answer names, never by its words", () => {
    // A JSON body's `budget`, whatever its status.
    assert.deepEqual(sortHttp(answer(429, { error: "too many launches: 60 a minute", budget: "address.launches" })), { end: "refused", refused: "address.launches", status: 429, error: "too many launches: 60 a minute" });
    assert.equal(sortHttp(answer(503, { error: "anything", budget: "public-tools.full" })).refused, "public-tools.full");
    // A 429 naming none is a refusal of no known budget.
    assert.equal(sortHttp(answer(429, { error: "too many pings" })).refused, "refused");
    // Words alone name nothing.
    assert.equal(sortHttp(answer(400, { error: "too many launches: 60 a minute" })).end, "step");
    // Inside `step_run`: the error result's structuredContent.
    const refusedTool = sortHttp(answer(200, rpc({ isError: true, content: [{ type: "text", text: "step_run refused: visitor_limit: 3 launches a day" }], structuredContent: { error: "step_run refused: visitor_limit: 3 launches a day", budget: "person.day" } })));
    assert.deepEqual(refusedTool, { end: "refused", refused: "person.day", status: 200, error: "step_run refused: visitor_limit: 3 launches a day" });
    const failed = sortHttp(answer(200, rpc({ isError: true, content: [{ type: "text", text: "visitor_limit: but a step's own words" }] })));
    assert.equal(failed.end, "step");
  });

  it("p50 and p95 are nearest-rank", () => {
    assert.equal(percentile([], 95), 0);
    assert.equal(percentile([10, 20, 30, 40], 50), 20);
    assert.equal(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 95), 19);
  });
});
