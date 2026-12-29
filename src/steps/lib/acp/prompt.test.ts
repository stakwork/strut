import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import acpStep, { ACP_PRESETS, CHECKLIST_NOTE, decidePermission, parseAgent, strutToolOf } from "./prompt.js";
import modelsStep, { readAgentModels } from "./models.js";
import { startLocal } from "../../../shell.js";
import { SignInRequired, signInMessage, signInRequired, terminalCommand } from "./_sign-in.js";

/**
 * A fake ACP agent: a few dozen lines of node on stdio. Each prompt streams
 * two prose chunks, one shell call that asks for permission, then a closing
 * chunk. It supports session/load and remembers how many prompts a session
 * has had, so a test can see a thread continue. Its cost is the session
 * total, as real agents report it. With ACP_TEST_LEAK in its env the closing
 * chunk echoes it (what an agent in auto mode could do with `env`); with
 * FAKE_HOLD it holds the prompt until session/cancel, counts the cancels it
 * gets, and answers "cancelled" a little later. With FAKE_ECHO the closing
 * chunk ends with the prompt it was sent. With FAKE_SIGNED_OUT (prompt, new
 * or load) that request answers ACP's auth_required, as a signed-out agent
 * does, and initialize lists its sign-ins: one it runs itself, and one run
 * in a terminal when the client says it runs those (unless FAKE_NO_TERMINAL).
 * With FAKE_MODELS=config its session offers models as Claude Code's adapter
 * does, a "model" config option (its own `default` first, its description
 * naming the model it stands for, and a group), set with
 * session/set_config_option; with FAKE_MODELS=legacy as the older `models`,
 * set with session/set_model. It starts on FAKE_MODEL_CURRENT (else
 * `default`, or `big` for legacy), its closing chunk says " model=<id>",
 * and with FAKE_SWITCH it moves to `small` during the prompt
 * (config_option_update). Every number of starts goes to FAKE_STARTS.
 * With FAKE_LAST it ends with the prompt's last block, when that is text
 * after the first. With FAKE_TODO (a JSON list of plan entries) each prompt sends it twice
 * as a `plan` update, its to-do list, as Claude's adapter does, and
 * session/load replays a stale one.
 */
