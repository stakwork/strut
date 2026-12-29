import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { createStrut, type Strut } from "../../../createStrut.js";
import { WorkspaceManager } from "../../../workspace.js";
import { defineStep } from "../../../core.js";
import { createRegistry } from "../../registry.js";
import { MemoryRunStore } from "../../../store.js";
import type { ProposalsCapability } from "../../../proposals.js";
import { standInMcp } from "../../../test-util/mcp-server.js";
import { startLocal } from "../../../shell.js";
import acpStep from "./prompt.js";
import agentStep from "../../core/agent.js";
import { jobRoot, readJobRecord } from "../../../jobs.js";
import { trailingWakes } from "../../../wake.js";
import { turnDetails } from "../../../conversations.js";
import type { RunEvent } from "../../../core.js";

// strut's tools for an ACP agent (plans/agent-containers.md §8): built as
// the agent step builds them, served over MCP at a door for the turn, opened
// by the turn's token alone. A stand-in agent on stdio takes the door from
// session/new and calls strut's tools over HTTP, as Claude Code would.

/**
 * The stand-in: on session/new it keeps the `mcpServers` it was handed; on
 * session/prompt it asks permission for a strut tool and another server's,
 * as Claude Code's adapter asks (kind "other", `mcp__<server>__<tool>`),
 * calls the first server's tools in order — with a wrong token first — and
 * writes what it saw to turn.json in its folder: the prompt (its text, and
 * every block with an image's data as its length), the tools, and
 * GITHUB_TOKEN in its own environment. Without FAKE_NO_HTTP it says it
 * takes HTTP MCP servers, without FAKE_NO_IMAGE images. With
 * `--system-prompt` on its command line it takes a system prompt and loads
 * sessions, and writes how the session opened (`opened`: new or load, and
 * the system prompt it was sent).
 */
