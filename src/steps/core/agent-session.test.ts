import { describe, it, beforeEach, afterEach } from "node:test";
import http from "node:http";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineStep, flow, messagesOf, step, withStop } from "../../core.js";
import { RunController } from "../../run-control.js";
import { runWorkflow } from "../../runner.js";
import { MemorySessionStore, sessionsCapability, type NewTurn, type SessionsCapability } from "../../session-store.js";
import { MemoryRunStore } from "../../store.js";
import { createRegistry } from "../registry.js";
import agent from "./agent.js";
import memory from "../lib/context/memory.js";
import { memoryStandIn } from "../../test-util/memory-standin.js";
import { newSshKey, sshPublicKey } from "../../ssh-agent.js";

// Agent sessions (plans/agent-sessions.md), OFFLINE: a stand-in Anthropic
// endpoint records every request body, so what a turn SENDS is asserted on
// the wire — the thread's prefix has to be there byte for byte.

const sse = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const msgStart = (inputTokens = 100) =>
  sse({
    type: "message_start",
    message: {
      id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5",
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 1 },
    },
  });
const toolUse = (id: string, name: string, input: unknown) =>
  sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } }) +
  sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
  sse({ type: "content_block_stop", index: 0 }) +
  sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } }) +
  sse({ type: "message_stop" });
const textBlock = (text: string, stop = "end_turn") =>
  sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
  sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) +
  sse({ type: "content_block_stop", index: 0 }) +
  sse({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 30 } }) +
  sse({ type: "message_stop" });

/** `input` = the input_tokens the stand-in reports for the request — how a
 *  test puts the conversation over the compaction mark. */
type Reply =
  | { tool: [string, string, unknown]; input?: number }
  | { text: string; stop?: string; input?: number }
  | { status: number }
  | { hold: Promise<void>; then: Reply };
type Server = { bodies: any[]; calls: () => number; close: () => void };

