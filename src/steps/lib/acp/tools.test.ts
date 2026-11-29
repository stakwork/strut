import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createStrut, type Strut } from "../../../createStrut.js";
import { WorkspaceManager } from "../../../workspace.js";
import { defineStep } from "../../../core.js";
import { createRegistry } from "../../registry.js";
import { MemoryRunStore } from "../../../store.js";
import type { ProposalsCapability } from "../../../proposals.js";
import acpStep from "./prompt.js";

// strut's tools for an ACP agent (plans/agent-containers.md §8): built as
// the agent step builds them, served over MCP at a door for the turn, opened
// by the turn's token alone. A stand-in agent on stdio takes the door from
// session/new and calls strut's tools over HTTP, as Claude Code would.

/**
 * The stand-in: on session/new it keeps the `mcpServers` it was handed; on
 * session/prompt it asks permission for a strut tool and another server's,
 * as Claude Code's adapter asks (kind "other", `mcp__<server>__<tool>`),
 * calls the first server's tools in order — with a wrong token first — and
 * writes what it saw to turn.json in its folder. Without FAKE_NO_HTTP it
 * says it takes HTTP MCP servers.
 */
const FAKE_AGENT = `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let servers = [];
let nextId = 100;
const waiting = {};
const ask = (toolCall) => new Promise((resolve) => {
  const id = nextId++;
  waiting[id] = resolve;
  send({ id, method: "session/request_permission", params: { sessionId: "s1", toolCall,
    options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }] } });
});
async function mcp(server, method, params, auth) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of server.headers) headers[h.name.toLowerCase()] = h.value;
  if (auth !== undefined) headers.authorization = auth;
  const res = await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (!res.ok) return { status: res.status };
  const line = (await res.text()).split("\\n").find((l) => l.startsWith("data: "));
  return JSON.parse(line.slice(6));
}
rl.on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.id !== undefined && waiting[m.id]) { waiting[m.id](m.result.outcome.optionId); delete waiting[m.id]; return; }
  if (m.method === "initialize") {
    const mcpCapabilities = process.env.FAKE_NO_HTTP ? {} : { http: true };
    return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, mcpCapabilities } } });
  }
  if (m.method === "session/new") { servers = m.params.mcpServers; return send({ id: m.id, result: { sessionId: "s1" } }); }
  if (m.method === "session/prompt") {
    const out = { servers };
    const s = servers[0];
    if (s) {
      out.askStrut = await ask({ toolCallId: "p1", title: "mcp__strut__dev_write", kind: "other", name: "mcp__strut__dev_write" });
      out.askOther = await ask({ toolCallId: "p2", title: "mcp__elsewhere__dev_write", kind: "other" });
      out.badToken = (await mcp(s, "tools/list", {}, "Bearer nope")).status;
      out.init = (await mcp(s, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } })).result.instructions;
      out.tools = (await mcp(s, "tools/list", {})).result.tools.map((t) => t.name);
      out.write = (await mcp(s, "tools/call", { name: "dev_write", arguments: { name: "a" } })).result;
      out.ask = (await mcp(s, "tools/call", { name: "dev_ask", arguments: { name: "b", rationale: "the person asked" } })).result;
      out.missing = (await mcp(s, "tools/call", { name: "final_answer", arguments: {} })).result;
      out.answer = (await mcp(s, "tools/call", { name: "final_answer", arguments: { text: "done", n: 2 } })).result;
    }
    fs.writeFileSync("turn.json", JSON.stringify(out));
    send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done." } } } });
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
});
`;

let wrote: unknown[] = [];
let asked: unknown[] = [];
const write = defineStep({
  type: "dev/write",
  description: "Write a thing.",
  input: z.object({ name: z.string() }),
  output: z.any(),
  async run(cfg) {
    wrote.push(cfg);
    return { wrote: cfg.name };
  },
});
const ask = defineStep({
  type: "dev/ask",
  description: "Write a thing only on the person's yes.",
  input: z.object({ name: z.string() }),
  output: z.any(),
  async run(cfg) {
    asked.push(cfg);
    return { asked: cfg.name };
  },
});

const KEY = "turn-test-key-123456";
const SCHEMA = { type: "object", required: ["text"], properties: { text: { type: "string" }, n: { type: "number" } } };

