/**
 * A test's REPLAY end to end (src/replay.ts, plans/job-evals.md item 2),
 * through a whole strut with the seeded orchestrator and a stand-in model:
 * the replay's turn starts a job, the job asks once and the stand-in
 * answers, the job publishes an app and opens a pull request (held), the
 * job's end wakes the conversation inside the replay, and the replay is
 * done when all of that is. It runs as its own person, with no cached
 * Recent Work. OFFLINE: no provider, no forge.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { createStrut } from "./createStrut.js";
import { createRegistry } from "./steps/registry.js";
import { defineStep, type StepContext } from "./core.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { proposeCall } from "./proposals.js";
import { notesOf, STAND_IN_ANSWER, STAND_IN_DECLINED } from "./sample.js";
import type { StrutCapabilities } from "./capabilities.js";
import { kitForTests } from "./test-util/app-kit.js";

const SAMPLE = "trial-b1-0a0b0c0d";

/** The job's one step, with no model: its first turn asks the person; told
 *  to go with its defaults, it publishes an app and opens a pull request. */
const deliver = defineStep({
  type: "test/deliver",
  input: z.object({ prompt: z.string(), dir: z.string() }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (cfg.prompt !== STAND_IN_ANSWER) return { text: "One question first.", ask: "Should the tracker be blue or green?", artifacts: [] };
    const app = join(cfg.dir, "tracker");
    await mkdir(join(app, "src"), { recursive: true });
    await writeFile(join(app, "app.yaml"), "title: tracker\n");
    await writeFile(join(app, "src", "App.tsx"), 'export default function App() { return <p className="p-2">tracker</p>; }\n');
    const published = await ctx.services.apps!.publish(app, "tracker", { surface: "meta", ...(ctx.actor ? { actor: ctx.actor } : {}) });
    if (!published.ok) throw new Error(published.errors.join("\n"));
    const pr = ctx.registry!["git/pull-request"]!;
    await pr.run(pr.input.parse({ url: "https://github.com/acme/tracker", head: "feature/tracker", base: "main", title: "A tracker" }), ctx);
    await writeFile(join(cfg.dir, "notes.md"), "# Tracker\n");
    return { text: "Built the tracker.", artifacts: [{ id: "app", title: "Tracker", kind: "app" }, { id: "notes", title: "Notes", path: "notes.md" }] };
  },
});

