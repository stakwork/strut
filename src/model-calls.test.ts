/**
 * Recorded model calls (src/model-calls.ts, plans/datasets-and-training.md
 * item 4): what a mock model is sent, kept per agent loop in the OpenAI chat
 * format, a new record where a call does not carry on from the last; and the
 * agent step's requests, byte for byte the same whether it records or not.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText, isStepCount, streamText, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { chatOf, recording, type RecordedLoop } from "./model-calls.js";
import agent from "./steps/core/agent.js";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const finish = (unified: string) => ({ type: "finish", finishReason: { unified, raw: unified }, usage });
const stream = (parts: unknown[]) => ({
  stream: new ReadableStream({
    start(c) {
      for (const p of [{ type: "stream-start", warnings: [] }, ...parts]) c.enqueue(p);
      c.close();
    },
  }),
});
const said = (text: string) => [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: text }, { type: "text-end", id: "t" }];

/** A model that asks for `look`, then says "done"; and what it was sent. */
function looker() {
  let n = 0;
  return new MockLanguageModelV4({
    doStream: async () => (++n % 2 ? stream([{ type: "tool-call", toolCallId: "c1", toolName: "look", input: '{"at":"home"}' }, finish("tool-calls")]) : stream([...said("done"), finish("stop")])) as any,
  });
}
const tools = { look: tool({ description: "Look at a page.", inputSchema: z.object({ at: z.string() }), execute: async ({ at }) => ({ saw: `the ${at} page` }) }) };
const kept = () => {
  const records = new Map<string, RecordedLoop>();
  return { records, calls: { put: async (name: string, record: unknown) => void records.set(name, record as RecordedLoop) } };
};

describe("chatOf: an AI SDK prompt in the chat format", () => {
  it("keeps the system prompt apart, says each file in a line, keeps reasoning as reasoning_content, leaves out a call the provider ran, and writes each tool output as the chat converter does", () => {
    const { system, messages } = chatOf([
      { role: "system", content: "You build apps." },
      { role: "user", content: [{ type: "text", text: "Make it blue." }, { type: "file", mediaType: "image/png", data: new Uint8Array([1, 2]) }], providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "thinking…" },
          { type: "text", text: "Looking." },
          { type: "tool-call", toolCallId: "c1", toolName: "look", input: { at: "home" } },
          { type: "tool-call", toolCallId: "w1", toolName: "web_search", input: { q: "x" }, providerExecuted: true },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c1", toolName: "look", output: { type: "json", value: { saw: "blue" } } },
          { type: "tool-result", toolCallId: "c2", toolName: "bash", output: { type: "error-text", value: "exit 1" } },
          { type: "tool-result", toolCallId: "c3", toolName: "shot", output: { type: "content", value: [{ type: "text", text: "the page" }, { type: "file", mediaType: "image/png", data: "AAAA" }] } },
        ],
      },
    ]);
    assert.equal(system, "You build apps.");
    assert.deepEqual(messages, [
      { role: "user", content: "Make it blue.\n[image/png]" },
      { role: "assistant", content: "Looking.", reasoning_content: "thinking…", tool_calls: [{ id: "c1", type: "function", function: { name: "look", arguments: '{"at":"home"}' } }] },
      { role: "tool", tool_call_id: "c1", name: "look", content: '{"saw":"blue"}' },
      { role: "tool", tool_call_id: "c2", name: "bash", content: '{"error":"exit 1"}' },
      { role: "tool", tool_call_id: "c3", name: "shot", content: "the page\n[image/png]" },
    ]);
  });
});

