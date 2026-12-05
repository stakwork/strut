import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { buildAuthoringCapability } from "./authoring.js";
import { shellCapability } from "./capabilities.js";
import { flow, step, type StepRegistry } from "./core.js";
import { runWorkflow } from "./runner.js";
import type { ProgramRequest, SandboxFor, StartProgram } from "./shell.js";
import { createRegistry } from "./steps/registry.js";
import { MemoryRunStore } from "./store.js";
import { WorkspaceManager } from "./workspace.js";

/**
 * The seam (src/shell.ts `StartProgram`, plans/agent-containers.md §1): a run
 * holds one function that starts every program it runs, its sandbox's, from
 * the bag's rule (`sandboxFor`). These runs get a stand-in that spawns
 * nothing — it answers from memory — so a step that went around it would
 * fail (no such program here) or spawn.
 */

interface Started {
  req: ProgramRequest;
  stdin: PassThrough;
  stdout: PassThrough;
  end: (code: number | null, signal?: NodeJS.Signals | null) => void;
}

/** A start function that records what it was asked to start and hands each
 *  program to `behave`, over in-memory streams. */
function fakeStart(behave: (p: Started) => void): { start: StartProgram; started: ProgramRequest[] } {
  const started: ProgramRequest[] = [];
  const start: StartProgram = (req) => {
    started.push(req);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let settle!: (e: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => (settle = r));
    let ended = false;
    const end = (code: number | null, signal: NodeJS.Signals | null = null) => {
      if (ended) return;
      ended = true;
      stdout.end();
      stderr.end();
      settle({ code, signal });
    };
    behave({ req, stdin, stdout, end });
    return { stdin: req.stdin ? stdin : null, stdout, stderr, exit, kill: (signal) => end(null, signal), leftRunning: () => false };
  };
  return { start, started };
}

/** A rule giving every run a "sandbox" over `start`, its folders `folders`:
 *  records which run started which program, and which runs' were removed. */
function standIn(start: StartProgram, folders: string[]) {
  const byRun: Array<[run: string, arg: string | undefined]> = [];
  const removed: string[] = [];
  const sandboxFor: SandboxFor = ({ run }) => ({
    start: (req) => {
      byRun.push([run, req.args[0]]);
      return start(req);
    },
    folders,
    sockets: folders[0]!,
    remove: async () => void removed.push(run),
  });
  return { sandboxFor, byRun, removed };
}

/** Every program says what it was asked to run, and where, then exits 0. */
const echoing = () =>
  fakeStart(({ req, stdout, end }) =>
    setImmediate(() => {
      stdout.write(`stand-in ran: ${[req.cmd, ...req.args].join(" ")} in ${req.cwd}\n`);
      end(0);
    }),
  );

/** No program by this name is on any PATH: only the stand-in can run it. */
const NOWHERE = "strut-seam-test-no-such-program";