const FAKE_AGENT = `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let servers = [];
let opened = null;
const takesSystem = process.argv.includes("--system-prompt");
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
    const promptCapabilities = { image: !process.env.FAKE_NO_IMAGE };
    const extra = takesSystem ? { sessionCapabilities: { systemPrompt: {} } } : {};
    return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: takesSystem, mcpCapabilities, promptCapabilities, ...extra } } });
  }
  if (m.method === "session/new") { servers = m.params.mcpServers; opened = { method: "new", systemPrompt: m.params.systemPrompt ?? null }; return send({ id: m.id, result: { sessionId: "s1" } }); }
  if (m.method === "session/load") { servers = m.params.mcpServers; opened = { method: "load", systemPrompt: m.params.systemPrompt ?? null }; return send({ id: m.id, result: {} }); }
  if (m.method === "session/prompt") {
    const blocks = m.params.prompt.map((b) => (b.type === "image" ? { ...b, data: b.data.length } : b));
    const out = { servers, opened, prompt: m.params.prompt[0].text, blocks, secret: process.env.GITHUB_TOKEN ?? null };
    const s = servers[0];
    if (s) {
      out.askStrut = await ask({ toolCallId: "p1", title: "mcp__strut__dev_write", kind: "other", name: "mcp__strut__dev_write" });
      out.askOther = await ask({ toolCallId: "p2", title: "mcp__elsewhere__dev_write", kind: "other" });
      out.badToken = (await mcp(s, "tools/list", {}, "Bearer nope")).status;
      out.init = (await mcp(s, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } })).result.instructions;
      out.toolDefs = (await mcp(s, "tools/list", {})).result.tools;
      out.tools = out.toolDefs.map((t) => t.name);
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

  // The `agent` step with `agent` set (plans/agent-containers.md §9.1): the
  // same turn, through acp/prompt's own code.
  const agentTurn = async (cfg: Record<string, unknown>, more: Record<string, unknown> = {}) => {
    const events: any[] = [];
    const out = (await agentStep.run(
      (agentStep.input as any).parse({ agent: `${process.execPath} ${agentFile}`, cwd: dir, system: "SYSTEM", prompt: "go", mode: "auto", ...cfg }),
      { runId: "r1", path: "wf/work", scope: {}, input: {}, emit: async (e: any) => void events.push(e), services: strut.services, registry: strut.getRegistry(), actor: "alice", ...more } as any,
    )) as any;
    const seen = JSON.parse(await readFile(join(dir, "turn.json"), "utf8"));
    return { out, seen, events };
  };

  it("the agent step with `agent` hands it the turn: acp/prompt's tools, object from final_answer, `system` opening the thread of an agent that takes no system prompt", async () => {
    const grants = { agentTools: ["dev/write", "dev/ask"], approve: ["dev/ask"], schema: SCHEMA, mode: "edit" };
    const acp = await turn(grants);
    const { out, seen, events } = await agentTurn(grants);
    assert.deepEqual(seen.tools, ["dev_write", "dev_ask", "final_answer"]);
    assert.deepEqual(seen.toolDefs, acp.seen.toolDefs, "the same tools as acp/prompt's: names, descriptions, schemas");
    assert.equal(seen.askOther, "no", "in its `mode`");
    assert.deepEqual(asked, [], "a tool in approve records a proposal, as there");
    assert.equal(seen.prompt, "SYSTEM\n\ngo", "an agent that takes no system prompt: it opens the thread's first message");
    assert.equal(acp.seen.prompt, "go");
    // The output workflows read from an agent step, either way.
    assert.deepEqual(out.object, { text: "done", n: 2 });
    assert.equal(out.result, JSON.stringify({ text: "done", n: 2 }));
    assert.equal(out.text, "All done.");
    assert.equal(out.stopReason, "end_turn");
    const call = events.find((e) => e.type === "step.end" && e.stepType === "tool:dev_write");
    assert.match(call?.path ?? "", /^wf\/work\/\d{3}-dev_write$/, "a run event per call, under the step");
    assert.ok(!events.some((e) => e.stepType === "note"), "nothing set that it ignores: no note");
  });

  it("a thread on an agent over ACP is told the decisions on its proposals once, the applied output whole, before the prompt", async () => {
    const { decideProposal, proposalsRoot, PROPOSAL_RESULT_PREFIX } = await import("../../../proposals.js");
    const proposals = (strut.services as { proposals: ProposalsCapability }).proposals;
    const rec = await proposals.propose({ step: "dev/write", input: { name: "peer-answer" }, title: "Write a thing.", by: { workflow: "job", runId: "r0", path: "job/work/001-dev_write", job: "j1", session: "told-1" } });
    const decided = await decideProposal(proposalsRoot(dir), rec.id, { action: "accept" }, { registry: strut.getRegistry(), services: strut.services });
    assert.equal((decided.body as { status: string }).status, "applied");

    const first = await agentTurn({ session: "told-1", prompt: "and now?" });
    const [head, rest] = first.seen.prompt.replace(/^SYSTEM\n\n/, "").split("\n\nand now?");
    assert.equal(rest, "", "the prompt after the decision");
    assert.ok(head.startsWith(`${PROPOSAL_RESULT_PREFIX} ${rec.id} applied · dev/write "Write a thing." · its output`), head);
    assert.ok(head.includes(JSON.stringify({ wrote: "peer-answer" }, null, 2)), "what the step returned, not only that it was applied");
    assert.ok((await proposals.get(rec.id))?.reportedAt, "stamped told once the turn committed");

    const second = await agentTurn({ session: "told-1", prompt: "later" });
    assert.ok(second.seen.prompt.endsWith("later") && !second.seen.prompt.includes(PROPOSAL_RESULT_PREFIX), "told once");
    // Another thread's decision is not this one's.
    assert.ok(!(await agentTurn({ session: "told-2", prompt: "x" })).seen.prompt.includes(PROPOSAL_RESULT_PREFIX));
  });

  it("an agent that takes a system prompt gets `system` as its own, every turn: the thread's first, never on the message", async () => {
    const agent = `${process.execPath} ${agentFile} --system-prompt`;
    const appended = (text: string) => ({ mode: "append", content: [{ type: "text", text }] });
    const first = await agentTurn({ agent, session: "sys-1", system: "RULES ONE" });
    assert.deepEqual(first.seen.opened, { method: "new", systemPrompt: appended("RULES ONE") }, "after the agent's own");
    assert.equal(first.seen.prompt, "go", "not on the message");
    // The agent starts afresh every turn and keeps no system prompt: the thread's first goes again.
    const second = await agentTurn({ agent, session: "sys-1", system: "RULES TWO" });
    assert.deepEqual(second.seen.opened, { method: "load", systemPrompt: appended("RULES ONE") }, "the thread keeps its first");
    assert.equal(second.seen.prompt, "go");
    // acp/prompt's own `system`, and no thread: every turn is a first.
    assert.deepEqual((await turn({ agent, system: "LONE" })).seen.opened, { method: "new", systemPrompt: appended("LONE") });
    assert.deepEqual((await turn({ agent })).seen.opened, { method: "new", systemPrompt: null }, "none given, none sent");
  });

  it("what only strut's own loop reads is ignored, and secretsEnv and sshKeys are not passed: a note in the run's events says which", async () => {
    await strut.secretStore.set("GITHUB_TOKEN", "ghp_not-for-the-agent-123");
    const { out, seen, events } = await agentTurn({
      session: "thread-a",
      maxSteps: 5,
      cacheTtl: "1h",
      toolFilter: ["none"],
      reasoning: "medium",
      secretsEnv: ["GITHUB_TOKEN"],
      sshKeys: ["SSH_KEY"],
    });
    const notes = events.filter((e) => e.stepType === "note");
    assert.deepEqual(notes.map((e) => [e.type, e.path]), [["step.start", "wf/work/000-note"], ["step.end", "wf/work/000-note"]], "first, before the turn's own events");
    assert.equal(
      notes[1].output,
      `On ${process.execPath} ${agentFile} over ACP, this step ignores maxSteps, cacheTtl, toolFilter (strut's own loop) and does not pass secretsEnv, sshKeys to the agent.`,
      "`reasoning` is at its default: not named",
    );
    assert.equal(seen.secret, null, "the secret is not in the agent's environment");
    assert.equal(out.text, "All done.");
    assert.deepEqual(out.session, { id: "thread-a" }, "the agent step's own shape");
  });

  it("the files on the prompt reach the agent: a link to where strut saved each, and an image shown when the agent takes images", async () => {
    const artifacts = (strut.services as { artifacts: { write(r: string, p: string, c: Uint8Array): Promise<string>; dir(r: string): Promise<string> } }).artifacts;
    const png = Buffer.from("not really a png");
    const pdf = Buffer.from("%PDF-1.4 notes");
    await artifacts.write("r1", "attachments/photo one.png", png);
    await artifacts.write("r1", "attachments/notes.pdf", pdf);
    const at = async (p: string) => pathToFileURL(join(await artifacts.dir("r1"), p)).href;
    const launched = [
      { name: "photo one.png", mediaType: "image/png", size: png.length, path: "attachments/photo one.png" },
      { name: "notes.pdf", mediaType: "application/pdf", size: pdf.length, path: "attachments/notes.pdf" },
    ];
    // The run's launch files, by default.
    const { seen } = await agentTurn({}, { attachments: launched });
    assert.deepEqual(seen.blocks, [
      { type: "text", text: "SYSTEM\n\ngo" },
      { type: "image", mimeType: "image/png", data: png.toString("base64").length },
      { type: "resource_link", uri: await at("attachments/photo one.png"), name: "photo one.png", mimeType: "image/png", size: png.length },
      { type: "resource_link", uri: await at("attachments/notes.pdf"), name: "notes.pdf", mimeType: "application/pdf", size: pdf.length },
    ]);
    // `false`: none.
    assert.deepEqual((await agentTurn({ attachments: false }, { attachments: launched })).seen.blocks.map((b: any) => b.type), ["text"]);
    // A list: those files of the run; to an agent that takes no images, a link alone.
    const listed = await turn({ attachments: ["attachments/photo one.png"] }, { FAKE_NO_IMAGE: "1" });
    assert.deepEqual(listed.seen.blocks.map((b: any) => b.type), ["text", "resource_link"]);
    // One that is not a file of the run fails the turn before the agent starts.
    await assert.rejects(agentTurn({ attachments: ["attachments/nope.png"] }), /acp\/prompt: attachments: "attachments\/nope\.png" is not a file of this run/);
  });

  it("`mcp: false` keeps the caller's MCP servers from the agent, as for strut's own", async () => {
    const hive = await standInMcp([{ name: "lookup", description: "Look a feature up.", call: () => ({ content: [] }) }], { token: "hive-token-1234" });
    try {
      const mcp = [{ name: "hive", url: hive.url, token: "hive-token-1234" }];
      const on = await agentTurn({}, { mcp });
      assert.deepEqual(on.seen.tools, ["hive_lookup"]);
      const off = await agentTurn({ mcp: false }, { mcp });
      assert.deepEqual(off.seen.servers, []);
    } finally {
      await hive.close();
    }
  });

  it("as a tool, the step takes no `agent`: the model would be choosing a command line strut runs", async () => {
    await assert.rejects(agentTurn({}, { agentTool: true }), /a sub-agent \(an agent called as a tool\) cannot take an `agent`/);
  });

  it("a scripted turn (`reply`) calls no agent: the answer is the reply", async () => {
    const out = await agentStep.run(
      (agentStep.input as any).parse({ agent: "/no/such/agent", cwd: dir, system: "s", prompt: "p", session: "conv-1", schema: SCHEMA, reply: { text: "On it." } }),
      { runId: "r1", path: "wf/turn", scope: {}, input: {}, emit: async () => {}, services: strut.services, registry: strut.getRegistry() } as any,
    );
    assert.deepEqual(out, { result: JSON.stringify({ text: "On it." }), object: { text: "On it." }, text: "", session: { id: "conv-1" } });
  });

  // ── container mode (plans/agent-containers.md §4, §6): the run has a
  // sandbox. Its `startProgram` here records what it is asked to start and
  // runs a stand-in that says what it was handed, instead of the program.

  /** Answers initialize (HTTP MCP servers taken), records the door, the
   *  model variables it got and its own command, and replies. */
  const SANDBOXED_AGENT = `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let servers = [];
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  if (m.method === "session/new") { servers = m.params.mcpServers; return send({ id: m.id, result: { sessionId: "s1" } }); }
  if (m.method === "session/prompt") {
    const env = Object.fromEntries(["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MINE"].map((k) => [k, process.env[k] ?? null]));
    fs.writeFileSync("sandboxed.json", JSON.stringify({ servers, env }));
    if (process.env.FAKE_FAIL) process.exit(3);
    send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done in the sandbox." } } } });
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
});
`;

  const sandboxedTurn = async (cfg: Record<string, unknown>, opts: { grant?: "none" | "null"; env?: Record<string, string> } = {}) => {
    const file = join(dir, "sandboxed-agent.cjs");
    await writeFile(file, SANDBOXED_AGENT);
    const started: Array<{ cmd: string; args: string[]; env?: Record<string, string> }> = [];
    const grants: Array<{ name: string; hours: number }> = [];
    const revoked: string[] = [];
    const llm = {
      grant: async (req: { name: string; hours: number }) => {
        grants.push(req);
        return opts.grant === "null" ? null : { id: "g-1", env: { ANTHROPIC_BASE_URL: "https://gateway.example/anthropic", ANTHROPIC_API_KEY: "vk-grant", OPENAI_API_KEY: "vk-grant" }, expiresAt: "2099-01-01T00:00:00Z" };
      },
      revoke: async (id: string) => void revoked.push(id),
    };
    const startProgram = (req: any) => {
      started.push({ cmd: req.cmd, args: req.args, ...(req.env ? { env: req.env } : {}) });
      return startLocal({ ...req, cmd: process.execPath, args: [file], env: { ...req.env, ...opts.env } });
    };
    const services = opts.grant === "none" ? strut.services : { ...strut.services, llm };
    const run = acpStep.run(
      acpStep.input.parse({ agent: "claude", cwd: dir, prompt: "go", mode: "auto", agentTools: ["dev/write"], ...cfg }) as any,
      { runId: "r1", path: "wf/local", scope: {}, input: {}, emit: async () => {}, services, registry: strut.getRegistry(), actor: "alice", sandbox: { folders: [dir], sockets: dir }, startProgram } as any,
    );
    return { run, started, grants, revoked };
  };

  it("in a run's sandbox: a preset starts from the agent programs volume, on a gateway grant billed to the run, revoked when the turn ends", async () => {
    const { run, started, grants, revoked } = await sandboxedTurn({ env: { MINE: "the step's own" } });
    const out = (await run) as any;
    assert.equal(out.text, "Done in the sandbox.");
    assert.deepEqual(started.map((s) => [s.cmd, s.args]), [["/opt/agents/node_modules/.bin/claude-agent-acp", []]]);
    assert.deepEqual(grants, [{ name: "wf/local", hours: 12 }], "named after the step, as its model calls are billed");
    assert.deepEqual(revoked, ["g-1"]);
    const seen = JSON.parse(await readFile(join(dir, "sandboxed.json"), "utf8"));
    assert.deepEqual(seen.env, { ANTHROPIC_BASE_URL: "https://gateway.example/anthropic", ANTHROPIC_API_KEY: "vk-grant", OPENAI_API_KEY: "vk-grant", MINE: "the step's own" });
    // Loopback in a sandbox is the sandbox: the door is on the host's name there.
    const port = new URL(base).port;
    assert.match(seen.servers[0].url, new RegExp(`^http://host\\.docker\\.internal:${port}/mcp/turns/[0-9a-f-]{36}$`));
  });

  it("in a run's sandbox with no gateway grant: no_login:, and the agent never starts", async () => {
    for (const grant of ["none", "null"] as const) {
      const { run, started } = await sandboxedTurn({}, { grant });
      await assert.rejects(run, /^Error: no_login: claude has no model login in a sandbox, and this strut has no gateway grant for this run$/);
      assert.deepEqual(started, []);
    }
  });

  it("in a run's sandbox: a turn that fails still revokes its grant; goose isn't there", async () => {
    const { run, revoked } = await sandboxedTurn({}, { env: { FAKE_FAIL: "1" } });
    await assert.rejects(run, /acp: \/opt\/agents\/node_modules\/\.bin\/claude-agent-acp exited \(3\)/);
    assert.deepEqual(revoked, ["g-1"]);
    const goose = await sandboxedTurn({ agent: "goose" });
    await assert.rejects(goose.run, /goose can't run in a sandbox: it has no npm package to install/);
    assert.deepEqual(goose.grants, [], "refused before a grant is made");
  });
});