/** Serve `replies` in order, one per request. */
async function serve(replies: Reply[]): Promise<Server> {
  const bodies: any[] = [];
  let call = 0;
  const answer = async (reply: Reply, res: http.ServerResponse): Promise<void> => {
    if ("hold" in reply) {
      await reply.hold;
      return answer(reply.then, res);
    }
    if ("status" in reply) {
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(msgStart(reply.input));
    res.write("tool" in reply ? toolUse(...reply.tool) : textBlock(reply.text, reply.stop));
    res.end();
  };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      const reply = replies[call++];
      assert.ok(reply, `unexpected request #${call}`);
      void answer(reply, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as any).port}`;
  return { bodies, calls: () => call, close: () => server.close() };
}

const bash = (id: string, command: string, input?: number): Reply => ({ tool: [id, "bash", { command }], ...(input ? { input } : {}) });
const answer = (id: string, text: string): Reply => ({ tool: [id, "final_answer", { answer: text }] });
const summary = (text: string, stop?: string): Reply => ({ text, ...(stop ? { stop } : {}) });
const text = (t: string): Reply => ({ text: t });
const call = (id: string, name: string, input: unknown): Reply => ({ tool: [id, name, input] });
const systemOf = (body: any): string => (body.system as any[]).map((b) => b.text).join("");
const textOf = (m: any): string => JSON.stringify(m.content);

// Tool-steps for `agentTools`: one that ends the turn (a device that has not
// answered), one that does not — its output's `stop` field is a field, not
// the marker.
const askMac = defineStep({
  type: "dev/ask-mac",
  description: "Ask the Mac.",
  input: z.object({ kind: z.string() }),
  output: z.any(),
  async run() {
    return withStop({ status: "pending" });
  },
});
const recall = defineStep({
  type: "dev/recall",
  description: "Recall a fact.",
  input: z.object({ q: z.string() }),
  output: z.any(),
  async run({ q }) {
    return { facts: [`${q}: 12 May`], stop: true };
  },
});
const registry = { "dev/ask-mac": askMac, "dev/recall": recall };

describe("agent sessions", () => {
  let cwd = "";
  let store: MemorySessionStore;
  let sessions: SessionsCapability;
  let saved: Record<string, string | undefined> = {};
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "STRUT_LLM_PROVIDER", "AI_SDK_LOG_WARNINGS", "STRUT_COMPACT_AT"];
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "strut-session-"));
    store = new MemorySessionStore();
    sessions = sessionsCapability(store);
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["AI_SDK_LOG_WARNINGS"] = "false";
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  const run = (cfg: Record<string, unknown>, ctx: Record<string, unknown> = {}) =>
    agent.run(
      (agent.input as any).parse({
        cwd, system: "sys", prompt: "look around", model: "claude-sonnet-4-5",
        finalAnswer: "Report.", toolFilter: ["bash"], reasoning: "provider-default", ...cfg,
      }),
      {
        runId: "r1", path: "wf/work", scope: {}, input: undefined, emit: async () => {},
        services: { sessions }, registry: {}, ...ctx,
      } as any,
    ) as Promise<any>;

  const seed = (id: string, record: Partial<NewTurn>) =>
    store.appendTurn(id, {
      system: "sys",
      messages: [{ role: "user", content: "earlier" }, { role: "assistant", content: [{ type: "text", text: "done" }] }],
      record: { workflow: "wf", runId: "r0", path: "wf/work", provider: "anthropic", model: "anthropic/x", routed: false, ...record },
    });

  it("sshKeys: bash signs through strut's own agent and never holds the key; the agent goes with the run", async () => {
    const pem = newSshKey();
    const { publicKey } = sshPublicKey(pem);
    const ends: (() => unknown)[] = [];
    const s = await serve([
      bash(
        "toolu_1",
        'test -S "$SSH_AUTH_SOCK" && echo "sock=$SSH_AUTH_SOCK"; echo "pem=$(env | grep -c \'PRIVATE KEY\')"; if command -v ssh-add >/dev/null; then ssh-add -L; else echo no-ssh-add; fi',
      ),
      answer("toolu_2", "done"),
    ]);
    try {
      const out = await run(
        { sshKeys: ["SSH_KEY"] },
        {
          services: { sessions, secrets: { get: async (n: string) => (n === "SSH_KEY" ? pem : undefined) } },
          onRunEnd: (f: () => unknown) => ends.push(f),
        },
      );
      assert.equal(out.result, "done");
      const bashTool = (s.bodies[0].tools as any[]).find((t) => t.name === "bash");
      assert.match(bashTool.description, /An SSH agent holds this shell's keys \(SSH_AUTH_SOCK is set\)/);
      const result = JSON.stringify(s.bodies[1].messages.at(-1));
      const socket = /sock=(\S+?)\\n/.exec(result)?.[1];
      assert.ok(socket, `bash sees a socket: ${result}`);
      assert.match(result, /pem=0/, "no key in the shell's environment");
      if (!result.includes("no-ssh-add")) assert.ok(result.includes(publicKey), "ssh-add lists the key through the agent");
      assert.ok(!result.includes("PRIVATE KEY"));
      // The run's end closes it.
      for (const end of ends) await end();
      assert.equal(existsSync(socket), false);
    } finally {
      s.close();
    }
  });

  it("a second run continues the first: its system prompt, its messages byte for byte, then the new prompt", async () => {
    const s = await serve([
      bash("toolu_1", "echo one"),
      answer("toolu_2", "it is slow"),
      answer("toolu_3", "fixed"),
    ]);
    try {
      const first = await run({ session: "abc", system: "you are careful", prompt: "why is login slow?", tags: { recent: "h1", empty: "" } }, { runId: "r1", principal: "ann" });
      assert.equal(first.result, "it is slow");
      assert.deepEqual(first.session, { id: "abc", turn: 0, offset: 0 });

      const second = await run({ session: "abc", system: "SOMETHING ELSE", prompt: "fix it" }, { runId: "r2", principal: "bob" });
      assert.equal(second.result, "fixed");
      // Turn 0 appended its prompt, the tool call, the tool result, the answer
      // and its result: that is where turn 1 starts.
      const thread = await store.load("abc");
      // `keptSystem`: the step was handed another prompt and ran on the thread's first (what a
      // verify pass reads, so a page rendered into the unused one is not observed).
      assert.deepEqual(second.session, { id: "abc", turn: 1, offset: thread!.turns[0]!.count, keptSystem: true });
      assert.equal(thread!.messages.length, thread!.turns[0]!.count + thread!.turns[1]!.count);

      // On the wire: the frozen system prompt, and turn 0's last request as
      // the unchanged prefix of turn 1's.
      const [, lastOfFirst, firstOfSecond] = s.bodies;
      assert.equal(systemOf(firstOfSecond), "you are careful");
      const prefix = lastOfFirst.messages as unknown[];
      assert.equal(
        JSON.stringify((firstOfSecond.messages as unknown[]).slice(0, prefix.length)),
        JSON.stringify(prefix),
      );
      const sent = JSON.stringify(firstOfSecond.messages);
      assert.ok(sent.includes("why is login slow?") && sent.includes("it is slow") && sent.includes("toolu_1"));
      const last = (firstOfSecond.messages as any[]).at(-1);
      assert.equal(last.role, "user");
      assert.ok(JSON.stringify(last).includes("fix it"));

      // The run log gets the TURN: the system prompt, this prompt, what it generated.
      const turn = messagesOf(second) as any[];
      assert.deepEqual(turn[0], { role: "system", content: "you are careful" });
      assert.ok(JSON.stringify(turn[1]).includes("fix it"));
      assert.ok(!JSON.stringify(turn).includes("why is login slow?"));
      assert.equal(JSON.stringify(turn.slice(1)), JSON.stringify(thread!.messages.slice(thread!.turns[1]!.offset)));

      // Who made each turn is recorded.
      assert.deepEqual(
        thread!.turns.map((t) => [t.turn, t.runId, t.path, t.principal, t.provider, t.routed]),
        [[0, "r1", "wf/work", "ann", "anthropic", false], [1, "r2", "wf/work", "bob", "anthropic", false]],
      );
      assert.ok(thread!.turns[1]!.context!.used > 0);
      // `tags` are kept on the turn's line, the empty ones dropped, and read
      // back without holding the thread (context/recent's hash).
      assert.deepEqual(thread!.turns.map((t) => t.tags), [{ recent: "h1" }, undefined]);
      assert.deepEqual((await sessions.turns("abc")).map((t) => t.tags), [{ recent: "h1" }, undefined]);
      assert.equal(sessions.holder("abc"), undefined);
    } finally {
      s.close();
    }
  });

  it("without `session` nothing changes: no thread, no `session` in the output, no capability needed", async () => {
    const s = await serve([answer("toolu_1", "done")]);
    try {
      const out = await run({}, { services: {} });
      assert.equal(out.result, "done");
      assert.ok(!("session" in out));
      assert.deepEqual(await store.list(), []);
      assert.equal(s.bodies[0].messages.length, 1);
      assert.deepEqual((messagesOf(out) as any[])[0], { role: "system", content: "sys" });
    } finally {
      s.close();
    }
  });

  it("a failed turn appends nothing and lets go of the session; the next turn starts from the same thread", async () => {
    const s = await serve([answer("toolu_1", "first"), { status: 400 }, answer("toolu_3", "third")]);
    try {
      await run({ session: "abc", prompt: "one" });
      const before = JSON.stringify(await store.load("abc"));

      await assert.rejects(run({ session: "abc", prompt: "two" }));
      assert.equal(JSON.stringify(await store.load("abc")), before);
      assert.equal(sessions.holder("abc"), undefined);

      const third = await run({ session: "abc", prompt: "three" });
      assert.equal(third.session.turn, 1);
      const sent = JSON.stringify(s.bodies[2].messages);
      assert.ok(sent.includes("one") && sent.includes("three"));
      assert.ok(!sent.includes("two"), "the failed turn left no trace");
    } finally {
      s.close();
    }
  });

  it("a request refused in the MIDDLE of a turn fails it the same way: the thread is untouched, nothing more is asked", async () => {
    const s = await serve([answer("toolu_1", "first"), bash("toolu_2", "echo two"), { status: 400 }, answer("toolu_4", "third")]);
    try {
      await run({ session: "abc", prompt: "one" });
      const before = JSON.stringify(await store.load("abc"));

      // The provider's words — not a nudge, and an answer committed around it —
      // and the model they came from.
      await assert.rejects(
        run({ session: "abc", prompt: "two" }),
        /agent failed after 1 step\(s\) on anthropic\/claude-sonnet-4-5: no \(HTTP 400: \{"type":"error","error":\{"type":"invalid_request_error","message":"no"\}\}\)/,
      );
      assert.equal(s.calls(), 3);
      assert.equal(JSON.stringify(await store.load("abc")), before);
      assert.equal(sessions.holder("abc"), undefined);

      const third = await run({ session: "abc", prompt: "three" });
      assert.equal(third.session.turn, 1);
      const sent = JSON.stringify(s.bodies[3].messages);
      assert.ok(sent.includes("one") && sent.includes("three"));
      assert.ok(!sent.includes("two"), "the refused turn left no trace");
    } finally {
      s.close();
    }
  });

  it("one turn at a time: a second turn on a held session fails session_busy, before any request", async () => {
    let letGo!: () => void;
    const hold = new Promise<void>((r) => (letGo = r));
    const s = await serve([{ hold, then: answer("toolu_1", "slow one") }, answer("toolu_2", "after")]);
    try {
      const slow = run({ session: "abc" }, { runId: "r1" });
      while (s.calls() < 1) await new Promise((r) => setTimeout(r, 5));
      await assert.rejects(
        run({ session: "abc" }, { runId: "r2" }),
        /session_busy: session "abc" is in use by run r1 \(wf\/work\)/,
      );
      assert.equal(s.calls(), 1);
      // Another session is free.
      letGo();
      assert.equal((await slow).result, "slow one");
      assert.equal((await run({ session: "abc" }, { runId: "r3" })).session.turn, 1);
    } finally {
      s.close();
    }
  });

  it("cancelling mid-stream aborts the in-flight LLM call without force, finalizes as cancelled, and commits nothing to the session", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const s = await serve([{ hold: held, then: answer("toolu_1", "too late") }, answer("toolu_2", "corrected")]);
    try {
      const wf = flow("wf", {
        input: z.any(),
        steps: [
          step("work", "agent", {
            cwd, system: "sys", prompt: "mistaken prompt", model: "claude-sonnet-4-5", finalAnswer: "Report.",
            toolFilter: ["none"], reasoning: "provider-default", session: "abc",
          }),
        ],
      });
      const controller = new RunController("r1", "wf");
      const running = runWorkflow(wf, {}, await createRegistry([]), {
        runId: "r1", store: new MemoryRunStore(), controller, services: { sessions },
      });
      // Wait until the LLM request is in-flight.
      for (let i = 0; i < 100 && s.calls() === 0; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(s.calls(), 1);
      // Cooperative cancel (no force) must abort the in-flight stream immediately.
      controller.cancel();
      const res = await running;
      assert.equal(res.status, "cancelled");
      assert.equal(s.calls(), 1, "aborted stream is not retried");
      assert.equal(sessions.holder("abc"), undefined);
      assert.equal(await store.load("abc"), null, "cancelled turn committed nothing");
      // The next turn starts cleanly as turn 0 without the cancelled prompt in history.
      const next = await run({ session: "abc", prompt: "corrected prompt" }, { runId: "r2" });
      assert.equal(next.session.turn, 0);
      assert.equal(next.result, "corrected");
    } finally {
      release();
      s.close();
    }
  });

  it("a turn a force-cancel abandoned lets go of the session when its run ends; the next turn starts", async () => {
    let reached!: () => void;
    const inTool = new Promise<void>((r) => (reached = r));
    const hang = defineStep({
      type: "dev/hang",
      description: "Wait.",
      input: z.object({}),
      output: z.any(),
      run: () => (reached(), new Promise(() => {})), // never returns
    });
    const s = await serve([call("toolu_1", "dev_hang", {}), answer("toolu_2", "after")]);
    try {
      const wf = flow("wf", {
        input: z.any(),
        steps: [
          step("work", "agent", {
            cwd, system: "sys", prompt: "look around", model: "claude-sonnet-4-5", finalAnswer: "Report.",
            toolFilter: ["none"], agentTools: ["dev/hang"], reasoning: "provider-default", session: "abc",
          }),
        ],
      });
      const controller = new RunController("r1", "wf");
      const running = runWorkflow(wf, {}, await createRegistry([hang]), {
        runId: "r1", store: new MemoryRunStore(), controller, services: { sessions },
      });
      await inTool;
      assert.deepEqual(sessions.holder("abc"), { runId: "r1", path: "wf/work" });
      controller.force();
      assert.equal((await running).status, "cancelled");
      assert.equal(sessions.holder("abc"), undefined);
      // The abandoned turn committed nothing: the next one is turn 0.
      assert.equal((await run({ session: "abc", prompt: "two" }, { runId: "r2" })).session.turn, 0);
    } finally {
      s.close();
    }
  });

  it("an abandoned turn that wakes after its run let go of the session commits nothing", async () => {
    let letGo!: () => void;
    const gate = new Promise<void>((r) => (letGo = r));
    let reached!: () => void;
    const inTool = new Promise<void>((r) => (reached = r));
    const wait = defineStep({
      type: "dev/wait",
      description: "Wait.",
      input: z.object({}),
      output: z.any(),
      async run() {
        reached();
        await gate;
        return { ok: true };
      },
    });
    const s = await serve([call("toolu_1", "dev_wait", {}), answer("toolu_2", "after"), answer("toolu_3", "stale")]);
    const disposers: Array<() => unknown> = [];
    try {
      const abandoned = run(
        { session: "abc", toolFilter: ["none"], agentTools: ["dev/wait"] },
        { runId: "r1", registry: { "dev/wait": wait }, onRunEnd: (fn: () => unknown) => void disposers.push(fn) },
      );
      await inTool;
      // What the runner does once a force-cancel has finalized r1.
      for (const dispose of disposers) await dispose();
      assert.equal(sessions.holder("abc"), undefined);
      assert.equal((await run({ session: "abc", prompt: "two" }, { runId: "r2" })).result, "after");

      letGo();
      await assert.rejects(abandoned, /session_released: session "abc" was let go when run r1 ended/);
      assert.deepEqual((await store.load("abc"))!.turns.map((t) => t.runId), ["r2"]);
    } finally {
      s.close();
    }
  });

  it("refuses an id that looks like a missing template value", async () => {
    const s = await serve([]);
    try {
      await assert.rejects(run({ session: "/review" }), /agent: session "\/review" has an empty segment — is a template value missing\?/);
      await assert.rejects(run({ session: "review-" }), /agent: session "review-" has an invalid segment/);
      await assert.rejects(run({ session: "" }), /agent: session "" is empty/);
      assert.equal(s.calls(), 0);
    } finally {
      s.close();
    }
  });

  it("refuses a sub-agent's session, and a bag without the capability", async () => {
    const s = await serve([]);
    try {
      await assert.rejects(run({ session: "abc" }, { agentTool: true }), /a sub-agent .* cannot take a `session`/);
      await assert.rejects(run({ session: "abc" }, { services: {} }), /session requires the sessions capability/);
      assert.equal(s.calls(), 0);
    } finally {
      s.close();
    }
  });

  it("a thread may change provider: the next turn replays it on the new one", async () => {
    const s = await serve([answer("toolu_1", "carried on")]);
    try {
      await store.appendTurn("switch", {
        system: "sys",
        messages: [
          { role: "user", content: "earlier" },
          { role: "assistant", content: [{ type: "reasoning", text: "openai's thinking" }, { type: "text", text: "done" }] },
        ],
        record: { workflow: "wf", runId: "r0", path: "wf/work", provider: "openai", model: "openai/x", routed: false },
      });
      const out = await run({ session: "switch" });
      assert.equal(out.result, "carried on");
      const sent = JSON.stringify(s.bodies[0].messages);
      assert.ok(sent.includes("earlier") && sent.includes("done"));
      assert.ok(!sent.includes("openai's thinking"), "thinking another provider wrote, without its signature, is not sent");
      const thread = await store.load("switch");
      assert.deepEqual(thread!.turns.map((t) => t.provider), ["openai", "anthropic"]);
    } finally {
      s.close();
    }
  });

  it("session_mismatch: the routing is the first turn's, and another provider's server-run tool calls stay with it", async () => {
    const s = await serve([answer("toolu_1", "past it")]);
    try {
      await seed("routed", { routed: true });
      await assert.rejects(run({ session: "routed" }), /session_mismatch: session "routed" began through the gateway; this turn goes direct/);
      assert.equal(sessions.holder("routed"), undefined);

      const native = {
        system: "sys",
        messages: [
          { role: "user", content: "search" },
          {
            role: "assistant",
            content: [
              { type: "tool-call", toolCallId: "ws_1", toolName: "web_search", input: { query: "q" }, providerExecuted: true },
              { type: "tool-result", toolCallId: "ws_1", toolName: "web_search", output: { type: "json", value: [] } },
            ],
          },
        ],
        record: { workflow: "wf", runId: "r0", path: "wf/work", provider: "openai" as const, model: "openai/x", routed: false },
      };
      await store.appendTurn("native", native);
      await assert.rejects(
        run({ session: "native" }),
        /session_mismatch: session "native" holds openai's own server-run tool calls \(turn 0\), which anthropic cannot read/,
      );
      assert.equal(s.calls(), 0);
      assert.equal(sessions.holder("native"), undefined);

      // A compaction left them behind the replay boundary: never sent again.
      await store.appendTurn("compacted", native);
      await store.appendTurn("compacted", {
        system: "sys",
        messages: [{ role: "user", content: "[compaction] it searched" }],
        record: { workflow: "wf", runId: "r1", path: "wf/work", provider: "openai", model: "openai/x", routed: false, replayFrom: 2 },
      });
      assert.equal((await run({ session: "compacted" })).result, "past it");
    } finally {
      s.close();
    }
  });

  it("session_full: with compaction off, a thread over 90% of the window is refused before any request", async () => {
    process.env["STRUT_COMPACT_AT"] = "1";
    const s = await serve([answer("toolu_1", "fits")]);
    try {
      await seed("full", { context: { used: 990_000, limit: 1_000_000 } });
      await assert.rejects(run({ session: "full" }), /session_full: session "full" holds 990000 tokens/);
      assert.equal(s.calls(), 0);
      assert.equal(sessions.holder("full"), undefined);

      // The window is the RESOLVED model's, not the one on record.
      await seed("roomy", { context: { used: 100_000, limit: 100_000 } });
      assert.equal((await run({ session: "roomy" })).result, "fits");
    } finally {
      s.close();
    }
  });

  // The forced final-answer turn — the loop ended at its step cap without
  // final_answer — is one more request of the SAME conversation. Under
  // Anthropic's preserved thinking a replayed thinking block is bound to
  // system + tools + the messages before it, and the tools head the prompt
  // cache, so the turn sends the loop's own system and tools (inert: their
  // `execute` removed) and only appends to its messages.
  it("the forced final-answer turn carries the loop's own system and tools, and only appends to its messages", async () => {
    const s = await serve([bash("toolu_1", "echo one"), text("one, in the end")]);
    try {
      const out = await run({ session: "abc", system: "you are careful", maxSteps: 1 });
      assert.equal(out.result, "one, in the end");
      assert.equal(s.calls(), 2);
      const [loop, forced] = s.bodies;
      assert.deepEqual(forced.system, loop.system, "the same system prompt");
      assert.deepEqual(forced.tools, loop.tools, "the same tools");
      assert.deepEqual(forced.tool_choice, loop.tool_choice, "the same tool choice — never a forced one");
      assert.deepEqual((forced.tools as any[]).map((t) => t.name).sort(), ["bash", "final_answer"]);
      // Append-only: the loop's request, its tool call, then its result and the
      // forced prompt — one user turn, as the provider renders them.
      const prefix = loop.messages as unknown[];
      assert.equal(JSON.stringify((forced.messages as unknown[]).slice(0, prefix.length)), JSON.stringify(prefix));
      assert.equal(forced.messages.length, prefix.length + 2);
      const last = JSON.stringify((forced.messages as any[]).at(-1));
      assert.ok(last.includes('"role":"user"') && last.includes("toolu_1") && last.includes("do NOT call any tools"));
      // The thread records the forced turn like any other.
      const thread = await store.load("abc");
      assert.ok(JSON.stringify(thread!.messages.at(-2)).includes("do NOT call any tools"));
      assert.ok(JSON.stringify(thread!.messages.at(-1)).includes("one, in the end"));
    } finally {
      s.close();
    }
  });

  it("a tool call in the forced turn runs nothing, answers nothing, and is not committed to the thread", async () => {
    const s = await serve([bash("toolu_1", "echo one"), bash("toolu_2", "echo stray > stray.txt"), answer("toolu_3", "later")]);
    try {
      const out = await run({ session: "abc", maxSteps: 1 });
      assert.equal(s.calls(), 2, "the stray call gets no result — nothing more is asked");
      assert.equal(out.result, "", "nothing to salvage");
      assert.ok(!existsSync(join(cwd, "stray.txt")), "the stripped tool did not execute");
      // The thread holds the loop's turn only: a tool call without its result
      // would fail the thread's next request.
      const thread = await store.load("abc");
      assert.equal((thread!.messages.at(-1) as any).role, "tool");
      assert.ok(!JSON.stringify(thread!.messages).includes("toolu_2"));
      assert.ok(!JSON.stringify(thread!.messages).includes("do NOT call any tools"));
      // And the next turn continues from it.
      assert.equal((await run({ session: "abc" })).result, "later");
      const sent = JSON.stringify(s.bodies[2].messages);
      assert.ok(sent.includes("toolu_1") && !sent.includes("toolu_2"));
    } finally {
      s.close();
    }
  });

  // ── compaction (plans/compaction.md §3) ──────────────────────────────────

  it("reasoning defaults to medium, and the loop, the summarizer and the forced answer all send it", async () => {
    // `reasoning: undefined` drops the helper's pin, so the schema's default applies.
    const current = { model: "claude-sonnet-5-5", reasoning: undefined };
    // A compacting run (loop → summarizer → loop), then a capped one (loop → forced answer).
    for (const [replies, cfg] of [
      [[bash("toolu_1", "echo one", 950_000), summary("HANDOFF: echoed one."), answer("toolu_2", "done")], {}],
      [[bash("toolu_1", "echo one"), text("one, in the end")], { maxSteps: 1 }],
    ] as const) {
      const s = await serve([...replies]);
      try {
        await run({ ...current, ...cfg });
        assert.equal(s.calls(), replies.length);
        for (const body of s.bodies) {
          assert.equal(body.output_config?.effort, "medium", JSON.stringify(body.output_config));
          assert.equal(body.thinking?.type, "adaptive");
        }
      } finally {
        s.close();
      }
    }
  });

  it("compacts between steps: the summarizer sees the loop's prefix, the next request begins at the summary, the record is whole", async () => {
    // The bash step's call reports 950k input tokens of a 1M window: past the
    // mark, with the tool result in, the loop stops and compacts.
    const s = await serve([bash("toolu_1", "echo one", 950_000), summary("HANDOFF: echoed one; answer next."), answer("toolu_2", "done")]);
    const events: any[] = [];
    try {
      const out = await run({ prompt: "echo then answer" }, { emit: async (e: any) => void events.push(e) });
      assert.equal(out.result, "done");
      assert.equal(out.compactions, 1);
      assert.equal(s.calls(), 3);
      const [first, summarizer, after] = s.bodies;

      // The summarizer's request: the same system and tools as the step
      // before it (the prefix the thinking blocks are bound to), no
      // tool_choice, the conversation with the tool result IN, then the
      // instruction.
      assert.equal(systemOf(summarizer), systemOf(first));
      assert.deepEqual(summarizer.tools, first.tools);
      assert.deepEqual(summarizer.tool_choice, first.tool_choice);
      // Tools + system end in a cache breakpoint of their own on every
      // request: the prefix the request after the boundary can read.
      for (const body of [first, summarizer, after]) {
        assert.deepEqual(body.system.at(-1).cache_control, body.cache_control, JSON.stringify(body.system));
      }
      // (The tool result and the instruction are both user turns: one
      // message on the wire, the result first.)
      const msgs = summarizer.messages as any[];
      assert.equal(msgs.length, 3);
      assert.ok(textOf(msgs[0]).includes("echo then answer"));
      assert.equal(msgs[2].role, "user");
      const closing = textOf(msgs[2]);
      assert.ok(closing.includes("tool_result"), "the tool round is closed before the summary");
      assert.ok(closing.indexOf("tool_result") < closing.indexOf("respond with text only."));
      assert.equal(summarizer.max_tokens, 8000);

      // The request after the boundary: the compaction message alone — the
      // summary, the cwd preamble — nothing earlier.
      assert.equal(after.messages.length, 1);
      assert.equal(after.messages[0].role, "user");
      const compaction = textOf(after.messages[0]);
      assert.match(compaction, /\[compaction\] Compacted 3 messages \(~950020 tokens\)/);
      assert.ok(compaction.includes("HANDOFF: echoed one; answer next."));
      assert.ok(!compaction.includes("echo then answer"));

      // The record is whole: the task, the call, the result, the compaction, the answer.
      const turn = messagesOf(out) as any[];
      assert.deepEqual(turn.map((m) => m.role), ["system", "user", "assistant", "tool", "user", "assistant", "tool"]);
      assert.ok(JSON.stringify(turn[1]).includes("echo then answer"));
      assert.ok(JSON.stringify(turn[4]).includes("[compaction]"));

      // One nested event, like a tool call, after the bash call's.
      const paths = events.filter((e) => e.type === "step.start").map((e) => [e.path, e.stepType]);
      assert.deepEqual(paths, [["wf/work/001-bash", "tool:bash"], ["wf/work/002-compaction", "compaction"]]);
      const end = events.find((e) => e.type === "step.end" && e.stepType === "compaction");
      assert.ok(end.output.includes("HANDOFF"));
    } finally {
      s.close();
    }
  });

  it("a thread over the mark is compacted at open: the summary leads the turn, and the next turn replays from it", async () => {
    const s = await serve([summary("HANDOFF: the thread so far."), answer("toolu_1", "went on"), answer("toolu_2", "and again")]);
    try {
      await seed("long", { context: { used: 990_000, limit: 1_000_000 } });
      const out = await run({ session: "long", prompt: "carry on" }, { runId: "r1" });
      assert.equal(out.result, "went on");
      assert.equal(out.compactions, 1);
      assert.deepEqual(out.session, { id: "long", turn: 1, offset: 2 });

      // The summarizer read the thread (and only the thread), under its system prompt.
      const [summarizer, first] = s.bodies;
      assert.equal(systemOf(summarizer), "sys");
      assert.equal(summarizer.messages.length, 3);
      assert.ok(textOf(summarizer.messages[0]).includes("earlier"));
      assert.ok(textOf(summarizer.messages[2]).includes("Do not call any tools"));

      // This turn's first request: the compaction message, then the task
      // (two user turns, one message on the wire); nothing of the thread.
      assert.deepEqual(first.messages.map((m: any) => m.role), ["user"]);
      const opening = textOf(first.messages[0]);
      assert.ok(opening.includes("[compaction] Compacted 2 messages (~990000 tokens)"));
      assert.ok(opening.indexOf("[compaction]") < opening.indexOf("carry on"));
      assert.ok(!opening.includes('"earlier"'), "nothing of the thread");

      // The line records the boundary: the thread's index of the compaction
      // message (the 2 seeded messages come first), and the next turn replays from it.
      const thread = await store.load("long");
      assert.deepEqual(thread!.turns.map((t) => t.replayFrom), [0, 2]);
      // The seeded 2, then this turn: the summary, the task, the call, its result.
      assert.equal(thread!.messages.length, 2 + 4);
      assert.ok(JSON.stringify(thread!.messages[2]).includes("[compaction]"));

      const again = await run({ session: "long", prompt: "once more" }, { runId: "r2" });
      assert.equal(again.result, "and again");
      assert.ok(!("compactions" in again));
      const next = s.bodies[2];
      assert.ok(textOf(next.messages[0]).includes("[compaction]"));
      assert.ok(!JSON.stringify(next.messages).includes('"earlier"'), "nothing of the thread");
      assert.equal(thread!.turns.length + 1, (await store.load("long"))!.turns.length);
      assert.equal((await store.load("long"))!.replayFrom, 2);
    } finally {
      s.close();
    }
  });

  it("a summarizer that fails, or stops short, is a warning: the loop goes on uncompacted and the step succeeds", async () => {
    const s = await serve([
      bash("toolu_1", "echo one", 950_000),
      { status: 400 }, // the summarizer, refused
      bash("toolu_2", "echo two", 960_000),
      summary("cut off mid", "max_tokens"), // the summarizer again, truncated
      answer("toolu_3", "done anyway"),
    ]);
    try {
      const out = await run({ prompt: "keep going" });
      assert.equal(out.result, "done anyway");
      assert.ok(!("compactions" in out));
      assert.equal(s.calls(), 5);
      // Every real request still carried the whole conversation.
      for (const i of [2, 4]) assert.ok(JSON.stringify(s.bodies[i].messages).includes("keep going"), `request #${i + 1}`);
      assert.ok(!JSON.stringify(s.bodies[4].messages).includes("[compaction]"));
    } finally {
      s.close();
    }
  });

  it("a bash result is capped at the window's headroom: 16k chars on a 200k model", async () => {
    const s = await serve([bash("toolu_1", "head -c 40000 /dev/zero | tr '\\0' a"), answer("toolu_2", "saw it")]);
    try {
      const out = await run({ model: "claude-haiku-4-5", prompt: "read a lot" });
      assert.equal(out.result, "saw it");
      const result = textOf(s.bodies[1].messages[2]);
      assert.ok(result.length < 16_000 + 600, `${result.length} chars`);
      assert.ok(result.includes("chars truncated"));
    } finally {
      s.close();
    }
  });

  it("a tool-step's result is capped as a whole at the same headroom: thousands of short rows to their first and last", async () => {
    const rows = defineStep({
      type: "dev/rows",
      description: "Every row.",
      input: z.object({}),
      output: z.any(),
      async run() {
        return { rows: Array.from({ length: 5000 }, (_, i) => ({ id: `row-${i}`, status: "open" })), total: 5000 };
      },
    });
    const s = await serve([call("toolu_1", "dev_rows", {}), answer("toolu_2", "saw them")]);
    try {
      const out = await run({ model: "claude-haiku-4-5", toolFilter: ["none"], agentTools: ["dev/rows"] }, { registry: { "dev/rows": rows } });
      assert.equal(out.result, "saw them");
      const sent = (s.bodies[1].messages[2].content as any[]).find((b) => b.type === "tool_result");
      const text = typeof sent.content === "string" ? sent.content : sent.content.map((b: any) => b.text).join("");
      assert.ok(text.length <= 16_000, `${text.length} chars`);
      const read = JSON.parse(text);
      assert.equal(read.total, 5000);
      const gap = read.rows.find((r: object) => "omitted" in r);
      assert.ok(gap && gap.omitted > 4000, JSON.stringify(gap));
      assert.deepEqual(read.rows[0], { id: "row-0", status: "open" });
      assert.deepEqual(read.rows.at(-1), { id: "row-4999", status: "open" });
    } finally {
      s.close();
    }
  });

  // ── a tool that ends the turn ────────────────────────────────────────────

  it("a tool output marked withStop ends the turn after that round: one answer turn with inert tools, no nudge", async () => {
    const s = await serve([call("toolu_1", "dev_ask_mac", { kind: "chats.unseen" }), text("Waiting for your Mac.")]);
    const events: any[] = [];
    try {
      const out = await run(
        { session: "abc", toolFilter: ["none"], agentTools: ["dev/ask-mac"] },
        { registry, emit: async (e: any) => void events.push(e) },
      );
      assert.equal(out.result, "Waiting for your Mac.");
      assert.deepEqual(out.stopped, { tool: "dev_ask_mac" });
      assert.equal(s.calls(), 2, "the loop stopped; nothing was nudged");
      const [loop, answerTurn] = s.bodies;
      // The answer turn is the loop's own prefix (tools inert), then the stop prompt.
      assert.deepEqual(answerTurn.tools, loop.tools);
      assert.deepEqual(answerTurn.system, loop.system);
      const last = JSON.stringify((answerTurn.messages as any[]).at(-1));
      assert.ok(last.includes("toolu_1") && last.includes("ended this turn") && last.includes("do NOT call any tools"));
      assert.ok(last.includes("pending"), "the tool's result is in");
      assert.ok(!last.includes("\"stop\"") && !last.includes("_stop"), "the marker is not in what the model sees");
      // The tool ran once and shows as a run event; the thread is committed.
      assert.deepEqual(events.filter((e) => e.type === "step.start").map((e) => e.stepType), ["tool:dev_ask_mac"]);
      assert.equal((await store.load("abc"))!.turns.length, 1);
    } finally {
      s.close();
    }
  });

  it("after a stop, a tool the model calls anyway runs nothing; plain-text mode answers the same way", async () => {
    let ran = 0;
    const counted = { ...askMac, async run() { ran++; return withStop({ status: "pending" }); } };
    const s = await serve([
      call("toolu_1", "dev_ask_mac", { kind: "chats.unseen" }),
      call("toolu_2", "dev_ask_mac", { kind: "chats.unseen" }),
      call("toolu_3", "dev_ask_mac", { kind: "chats.list" }),
      text("Still waiting."),
    ]);
    try {
      const cfg = { toolFilter: ["none"], agentTools: ["dev/ask-mac"] };
      const ctx = { registry: { "dev/ask-mac": counted } };
      const out = await run(cfg, ctx);
      assert.equal(s.calls(), 2);
      assert.equal(ran, 1, "the call in the answer turn never executed");
      assert.equal(out.result, "");
      // Plain-text mode (no finalAnswer, no schema).
      const plain = await run({ ...cfg, finalAnswer: undefined }, ctx);
      assert.equal(plain.result, "Still waiting.");
      assert.deepEqual(plain.stopped, { tool: "dev_ask_mac" });
      assert.equal(s.calls(), 4);
    } finally {
      s.close();
    }
  });

  it("a stop inside the premature-stop nudge ends that loop too", async () => {
    const s = await serve([text("Let me check your chats."), call("toolu_2", "dev_ask_mac", { kind: "chats.unseen" }), text("Waiting for your Mac.")]);
    try {
      const out = await run({ toolFilter: ["none"], agentTools: ["dev/ask-mac"] }, { registry });
      assert.equal(s.calls(), 3, "the nudge's loop stopped at the stop; the answer turn followed");
      assert.equal(out.result, "Waiting for your Mac.");
      assert.deepEqual(out.stopped, { tool: "dev_ask_mac" });
      assert.ok(JSON.stringify((s.bodies[2].messages as any[]).at(-1)).includes("ended this turn"));
    } finally {
      s.close();
    }
  });

  it("an unmarked output leaves the loop alone, a `stop: true` field of its own included", async () => {
    const s = await serve([call("toolu_1", "dev_recall", { q: "Kate" }), answer("toolu_2", "12 May")]);
    try {
      const out = await run({ toolFilter: ["none"], agentTools: ["dev/recall"] }, { registry });
      assert.equal(out.result, "12 May");
      assert.ok(!("stopped" in out));
      assert.equal(s.calls(), 2);
    } finally {
      s.close();
    }
  });

  // ── retain (compaction) ──────────────────────────────────────────────────

  it("retain replaces what the summary is told to keep", async () => {
    const s = await serve([bash("toolu_1", "echo one", 950_000), summary("HANDOFF."), answer("toolu_2", "done")]);
    try {
      const retain = "the chats read, by chat id; message uuids and View links, word for word";
      await run({ prompt: "catch me up", retain });
      const instruction = textOf((s.bodies[1].messages as any[]).at(-1));
      assert.ok(instruction.includes(retain));
      assert.ok(!instruction.includes("the commands run"), "not the default's");
      // Without it, the default.
      const s2 = await serve([bash("toolu_1", "echo one", 950_000), summary("HANDOFF."), answer("toolu_2", "done")]);
      try {
        await run({ prompt: "catch me up" });
        assert.ok(textOf((s2.bodies[1].messages as any[]).at(-1)).includes("the commands run"));
      } finally {
        s2.close();
      }
    } finally {
      s.close();
    }
  });

  // ── carry (what a compaction must not drop) ─────────────────────────────

  /** A turn as the shipped workflows make one: the server's memory, then the agent. */
  const remembering = (server: ReturnType<typeof memoryStandIn>, s: Server) => async (prompt: string, cfg: Record<string, unknown> = {}) => {
    const services = { sessions, graph: server.graph, conceptSources: server.conceptSources };
    const mem = await memory.run(memory.input.parse({ name: "Organization", session: "s1" }), { runId: "r1", path: "wf/memory", services } as any);
    const before = s.calls();
    const out = await run({ session: "s1", toolFilter: ["bash"], prompt: `${mem.text}${prompt}`, tags: { memory: mem.hash, picked: mem.ids }, carry: [mem.carry, undefined, { text: "" }], ...cfg }, { services });
    return { sent: mem.text, out, requests: s.bodies.slice(before).map((b) => JSON.stringify(b.messages)) };
  };
  const ROOT = "What this organization knows.";
  const times = (body: string, words: string) => body.split(words).length - 1;

  it("carry: a thread compacted at the open of a turn still answers with the memory in front of it, and the turn after is not sent it again", async () => {
    const s = await serve([
      { tool: ["toolu_1", "final_answer", { answer: "one" }], input: 990_000 },
      summary("HANDOFF: so far."),
      answer("toolu_2", "two"),
      answer("toolu_3", "three"),
    ]);
    try {
      const turn = remembering(memoryStandIn(), s);
      const first = await turn("hello");
      assert.ok(first.sent.includes(ROOT));
      const second = await turn("carry on");
      assert.equal(second.sent, "", "the thread had it when the turn began");
      assert.equal(second.out.compactions, 1);
      const [summarizer, answering] = second.requests;
      assert.equal(times(summarizer!, ROOT), 1, "what the summary replaces");
      assert.equal(times(answering!, ROOT), 1, "the request that answers holds it");
      assert.ok(answering!.indexOf("HANDOFF") < answering!.indexOf(ROOT) && answering!.indexOf(ROOT) < answering!.indexOf("carry on"), answering);
      const third = await turn("and again");
      assert.equal(third.sent, "", "carried over: the thread has it");
      assert.equal(times(third.requests[0]!, ROOT), 1);
      const lines = await sessions.turns("s1");
      assert.deepEqual(lines.map((l) => l.carried), [undefined, { memory: lines[0]!.tags!["memory"] }, undefined]);
      // Append-only: the turn after replays the same bytes from the boundary.
      const { messages, replayFrom } = (await store.load("s1"))!;
      assert.ok(JSON.stringify(messages[replayFrom]).includes("[compaction]") && JSON.stringify(messages[replayFrom]).includes(ROOT));
    } finally {
      s.close();
    }
  });

  it("carry: a compaction in the middle of a turn keeps it too, each time, and the next turn knows", async () => {
    const s = await serve([
      bash("toolu_1", "echo one", 950_000),
      summary("HANDOFF: echoed one."),
      bash("toolu_2", "echo two", 950_000),
      summary("HANDOFF: echoed two."),
      answer("toolu_3", "done"),
      answer("toolu_4", "more"),
    ]);
    try {
      const turn = remembering(memoryStandIn(), s);
      const first = await turn("a long job");
      assert.equal(first.out.compactions, 2);
      const [, , after, , again] = first.requests;
      for (const [body, words] of [[after!, "echoed one."], [again!, "echoed two."]] as const) {
        assert.ok(!body.includes("a long job"), "the prompt it came in is gone");
        assert.equal(times(body, ROOT), 1);
        assert.ok(body.includes(words));
      }
      assert.ok(!again!.includes("HANDOFF: echoed one."));
      const second = await turn("go on");
      assert.equal(second.sent, "");
      assert.equal(times(second.requests[0]!, ROOT), 1);
      assert.deepEqual((await sessions.turns("s1")).map((l) => !!l.carried), [true, false]);
    } finally {
      s.close();
    }
  });

  it("carry: at the open of a turn whose own prompt brings it, it is not said twice; a line only the thread had counts as not seen", async () => {
    const s = await serve([
      { tool: ["toolu_1", "final_answer", { answer: "one" }], input: 990_000 },
      summary("HANDOFF: so far."),
      answer("toolu_2", "two"),
    ]);
    try {
      const server = memoryStandIn();
      const turn = remembering(server, s);
      await turn("hello", { tags: { memory: "x", picked: "old1 old2" } });
      server.pages["Goals"]!.description = "What we are working toward";
      const second = await turn("carry on");
      assert.ok(second.sent.includes("What we are working toward"), "it changed, so the prompt has it");
      assert.equal(times(second.requests[1]!, ROOT), 1);
      const { alreadySent } = await import("../lib/context/recent.js");
      const { lastSent } = await import("../lib/context/_picked.js");
      const lines = await sessions.turns("s1");
      assert.equal(alreadySent(lines, lines[1]!.tags!["memory"]!, "memory"), true);
      assert.deepEqual([...lastSent(lines)], [], "the lines picked before went with the compaction");
    } finally {
      s.close();
    }
  });

  it("carry: at the open of a turn whose prompt brings a part of it, only its `rest` follows the summary; in the middle of one, the whole", async () => {
    const s = await serve([
      { tool: ["toolu_1", "final_answer", { answer: "one" }], input: 990_000 },
      summary("HANDOFF: so far."),
      bash("toolu_2", "echo two", 950_000),
      summary("HANDOFF: echoed two."),
      answer("toolu_3", "three"),
    ]);
    try {
      await run({ session: "s1", toolFilter: ["bash"], prompt: "hello" });
      const carry = [{ text: "LEAD\nOLD LINE\nNEW LINE", rest: "LEAD\nOLD LINE", tags: { picked: "old new" } }];
      await run({ session: "s1", toolFilter: ["bash"], prompt: "LEAD\nNEW LINE\n\ncarry on", carry });
      const [open, midway] = [s.bodies[2], s.bodies[4]].map((b) => JSON.stringify(b.messages));
      assert.deepEqual([times(open!, "OLD LINE"), times(open!, "NEW LINE")], [1, 1], open);
      assert.ok(open!.indexOf("HANDOFF") < open!.indexOf("OLD LINE") && open!.indexOf("OLD LINE") < open!.indexOf("NEW LINE"));
      assert.deepEqual([times(midway!, "OLD LINE"), times(midway!, "NEW LINE")], [1, 1], "the prompt is gone with the rest");
      assert.deepEqual((await sessions.turns("s1")).at(-1)!.carried, { picked: "old new" });
    } finally {
      s.close();
    }
  });

  it("carry: the ids are kept on the line of a turn that was compacted at its open alone", async () => {
    const s = await serve([{ tool: ["toolu_1", "final_answer", { answer: "one" }], input: 990_000 }, summary("HANDOFF: so far."), answer("toolu_2", "two")]);
    try {
      await run({ session: "s1", toolFilter: ["bash"], prompt: "hello" });
      await run({ session: "s1", toolFilter: ["bash"], prompt: "NEW LINE\n\ncarry on", carry: [{ text: "OLD LINE\nNEW LINE", rest: "OLD LINE", tags: { picked: "old new" } }] });
      assert.deepEqual((await sessions.turns("s1")).map((l) => l.carried), [undefined, { picked: "old new" }]);
    } finally {
      s.close();
    }
  });

  it("keeps on a turn's line what was said and what was answered, in a few words", async () => {
    const s = await serve([answer("toolu_1", "one")]);
    try {
      await run({ session: "s1", prompt: "a line before it. Is it broken?", message: "Is it broken?" });
      const [line] = await sessions.turns("s1");
      assert.equal(line!.exchange?.said, "Is it broken?", "the message, not the prompt around it");
    } finally {
      s.close();
    }
  });

  it("carry: nothing without a compaction, and a summarizer that fails drops nothing", async () => {
    const s = await serve([bash("toolu_1", "echo one", 950_000), { status: 400 }, answer("toolu_2", "done"), answer("toolu_3", "ok")]);
    try {
      const failed = await run({ session: "s2", prompt: "hi", carry: [{ text: "KEEP THIS", tags: { memory: "h" } }] });
      assert.ok(!("compactions" in failed));
      await run({ session: "s3", prompt: "hi", carry: [{ text: "KEEP THIS", tags: { memory: "h" } }] });
      assert.ok(s.bodies.every((b) => !JSON.stringify(b.messages).includes("KEEP THIS")));
      for (const id of ["s2", "s3"]) assert.equal((await sessions.turns(id))[0]!.carried, undefined);
    } finally {
      s.close();
    }
  });

  // ── no built-ins ─────────────────────────────────────────────────────────

  it("toolFilter: ['none'] needs neither git nor rg: an agent with only agentTools runs on an empty PATH", async () => {
    const s = await serve([call("toolu_1", "dev_recall", { q: "Kate" }), answer("toolu_2", "12 May")]);
    const path = process.env["PATH"];
    const empty = mkdtempSync(join(tmpdir(), "strut-nopath-"));
    process.env["PATH"] = empty;
    try {
      const out = await run({ session: "abc", toolFilter: ["none"], agentTools: ["dev/recall"] }, { registry });
      assert.equal(out.result, "12 May");
      assert.deepEqual((s.bodies[0].tools as any[]).map((t) => t.name).sort(), ["dev_recall", "final_answer"]);
    } finally {
      process.env["PATH"] = path;
      rmSync(empty, { recursive: true, force: true });
      s.close();
    }
  });

  it("the working directory is named only to an agent with a file built-in: toolFilter: ['none'] gets the prompt alone", async () => {
    const s = await serve([answer("toolu_1", "ok"), answer("toolu_2", "ok")]);
    try {
      await run({ toolFilter: ["bash"] });
      await run({ toolFilter: ["none"], agentTools: ["dev/recall"] }, { registry });
      const [withFiles, without] = s.bodies.map((b) => textOf(b.messages[0]));
      assert.ok(withFiles.includes(`Working directory (${cwd}) is empty.`), withFiles);
      assert.doesNotMatch(without, /Working directory/);
      assert.match(without, /look around/);
    } finally {
      s.close();
    }
  });
  // ── proposals (plans/proposals.md) ───────────────────────────────────────

  it("a tool in `approve` records a proposal instead of running; the next turn of the thread is told the decision once", async () => {
    const { proposalsCapability, decideProposal, proposalsRoot, listProposals, PROPOSAL_RESULT_PREFIX } = await import("../../proposals.js");
    const ran: unknown[] = [];
    const write = defineStep({
      type: "dev/write",
      description: "Write a thing. Details follow.",
      input: z.object({ name: z.string() }),
      output: z.any(),
      async run(cfg) {
        ran.push(cfg);
        return { wrote: cfg.name };
      },
    });
    const reg = { ...registry, "dev/write": write };
    const proposals = proposalsCapability(cwd);
    const services = { sessions, proposals };
    const s = await serve([call("toolu_1", "dev_write", { name: "x", rationale: "it is missing" }), answer("toolu_2", "proposed it")]);
    try {
      const out = await run({ session: "abc", toolFilter: ["none"], agentTools: ["dev/write"], approve: ["dev/write"] }, { registry: reg, services, job: "j1" });
      assert.equal(out.result, "proposed it");
      assert.deepEqual(ran, [], "the gated step did not run");
      const tool = (s.bodies[0].tools as any[]).find((t) => t.name === "dev_write");
      assert.ok(tool.description.includes("PROPOSED, not run"));
      assert.ok("rationale" in tool.input_schema.properties);
      const [rec] = await listProposals(proposalsRoot(cwd));
      assert.ok(rec);
      assert.deepEqual(rec!.input, { name: "x" });
      assert.equal(rec!.rationale, "it is missing");
      assert.deepEqual([rec!.by.session, rec!.by.job, rec!.by.runId], ["abc", "j1", "r1"]);
      // The model read the pending result, nothing more.
      const seen = textOf((s.bodies[1].messages as any[]).at(-1));
      assert.ok(/status[^a-z]{0,6}pending/.test(seen) && seen.includes(rec!.id), seen);
    } finally {
      s.close();
    }

    const decided = await decideProposal(proposalsRoot(cwd), (await listProposals(proposalsRoot(cwd)))[0]!.id, { action: "accept", by: "bob" }, { registry: reg, services });
    assert.equal((decided.body as any).status, "applied");
    assert.deepEqual(ran, [{ name: "x" }]);

    // The next turn opens with the decision, before the prompt; the one after does not repeat it.
    const s2 = await serve([answer("toolu_3", "noted"), answer("toolu_4", "again")]);
    try {
      await run({ session: "abc", toolFilter: ["none"], agentTools: ["dev/write"], approve: ["dev/write"], prompt: "and now?" }, { registry: reg, services, runId: "r2" });
      const told = (s2.bodies[0].messages as any[]).at(-1);
      assert.equal(told.role, "user");
      const text = textOf(told);
      assert.ok(text.includes(`${PROPOSAL_RESULT_PREFIX} `) && text.includes(` applied · dev/write \\"Write a thing.\\"`), text);
      assert.ok(text.indexOf(PROPOSAL_RESULT_PREFIX) < text.indexOf("and now?"));
      await run({ session: "abc", toolFilter: ["none"], agentTools: ["dev/write"], approve: ["dev/write"], prompt: "later" }, { registry: reg, services, runId: "r3" });
      assert.ok(!textOf((s2.bodies[1].messages as any[]).at(-1)).includes(PROPOSAL_RESULT_PREFIX));
    } finally {
      s2.close();
    }
  });

  // `meta/run-step` beside a gated tool (plans/one-job-agent.md §6): the
  // tool asks the person first, so running the same step through
  // meta/run-step is refused. Building is not: a workflow that holds the
  // step publishes and runs as written.
  describe("meta/run-step and `approve`", () => {
    const sent: unknown[] = [];
    const send = defineStep({
      type: "mail/send",
      description: "Send a mail.",
      input: z.object({ to: z.string() }),
      output: z.any(),
      async run(cfg) {
        sent.push(cfg);
        return { sent: cfg.to };
      },
    });
    const META = ["meta/run-step", "meta/publish-workflow", "meta/run-workflow"];
    const setup = async (extra: Record<string, unknown> = {}) => {
      sent.length = 0;
      const [{ proposalsCapability }, { buildAuthoringCapability }, { WorkspaceManager }] = await Promise.all([
        import("../../proposals.js"),
        import("../../authoring.js"),
        import("../../workspace.js"),
      ]);
      const lib = await createRegistry([]);
      const reg = { ...registry, "mail/send": send, ...Object.fromEntries(META.map((t) => [t, lib[t]!])), ...extra } as typeof registry;
      const services: Record<string, unknown> = { sessions, proposals: proposalsCapability(cwd) };
      services["authoring"] = buildAuthoringCapability({ workspace: new WorkspaceManager(join(cwd, "ws")), store: new MemoryRunStore(), getRegistry: async () => reg, services });
      return { reg, services };
    };
    const resultOf = (body: any, id: string): string =>
      JSON.stringify((body.messages as any[]).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((p: any) => p.type === "tool_result" && p.tool_use_id === id));

    it("refuses a type the agent asks before running, and says to call it as the tool", async () => {
      const { reg, services } = await setup();
      const s = await serve([
        call("toolu_1", "meta_run_step", { type: "mail/send", config: { to: "a@b.c" } }),
        call("toolu_2", "meta_run_step", { type: "mail/send@v2", config: { to: "a@b.c" } }),
        answer("toolu_3", "refused"),
      ]);
      try {
        const out = await run({ toolFilter: ["none"], agentTools: ["mail/send", ...META], approve: ["mail/send"] }, { registry: reg, services });
        assert.equal(out.result, "refused");
        assert.deepEqual(sent, [], "mail/send did not run");
        const seen = resultOf(s.bodies[1], "toolu_1");
        assert.match(seen, /mail\/send/);
        assert.match(seen, /mail_send/, "names the tool to call instead");
        assert.match(resultOf(s.bodies[2], "toolu_2"), /mail_send/, "a pin is the same step");
      } finally {
        s.close();
      }
    });

    it("refuses it by a package's own name, and under an app, where the gated tool is left out", async () => {
      const { reg, services } = await setup();
      const pkgReg = { ...reg, "acme/mail/send": send };
      const s = await serve([
        call("toolu_1", "meta_run_step", { type: "send", config: { to: "a@b.c" } }),
        call("toolu_2", "meta_run_step", { type: "acme/mail/send", config: { to: "a@b.c" } }),
        answer("toolu_3", "refused"),
        call("toolu_4", "meta_run_step", { type: "mail/send", config: { to: "a@b.c" } }),
        answer("toolu_5", "refused"),
      ]);
      try {
        await run({ toolFilter: ["none"], agentTools: ["send", ...META], approve: ["send"] }, { registry: pkgReg, services, package: "acme/mail" });
        assert.match(resultOf(s.bodies[1], "toolu_1"), /your tool send:/, "named as the model sees it");
        assert.match(resultOf(s.bodies[2], "toolu_2"), /your tool send:/);
        await run({ toolFilter: ["none"], agentTools: ["mail/send", ...META], approve: ["mail/send"] }, { registry: reg, services, app: { name: "canvas", version: "v1" } });
        assert.ok(!(s.bodies[3].tools as any[]).some((t) => t.name === "mail_send"), "the gated tool is not offered");
        assert.match(resultOf(s.bodies[4], "toolu_4"), /mail_send/);
        assert.deepEqual(sent, []);
      } finally {
        s.close();
      }
    });

    it("runs it for an agent that does not ask before it (the builder's case)", async () => {
      const { reg, services } = await setup();
      const s = await serve([call("toolu_1", "meta_run_step", { type: "mail/send", config: { to: "a@b.c" } }), answer("toolu_2", "sent")]);
      try {
        await run({ toolFilter: ["none"], agentTools: ["mail/send", ...META] }, { registry: reg, services });
        assert.deepEqual(sent, [{ to: "a@b.c" }]);
      } finally {
        s.close();
      }
    });

    it("runs it as the calling run would: on its job, as its person, so a proposal it makes is theirs", async () => {
      const { proposerOf } = await import("../lib/knowledge/_shared.js");
      // graph/edit-node on a page whose text is in git: it proposes.
      const edit = defineStep({
        type: "page/edit",
        description: "Propose a change to a page.",
        input: z.object({ page: z.string() }),
        output: z.any(),
        async run(cfg, ctx) {
          const bag = ctx.services as { proposals: { propose(p: unknown): Promise<{ id: string }> } };
          const rec = await bag.proposals.propose({ step: "mail/send", input: { to: "a@b.c" }, title: `Change ${cfg.page}.`, by: proposerOf(ctx) });
          return { proposed: rec.id };
        },
      });
      const { reg, services } = await setup({ "page/edit": edit });
      const s = await serve([call("toolu_1", "meta_run_step", { type: "page/edit", config: { page: "Job" } }), answer("toolu_2", "proposed")]);
      try {
        await run({ toolFilter: ["none"], agentTools: ["page/edit", ...META] }, { registry: reg, services, job: "j1", actor: "ann", principal: "ann" });
        const [p, ...more] = await (services["proposals"] as { list(): Promise<any[]> }).list();
        assert.equal(more.length, 0);
        assert.deepEqual([p.by.job, p.by.actor, p.by.principal, p.title], ["j1", "ann", "ann", "Change Job."]);
        const seen = JSON.parse(JSON.parse(resultOf(s.bodies[1], "toolu_1")).content);
        assert.equal(seen.status, "success");
        assert.deepEqual(seen.output, { proposed: p.id }, "the step's output comes back as before");
      } finally {
        s.close();
      }
    });

    it("leaves building alone: a workflow holding the gated step publishes and runs as written", async () => {
      const { reg, services } = await setup();
      const yaml = 'name: mailer\nsteps:\n  - id: send\n    type: mail/send\n    config:\n      to: "{{ input.to }}"\n';
      const s = await serve([
        call("toolu_1", "meta_publish_workflow", { name: "mailer", yaml }),
        call("toolu_2", "meta_run_workflow", { name: "mailer", input: { to: "a@b.c" } }),
        answer("toolu_3", "built"),
      ]);
      try {
        await run({ toolFilter: ["none"], agentTools: ["mail/send", ...META], approve: ["mail/send"] }, { registry: reg, services });
        assert.doesNotMatch(resultOf(s.bodies[1], "toolu_1"), /error/i);
        assert.deepEqual(sent, [{ to: "a@b.c" }], "the workflow's step ran");
      } finally {
        s.close();
      }
    });

    it("holds a sub-agent's meta/run-step to its parent's gates, whatever it holds", async () => {
      const { reg, services } = await setup();
      const regWithAgent = { ...reg, agent };
      const sub = { system: "sys", prompt: "send it", toolFilter: ["none"], finalAnswer: "Report.", model: "claude-sonnet-4-5", reasoning: "provider-default", cwd };
      const s = await serve([
        // The parent hands a sub-agent meta/run-step alone (no mail/send, so no gate of its own) …
        call("toolu_1", "agent", { ...sub, agentTools: ["meta/run-step"] }),
        // … whose run-step call is refused,
        call("toolu_s1", "meta_run_step", { type: "mail/send", config: { to: "a@b.c" } }),
        answer("toolu_s2", "could not"),
        // … and another that gates a tool of its own, and not mail/send.
        call("toolu_2", "agent", { ...sub, agentTools: ["dev/recall", "meta/run-step"], approve: ["dev/recall"] }),
        call("toolu_s3", "meta_run_step", { type: "mail/send", config: { to: "a@b.c" } }),
        answer("toolu_s4", "could not"),
        answer("toolu_3", "done"),
      ]);
      try {
        await run({ toolFilter: ["none"], agentTools: ["agent", "dev/recall", "mail/send", ...META], approve: ["mail/send"] }, { registry: regWithAgent, services });
        assert.deepEqual(sent, [], "neither sub-agent sent");
        assert.match(resultOf(s.bodies[2], "toolu_s1"), /mail_send/);
        assert.match(resultOf(s.bodies[5], "toolu_s3"), /mail_send/);
      } finally {
        s.close();
      }
    });
  });

  it("under an APP (ctx.app) a tool in `approve` is not offered at all — nothing would show its proposal — and the rest are", async () => {
    const { proposalsCapability } = await import("../../proposals.js");
    const write = defineStep({ type: "dev/write", input: z.object({ name: z.string() }), output: z.any(), async run() { return {}; } });
    const reg = { ...registry, "dev/write": write };
    const s = await serve([answer("toolu_1", "no writes here")]);
    try {
      const out = await run(
        { toolFilter: ["none"], agentTools: ["dev/write", "dev/recall"], approve: ["dev/write"] },
        { registry: reg, services: { sessions, proposals: proposalsCapability(cwd) }, app: { name: "canvas", version: "v1" } },
      );
      assert.equal(out.result, "no writes here");
      assert.deepEqual((s.bodies[0].tools as any[]).map((t) => t.name).sort(), ["dev_recall", "final_answer"]);
    } finally {
      s.close();
    }
  });

  it("records last model-call start time (cacheAt) on real turns and marks scripted turns with no cacheAt", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const s = await serve([
      bash("toolu_1", "echo step1"),
      { hold, then: answer("toolu_2", "all done") },
    ]);
    try {
      const before = Date.now();
      const pending = run({ session: "timed-turn", prompt: "do two steps" });
      // Wait for step 2's request to arrive, then delay briefly before releasing
      // so cacheAt (request start) is visibly earlier than turn.at (commit).
      await new Promise<void>((resolve) => {
        const poll = setInterval(() => {
          if (s.calls() >= 2) {
            clearInterval(poll);
            setTimeout(() => {
              release();
              resolve();
            }, 30);
          }
        }, 5);
      });
      await pending;
      const lines = await sessions.turns("timed-turn");
      assert.equal(lines.length, 1);
      const line = lines[0]!;
      assert.equal(line.provider, "anthropic");
      assert.equal(line.model, "anthropic/claude-sonnet-4-5");
      assert.equal(line.scripted, undefined);
      assert.ok(line.cacheAt, "real model turn records cacheAt");
      assert.ok(Date.parse(line.cacheAt!) >= before - 5, "cacheAt is after turn start");
      assert.ok(Date.parse(line.cacheAt!) < Date.parse(line.at), "cacheAt is the request start, before commit time");

      // A scripted turn (`reply`) makes 0 model calls: marked scripted and carries no cacheAt.
      const schema = { type: "object", required: ["text"], properties: { text: { type: "string" } } };
      await run({ session: "scripted-turn", finalAnswer: undefined, schema, reply: { text: "On it." } });
      const scripted = (await sessions.turns("scripted-turn"))[0]!;
      assert.equal(scripted.scripted, true);
      assert.equal(scripted.cacheAt, undefined);
    } finally {
      s.close();
    }
  });
});
