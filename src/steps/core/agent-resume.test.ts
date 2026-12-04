import { describe, it, beforeEach, afterEach } from "node:test";
import http from "node:http";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineStep, flow, step, withStop, type RunEvent } from "../../core.js";
import { buildJournal } from "../../journal.js";
import { runWorkflow } from "../../runner.js";
import { MemorySessionStore, sessionsCapability } from "../../session-store.js";
import { FileRunStore } from "../../store.js";
import { createRegistry } from "../registry.js";
import { bankedTurn, restartNote, type TurnCall } from "./agent.js";

// A turn a restart cut off (docs/agent-step.md "A turn a restart cut off"):
// the step banks each finished model step in its own records beside the run
// log, and a durable resume goes on from the last one instead of starting
// the turn over.

describe("bankedTurn", () => {
  const start = (id: string, thread = 0) => ({ start: { id, thread, lead: [], prompt: "go", messages: [], told: [] } });
  const done = (k: number) => ({ step: k, messages: [{ role: "assistant", content: `step ${k}` }], steps: k, usage: {}, cost: 0, context: 0, calls: k, compactions: 0 });
  const marker = (id: string) => ({ "wf/work#turn/0": { id }, "wf/work#001-job_start": { job: "j", runId: "r" } });

  it("reads the steps up to the last, and the calls of the step after it", () => {
    const records = [
      start("B"),
      { call: 1, tool: "bash", input: { command: "ls" } },
      done(1),
      // Step 2 was cut once (the resume's note named this call, and was
      // never banked), then cut again: both its calls are named.
      { call: 2, tool: "bash", input: { command: "git push" } },
      { call: 2, tool: "bash", input: { command: "git status" } },
    ];
    const turn = bankedTurn(marker("B"), records, "wf/work", 0)!;
    assert.deepEqual(turn.messages, [{ role: "assistant", content: "step 1" }]);
    assert.equal(turn.last?.steps, 1);
    assert.deepEqual(turn.cut.map((c) => c.input), [{ command: "git push" }, { command: "git status" }]);
    assert.deepEqual(bankedTurn(marker("B"), [...records, done(2)], "wf/work", 0)!.cut, []);
  });

  it("none to continue: no records, no marker or another turn's, or a thread another turn moved on", () => {
    assert.equal(bankedTurn(marker("A"), [], "wf/work", 0), undefined);
    assert.equal(bankedTurn(undefined, [start("A"), done(1)], "wf/work", 0), undefined, "re-run from here dropped the marker");
    assert.equal(bankedTurn(marker("B"), [start("A"), done(1)], "wf/work", 0), undefined);
    assert.equal(bankedTurn(marker("A"), [start("A", 4)], "wf/work", 6), undefined);
    assert.ok(bankedTurn(marker("A"), [start("A", 4)], "wf/work", 4));
  });

  it("the note names each call in flight, its input cut at 300 chars", () => {
    assert.equal(
      restartNote([]),
      "[restart-notification] The server restarted during this turn and cut it off; the messages above are every step it finished.\n" +
        "Go on with the task from where the messages above leave off.",
    );
    const long: TurnCall = { call: 1, tool: "bash", input: { command: "x".repeat(400) } };
    const note = restartNote([{ call: 1, tool: "dev_look", input: { n: 4 } }, long]);
    assert.match(note, /In flight when it stopped, result not recorded: dev_look \{"n":4\}; bash \{"command":"x{288}…\. Check whether each took effect before repeating it\./);
  });
});

describe("an agent turn a restart cut off", () => {
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "AI_SDK_LOG_WARNINGS"];
  let saved: Record<string, string | undefined> = {};
  let dir = "";
  beforeEach(async () => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["AI_SDK_LOG_WARNINGS"] = "false";
    dir = await mkdtemp(join(tmpdir(), "strut-agent-resume-"));
  });
  afterEach(async () => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
    await rm(dir, { recursive: true, force: true });
  });

  const sse = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  /** One assistant message calling `calls`, in order, as one model step. */
  const toolUses = (calls: Array<[id: string, name: string, input: unknown]>) =>
    sse({
      type: "message_start",
      message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } },
    }) +
    calls
      .map(
        ([id, name, input], index) =>
          sse({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } }) +
          sse({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
          sse({ type: "content_block_stop", index }),
      )
      .join("") +
    sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } }) +
    sse({ type: "message_stop" });

  /** One assistant message of plain text. */
  const textReply = (text: string) =>
    sse({
      type: "message_start",
      message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } },
    }) +
    sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) +
    sse({ type: "content_block_stop", index: 0 }) +
    sse({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } }) +
    sse({ type: "message_stop" });

  /** A stand-in provider answering request i with `replies[i]`: tool calls,
   *  text, or a status code (an error response); every request body is kept. */
  async function serve(replies: Array<Array<[string, string, unknown]> | string | number>, hold?: (request: number) => Promise<void>) {
    const bodies: any[] = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", async () => {
        bodies.push(JSON.parse(raw));
        await hold?.(bodies.length);
        const reply = replies[bodies.length - 1];
        if (reply === undefined || typeof reply === "number") {
          res.writeHead(typeof reply === "number" ? reply : 500, { "content-type": "application/json" });
          res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `refused request #${bodies.length}` } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(typeof reply === "string" ? textReply(reply) : toolUses(reply));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as any).port}`;
    return { bodies, close: () => server.close() };
  }

  const withoutCache = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => (k === "cache_control" ? undefined : x)));
  const texts = (blocks: any) => (typeof blocks === "string" ? [blocks] : (blocks as any[]).filter((b) => b.type === "text").map((b) => b.text));
  const work = (session?: string) =>
    flow("wf", {
      input: z.any(),
      steps: [
        step("work", "agent", {
          cwd: dir, system: "sys", prompt: "look around", model: "claude-sonnet-4-5", finalAnswer: "Report.",
          toolFilter: ["none"], agentTools: ["dev/look"], reasoning: "provider-default", ...(session ? { session } : {}),
        }),
      ],
    });

  it("goes on from its last finished step: no call runs again, the request carries on from the last one sent, the note names the calls in flight", async () => {
    // Steps 1-3 call one look each; step 4 calls two, and the second never
    // returns — the process dies there. The resumed turn looks once more and
    // answers.
    const s = await serve([
      [["toolu_1", "dev_look", { n: 1 }]],
      [["toolu_2", "dev_look", { n: 2 }]],
      [["toolu_3", "dev_look", { n: 3 }]],
      [["toolu_4", "dev_look", { n: 4 }], ["toolu_5", "dev_look", { n: 5 }]],
      [["toolu_6", "dev_look", { n: 6 }]],
      [["toolu_7", "final_answer", { answer: "done" }]],
    ]);
    const ran: number[] = [];
    let cut!: () => void;
    const dying = new Promise<void>((r) => (cut = r));
    const look = defineStep({
      type: "dev/look",
      description: "Look around.",
      input: z.object({ n: z.number() }),
      output: z.any(),
      run: ({ n }) => {
        ran.push(n);
        if (n === 5) return (cut(), new Promise(() => {})); // the restart
        return Promise.resolve(`looked ${n}`);
      },
    });
    const registry = await createRegistry([look]);
    const store = new FileRunStore(join(dir, "runs"));
    const sessions = new MemorySessionStore();
    try {
      void runWorkflow(work("s1"), {}, registry, { runId: "r1", store, services: { sessions: sessionsCapability(sessions) } });
      await dying;
      await new Promise((r) => setTimeout(r, 50));
      const before = await store.getRunEvents("wf", "r1");
      assert.deepEqual(ran, [1, 2, 3, 4, 5]);
      // The turn is in the step's records, beside the log: the start, a call
      // and a step for each of 1-3, and the two calls step 4 started. The
      // log holds one marker with the turn's id, never a message.
      const records = (await store.stepRecords("wf", "r1", "wf/work")) as any[];
      assert.deepEqual(records.map((r) => (r.start ? "start" : r.step ? `step ${r.step}` : `call ${r.call}`)), [
        "start", "call 1", "step 1", "call 2", "step 2", "call 3", "step 3", "call 4", "call 4",
      ]);
      const markers = before.filter((e) => e.path.includes("#turn/"));
      assert.deepEqual(markers.map((e) => [e.path, e.output]), [["wf/work#turn/0", { id: records[0].start.id }]]);
      assert.equal(s.bodies.length, 4);

      // Boot's durable resume, in a new process: a new lock on the thread.
      const result = await runWorkflow(work("s1"), {}, registry, {
        runId: "r1", store, journal: buildJournal(before), resume: true, services: { sessions: sessionsCapability(sessions) },
      });
      assert.equal(result.status, "success", JSON.stringify(result.error));
      const out = result.output as { result: string; steps: number; session: { turn: number } };
      assert.equal(out.result, "done");
      assert.deepEqual(ran, [1, 2, 3, 4, 5, 6], "no call of the cut turn ran again");
      // Three banked steps, then the resumed turn's two.
      assert.equal(out.steps, 5);
      assert.equal(s.bodies.length, 6);

      // The first resumed request: the cut turn's last request as sent (the
      // prefix: system, tools, every message), then the note in the same
      // user turn as the last tool result.
      const last = withoutCache(s.bodies[3]);
      const next = withoutCache(s.bodies[4]);
      assert.deepEqual(next.system, last.system);
      assert.deepEqual(next.tools, last.tools);
      assert.deepEqual(next.messages.slice(0, -1), last.messages.slice(0, -1));
      const [lastTurn, nextTurn] = [last.messages.at(-1).content, next.messages.at(-1).content];
      assert.deepEqual(nextTurn.slice(0, lastTurn.length), lastTurn);
      const note = restartNote([
        { call: 0, tool: "dev_look", input: { n: 4 } },
        { call: 0, tool: "dev_look", input: { n: 5 } },
      ]);
      assert.deepEqual(texts(nextTurn.slice(lastTurn.length)), [note]);
      assert.match(note, /dev_look \{"n":4\}; dev_look \{"n":5\}/);
      // And every request after it begins with the one before.
      assert.deepEqual(withoutCache(s.bodies[5]).messages.slice(0, next.messages.length), next.messages);

      // The resumed call takes the number the first cut call had.
      const after = (await store.getRunEvents("wf", "r1")).slice(before.length);
      const starts = after.filter((e: RunEvent) => e.type === "step.start" && e.stepType === "tool:dev_look").map((e) => e.path);
      assert.deepEqual(starts, ["wf/work/004-dev_look"]);

      // The thread commits ONE turn: what the model saw, the note included.
      const thread = (await sessions.load("s1"))!;
      assert.equal(thread.turns.length, 1);
      assert.equal(out.session.turn, 0);
      assert.deepEqual(
        thread.messages.map((m: any) => m.role),
        ["user", "assistant", "tool", "assistant", "tool", "assistant", "tool", "user", "assistant", "tool", "assistant", "tool"],
      );
      assert.equal(thread.messages[7]!.content, note);
      // The turn is over: its records are gone, its step.end holds the turn.
      assert.deepEqual(await store.stepRecords("wf", "r1", "wf/work"), []);
    } finally {
      s.close();
    }
  });

  it("a turn cut before its first step ended sends its first request again, with the call in flight named", async () => {
    const s = await serve([
      [["toolu_1", "dev_look", { n: 1 }]],
      [["toolu_2", "final_answer", { answer: "done" }]],
    ]);
    const ran: number[] = [];
    let cut!: () => void;
    const dying = new Promise<void>((r) => (cut = r));
    const look = defineStep({
      type: "dev/look",
      description: "Look around.",
      input: z.object({ n: z.number() }),
      output: z.any(),
      run: ({ n }) => (ran.push(n), cut(), new Promise(() => {})),
    });
    const registry = await createRegistry([look]);
    const store = new FileRunStore(join(dir, "runs"));
    try {
      void runWorkflow(work(), {}, registry, { runId: "r1", store });
      await dying;
      await new Promise((r) => setTimeout(r, 50));
      const before = await store.getRunEvents("wf", "r1");
      const result = await runWorkflow(work(), {}, registry, { runId: "r1", store, journal: buildJournal(before), resume: true });
      assert.equal((result.output as { result: string }).result, "done");
      assert.deepEqual(ran, [1]);
      const [first, resumed] = s.bodies.map((b) => withoutCache(b).messages);
      // The task as first sent, then the note after it in the same user turn.
      assert.equal(resumed.length, 1);
      assert.deepEqual(texts(resumed[0].content), [...texts(first[0].content), restartNote([{ call: 0, tool: "dev_look", input: { n: 1 } }])]);
    } finally {
      s.close();
    }
  });

  it("a turn a tool had ended goes straight to its answer turn: the tool is not asked again", async () => {
    // Step 1 asks a person (the tool ends the turn), then the answer turn,
    // which the process dies in: the log and the records as they stand while
    // it generates are what a resume finds.
    let generating!: () => void;
    const inAnswer = new Promise<void>((r) => (generating = r));
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    const s = await serve([[["toolu_1", "dev_ask", {}]], "first", "Waiting on the person."], async (n) => {
      if (n === 2) {
        generating();
        await answered;
      }
    });
    let asked = 0;
    const ask = defineStep({
      type: "dev/ask",
      description: "Ask a person.",
      input: z.object({}),
      output: z.any(),
      run: async () => (asked++, withStop({ waiting: "a person" })),
    });
    const registry = await createRegistry([ask]);
    const store = new FileRunStore(join(dir, "runs"));
    const flowOf = () =>
      flow("wf", {
        input: z.any(),
        steps: [step("work", "agent", { cwd: dir, system: "sys", prompt: "ask them", model: "claude-sonnet-4-5", finalAnswer: "Report.", toolFilter: ["none"], agentTools: ["dev/ask"], reasoning: "provider-default" })],
      });
    try {
      const first = runWorkflow(flowOf(), {}, registry, { runId: "r1", store });
      await inAnswer;
      const before = await store.getRunEvents("wf", "r1");
      const records = await store.stepRecords("wf", "r1", "wf/work");
      // The dead process's turn: put back what it left, as if it had not
      // gone on (here it does, to end the test's first run).
      answer();
      assert.equal((await first).status, "success");
      for (const r of records) await store.appendStepRecord("wf", "r1", "wf/work", r);
      const result = await runWorkflow(flowOf(), {}, registry, { runId: "r1", store, journal: buildJournal(before), resume: true });
      assert.equal((result.output as { result: string }).result, "Waiting on the person.");
      assert.equal(asked, 1);
      assert.equal(s.bodies.length, 3);
      const turn = withoutCache(s.bodies[2]).messages.at(-1).content;
      const [note, prompt] = texts(turn);
      assert.equal(note, restartNote([]));
      assert.match(prompt, /^The `dev_ask` tool ended this turn — do NOT call any tools\./);
    } finally {
      s.close();
    }
  });

  it("a turn that failed is not continued: its records are dropped, and a resume starts it over", async () => {
    const s = await serve([[["toolu_1", "dev_look", { n: 1 }]], 400]);
    const look = defineStep({
      type: "dev/look",
      description: "Look around.",
      input: z.object({ n: z.number() }),
      output: z.any(),
      run: async ({ n }) => `looked ${n}`,
    });
    const store = new FileRunStore(join(dir, "runs"));
    try {
      const result = await runWorkflow(work(), {}, await createRegistry([look]), { runId: "r1", store });
      assert.equal(result.status, "error");
      const events = await store.getRunEvents("wf", "r1");
      const journal = buildJournal(events);
      assert.ok(journal["wf/work#turn/0"], "the turn began");
      // A turn that ended, answered or not, drops its records: a resume of
      // the failed run starts it over.
      const records = await store.stepRecords("wf", "r1", "wf/work");
      assert.deepEqual(records, []);
      assert.equal(bankedTurn(journal, records, "wf/work", 0), undefined);
    } finally {
      s.close();
    }
  });
});
