/**
 * NOTHING A TEST MADE STAYS BEHIND (src/replay-cleanup.ts, plans/job-evals.md
 * item 5), through a whole strut with the seeded orchestrator and a stand-in
 * model: a replay's turn starts a job, the job publishes a workflow and an
 * app, writes a node (stamped as an agent's tool call stamps one: with its
 * workflow's name, not the person) and a file into its run's artifacts, and
 * the turn opens a conversation. Its pair recorded, nothing goes; its pair
 * judged, all of it and its person go, while its artifacts and the verdict
 * stay. OFFLINE: no provider; the graph is a LadybugDB file.
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { createStrut } from "./createStrut.js";
import { createRegistry } from "./steps/registry.js";
import { defineStep, type StepContext } from "./core.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { createPairJudge } from "./pair-judge.js";
import type { StrutCapabilities } from "./capabilities.js";
import type { GraphBackend } from "./graph/backend.js";
import { seedConceptSchema, testBackends } from "./graph/test-util.js";
import { createNodeSchema } from "./graph/schema-crud.js";
import { kitForTests } from "./test-util/app-kit.js";

const SAMPLE = "trial-b1-0a0b0c0d";
const OTHER = "trial-b1-0e0f0a0b";

/** What the job made, as it made it. */
const made: { node?: string; run?: string } = {};

/** The job's one step, with no model: it publishes an app and a workflow,
 *  writes a node and a file. */
const deliver = defineStep({
  type: "test/deliver",
  input: z.object({ dir: z.string() }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const app = join(cfg.dir, "tracker");
    await mkdir(join(app, "src"), { recursive: true });
    await writeFile(join(app, "app.yaml"), "title: tracker\n");
    await writeFile(join(app, "src", "App.tsx"), 'export default function App() { return <p className="p-2">tracker</p>; }\n');
    const published = await ctx.services.apps!.publish(app, "tracker", { surface: "meta", ...(ctx.actor ? { actor: ctx.actor } : {}) });
    if (!published.ok) throw new Error(published.errors.join("\n"));
    await ctx.services.authoring!.publishWorkflow("tracker-report", 'steps:\n  - id: a\n    type: log\n    config:\n      message: "hi"\n', undefined, undefined, undefined, ctx.actor);
    const graph = (ctx.services as unknown as { graph: GraphBackend }).graph;
    made.node = (await graph.nodes.write({ type: "Book", data: { name: "Replay book" }, created_by: "job" })).ref_id;
    made.run = ctx.runId;
    await ctx.services.artifacts!.write(ctx.runId, "notes.md", "# Tracker\n");
    return { text: "Built the tracker.", artifacts: [{ id: "app", title: "Tracker", kind: "app" }] };
  },
});

const exists = (p: string) => stat(p).then(() => true, () => false);

const tb = testBackends().find((b) => b.kind === "ladybug")!;