describe("a run's programs start through its own StartProgram", () => {
  let dir: string;
  let registry: StepRegistry;
  before(async () => {
    registry = await createRegistry([]);
  });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "strut-start-program-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("exec: the run's, over the shell the bag holds", async () => {
    const { start, started } = echoing();
    const wf = flow("seam-exec", { input: z.any(), steps: [step("x", "exec", { cmd: NOWHERE, args: ["--a", "b"], cwd: dir })] });
    const res = await runWorkflow(wf, {}, registry, { services: { shell: shellCapability(), sandboxFor: standIn(start, [dir]).sandboxFor } });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    assert.equal((res.output as { stdout: string }).stdout, `stand-in ran: ${NOWHERE} --a b in ${dir}\n`);
    assert.deepEqual(started, [{ cmd: NOWHERE, args: ["--a", "b"], cwd: dir, env: {} }]);
  });

  it("exec through meta/run-step and meta/run-workflow: the child run's own; a subflow: the calling run's", async () => {
    const workspace = new WorkspaceManager(join(dir, "ws"));
    const child = `name: seam-child\nsteps:\n  - id: x\n    type: exec\n    config:\n      cmd: ${NOWHERE}\n      args: ["child"]\n      cwd: ${dir}\n`;
    await workspace.publishWorkflowByContent("seam-child", child);
    const { start, started } = echoing();
    const rule = standIn(start, [dir]);
    const services: Record<string, unknown> = { shell: shellCapability(), sandboxFor: rule.sandboxFor };
    services["authoring"] = buildAuthoringCapability({ workspace, store: new MemoryRunStore(), getRegistry: async () => registry, services });
    const wf = flow("seam-caller", {
      input: z.any(),
      steps: [
        step("own", "exec", { cmd: NOWHERE, args: ["own"], cwd: dir }),
        step("nested", "meta/run-step", { type: "exec", config: { cmd: NOWHERE, args: ["nested"], cwd: dir } }),
        step("child", "meta/run-workflow", { name: "seam-child", input: {} }),
        step("sub", "subflow", { workflow: "seam-child" }),
      ],
    });
    const res = await runWorkflow(wf, {}, registry, { services, workspace });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    // None spawned: each went to a sandbox's start function.
    assert.deepEqual(started.map((r) => r.args[0]).sort(), ["child", "child", "nested", "own"]);
    // The subflow is the calling run; each child run had a sandbox of its own,
    // removed when it ended, as the caller's was.
    const runOf = (arg: string) => rule.byRun.filter(([, a]) => a === arg).map(([run]) => run);
    const caller = res.runId;
    assert.deepEqual(runOf("own"), [caller]);
    assert.equal(runOf("child").filter((r) => r === caller).length, 1, "the subflow's exec");
    const children = [...runOf("nested"), ...runOf("child").filter((r) => r !== caller)];
    assert.equal(new Set(children).size, 2);
    assert.ok(!children.includes(caller));
    assert.deepEqual([...rule.removed].sort(), [caller, ...children].sort());
  });

  it("the agent step's bash: the run's", async (t) => {
    const saved = Object.fromEntries(["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "AI_SDK_LOG_WARNINGS"].map((k) => [k, process.env[k]]));
    t.after(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    // A local server speaking Anthropic's stream: one bash call, then the answer.
    const sse = (o: unknown) => `event: ${(o as { type: string }).type}\ndata: ${JSON.stringify(o)}\n\n`;
    const toolUse = (id: string, name: string, input: unknown) =>
      sse({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }) +
      sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } }) +
      sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
      sse({ type: "content_block_stop", index: 0 }) +
      sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } }) +
      sse({ type: "message_stop" });
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        bodies.push(raw);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(bodies.length === 1 ? toolUse("toolu_1", "bash", { command: `${NOWHERE} --built` }) : toolUse("toolu_2", "final_answer", { answer: "done" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["AI_SDK_LOG_WARNINGS"] = "false";

    const { start, started } = echoing();
    const wf = flow("seam-agent", {
      input: z.any(),
      steps: [step("a", "agent", { cwd: dir, system: "sys", prompt: "go", model: "claude-sonnet-4-5", finalAnswer: "Report.", toolFilter: ["bash"] })],
    });
    const res = await runWorkflow(wf, {}, registry, { services: { sandboxFor: standIn(start, [dir]).sandboxFor } });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    assert.equal(started.length, 1);
    assert.equal(started[0]!.args.at(-1), `${NOWHERE} --built`, "the command line went to the run's start function");
    assert.equal(started[0]!.cwd, dir);
    assert.ok(bodies[1]?.includes(`stand-in ran: ${started[0]!.cmd}`), "and what it printed came back to the model");
  });

  it("acp/prompt: the run's, and ACP is spoken over the streams it hands back", async () => {
    // A stand-in ACP agent: initialize, session/new, one prompt answered with one chunk.
    const { start, started } = fakeStart(({ req, stdin, stdout, end }) => {
      const send = (m: Record<string, unknown>) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
      createInterface({ input: stdin }).on("line", (line) => {
        const m = JSON.parse(line) as { id?: number; method?: string };
        if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s1" } });
        else if (m.method === "session/prompt") {
          const text = `hello from ${req.cmd} with KEY=${req.env?.["KEY"]}`;
          send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
          send({ id: m.id, result: { stopReason: "end_turn" } });
        }
      });
      stdin.on("end", () => end(0)); // the client closes stdin when the turn is done
    });
    const wf = flow("seam-acp", {
      input: z.any(),
      steps: [step("work", "acp/prompt", { agent: `${NOWHERE} --acp`, cwd: dir, prompt: "hi", mode: "auto", env: { KEY: "v" } })],
    });
    // In a sandbox the agent's model calls go through a gateway grant
    // (plans/agent-containers.md §6): its variables beside the step's own.
    const revoked: string[] = [];
    const llm = {
      grant: async () => ({ id: "g1", env: { ANTHROPIC_API_KEY: "vk" }, expiresAt: "2099-01-01T00:00:00Z" }),
      revoke: async (id: string) => void revoked.push(id),
    };
    const res = await runWorkflow(wf, {}, registry, { services: { dataDir: dir, llm, sandboxFor: standIn(start, [dir]).sandboxFor } });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    assert.equal((res.output as { text: string }).text, `hello from ${NOWHERE} with KEY=v`);
    assert.deepEqual(started, [{ cmd: NOWHERE, args: ["--acp"], cwd: dir, env: { KEY: "v", ANTHROPIC_API_KEY: "vk" }, stdin: true }]);
    assert.deepEqual(revoked, ["g1"]);
  });
});