describe("recording: a loop's calls, kept", () => {
  it("keeps one record per loop, written again at each call: the tools as functions, the history, the last answer, and where the loop's own messages begin", async () => {
    const { records, calls } = kept();
    const model = looker();
    const r = streamText({ model: await recording(model, { calls, run: "r1", step: "work", model: "test/mock" }), system: "sys", prompt: "Check the home page.", tools, stopWhen: isStepCount(3) });
    assert.equal(await r.text, "done");
    assert.equal(records.size, 1);
    const [name, loop] = [...records][0]!;
    assert.match(name, /^work@\d+$/);
    assert.equal(loop.calls, 2);
    assert.deepEqual([loop.run, loop.step, loop.model, loop.system, loop.from], ["r1", "work", "test/mock", "sys", 1]);
    assert.deepEqual(loop.tools.map((t) => [t.name, t.description, (t.parameters as { required?: string[] }).required]), [["look", "Look at a page.", ["at"]]]);
    assert.deepEqual(loop.messages, [
      { role: "user", content: "Check the home page." },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "look", arguments: '{"at":"home"}' } }] },
      { role: "tool", tool_call_id: "c1", name: "look", content: '{"saw":"the home page"}' },
      { role: "assistant", content: "done" },
    ]);
  });

  it("sends the model the very request it would have been sent", async () => {
    const plain = looker();
    await streamText({ model: plain, system: "sys", prompt: "Check the home page.", tools, stopWhen: isStepCount(3) }).text;
    const watched = looker();
    await streamText({ model: await recording(watched, { ...kept(), run: "r1", step: "work", model: "test/mock" }), system: "sys", prompt: "Check the home page.", tools, stopWhen: isStepCount(3) }).text;
    assert.equal(watched.doStreamCalls.length, 2);
    assert.deepEqual(
      watched.doStreamCalls.map((c) => [c.prompt, c.tools, c.toolChoice]),
      plain.doStreamCalls.map((c) => [c.prompt, c.tools, c.toolChoice]),
    );
  });

  it("starts a new record where a call does not carry on from the last (a compaction), and records a generated answer too", async () => {
    const { records, calls } = kept();
    const model = await recording(new MockLanguageModelV4({ doGenerate: async () => ({ content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] }) as any }), { calls, run: "r1", step: "work", model: "test/mock" });
    const long = [
      { role: "user" as const, content: "one" },
      { role: "assistant" as const, content: "ok" },
      { role: "user" as const, content: "two" },
    ];
    await generateText({ model, system: "sys", messages: long.slice(0, 1) });
    await generateText({ model, system: "sys", messages: long });
    // The history rewritten: a summary in place of what it had.
    await generateText({ model, system: "sys", messages: [{ role: "user", content: "Summary of the work so far." }, { role: "user", content: "three" }] });
    const loops = [...records.values()].sort((a, b) => a.at - b.at);
    assert.deepEqual(loops.map((l) => [l.calls, l.from, l.messages.length]), [[2, 1, 4], [1, 2, 3]]);
    assert.deepEqual(loops[1]!.messages.at(-1), { role: "assistant", content: "ok" });
  });

  it("keeps a streamed answer's reasoning, and an earlier answer's where the next request carries less of it back", async () => {
    const { records, calls } = kept();
    let n = 0;
    const thinker = new MockLanguageModelV4({
      doStream: async () =>
        (++n === 1
          ? stream([{ type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: "Look " }, { type: "reasoning-delta", id: "r", delta: "first." }, { type: "reasoning-end", id: "r" }, { type: "tool-call", toolCallId: "c1", toolName: "look", input: '{"at":"home"}' }, finish("tool-calls")])
          : stream([{ type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: "It is fine." }, { type: "reasoning-end", id: "r" }, ...said("done"), finish("stop")])) as any,
    });
    const r = streamText({ model: await recording(thinker, { calls, run: "r1", step: "work", model: "test/mock" }), system: "sys", prompt: "Check the home page.", tools, stopWhen: isStepCount(3) });
    assert.equal(await r.text, "done");
    assert.equal(records.size, 1);
    assert.deepEqual([...records.values()][0]!.messages.filter((m) => m.role === "assistant").map((m) => (m as { reasoning_content?: string }).reasoning_content), ["Look first.", "It is fine."]);

    // A host that sends the history back without the reasoning: still one loop, the reasoning kept.
    const { records: kept2, calls: calls2 } = kept();
    const model = await recording(new MockLanguageModelV4({ doGenerate: async () => ({ content: [{ type: "reasoning", text: "Say ok." }, { type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] }) as any }), { calls: calls2, run: "r1", step: "work", model: "test/mock" });
    await generateText({ model, system: "sys", messages: [{ role: "user", content: "one" }] });
    await generateText({ model, system: "sys", messages: [{ role: "user", content: "one" }, { role: "assistant", content: "ok" }, { role: "user", content: "two" }] });
    assert.equal(kept2.size, 1);
    assert.deepEqual([...kept2.values()][0]!.messages, [
      { role: "user", content: "one" },
      { role: "assistant", content: "ok", reasoning_content: "Say ok." },
      { role: "user", content: "two" },
      { role: "assistant", content: "ok", reasoning_content: "Say ok." },
    ]);
  });

  it("records nothing of a call that failed, and a write that fails fails no call", async () => {
    const { records, calls } = kept();
    const failing = new MockLanguageModelV4({ doStream: async () => stream([{ type: "error", error: new Error("overloaded") }]) as any });
    const r = streamText({ model: await recording(failing, { calls, run: "r1", step: "work", model: "test/mock" }), prompt: "hi", onError: () => {} });
    await r.consumeStream();
    assert.equal(records.size, 0);
    const broken = { put: async () => { throw new Error("disk full"); } };
    const warn = console.warn;
    console.warn = () => {};
    try {
      const ok = streamText({ model: await recording(looker(), { calls: broken, run: "r2", step: "work", model: "test/mock" }), prompt: "hi", tools, stopWhen: isStepCount(3) });
      assert.equal(await ok.text, "done");
    } finally {
      console.warn = warn;
    }
  });
});