describe("a test's replay, once its pair is judged", { skip: tb.skip }, () => {
  let dir = "";
  let graph: GraphBackend;
  const servers: http.Server[] = [];
  let saved: Record<string, string | undefined> = {};
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "STRUT_API_KEY", "AI_SDK_LOG_WARNINGS"];

  before(async () => {
    graph = await tb.open();
  });
  after(() => tb.close(graph));
  beforeEach(async () => {
    await tb.wipe(graph);
    await seedConceptSchema(graph);
    await createNodeSchema(graph, graph.schemas, { type: "Book", attributes: { name: "string" } });
    graph.schemas.invalidate();
    dir = await mkdtemp(join(tmpdir(), "strut-replay-cleanup-"));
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

  it("takes its jobs, what it published, its node, its conversation and its person, and keeps its artifacts and the verdict", async () => {
    let n = 0;
    const provider = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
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

    const dataDir = join(dir, "data");
    const store = new MemoryRunStore();
    const strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store,
      dataDir,
      graph,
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
    try {
      await strut.workspace.publishWorkflow("job", "v1", {
        steps: [
          { id: "dir", type: "job/dir", config: {} },
          { id: "deliver", type: "test/deliver", config: { dir: "{{ dir.path }}" } },
        ],
      });
      const result = await strut.replay({
        workflow: "orchestrator",
        input: { prompt: "Build me a tracker app", session: "replay-1" },
        trial: { case: "c1", claims: [], sample: { test: "t1", sample: SAMPLE, side: "base", person: "", cut: new Date().toISOString() } },
        by: "alice",
      });
      assert.equal(result.status, "success", result.error);
      assert.equal(result.done, true);
      const person = result.person;
      const job = result.deliverable.job!;
      assert.ok(job.startsWith(`${SAMPLE}-`), job);

      // What the replay made, all there while its pair waits.
      const tests = async () => ((await (await strut.app.request("/tests")).json()) as { tests: Array<{ id: string }> }).tests.map((t) => t.id);
      const conversationsOf = async () => Object.keys(JSON.parse(await readFile(join(dataDir, "conversations", "viewers", `${encodeURIComponent(person)}.json`), "utf8").catch(() => "{}")).conversations ?? {});
      const present = async () => ({
        job: await exists(join(dataDir, "jobs", encodeURIComponent(job))),
        app: !!(await strut.apps.get("tracker").catch(() => null)),
        workflow: !!(await strut.workspace.getWorkflowMetadata("tracker-report")),
        node: !!(await graph.tx((tx) => graph.nodeEngine.readRaw(tx, made.node!))),
        conversations: (await conversationsOf()).length,
        runs: (await Promise.all(result.runs.map((r) => store.getRunSummary(r.workflow, r.runId)))).filter(Boolean).length,
        sessions: (await strut.sessionStore.list()).filter((s) => s.createdBy === person || s.id.startsWith(`${person}/`)).length,
        test: (await tests()).includes(SAMPLE),
      });
      const conversation = (await conversationsOf())[0]!;
      assert.ok(conversation, "the replay's turn opened a conversation");
      assert.deepEqual(await present(), { job: true, app: true, workflow: true, node: true, conversations: 1, runs: result.runs.length, sessions: (await present()).sessions, test: true });
      assert.ok(made.node && made.run);

      // The pair judged by a stand-in judge, through the same door as a test's.
      const pairs = createPairJudge({ dataDir, judge: async () => ({ better: "X", reason: "X is tidier" }), coin: () => true, judged: (samples) => strut.clearReplays(samples) });
      const side = (s: "base" | "change", sample: string, run: string) => ({
        test: "t1",
        case: "c1",
        side: s,
        request: "Build me a tracker app",
        run,
        sample,
        deliverable: result.deliverable,
        dirs: { job: join(dataDir, "jobs", encodeURIComponent(job)) },
        costUsd: 0,
        ms: 1,
      });
      assert.equal(await pairs.record(side("base", SAMPLE, result.runId)), null, "half a pair is not judged");
      assert.equal((await present()).app, true, "nothing goes before its pair is judged");

      const verdict = await pairs.record(side("change", OTHER, "run-other"));
      // X both times: the two orders disagree, so `same` (src/pair-judge.ts `combine`).
      assert.equal(verdict?.better, "same");

      assert.deepEqual(await present(), { job: false, app: false, workflow: false, node: false, conversations: 0, runs: 0, sessions: 0, test: false });
      assert.equal(await exists(join(dataDir, "conversations", "sessions", `${encodeURIComponent(conversation)}.json`)), false, "the conversation's record is gone");
      // Kept: the job run's artifacts, and the verdict.
      assert.equal(await readFile(join(dataDir, "artifacts", made.run!, "notes.md"), "utf8"), "# Tracker\n");
      const file = JSON.parse(await readFile(join(dataDir, "trials", "pairs", "t1.json"), "utf8")) as { verdicts: unknown[] };
      assert.equal(file.verdicts.length, 1);
      assert.deepEqual((await readdir(join(dataDir, "trials"))).sort(), ["pairs"]);
    } finally {
      await strut.close();
    }
  });
});

describe("the boot sweep", () => {
  it("clears every replay a restart left, never a load test's people, and keeps one whose clearing failed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-replay-sweep-"));
    try {
      const { createTests } = await import("./tests.js");
      const { sweepReplays } = await import("./replay-cleanup.js");
      const tests = createTests();
      const load = await tests.create({ by: "admin", minutes: 10 });
      await tests.signUp(load.token, "p256:visitor", async () => false);
      const a = await tests.replayPerson({ sample: "trial-a-1", by: "alice", minutes: 10 });
      const b = await tests.replayPerson({ sample: "trial-b-2", by: "alice", minutes: 10 });
      await mkdir(join(dir, "jobs", "trial-a-1-ff00"), { recursive: true });
      await mkdir(join(dir, "jobs", "trial-b-2-ff00"), { recursive: true });
      const cleared: string[][] = [];
      const closed: string[] = [];
      const swept = await sweepReplays({
        dataDir: dir,
        tests,
        sessionMs: 1000,
        people: {
          stores: {
            runs: async (who) => {
              cleared.push([...who]);
              return 0;
            },
          },
          packages: async () => [],
          runPackageStep: async () => undefined,
        },
        closeJob: async (id) => {
          if (id.startsWith("trial-b-2")) throw new Error("job_busy");
          closed.push(id);
        },
        published: async () => [],
        unpublish: async () => {},
        forgetRecent: () => {},
      });
      assert.deepEqual(swept, ["trial-a-1"]);
      assert.deepEqual(closed, ["trial-a-1-ff00"]);
      assert.deepEqual(cleared, [[a], [b]]);
      assert.deepEqual((await tests.list()).map((t) => t.id).sort(), [load.test.id, "trial-b-2"].sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