describe("a test's replay", () => {
  let dir = "";
  const servers: http.Server[] = [];
  let saved: Record<string, string | undefined> = {};
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "STRUT_API_KEY", "AI_SDK_LOG_WARNINGS"];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-replay-"));
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["AI_SDK_LOG_WARNINGS"] = "false";
    delete process.env["STRUT_API_KEY"];
  });
  afterEach(async () => {
    for (const s of servers.splice(0)) s.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  const sse = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const toolUse = (id: string, name: string, input: unknown) =>
    sse({
      type: "message_start",
      message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } },
    }) +
    sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } }) +
    sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
    sse({ type: "content_block_stop", index: 0 }) +
    sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } }) +
    sse({ type: "message_stop" });

  it("starts its job, answers its question, holds its pull request, and is done when the job's wake turn is, as its own person", async () => {
    /** Every request the orchestrator made, as its raw body. */
    const asked: string[] = [];
    let n = 0;
    const provider = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        asked.push(raw);
        const body = JSON.parse(raw);
        const last = body.messages.at(-1);
        const users = JSON.stringify(body.messages.filter((m: any) => m.role === "user").at(-1));
        const answered = Array.isArray(last?.content) && last.content.at(-1)?.type === "tool_result";
        const id = `toolu_${++n}`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (users.includes("<<<job reply")) return res.end(toolUse(id, "final_answer", { text: "Your tracker is built.", artifacts: [] }));
        if (answered || !users.includes("tracker")) return res.end(toolUse(id, "final_answer", { text: "On it.", artifacts: [] }));
        res.end(toolUse(id, "job_start", { prompt: "Build a tracker app", title: "Tracker" }));
      });
    });
    servers.push(provider);
    await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(provider.address() as any).port}`;

    const store = new MemoryRunStore();
    const strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store,
      kit: await kitForTests(),
      registry: await createRegistry([deliver]),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false,
      builder: false,
      autoResume: false,
      resolveActor: (c) => c.req.header("x-test-actor"),
    });
    await strut.workspace.publishWorkflow("job", "v1", {
      steps: [
        { id: "dir", type: "job/dir", config: {} },
        { id: "deliver", type: "test/deliver", config: { prompt: "{{ input.prompt }}", dir: "{{ dir.path }}" } },
      ],
    });

    // The starter's own job, made after the request the replay replays (the
    // cut), and a turn of theirs: their Recent Work lists it, and is kept for them.
    const cut = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    const post = (path: string, body: unknown) =>
      strut.app.request(path, { method: "POST", headers: { "content-type": "application/json", "x-test-actor": "alice" }, body: JSON.stringify(body) });
    const theirs = await post("/workflows/job/run", { job: "zanzibar-audit", title: "Zanzibar audit", input: { prompt: "audit" } });
    assert.equal(theirs.status, 202);
    const theirRun = ((await theirs.json()) as { runId: string }).runId;
    for (let i = 0; i < 1500 && !(await store.getRunSummary("job", theirRun)); i++) await new Promise((r) => setTimeout(r, 10));
    await strut.run("orchestrator", { prompt: "hello", session: "alice-1" }, { actor: "alice" });
    assert.ok(asked.some((b) => b.includes("Zanzibar audit")), "the starter's turn lists their job");
    const before = asked.length;

    const result = await strut.replay({
      workflow: "orchestrator",
      input: { prompt: "Build me a tracker app", session: "replay-1" },
      trial: { case: "c1", claims: [], sample: { test: "t1", sample: SAMPLE, side: "change", person: "", cut } },
      by: "alice",
    });

    assert.equal(result.status, "success", result.error);
    assert.equal(result.done, true);
    // Its own person, with no cached Recent Work: the starter's later job is
    // in none of its turns.
    assert.match(result.person, /^replay-/);
    assert.ok(asked.slice(before).every((b) => !b.includes("Zanzibar audit")), "the replay's turns never list the starter's job");

    // The work: the turn, the job's two turns (the question, the answer), the wake turn.
    const workflows = result.runs.map((r) => r.workflow);
    assert.deepEqual(workflows.filter((w) => w === "job").length, 2, JSON.stringify(result.runs));
    assert.equal(workflows.filter((w) => w === "orchestrator").length, 2, JSON.stringify(result.runs));
    for (const r of result.runs) {
      const start = await store.getRunStart(r.workflow, r.runId);
      assert.equal(start?.actor, result.person, `${r.workflow} ${r.runId} runs as the replay's person`);
      assert.equal(start?.principal, "alice", `${r.workflow} ${r.runId} has the starter's rights`);
      assert.equal(start?.trial?.sample?.sample, SAMPLE, `${r.workflow} ${r.runId} is in the replay`);
    }

    const d = result.deliverable;
    assert.ok(d.job?.startsWith(`${SAMPLE}-`), `the job is the replay's own: ${d.job}`);
    assert.equal(d.text, "Your tracker is built.");
    assert.deepEqual(d.artifacts.map((a) => a.title), ["Tracker", "Notes"]);
    assert.equal(d.held.length, 1);
    assert.equal(d.held[0]!.kind, "pull-request");
    assert.equal(d.held[0]!.head, "feature/tracker");
    assert.deepEqual(d.notes, [{ kind: "asked", job: d.job, runId: d.notes[0]!.runId, question: "Should the tracker be blue or green?", answer: STAND_IN_ANSWER }]);
    // The app is the replay's person's: kept in the replay.
    const app = await strut.apps.get("tracker");
    assert.equal(Object.values(app?.versions ?? {})[0]?.actor, result.person);
  });

  it("a proposal in a replay is declined, not applied in a test, and noted for the judge", async () => {
    const step = defineStep({ type: "test/gated", description: "Do a gated thing.", input: z.object({}), output: z.any(), run: async () => ({}) });
    const ctx = {
      runId: "r1",
      path: "work/c1",
      services: { dataDir: dir },
      trial: { case: "c1", claims: [], sample: { test: "t1", sample: SAMPLE, side: "base", person: "p", cut: new Date().toISOString() } },
    } as unknown as StepContext;
    const out = await proposeCall("test/gated", step as never, {}, undefined, ctx);
    assert.equal(out.status, "rejected");
    assert.equal(out.reason, STAND_IN_DECLINED);
    assert.deepEqual(await notesOf(dir, SAMPLE), [{ kind: "proposal", runId: "r1", step: "test/gated", title: out.title, answer: STAND_IN_DECLINED }]);
  });
});
