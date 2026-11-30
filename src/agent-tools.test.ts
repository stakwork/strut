import { describe, it, before, after } from "node:test";
import http from "node:http";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut, type Strut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { standInMcp, type StandInMcp } from "./test-util/mcp-server.js";
import agent from "./steps/core/agent.js";

// The tools the `agent` step sends, PINNED: the list heads every request,
// so it heads the prompt cache, and a change in a name, an order, a
// description or a schema costs every thread its cache. Every kind the step
// builds is in it: built-ins, registry steps (one asked first, `approve`),
// final_answer in schema mode, the web tools, the caller's MCP servers and a
// registered one. A deliberate change updates PINNED_HASH.

const sse = (o: any) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const answer = (input: unknown) =>
  sse({
    type: "message_start",
    message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } },
  }) +
  sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "final_answer", input: {} } }) +
  sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
  sse({ type: "content_block_stop", index: 0 }) +
  sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } }) +
  sse({ type: "message_stop" });

const PINNED_NAMES = [
  "repo_overview",
  "fulltext_search",
  "bash",
  "str_replace_based_edit_tool",
  "job_status",
  "meta_get_workflow",
  "package_install",
  "final_answer",
  "web_search",
  "web_fetch",
  "hive_lookup",
  "linear_create_issue",
  "linear_list_issues",
];
const PINNED_HASH = "31dc916b608b4f6da64e421e96ad02509e37ef47b7b3701cdc1f3e8b6da11d9b";

describe("the agent step's tools, pinned", () => {
  let dir = "";
  let strut: Strut<Record<string, unknown>>;
  let hive: StandInMcp;
  let linear: StandInMcp;
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "AI_SDK_LOG_WARNINGS", "STRUT_MCP_LOCAL", "STRUT_LLM_PROVIDER"];
  let saved: Record<string, string | undefined> = {};
  before(async () => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["AI_SDK_LOG_WARNINGS"] = "false";
    // The stand-ins listen on loopback, which a registration refuses unless opted in.
    process.env["STRUT_MCP_LOCAL"] = "1";
    dir = await mkdtemp(join(tmpdir(), "strut-agent-tools-"));
    strut = await createStrut({ workspace: new WorkspaceManager(dir), dataDir: dir, serveUi: false, enableChat: false, scheduler: false, systemWorkflows: false, job: false, orchestrator: false, builder: false });
    hive = await standInMcp([{ name: "lookup", description: "Look a feature up.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, call: () => ({ content: [] }) }], { token: "hive-token-1234" });
    linear = await standInMcp(
      [
        { name: "list_issues", description: "List issues.", annotations: { readOnlyHint: true }, call: () => ({ content: [] }) },
        { name: "create_issue", description: "Create an issue.", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] }, call: () => ({ content: [] }) },
      ],
      { token: "lin-key-1234567" },
    );
    await strut.secretStore.set("LINEAR_API_KEY", "lin-key-1234567");
    const put = await strut.app.request("/mcp-servers/linear", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: linear.url, tokenSecret: "LINEAR_API_KEY" }) });
    assert.equal(put.status, 200);
  });
  after(async () => {
    await hive.close();
    await linear.close();
    await strut.close();
    await rm(dir, { recursive: true, force: true });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  it("are the same names, in the same order, with the same descriptions and schemas", async () => {
    const bodies: any[] = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(answer({ text: "done" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      const out = (await agent.run(
        (agent.input as any).parse({
          cwd: dir,
          system: "sys",
          prompt: "go",
          model: "claude-sonnet-4-5",
          reasoning: "provider-default",
          toolFilter: ["repo_overview", "fulltext_search", "bash", "str_replace_based_edit_tool", "web_search", "web_fetch"],
          agentTools: ["job/status", "meta/get-workflow", "package/install", "mcp/linear/*"],
          approve: ["package/install"],
          schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
        }),
        {
          runId: "r1", path: "wf/work", scope: {}, input: undefined, emit: async () => {},
          services: strut.services, registry: strut.getRegistry(),
          mcp: [{ name: "hive", url: hive.url, token: "hive-token-1234" }],
        } as any,
      )) as any;
      assert.deepEqual(out.object, { text: "done" });
      const tools = bodies[0].tools as any[];
      assert.deepEqual(tools.map((t) => t.name), PINNED_NAMES);
      // The stand-ins' ports change from run to run; nothing else may.
      const text = JSON.stringify(tools).replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:PORT");
      const hash = createHash("sha256").update(text).digest("hex");
      assert.equal(hash, PINNED_HASH, `the tool list changed:\n${text}`);
    } finally {
      server.close();
    }
  });
});