const FAKE_AGENT = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
const turns = {};
let pendingPerm = null;
const modes = { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }, { id: "acceptEdits" }, { id: "bypassPermissions" }] };
let held = null;
let cancels = 0;
const shape = process.env.FAKE_MODELS;
let model = process.env.FAKE_MODEL_CURRENT || (shape === "legacy" ? "big" : "default");
const modelOptions = () => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [
  { value: "default", name: "Default (recommended)", description: "Big 2" },
  { value: "big", name: "Big 2", description: "For hard work" },
  { group: "older", name: "Older", options: [{ value: "small", name: "Small 1" }] },
] }, { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }] }];
const sessionModels = () => shape === "config" ? { configOptions: modelOptions() } : shape === "legacy" ? { models: { currentModelId: model, availableModels: [{ modelId: "big", name: "Big 2" }, { modelId: "small", name: "Small 1" }] } } : {};
if (process.env.FAKE_STARTS) require("node:fs").appendFileSync(process.env.FAKE_STARTS, "start\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "session/cancel") {
    cancels++;
    if (held && cancels === 1) setTimeout(() => {
      update(held.sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cancels=" + cancels } });
      send({ id: held.prompt, result: { stopReason: "cancelled" } });
    }, 700);
    return;
  }
  const out = process.env.FAKE_SIGNED_OUT;
  if (out && m.method === "session/" + out) return send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
  if (m.method === "initialize" && process.env.FAKE_HOLD_INIT) return;
  if (m.method === "initialize") {
    const terminal = m.params.clientCapabilities.auth?.terminal === true && !process.env.FAKE_NO_TERMINAL;
    const authMethods = out ? [{ id: "browser", name: "Browser" }, ...(terminal ? [{ id: "term", name: "Terminal", type: "terminal", args: ["--login", "it's me"], env: { LOGIN_MODE: "web" } }] : [])] : [];
    return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods, agentInfo: { name: "fake", title: "Fake Agent" } } });
  }
  if (m.method === "session/new") { const id = "s-" + Date.now(); turns[id] = 0; return send({ id: m.id, result: { sessionId: id, modes, ...sessionModels() } }); }
  if (m.method === "session/load") {
    const id = m.params.sessionId;
    turns[id] = Number(process.env.FAKE_PRIOR_TURNS || 0);
    update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "(replayed history)" } });
    if (process.env.FAKE_TODO) update(id, { sessionUpdate: "plan", entries: [{ content: "An old step", priority: "low", status: "in_progress" }] });
    return send({ id: m.id, result: { modes, ...sessionModels() } });
  }
  if (m.method === "session/set_config_option" && shape === "config" && m.params.configId === "model") { model = m.params.value; return send({ id: m.id, result: { configOptions: modelOptions() } }); }
  if (m.method === "session/set_model" && shape === "legacy") { model = m.params.modelId; return send({ id: m.id, result: {} }); }
  if (m.method === "session/set_mode") { process.stderr.write("mode=" + m.params.modeId + "\\n"); return send({ id: m.id, result: {} }); }
  if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    if (process.env.FAKE_HOLD) { held = { prompt: m.id, sid }; return; }
    turns[sid] = (turns[sid] || 0) + 1;
    if (process.env.FAKE_SWITCH) { model = "small"; update(sid, { sessionUpdate: "config_option_update", configOptions: modelOptions() }); }
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn " + turns[sid] + ": " } });
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "looking." } });
    if (process.env.FAKE_TODO) for (let i = 0; i < 2; i++) update(sid, { sessionUpdate: "plan", entries: JSON.parse(process.env.FAKE_TODO) });
    update(sid, { sessionUpdate: "tool_call", toolCallId: "e1", title: "Write calc.py", kind: "edit", status: "completed", locations: [{ path: process.cwd() + "/calc.py" }] });
    update(sid, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run tests", kind: "execute", status: "pending" });
    const blocks = m.params.prompt;
    pendingPerm = { prompt: m.id, sid, said: blocks[0].text, last: blocks.length > 1 && blocks[blocks.length - 1].type === "text" ? blocks[blocks.length - 1].text : "" };
    if (process.env.FAKE_PLAN) {
      // Ask to leave plan mode first; the answer is ignored, then the shell call asks too.
      send({ id: 98, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "p1", title: "Ready to code?", kind: "switch_mode", rawInput: { plan: "1. Fix add()" } },
        options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }] } });
    }
    return send({ id: 99, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "t1", title: "Run tests", kind: "execute" },
      options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }] } });
  }
  if (m.id === 98) return;
  if (m.method && m.id !== undefined) return send({ id: m.id, error: { code: -32601, message: "Method not found: " + m.method } });
  if (m.id === 99 && pendingPerm) {
    const ok = m.result.outcome.optionId === "yes";
    const { sid, prompt } = pendingPerm;
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: ok ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: ok ? "3 passed" : "denied" } }] });
    const leak = process.env.ACP_TEST_LEAK ? " leak=" + process.env.ACP_TEST_LEAK : "";
    const echo = (process.env.FAKE_ECHO ? " prompt=" + pendingPerm.said : "") + (process.env.FAKE_LAST && pendingPerm.last ? " last=" + pendingPerm.last : "");
    const ran = shape ? " model=" + model : "";
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: (ok ? "All good." : "Could not run tests.") + leak + echo + ran } });
    update(sid, { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 0.01 * turns[sid], currency: "USD" } });
    pendingPerm = null;
    return send({ id: prompt, result: { stopReason: "end_turn" } });
  }
});
`;

function setup(control?: { state: string; checkpoint: () => Promise<void> }, more: Record<string, any> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "acp-test-"));
  const agent = join(dir, "fake-agent.cjs");
  writeFileSync(agent, FAKE_AGENT);
  const events: Array<Record<string, any>> = [];
  const ctx = {
    runId: "r1",
    path: "wf/work",
    scope: {},
    input: {},
    ...more,
    services: { dataDir: dir, ...more.services },
    emit: async (e: Record<string, any>) => void events.push(e),
    ...(control ? { control } : {}),
  } as any;
  const run = (cfg: Record<string, unknown>, env?: Record<string, string>) =>
    acpStep.run(acpStep.input.parse({ agent: `${process.execPath} ${agent}`, cwd: dir, env, ...cfg }) as any, ctx) as Promise<any>;
  return { dir, events, run };
}

describe("acp/prompt", () => {
  it("runs a turn, streams prose and tool calls as events, and allows what auto mode allows", async () => {
    const { events, run } = setup();
    const out = await run({ prompt: "check it", mode: "auto" });
    assert.equal(out.text, "Turn 1: looking.\n\nAll good.");
    assert.equal(out.stopReason, "end_turn");
    assert.deepEqual(out.denied, []);
    assert.equal(out.ask, undefined);
    assert.equal(out.toolCalls, 2);
    assert.deepEqual(out.artifacts, [{ id: "calc.py", title: "calc.py", kind: "code", path: "calc.py" }]);
    assert.equal(out.cost, 0.01);
    assert.deepEqual(
      events.map((e) => `${e.type} ${e.stepType}`),
      [
        "step.start message", "step.end message",
        "step.start tool:edit", "step.end tool:edit",
        "step.start tool:execute", "step.end tool:execute",
        "step.start message", "step.end message",
      ],
    );
    const tool = events.find((e) => e.type === "step.end" && e.stepType === "tool:execute")!;
    assert.equal(tool.path, "wf/work/003-execute");
    assert.deepEqual(tool.output, { title: "Run tests", input: undefined, output: "3 passed" });
  });

  it("refuses what the mode doesn't allow and says so in denied and ask", async () => {
    const { events, run } = setup();
    const out = await run({ prompt: "check it", mode: "edit" });
    assert.deepEqual(out.denied, [{ title: "Run tests", kind: "execute" }]);
    assert.match(out.ask.message, /edit mode.*Run tests/);
    assert.ok(events.some((e) => e.type === "step.error" && e.stepType === "tool:execute"));
  });

  it("turns a refused exit from plan mode into an ask that carries the plan", async () => {
    const { run } = setup();
    const out = await run({ prompt: "plan it", mode: "plan" }, { FAKE_PLAN: "1" });
    assert.deepEqual(out.denied.map((d: any) => d.kind), ["switch_mode", "execute"]);
    assert.match(out.ask.message, /^The agent has a plan and wants to carry it out:\n\n1\. Fix add\(\)/);
    assert.match(out.ask.message, /kept the agent from: Run tests\./);
  });

  it("continues a named session with session/load, ignores the replayed history, and reports each turn's own cost", async () => {
    const { run } = setup();
    const first = await run({ prompt: "one", session: "job-1", mode: "auto" });
    assert.equal(first.session, "job-1");
    const second = await run({ prompt: "two", session: "job-1", mode: "auto" }, { FAKE_PRIOR_TURNS: "1" });
    assert.match(second.text, /^Turn 2: /);
    assert.doesNotMatch(second.text, /replayed/);
    assert.equal(first.cost, 0.01);
    assert.equal(Number(second.cost.toFixed(6)), 0.01, "the turn's own spend, not the session total");
  });

  it("opens a thread with `opening`, and sends it again only when `openingKey` changes", async () => {
    const { run } = setup();
    const echo = { FAKE_ECHO: "1" };
    const opened = { opening: "THE PAGES", openingKey: "Code Change" };
    const first = await run({ prompt: "one", session: "job-2", mode: "auto", ...opened }, echo);
    assert.match(first.text, /prompt=THE PAGES\n\none$/);
    const second = await run({ prompt: "two", session: "job-2", mode: "auto", ...opened }, { ...echo, FAKE_PRIOR_TURNS: "1" });
    assert.match(second.text, / prompt=two$/, "the thread has them already");
    const third = await run({ prompt: "three", session: "job-2", mode: "auto", ...opened, openingKey: "Research" }, { ...echo, FAKE_PRIOR_TURNS: "2" });
    assert.match(third.text, /prompt=THE PAGES\n\nthree$/, "the kind changed");
    const lone = await run({ prompt: "four", mode: "auto", opening: "THE PAGES" }, echo);
    assert.match(lone.text, /prompt=THE PAGES\n\nfour$/, "without a session, every turn is a thread's first");
  });

  it("hands the agent the scrubbed shell env plus the step's own, nothing of the server's", async () => {
    const { run } = setup();
    process.env["ACP_TEST_LEAK"] = "server-secret";
    try {
      const out = await run({ prompt: "check it", mode: "auto" });
      assert.equal(out.text, "Turn 1: looking.\n\nAll good.", "the server's env never reaches the agent");
      const seen = await run({ prompt: "check it", mode: "auto" }, { ACP_TEST_LEAK: "1" });
      assert.match(seen.text, /All good\. leak=1$/, "the step's own env does");
    } finally {
      delete process.env["ACP_TEST_LEAK"];
    }
  });

  it("on cancel tells the agent once and lets checkpoint() raise, so the cut-off turn is no result", async () => {
    let checkpoints = 0;
    const control = {
      state: "cancelling",
      checkpoint: async () => {
        checkpoints++;
        throw new Error("cancelled");
      },
    };
    const { events, run } = setup(control);
    await assert.rejects(run({ prompt: "long task", mode: "auto" }, { FAKE_HOLD: "1" }), /^Error: cancelled$/);
    assert.equal(checkpoints, 1);
    const last = events.filter((e) => e.type === "step.end" && e.stepType === "message").pop();
    assert.equal(last?.output, "cancels=1", "session/cancel went out once, not every 300 ms");
  });

  it("fails with the agent's own words when it cannot start", async () => {
    const { run } = setup();
    await assert.rejects(run({ agent: "definitely-not-an-acp-agent", prompt: "x" }), /could not start|exited/);
  });

  it("an agent the person is not signed in to fails the turn sign_in:, with the command its terminal sign-in runs", async () => {
    const { dir, run } = setup();
    const err = await run({ prompt: "x" }, { FAKE_SIGNED_OUT: "prompt" }).then(
      () => assert.fail("the turn ran"),
      (e) => e,
    );
    assert.ok(err instanceof SignInRequired, String(err));
    const line = `LOGIN_MODE=web ${process.execPath} ${join(dir, "fake-agent.cjs")} --login 'it'\\''s me'`;
    assert.equal(err.message, `sign_in: Fake Agent is not signed in. Run \`${line}\` in a terminal, then try again.`);
    assert.equal(err.title, "Fake Agent", "the agent's own title, for a command line");
    assert.deepEqual(err.methods, [{ id: "browser", name: "Browser" }, { id: "term", name: "Terminal", command: line }]);
    assert.equal(err.command, line);
  });

  it("an agent that refuses session/new names its sign-ins when none runs in a terminal", async () => {
    const { run } = setup();
    await assert.rejects(run({ prompt: "x" }, { FAKE_SIGNED_OUT: "new", FAKE_NO_TERMINAL: "1" }), {
      message: "sign_in: Fake Agent is not signed in. Sign in to it (Browser), then try again.",
    });
  });

  it("a thread the agent will not load until its person signs in is kept for the turn after", async () => {
    const { dir, run } = setup();
    await run({ prompt: "one", session: "kept" });
    const record = () => JSON.parse(readFileSync(join(dir, "acp", "sessions", "kept.json"), "utf8"));
    const before = record();
    await assert.rejects(run({ prompt: "two", session: "kept" }, { FAKE_SIGNED_OUT: "load" }), /^Error: sign_in: Fake Agent is not signed in/);
    assert.equal(record().sessionId, before.sessionId, "not swapped for a new thread");
    await run({ prompt: "two", session: "kept" });
    assert.equal(record().sessionId, before.sessionId);
  });

  it("runs on the model picked for it, through the agent's model config option, and names the model it ran on", async () => {
    const { run } = setup();
    const config = { FAKE_MODELS: "config" };
    const picked = await run({ prompt: "x", mode: "auto", model: "small" }, config);
    assert.match(picked.text, / model=small$/, "the agent ran on it");
    assert.deepEqual(picked.model, { id: "small", name: "Small 1" }, "a model in a group of options");
    const own = await run({ prompt: "x", mode: "auto" }, config);
    assert.match(own.text, / model=default$/, "none picked: the agent's own default");
    assert.deepEqual(own.model, { id: "default", name: "Big 2" }, "its default named by the model it stands for");
    const set = await run({ prompt: "x", mode: "auto" }, { ...config, FAKE_MODEL_CURRENT: "big" });
    assert.deepEqual(set.model, { id: "big", name: "Big 2" }, "the agent's default is what the person set it to");
    const unknown = await run({ prompt: "x", mode: "auto", model: "claude-sonnet-5-5" }, config);
    assert.match(unknown.text, / model=default$/, "a model it doesn't offer is ignored");
    assert.deepEqual(unknown.model, { id: "default", name: "Big 2" });
    const moved = await run({ prompt: "x", mode: "auto", model: "big" }, { ...config, FAKE_SWITCH: "1" });
    assert.deepEqual(moved.model, { id: "small", name: "Small 1" }, "a change the agent reports during the turn");
  });

  it("an agent with the older `models` is set with session/set_model; one that names none has no model", async () => {
    const { run } = setup();
    const legacy = await run({ prompt: "x", mode: "auto", model: "small" }, { FAKE_MODELS: "legacy" });
    assert.match(legacy.text, / model=small$/);
    assert.deepEqual(legacy.model, { id: "small", name: "Small 1" });
    assert.deepEqual((await run({ prompt: "x", mode: "auto" }, { FAKE_MODELS: "legacy" })).model, { id: "big", name: "Big 2" });
    const none = await run({ prompt: "x", mode: "auto", model: "small" });
    assert.equal(none.model, undefined);
    assert.equal(none.text, "Turn 1: looking.\n\nAll good.");
  });

  it("on a job's turn the agent's plan is the job's checklist, and Claude Code keeps one; a replayed plan, a sub-agent's or a run with no job tells no job", async () => {
    const told: unknown[][] = [];
    const jobs = { notify: (...a: unknown[]) => void told.push(a) };
    const todo = JSON.stringify([
      { content: "Read the code", priority: "high", status: "completed" },
      { content: "Fix add()", priority: "high", status: "in_progress" },
    ]);
    const { run } = setup(undefined, { job: "j1", services: { jobs } });
    await run({ prompt: "one", session: "job-1", mode: "auto" }, { FAKE_TODO: todo });
    // The second turn loads the thread, which replays "An old step".
    await run({ prompt: "two", session: "job-1", mode: "auto" }, { FAKE_TODO: todo });
    const update = {
      kind: "status",
      id: "r1",
      runId: "r1",
      title: "Fix add()",
      detail: { items: [{ text: "Read the code", state: "done" }, { text: "Fix add()", state: "doing" }] },
    };
    assert.deepEqual(told, [["j1", update], ["j1", update]], "once a turn: a plan that says nothing new is not sent again");
    await setup(undefined, { job: "j1", agentTool: true, services: { jobs } }).run({ prompt: "x", mode: "auto" }, { FAKE_TODO: todo });
    await setup(undefined, { services: { jobs } }).run({ prompt: "x", mode: "auto" }, { FAKE_TODO: todo });
    assert.equal(told.length, 2);
    // Claude Code keeps a to-do list on a job's turn: its task tools are on.
    const started: Array<Record<string, string> | undefined> = [];
    let fake = "";
    const startProgram = (o: any) => (started.push(o.env), startLocal({ ...o, cmd: process.execPath, args: [fake] }));
    const claude = setup(undefined, { job: "j1", startProgram, services: { jobs } });
    fake = join(claude.dir, "fake-agent.cjs");
    const onJob = await claude.run({ agent: "claude", prompt: "x", mode: "auto" }, { FAKE_TODO: todo, FAKE_LAST: "1" });
    const noJob = await setup(undefined, { startProgram }).run({ agent: "claude", prompt: "x", mode: "auto" });
    assert.ok(onJob.text.endsWith(" last=" + CHECKLIST_NOTE), "the note asking for the list ends the job turn's message");
    assert.doesNotMatch(noJob.text, /last=/);
    assert.equal(started[0]?.["CLAUDE_CODE_ENABLE_TODO_TOOLS"], "1");
    assert.equal(started[0]?.["FAKE_TODO"], todo, "beside the step's own env");
    assert.equal(started[1]?.["CLAUDE_CODE_ENABLE_TODO_TOOLS"], undefined, "not on a turn with no job");
    assert.equal(told.length, 3);
  });

  it("a job's next turn marks the steps the thread's last turn left as earlier ones", async () => {
    const told: Array<[string, { detail?: { items?: unknown[] } }]> = [];
    const jobs = { notify: (...a: unknown[]) => void told.push(a as never) };
    const first = [{ content: "Read the PR", priority: "high", status: "completed" }, { content: "Write the review", priority: "high", status: "completed" }];
    const { run } = setup(undefined, { job: "j1", services: { jobs } });
    await run({ prompt: "one", session: "job-2", mode: "auto" }, { FAKE_TODO: JSON.stringify(first) });
    assert.deepEqual(told[0]![1].detail?.items, [{ text: "Read the PR", state: "done" }, { text: "Write the review", state: "done" }], "a thread's first turn has no earlier steps");
    const second = [...first, { content: "Find the iPhone screen", priority: "high", status: "in_progress" }];
    await run({ prompt: "two", session: "job-2", mode: "auto" }, { FAKE_TODO: JSON.stringify(second) });
    assert.deepEqual(told[1]![1].detail?.items, [
      { text: "Read the PR", state: "done", earlier: true },
      { text: "Write the review", state: "done", earlier: true },
      { text: "Find the iPhone screen", state: "doing" },
    ]);
    // A third turn: the second's whole list is earlier now.
    const third = [...second.map((e) => ({ ...e, status: "completed" })), { content: "Write the answer", priority: "high", status: "pending" }];
    await run({ prompt: "three", session: "job-2", mode: "auto" }, { FAKE_TODO: JSON.stringify(third) });
    assert.deepEqual((told[2]![1].detail?.items as Array<{ earlier?: boolean }>).map((i) => !!i.earlier), [true, true, true, false]);
  });

  it("rejects a session name a missing template would produce", async () => {
    const { run } = setup();
    await assert.rejects(run({ prompt: "x", session: "/review" }), /session has an empty segment/);
  });
});