describe("acp/prompt: strut's tools over MCP", () => {
  let dir = "";
  let agentFile = "";
  let strut: Strut<Record<string, unknown>>;
  let base = "";
  let savedKey: string | undefined;
  before(async () => {
    savedKey = process.env["STRUT_API_KEY"];
    process.env["STRUT_API_KEY"] = KEY;
    dir = await mkdtemp(join(tmpdir(), "strut-acp-tools-"));
    agentFile = join(dir, "fake-agent.cjs");
    await writeFile(agentFile, FAKE_AGENT);
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      dataDir: dir,
      registry: await createRegistry([write, ask]),
      serveUi: false, enableChat: false, scheduler: false, systemWorkflows: false, job: false, orchestrator: false, builder: false,
    });
    const port = await strut.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${port}`;
  });
  after(async () => {
    await strut.close();
    await rm(dir, { recursive: true, force: true });
    if (savedKey === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = savedKey;
  });
  beforeEach(() => {
    wrote = [];
    asked = [];
  });

  const turn = async (cfg: Record<string, unknown>, env?: Record<string, string>) => {
    const events: any[] = [];
    const out = (await acpStep.run(
      acpStep.input.parse({ agent: `${process.execPath} ${agentFile}`, cwd: dir, prompt: "go", mode: "auto", ...(env ? { env } : {}), ...cfg }) as any,
      { runId: "r1", path: "wf/local", scope: {}, input: {}, emit: async (e: any) => void events.push(e), services: strut.services, registry: strut.getRegistry(), actor: "alice" } as any,
    )) as any;
    const seen = JSON.parse(await readFile(join(dir, "turn.json"), "utf8"));
    return { out, seen, events };
  };

  it("serves the granted steps for the turn: a call runs the step in strut, final_answer is the object", async () => {
    const { out, seen, events } = await turn({ agentTools: ["dev/write", "dev/ask"], approve: ["dev/ask"], schema: SCHEMA, mode: "edit" });
    const [server] = seen.servers;
    assert.equal(server.type, "http");
    assert.equal(server.name, "strut");
    assert.match(server.url, new RegExp(`^${base}/mcp/turns/[0-9a-f-]{36}$`));
    assert.deepEqual(server.headers.map((h: any) => h.name), ["authorization"]);
    assert.equal(seen.badToken, 401, "another token opens nothing, even while the turn lasts");
    assert.match(seen.init, /final_answer/);
    assert.deepEqual(seen.tools, ["dev_write", "dev_ask", "final_answer"]);
    // strut gates its own tools: the agent's mode refuses another server's, never strut's.
    assert.equal(seen.askStrut, "yes");
    assert.equal(seen.askOther, "no");
    assert.deepEqual(out.denied, [{ title: "mcp__elsewhere__dev_write", kind: "other" }]);

    assert.deepEqual(wrote, [{ name: "a" }], "the step ran in strut");
    assert.deepEqual(seen.write.structuredContent, { wrote: "a" });
    const call = events.find((e) => e.type === "step.end" && e.stepType === "tool:dev_write");
    assert.ok(call, "a run event per call, as for strut's own agent");
    assert.match(call.path, /^wf\/local\/\d{3}-dev_write$/);

    assert.equal(seen.missing.isError, true, "a final_answer without a required field is refused");
    assert.match(seen.missing.content[0].text, /missing required field\(s\): text/);
    assert.deepEqual(out.object, { text: "done", n: 2 });
    assert.equal(out.text, "All done.");
  });

  it("a tool in approve records a proposal, and the step does not run", async () => {
    const { seen } = await turn({ agentTools: ["dev/write", "dev/ask"], approve: ["dev/ask"], schema: SCHEMA });
    assert.deepEqual(asked, [], "the gated step did not run");
    const result = seen.ask.structuredContent;
    assert.equal(result.status, "pending");
    const proposals = (strut.services as { proposals: ProposalsCapability }).proposals;
    const rec = await proposals.get(result.proposal);
    assert.equal(rec?.step, "dev/ask");
    assert.deepEqual(rec?.input, { name: "b" });
    assert.equal(rec?.rationale, "the person asked");
  });

  it("the token is refused once the turn ends, and on every other route", async () => {
    const { seen } = await turn({ agentTools: ["dev/write"] });
    const [server] = seen.servers;
    const auth = server.headers[0].value as string;
    const post = (url: string) =>
      fetch(url, {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
    assert.equal((await post(server.url)).status, 401, "the turn is over");
    assert.equal((await post(`${base}/mcp/turns/00000000-0000-0000-0000-000000000000`)).status, 401);
    assert.equal((await post(`${base}/mcp`)).status, 401);
    assert.equal((await fetch(`${base}/workflows`, { headers: { authorization: auth } })).status, 401);
    // The deployment key does not open a turn's door either: the door is the turn's.
    assert.equal((await fetch(server.url, { method: "POST", headers: { authorization: `Bearer ${KEY}` } })).status, 401);
  });

  it("an agent that takes no HTTP MCP server gets none, with a warning", async () => {
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
    try {
      const { out, seen } = await turn({ agentTools: ["dev/write"], schema: SCHEMA }, { FAKE_NO_HTTP: "1" });
      assert.deepEqual(seen.servers, []);
      assert.equal(out.object, undefined);
      assert.equal(out.text, "All done.");
      assert.ok(warned.some((w) => /takes no HTTP MCP server/.test(w)), warned.join("\n"));
    } finally {
      console.warn = warn;
    }
  });

  it("a turn with no grants, no MCP servers and no schema serves nothing, as before", async () => {
    const { seen } = await turn({});
    assert.deepEqual(seen.servers, []);
  });
});

/**
 * A stand-in for the `job` workflow's `local` step: it loads sessions, and
 * on each prompt lists strut's tools, answers through final_answer, and
 * appends what it was sent to the file its command line names.
 */
const JOB_AGENT = `
const fs = require("node:fs");
const OUT = process.argv[2];
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let servers = [];
async function mcp(method, params) {
  const s = servers[0];
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of s.headers) headers[h.name] = h.value;
  const res = await fetch(s.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return JSON.parse((await res.text()).split("\\n").find((l) => l.startsWith("data: ")).slice(6)).result;
}
rl.on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
  if (m.method === "session/new") { servers = m.params.mcpServers; return send({ id: m.id, result: { sessionId: "job-thread" } }); }
  if (m.method === "session/load") { servers = m.params.mcpServers; return send({ id: m.id, result: {} }); }
  if (m.method === "session/prompt") {
    const tools = (await mcp("tools/list", {})).tools.map((t) => t.name);
    const answer = await mcp("tools/call", { name: "final_answer", arguments: { text: "Fixed it.", artifacts: [{ id: "notes", title: "Notes", path: "notes.md" }] } });
    fs.appendFileSync(OUT, JSON.stringify({ prompt: m.params.prompt[0].text, tools, answered: !answer.isError }) + "\\n");
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
});
`;

describe("the job workflow's local agent", () => {
  let dir = "";
  let strut: Strut<Record<string, unknown>>;
  const store = new MemoryRunStore();
  let savedKey: string | undefined;
  before(async () => {
    savedKey = process.env["STRUT_API_KEY"];
    delete process.env["STRUT_API_KEY"];
    dir = await mkdtemp(join(tmpdir(), "strut-acp-job-"));
    await writeFile(join(dir, "job-agent.cjs"), JOB_AGENT);
    strut = await createStrut({ workspace: new WorkspaceManager(join(dir, "ws")), dataDir: dir, store, serveUi: false, enableChat: false, scheduler: false, systemWorkflows: false, orchestrator: false, builder: false });
    await strut.listen(0, "127.0.0.1");
  });
  after(async () => {
    await strut.close();
    await rm(dir, { recursive: true, force: true });
    if (savedKey !== undefined) process.env["STRUT_API_KEY"] = savedKey;
  });

  const turn = async (input: Record<string, unknown>) => {
    const res = await strut.app.request("/workflows/job/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: { agent: `${process.execPath} ${join(dir, "job-agent.cjs")} ${join(dir, "sent.jsonl")}`, ...input }, job: "fix-1" }),
    });
    assert.equal(res.status, 202, await res.clone().text());
    const { runId } = (await res.json()) as { runId: string };
    for (let i = 0; i < 1500; i++) {
      const summary = await store.getRunSummary("job", runId);
      if (summary) return summary;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`run ${runId} never settled`);
  };
  const sent = async () => (await readFile(join(dir, "sent.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));

  it("gets the work step's tools and reply, and the pages open its thread once, and again when the kind changes", async () => {
    const first = await turn({ prompt: "fix the bug" });
    assert.equal(first.status, "success", JSON.stringify(first.error));
    assert.deepEqual((first.output as any).text, "Fixed it.");
    assert.deepEqual((first.output as any).artifacts?.map((a: any) => a.id), ["notes"]);
    const [one] = await sent();
    assert.equal(one.answered, true);
    for (const t of ["job_status", "meta_list_workflows", "package_install", "final_answer"]) assert.ok(one.tools.includes(t), t);
    assert.match(one.prompt, /The kinds of work a job agent has a way to do here/, "the Job page opens the thread");
    assert.match(one.prompt, /Your job id: fix-1\. fix the bug$/);

    await turn({ prompt: "and the other one" });
    const [, two] = await sent();
    assert.equal(two.prompt, "Your job id: fix-1. and the other one", "the thread has the pages already");

    await turn({ prompt: "now research it", kind: "Research" });
    const [, , three] = await sent();
    assert.match(three.prompt, /The kinds of work a job agent has a way to do here/, "a new kind opens them again");
  });
});