/**
 * A stand-in for a workflow's turn on an ACP agent: it loads sessions, and
 * on each prompt lists strut's tools, starts a job when the prompt says
 * "START A JOB" (handing it the file a "HAND ON <name>" names), answers
 * through final_answer (a reply that starts a job when it says "REPLY
 * START"; one that says "NO FINAL ANSWER: <words>" answers those words in
 * text and never calls it), and appends what it was sent to the file its command line names,
 * with the model it ran on: it offers "big" and "small" as a model config
 * option, as Claude Code's adapter does, and starts on its own "default".
 */
const JOB_AGENT = `
const fs = require("node:fs");
const OUT = process.argv[2];
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let servers = [];
let model = "default";
const configOptions = () => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [
  { value: "default", name: "Default (recommended)", description: "Big 2" }, { value: "big", name: "Big 2" }, { value: "small", name: "Small 1" },
] }];
async function mcp(method, params) {
  const s = servers[0];
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of s.headers) headers[h.name] = h.value;
  const res = await fetch(s.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return JSON.parse((await res.text()).split("\\n").find((l) => l.startsWith("data: ")).slice(6)).result;
}
rl.on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true } } } });
  if (m.method === "session/new") { servers = m.params.mcpServers; return send({ id: m.id, result: { sessionId: "job-thread", configOptions: configOptions() } }); }
  if (m.method === "session/load") { servers = m.params.mcpServers; return send({ id: m.id, result: { configOptions: configOptions() } }); }
  if (m.method === "session/set_config_option") { model = m.params.value; return send({ id: m.id, result: { configOptions: configOptions() } }); }
  if (m.method === "session/prompt") {
    // Signed out (OUT + ".signed-out" exists): ACP's auth_required, as Claude Code's adapter answers.
    if (fs.existsSync(OUT + ".signed-out")) return send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
    const tools = (await mcp("tools/list", {})).tools.map((t) => t.name);
    const text = m.params.prompt[0].text;
    const plain = text.match(/NO FINAL ANSWER: (.*)$/);
    if (plain) {
      send({ method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: plain[1] } } } });
      fs.appendFileSync(OUT, JSON.stringify({ prompt: text, tools, model, answered: false }) + "\\n");
      return send({ id: m.id, result: { stopReason: "end_turn" } });
    }
    const handed = (text.match(/HAND ON (\\S+)/) || [])[1];
    const start = text.includes("START A JOB") ? await mcp("tools/call", { name: "job_start", arguments: { prompt: "Look into it", title: "Look", ...(handed ? { attachments: [handed] } : {}) } }) : undefined;
    const reply = text.includes("REPLY START") ? { start: { brief: "Look into it", title: "Look" } } : {};
    const answer = await mcp("tools/call", { name: "final_answer", arguments: { text: "Fixed it.", artifacts: [{ id: "notes", title: "Notes" }], ...reply } });
    fs.appendFileSync(OUT, JSON.stringify({ prompt: text, blocks: m.params.prompt.map((b) => b.type), tools, model, answered: !answer.isError, ...(start ? { started: start.isError ? start.content[0].text : "ok" } : {}) }) + "\\n");
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
});
`;