describe("acp/models", () => {
  const fake = () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-models-"));
    writeFileSync(join(dir, "fake-agent.cjs"), FAKE_AGENT);
    const starts = join(dir, "starts");
    const start = (env: Record<string, string>) => (req: Parameters<typeof startLocal>[0]) => startLocal({ ...req, env: { ...env, FAKE_STARTS: starts } });
    const count = () => readFileSync(starts, "utf8").trim().split("\n").length;
    return { dir, line: [process.execPath, join(dir, "fake-agent.cjs")], start, count };
  };

  it("reads the models off a new session, in either shape, the agent's own default left out", async () => {
    const { dir, line, start } = fake();
    assert.deepEqual(await readAgentModels(line, { cwd: dir, start: start({ FAKE_MODELS: "config" }) }), [
      { id: "big", name: "Big 2" },
      { id: "small", name: "Small 1" },
    ]);
    assert.deepEqual(await readAgentModels(line, { cwd: dir, start: start({ FAKE_MODELS: "legacy" }) }), [
      { id: "big", name: "Big 2" },
      { id: "small", name: "Small 1" },
    ]);
    assert.deepEqual(await readAgentModels(line, { cwd: dir, start: start({}) }), [], "an agent that names none");
    await assert.rejects(readAgentModels(line, { cwd: dir, start: start({ FAKE_SIGNED_OUT: "new" }) }), /Authentication required/);
    await assert.rejects(readAgentModels(line, { cwd: dir, start: start({ FAKE_HOLD_INIT: "1" }), timeoutMs: 1 }), /did not answer in/);
  });

  it("a preset only, and only where the agent runs on this machine; a read is kept for an hour, a failed one is not", async () => {
    await assert.rejects(modelsStep.run({ agent: "node /x.js" }, { services: { localAgents: true } } as any), /no such agent/);
    assert.deepEqual(await modelsStep.run({ agent: "claude" }, { services: {} } as any), { models: [] }, "a shared server in local mode");
    assert.deepEqual(await modelsStep.run({ agent: "claude" }, { services: { localAgents: true, sandboxFor: () => undefined } } as any), { models: [] }, "container mode");
    const { dir, line, start, count } = fake();
    // A preset whose program is on the test runner's PATH: node.
    ACP_PRESETS["fake-kept"] = ["node", ...line.slice(1)];
    ACP_PRESETS["fake-out"] = ["node", ...line.slice(1)];
    try {
      const ctx = (env: Record<string, string>) => ({ services: { localAgents: true, dataDir: dir }, startProgram: start(env) }) as any;
      const first = await modelsStep.run({ agent: "fake-kept" }, ctx({ FAKE_MODELS: "config" }));
      assert.deepEqual(first, { models: [{ id: "big", name: "Big 2" }, { id: "small", name: "Small 1" }] });
      assert.deepEqual(await modelsStep.run({ agent: "fake-kept" }, ctx({ FAKE_MODELS: "config" })), first);
      assert.equal(count(), 1, "the agent started once");
      assert.deepEqual(await modelsStep.run({ agent: "fake-out" }, ctx({ FAKE_SIGNED_OUT: "new" })), { models: [] });
      assert.deepEqual(await modelsStep.run({ agent: "fake-out" }, ctx({ FAKE_MODELS: "legacy" })), first, "signed in since: read again");
      assert.equal(count(), 3);
    } finally {
      delete ACP_PRESETS["fake-kept"];
      delete ACP_PRESETS["fake-out"];
    }
  });
});