describe("the agent step, recorded", () => {
  const sse = (obj: unknown) => `event: ${(obj as { type: string }).type}\ndata: ${JSON.stringify(obj)}\n\n`;
  const answer = (text: string) =>
    sse({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } }) +
    sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "final_answer", input: {} } }) +
    sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ answer: text }) } }) +
    sse({ type: "content_block_stop", index: 0 }) +
    sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } }) +
    sse({ type: "message_stop" });
  let cwd = "";
  let saved: Record<string, string | undefined> = {};
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "AI_SDK_LOG_WARNINGS"];
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "strut-model-calls-"));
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

  it("sends the same bytes with recording on, and records Anthropic's own editor as the function every other provider is offered", async () => {
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        bodies.push(raw);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(answer("done"));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { records, calls } = kept();
    const go = (extra: Record<string, unknown>) =>
      agent.run(
        (agent.input as any).parse({ cwd, system: "sys", prompt: "go", model: "claude-haiku-4-5", finalAnswer: "Report.", toolFilter: ["bash", "str_replace_based_edit_tool"] }),
        { runId: "r1", path: "job/work", scope: {}, input: undefined, emit: async () => {}, services: {}, registry: {}, ...extra } as any,
      ) as Promise<{ result: string }>;
    try {
      assert.equal((await go({})).result, "done");
      assert.equal((await go({ calls })).result, "done");
      assert.equal(bodies.length, 2);
      assert.equal(bodies[1], bodies[0], "the request is the same byte for byte");
      assert.ok(bodies[0]!.includes('"type":"text_editor_20250728"'), "Anthropic is sent its own editor");
      const loop = [...records.values()][0]!;
      assert.equal(loop.model, "anthropic/claude-haiku-4-5");
      assert.equal(loop.step, "job/work");
      const editor = loop.tools.find((t) => t.name === "str_replace_based_edit_tool")!;
      assert.match(editor.description, /View and edit text files/);
      assert.deepEqual((editor.parameters as { required?: string[] }).required, ["command", "path"]);
      assert.deepEqual(loop.tools.map((t) => t.name).sort(), ["bash", "final_answer", "str_replace_based_edit_tool"]);
      assert.equal(loop.system.startsWith("sys"), true);
      assert.deepEqual(loop.messages.at(-1), { role: "assistant", content: "", tool_calls: [{ id: "toolu_1", type: "function", function: { name: "final_answer", arguments: '{"answer":"done"}' } }] });
    } finally {
      server.close();
    }
  });
});