/** A stand-in Anthropic endpoint for strut's own agent: each request is
 *  answered with the next scripted tool call, else a final_answer call. */
const sse = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const toolUse = (name: string, input: unknown) =>
  sse({
    type: "message_start",
    message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } },
  }) +
  sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name, input: {} } }) +
  sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
  sse({ type: "content_block_stop", index: 0 }) +
  sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } }) +
  sse({ type: "message_stop" });
const finalAnswer = (input: unknown) => toolUse("final_answer", input);

describe("the seeded workflows' turn on an ACP agent (plans/agent-containers.md §9.1)", () => {
  let dir = "";
  let strut: Strut<Record<string, unknown>>;
  let model: http.Server;
  const requests: any[] = [];
  const script: Array<{ name: string; input: unknown }> = [];
  const store = new MemoryRunStore();
  const ENV = ["STRUT_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "AI_SDK_LOG_WARNINGS"];
  let saved: Record<string, string | undefined> = {};
  before(async () => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    delete process.env["STRUT_API_KEY"];
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["AI_SDK_LOG_WARNINGS"] = "false";
    model = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        requests.push(JSON.parse(raw));
        res.writeHead(200, { "content-type": "text/event-stream" });
        const next = script.shift();
        res.end(next ? toolUse(next.name, next.input) : finalAnswer({ text: "Strut's own did it.", artifacts: [] }));
      });
    });
    await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(model.address() as any).port}`;
    dir = await mkdtemp(join(tmpdir(), "strut-acp-job-"));
    await writeFile(join(dir, "job-agent.cjs"), JOB_AGENT);
    strut = await createStrut({ workspace: new WorkspaceManager(join(dir, "ws")), dataDir: dir, store, serveUi: false, enableChat: false, scheduler: false, systemWorkflows: false });
    await strut.listen(0, "127.0.0.1");
  });
  after(async () => {
    // Every run in flight first (a job a turn started, a wake): its teardown
    // still writes under `dir`. /runs/active is the controllers' own list.
    for (let i = 0; i < 1500; i++) {
      const active = (await (await strut.app.request("/runs/active")).json()) as unknown[];
      if (!active.length) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await strut.close();
    model.close();
    await rm(dir, { recursive: true, force: true });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  const agent = (out: string) => `${process.execPath} ${join(dir, "job-agent.cjs")} ${join(dir, out)}`;
  const launch = async (workflow: string, input: Record<string, unknown>, job?: string, extra: Record<string, unknown> = {}) => {
    const res = await strut.app.request(`/workflows/${workflow}/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input, ...(job ? { job } : {}), ...extra }),
    });
    assert.equal(res.status, 202, await res.clone().text());
    const { runId } = (await res.json()) as { runId: string };
    for (let i = 0; i < 1500; i++) {
      const summary = await store.getRunSummary(workflow, runId);
      if (summary) return { summary, events: await store.getRunEvents(workflow, runId) };
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`run ${runId} never settled`);
  };
  const sent = async (out: string) => (await readFile(join(dir, out), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  const until = async <T>(what: string, find: () => Promise<T | undefined>): Promise<T> => {
    for (let i = 0; i < 1500; i++) {
      const v = await find().catch(() => undefined);
      if (v !== undefined) return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`never: ${what}`);
  };
  /** Strut's turn lines of a thread. */
  const lines = async (session: string) =>
    (await readFile(join(dir, "sessions", encodeURIComponent(session), "turns.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));

  it("job with `input.agent`: one agent step hands it the turn, with the job's tools and reply; the system prompt opens its thread once", async () => {
    const first = await launch("job", { prompt: "fix the bug", agent: agent("job.jsonl") }, "fix-1");
    assert.equal(first.summary.status, "success", JSON.stringify(first.summary.error));
    assert.equal((first.summary.output as any).text, "Fixed it.");
    assert.deepEqual((first.summary.output as any).artifacts?.map((a: any) => a.id), ["notes"]);
    assert.deepEqual((first.summary.output as any).session, { id: "fix-1" });
    const [one] = await sent("job.jsonl");
    assert.equal(one.answered, true);
    for (const t of ["job_status", "meta_list_workflows", "package_install", "final_answer"]) assert.ok(one.tools.includes(t), t);
    assert.match(one.prompt, /^You are working on a JOB with a person/, "the job's mechanics (`system`) open the thread");
    assert.match(one.prompt, /The kinds of work a job agent has a way to do here/, "and the Job page with them");
    assert.match(one.prompt, /Your job id: fix-1\. fix the bug$/);
    // What only strut's own loop reads, and the SSH key, are named in the run's events.
    const note = first.events.find((e) => e.type === "step.end" && e.stepType === "note");
    assert.equal(note?.path, "job/work/000-note");
    assert.match(String(note?.output), /ignores maxSteps, cacheTtl, carry \(strut's own loop\) and does not pass sshKeys to the agent\.$/);

    await launch("job", { prompt: "and the other one", agent: agent("job.jsonl") }, "fix-1");
    const [, two] = await sent("job.jsonl");
    assert.doesNotMatch(two.prompt, /You are working on a JOB|The kinds of work a job agent/, "the thread has them already");
    assert.match(two.prompt, /Your job id: fix-1\. and the other one$/);

    await launch("job", { prompt: "now build it", kind: "Workflow Builder", agent: agent("job.jsonl") }, "fix-1");
    const [, , three] = await sent("job.jsonl");
    assert.match(three.prompt, /This job is the kind of work below/, "the kind's page heads the prompt, as for strut's own agent");
    assert.doesNotMatch(three.prompt, /You are working on a JOB/);
    assert.equal(requests.length, 0, "strut's own agent never ran");
  });

  it("job without `input.agent`: strut's own agent does the turn, as before", async () => {
    const before = requests.length;
    const { summary, events } = await launch("job", { prompt: "fix it yourself" }, "fix-2");
    assert.equal(summary.status, "success", JSON.stringify(summary.error));
    assert.equal((summary.output as any).text, "Strut's own did it.");
    assert.equal(requests.length, before + 1, "one model call");
    assert.match(JSON.stringify(requests.at(-1).system), /You are working on a JOB/, "the job's system prompt is the model's own");
    assert.ok(!events.some((e) => e.stepType === "note"));
  });

  it("orchestrator with `input.agent`: the launch hands the agent its turn, with the orchestrator's tools, reply and the message's files", async () => {
    const photo = { name: "screen.png", data: Buffer.from("a screenshot").toString("base64") };
    const { summary } = await launch("orchestrator", { prompt: "how is the bug fix going?", session: "alice/chat-1", agent: agent("orch.jsonl") }, undefined, { attachments: [photo] });
    assert.equal(summary.status, "success", JSON.stringify(summary.error));
    assert.equal((summary.output as any).text, "Fixed it.");
    assert.deepEqual((summary.output as any).session, { id: "alice/chat-1" });
    const [one] = await sent("orch.jsonl");
    assert.equal(one.answered, true);
    for (const t of ["job_start", "job_continue", "final_answer"]) assert.ok(one.tools.includes(t), t);
    assert.match(one.prompt, /how is the bug fix going\?$/);
    assert.deepEqual(one.blocks, ["text", "image", "resource_link"], "the person's screenshot, shown and linked");
  });

  it("a turn that ends in text and never calls final_answer replies with that text: the orchestrator's (a wake's [silent]) and the builder's", async () => {
    const orch = await launch("orchestrator", { prompt: "NO FINAL ANSWER: [silent]", session: "gus/chat-1", agent: agent("plain.jsonl") });
    assert.equal(orch.summary.status, "success", JSON.stringify(orch.summary.error));
    assert.equal((orch.summary.output as any).text, "[silent]");
    assert.equal((orch.summary.output as any).job, undefined, "and starts no job");

    const build = await launch("builder", { prompt: "NO FINAL ANSWER: Published hello v2.", agent: agent("plain.jsonl") }, "build-plain");
    assert.equal(build.summary.status, "success", JSON.stringify(build.summary.error));
    assert.equal((build.summary.output as any).text, "Published hello v2.");
    assert.deepEqual((await sent("plain.jsonl")).map((t) => t.answered), [false, false], "neither called final_answer");
  });

  it("an agent turn runs on the model picked for it (`input.model`), else its own default, never strut's `params.model`; the turn's details name what it ran on", async () => {
    const picked = await launch("orchestrator", { prompt: "on big", session: "alice/chat-model", agent: agent("model.jsonl"), model: "big" });
    assert.equal(picked.summary.status, "success", JSON.stringify(picked.summary.error));
    const own = await launch("orchestrator", { prompt: "on its own", session: "alice/chat-default", agent: agent("model.jsonl") });
    assert.equal(own.summary.status, "success", JSON.stringify(own.summary.error));
    assert.deepEqual((await sent("model.jsonl")).map((t) => t.model), ["big", "default"]);
    const config = (events: RunEvent[]) => events.find((e) => e.type === "step.start" && e.stepType === "agent")?.input as Record<string, unknown>;
    assert.equal(config(picked.events)["model"], "big");
    assert.equal(config(own.events)["model"], undefined, "strut's own default model is not handed to the agent");
    assert.equal(turnDetails(picked.summary, picked.events).model, "Big 2");
    assert.equal(turnDetails(own.summary, own.events).model, "Big 2", "the default the agent said it stands for");
    assert.equal(turnDetails(own.summary, own.events).reasoning, undefined, "strut's effort never reached it");
    // The conversation's next turn may pick another of its agent's models.
    const next = await launch("orchestrator", { prompt: "now small", session: "alice/chat-model", model: "small" });
    assert.equal(turnDetails(next.summary, next.events).model, "Small 1");
    assert.deepEqual((await sent("model.jsonl")).map((t) => t.model), ["big", "default", "small"]);
  });

  it("a conversation keeps its first turn's agent: a later turn that names none, or another, runs on it", async () => {
    const first = await launch("orchestrator", { prompt: "start", session: "alice/chat-lock", agent: agent("lock.jsonl") });
    assert.equal(first.summary.status, "success", JSON.stringify(first.summary.error));
    const none = await launch("orchestrator", { prompt: "go on", session: "alice/chat-lock" });
    assert.equal(none.summary.status, "success", JSON.stringify(none.summary.error));
    const other = await launch("orchestrator", { prompt: "and now", session: "alice/chat-lock", agent: agent("other.jsonl") });
    assert.equal(other.summary.status, "success", JSON.stringify(other.summary.error));
    assert.deepEqual((await sent("lock.jsonl")).map((t) => t.prompt.split("\n").pop()), ["start", "go on", "and now"]);
    await assert.rejects(readFile(join(dir, "other.jsonl")), "the other agent never started");
  });

  it("a turn on an agent its person is not signed in to fails sign_in: and commits nothing; signed in, the same message goes through on it", async () => {
    await writeFile(join(dir, "signin.jsonl.signed-out"), "");
    const failed = await launch("orchestrator", { prompt: "hello", session: "alice/chat-signin", agent: agent("signin.jsonl") });
    assert.equal(failed.summary.status, "error");
    assert.equal(failed.summary.error?.message, "sign_in: node is not signed in. Sign in to it, then try again.");
    await assert.rejects(lines("alice/chat-signin"), "no turn line: the turn never happened");
    await rm(join(dir, "signin.jsonl.signed-out"));
    // Try again: the message alone, on the conversation's agent.
    const again = await launch("orchestrator", { prompt: "hello", session: "alice/chat-signin" });
    assert.equal(again.summary.status, "success", JSON.stringify(again.summary.error));
    assert.deepEqual((await sent("signin.jsonl")).map((t) => t.prompt.split("\n").pop()), ["hello"]);
    assert.equal((await lines("alice/chat-signin")).length, 1);
  });

  it("a job's next turn keeps its agent: job/continue carries the agent, its mode and model, and the agent's thread goes on", async () => {
    const first = await launch("job", { prompt: "fix the bug", agent: agent("keep.jsonl"), mode: "plan", model: "m1" }, "fix-4");
    assert.equal(first.summary.status, "success", JSON.stringify(first.summary.error));
    // The person's conversation, on strut's own agent, sends the job its next message.
    script.push({ name: "job_continue", input: { job: "fix-4", prompt: "go on" } });
    const orch = await launch("orchestrator", { prompt: "go on with fix-4", session: "carol/chat-1" });
    assert.equal(orch.summary.status, "success", JSON.stringify(orch.summary.error));
    const next = await until("the job's second turn", async () => {
      const run = (await readJobRecord(jobRoot(dir, "fix-4")))?.runs?.[1];
      return run && (await store.getRunSummary("job", run.runId)) ? run.runId : undefined;
    });
    assert.equal((await store.getRunSummary("job", next))?.status, "success");
    const start = (await store.getRunEvents("job", next)).find((e) => e.type === "run.start");
    assert.deepEqual(
      [start?.input?.["agent"], start?.input?.["mode"], start?.input?.["model"]],
      [agent("keep.jsonl"), "plan", "m1"],
      "the newest turn's agent, mode and model",
    );
    const [, two] = await sent("keep.jsonl");
    assert.match(two.prompt, /Your job id: fix-4\. go on$/);
    assert.doesNotMatch(two.prompt, /You are working on a JOB/, "the agent's own thread: its opening went once");
    assert.deepEqual(
      (await lines("fix-4")).map((l) => [l.provider, l.count, l.job]),
      [["acp", 0, "fix-4"], ["acp", 0, "fix-4"]],
      "strut's thread of the job has a line per turn, and no messages: the agent keeps them",
    );
  });

  it("a file from an earlier turn is the thread's: the agent's tools hand it on to a job, and the prompt doesn't carry it again", async () => {
    const shot = Buffer.from("the earlier screenshot");
    const photo = { name: "before.png", data: shot.toString("base64") };
    const one = await launch("orchestrator", { prompt: "this is what I see", session: "erin/chat-1", agent: agent("hand.jsonl") }, undefined, { attachments: [photo] });
    assert.equal(one.summary.status, "success", JSON.stringify(one.summary.error));
    const two = await launch("orchestrator", { prompt: "START A JOB and HAND ON before.png", session: "erin/chat-1", agent: agent("hand.jsonl") });
    assert.equal(two.summary.status, "success", JSON.stringify(two.summary.error));
    // The job runs on the conversation's agent, so its turn is a third prompt to the stand-in.
    const got = await until("the job's turn", async () => {
      const all = await sent("hand.jsonl");
      return all.length === 3 ? all : undefined;
    });
    const [first, second] = got.filter((g) => !/Look into it/.test(g.prompt));
    const job = got.find((g) => /Look into it/.test(g.prompt));
    assert.deepEqual(first.blocks, ["text", "image", "resource_link"], "the file on the turn it came with");
    assert.deepEqual(second.blocks, ["text"], "not on the next prompt: the agent's thread has it");
    assert.equal(second.started, "ok", "job_start took the earlier turn's file by name");
    assert.deepEqual(job.blocks, ["text", "image", "resource_link", "text"], "the job got the file, and its checklist note last");
    assert.equal(job.model, "default", "no model picked for the conversation: the job runs on the agent's own, as its turns do");
  });

  it("a job the reply of an ACP conversation starts (`start`) runs on its agent and the model picked for it too: the workflow's own job/start step passes the launch's", async () => {
    const turn = await launch("orchestrator", { prompt: "REPLY START for it", session: "fay/chat-1", agent: agent("reply.jsonl"), model: "big" });
    assert.equal(turn.summary.status, "success", JSON.stringify(turn.summary.error));
    const got = await until("the job's turn", async () => {
      const all = await sent("reply.jsonl");
      return all.length === 2 ? all : undefined;
    });
    const job = got.find((g) => /Look into it/.test(g.prompt));
    assert.ok(job, "the job's turn went to the conversation's agent");
    const out = turn.events.find((e) => e.type === "step.end" && e.stepType === "job/start")?.output;
    const started = (typeof out === "string" ? JSON.parse(out) : out) as { runId: string };
    const jobStart = (await store.getRunEvents("job", started.runId)).find((e) => e.type === "run.start");
    assert.equal(jobStart?.input?.["agent"], agent("reply.jsonl"));
    assert.equal(jobStart?.input?.["model"], "big", "launched on the model the person picked");
    assert.equal(job.model, "big", "and the agent ran the job on it");
  });

  it("a job an ACP conversation starts runs on its agent and the model picked for it, and the job's end wakes the conversation on it, its line counting toward the wake's cap", async () => {
    const turn = await launch("orchestrator", { prompt: "START A JOB to look into it", session: "dave/chat-1", agent: agent("wake.jsonl"), model: "small" }, undefined, { wake: true });
    assert.equal(turn.summary.status, "success", JSON.stringify(turn.summary.error));
    // The person's turn, the job's turn and the wake's, all on the one agent.
    const got = await until("the wake's turn", async () => {
      const all = await sent("wake.jsonl");
      return all.length === 3 ? all : undefined;
    });
    const job = got.find((g) => /Look into it/.test(g.prompt));
    const [one, two] = got.filter((g) => g !== job);
    assert.equal(one.started, "ok", "the person's turn started a job");
    assert.ok(job, "the job's turn went to the conversation's agent");
    const started = JSON.parse(String(turn.events.find((e) => e.type === "step.end" && e.stepType === "tool:job_start")?.output)) as { runId: string };
    const jobStart = (await store.getRunEvents("job", started.runId)).find((e) => e.type === "run.start");
    assert.equal(jobStart?.input?.["agent"], agent("wake.jsonl"), "launched with the conversation's agent");
    assert.equal(jobStart?.input?.["model"], "small", "on the model the person picked for it");
    assert.equal(job.model, "small", "and the agent ran the job on it");
    assert.equal(jobStart?.input?.["mode"], undefined, "not the conversation's mode");
    const work = (await store.getRunEvents("job", started.runId)).find((e) => e.type === "step.start" && e.stepType === "agent");
    assert.equal((work?.input as Record<string, unknown>)?.["mode"], "auto", "a job's turn runs commands: auto, its default");
    assert.match(two.prompt, /Fixed it\./, "the job's reply reached the conversation's agent");
    const turns = await until("the wake's line", async () => {
      const got = await lines("dave/chat-1");
      return got.length === 2 ? got : undefined;
    });
    assert.deepEqual(turns.map((t) => [t.provider, t.count, !!t.wake]), [["acp", 0, false], ["acp", 0, true]]);
    assert.equal(trailingWakes(turns), 1, "what the wake's cap counts");
    const wake = await store.getRunEvents("orchestrator", turns[1].runId);
    assert.equal(wake.find((e) => e.type === "run.start")?.input?.["agent"], agent("wake.jsonl"));
    assert.equal(wake.find((e) => e.type === "run.start")?.input?.["model"], "small", "on the model the person's turn picked for it");
    assert.equal(two.model, "small");
    // The wake is done with once its turn ends: nothing queued, none in flight.
    await until("the wake's turn to end", async () => {
      const f = JSON.parse(await readFile(join(dir, "wakes", `${encodeURIComponent("dave/chat-1")}.json`), "utf8"));
      return !f.turn && !f.queued.length ? true : undefined;
    });
  });
});