describe("acp/prompt helpers", () => {
  it("expands presets and splits a command line", () => {
    assert.deepEqual(parseAgent("goose"), ["goose", "acp"]);
    assert.deepEqual(parseAgent("antigravity"), ["agy", "acp"]);
    assert.deepEqual(parseAgent('node "/a b/agent.js" --x'), ["node", "/a b/agent.js", "--x"]);
  });

  it("knows a request for one of strut's tools, however the agent names the server", () => {
    const req = (toolCall: Record<string, unknown>) => ({ sessionId: "s", toolCall: { toolCallId: "t", kind: "other", ...toolCall }, options: [] }) as any;
    const served = new Set(["job_list", "final_answer"]);
    assert.equal(strutToolOf(req({ title: "mcp__strut__job_list" }), served), "job_list", "Claude Code's adapter");
    assert.equal(strutToolOf(req({ title: "List jobs", _meta: { claudeCode: { toolName: "mcp__strut__job_list" } } }), served), "job_list");
    assert.equal(strutToolOf(req({ title: "strut.final_answer" }), served), "final_answer");
    assert.equal(strutToolOf(req({ title: "mcp__other__job_list" }), served), undefined, "another server's tool of the same name");
    assert.equal(strutToolOf(req({ title: "mcp__strut__exec" }), served), undefined, "a tool strut did not serve");
  });

  it("the sign-in to show: a preset's own CLI when it is on PATH, else its first terminal method; none in a sandbox", () => {
    const bin = mkdtempSync(join(tmpdir(), "acp-bin-"));
    const methods = [
      { id: "claude-ai-login", name: "Claude Subscription", type: "terminal", args: ["--cli", "auth", "login", "--claudeai"] },
      { id: "console-login", name: "Anthropic Console", type: "terminal", args: ["--cli", "auth", "login", "--console"] },
    ];
    const line = parseAgent("claude");
    const npx = `${line.join(" ")} --cli auth login --claudeai`;
    const without = signInRequired({ agent: "claude", title: "Claude Code", line, methods, path: bin });
    assert.equal(without.command, npx, "the adapter's own sign-in, through npx");
    assert.equal(without.methods[1]!.command, `${line.join(" ")} --cli auth login --console`);
    mkdirSync(join(bin, "claude"), { recursive: true });
    assert.equal(signInRequired({ agent: "claude", title: "Claude Code", line, methods, path: bin }).command, npx, "a folder named claude is no program");
    const claude = join(bin, "sub", "claude");
    mkdirSync(join(bin, "sub"));
    writeFileSync(claude, "#!/bin/sh\n");
    chmodSync(claude, 0o755);
    const installed = signInRequired({ agent: "claude", title: "Claude Code", line, methods, path: join(bin, "sub") });
    assert.equal(installed.command, "claude auth login");
    assert.equal(installed.message, "sign_in: Claude Code is not signed in. Run `claude auth login` in a terminal, then try again.");
    const sandboxed = signInRequired({ agent: "claude", title: "Claude Code", methods, path: join(bin, "sub") });
    assert.equal(sandboxed.command, undefined);
    assert.deepEqual(sandboxed.methods, [{ id: "claude-ai-login", name: "Claude Subscription" }, { id: "console-login", name: "Anthropic Console" }]);
    const codex = signInRequired({ agent: "codex", title: "Codex", line: parseAgent("codex"), methods: [{ id: "api-key", name: "API Key" }, { id: "chat-gpt", name: "ChatGPT" }], path: bin });
    assert.equal(codex.message, "sign_in: Codex is not signed in. Sign in to it (API Key or ChatGPT), then try again.");
    const agy = join(bin, "sub", "agy");
    writeFileSync(agy, "#!/bin/sh\n");
    chmodSync(agy, 0o755);
    const antigravity = signInRequired({ agent: "antigravity", title: "Google Antigravity", line: parseAgent("antigravity"), methods: [{ id: "oauth-personal", name: "Continue with Google" }, { id: "terminal-login", name: "Log in from the terminal", type: "terminal", args: ["--login"] }], path: join(bin, "sub") });
    assert.equal(antigravity.command, "agy login");
    assert.equal(signInMessage("Goose", []), "sign_in: Goose is not signed in. Sign in to it, then try again.");
    assert.equal(terminalCommand(["a b", "c"], { args: ["$x"], env: { OK: "1", "BAD-KEY": "2" } }), "OK=1 'a b' c '$x'");
  });

  it("a sign-in through an npx only strut carries runs in a terminal without Node: the command brings its folder", () => {
    const root = mkdtempSync(join(tmpdir(), "acp-carried-"));
    const [strutDir, own, theirs] = [join(root, "My Apps", "strut"), join(root, "My Apps", "strut", "node", "bin"), join(root, "theirs")];
    for (const dir of [own, theirs]) mkdirSync(dir, { recursive: true });
    // As the real one does: npx starts a program that looks for node on PATH.
    writeFileSync(join(own, "npx"), '#!/bin/sh\nexec node "$@"\n');
    writeFileSync(join(own, "node"), '#!/bin/sh\necho "carried $*"\n');
    writeFileSync(join(theirs, "npx"), "#!/bin/sh\n");
    for (const f of [join(own, "npx"), join(own, "node"), join(theirs, "npx")]) chmodSync(f, 0o755);
    const line = ["npx", "-y", "agent@1"];
    const methods = [{ id: "web", name: "Web", type: "terminal", args: ["--login"] }];
    const command = (path: string) => signInRequired({ agent: "claude", title: "Claude Code", line, methods, path, strutDir }).command!;

    const carried = command(`/nowhere:${own}`);
    assert.equal(carried, `PATH="$PATH":'${own}' npx -y agent@1 --login`);
    assert.equal(execFileSync("/bin/sh", ["-c", carried], { env: { PATH: "/nowhere" }, encoding: "utf8" }), "carried -y agent@1 --login\n");
    assert.equal(command(`${theirs}:${own}`), "npx -y agent@1 --login", "the person's own npx comes first");
    assert.equal(command("/nowhere"), "npx -y agent@1 --login", "none anywhere");
  });

  it("decides permission by tool kind", () => {
    const req = (kind: string) => ({
      sessionId: "s",
      toolCall: { toolCallId: "t", kind },
      options: [
        { optionId: "a", name: "Yes", kind: "allow_once" },
        { optionId: "r", name: "No", kind: "reject_once" },
      ],
    });
    assert.equal(decidePermission("plan", req("read")).allowed, true);
    assert.equal(decidePermission("plan", req("edit")).allowed, false);
    assert.equal(decidePermission("edit", req("edit")).allowed, true);
    assert.deepEqual(decidePermission("edit", req("execute")), { outcome: "selected", optionId: "r", allowed: false });
    assert.deepEqual(decidePermission("auto", req("execute")), { outcome: "selected", optionId: "a", allowed: true });
  });
});
