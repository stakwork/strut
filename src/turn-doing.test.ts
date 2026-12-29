import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { RunEvent } from "./core.js";
import { toolWords, turnDoing } from "./turn-doing.js";

const ev = (ts: string, e: Partial<RunEvent>) => ({ ts, workflow: "orchestrator", runId: "r", path: "o/turn", ...e }) as RunEvent;
const call = (ts: string, tool: string, input: unknown = {}) => ev(ts, { type: "step.start", path: `o/turn/00${ts}-${tool}`, stepType: `tool:${tool}`, input } as never);

describe("turnDoing", () => {
  it("each tool in a person's words; a tool with none, and every internal name, gives no line", () => {
    assert.equal(toolWords("web_search", { query: "x" }), "Searching the web");
    assert.equal(toolWords("web_fetch", { url: "https://example.com" }), "Reading a web page");
    assert.equal(toolWords("strut_run_workflow", { peer: "acme", workflow: "deploy-preview" }), "Running Deploy preview");
    assert.equal(toolWords("strut_run_workflow", { peer: "acme", workflow: "orchestrator" }), "Asking @acme", "another server's assistant is asked, never named");
    assert.equal(toolWords("job_start", { title: " Fix the login bug ", prompt: "…" }), "Starting a job: Fix the login bug");
    assert.equal(toolWords("job_start", {}), "Starting a job");
    assert.equal(toolWords("strut_list_peers", {}), undefined);
    assert.equal(toolWords("graph_graph_get", { ref_id: "x" }), undefined, "a page read is the turn's `concepts`");
  });

  it("the newest call or reply wins; a call with no words keeps the line; nothing before either", () => {
    assert.equal(turnDoing([ev("1", { type: "run.start" }), ev("2", { type: "step.start", stepType: "agent" })]), undefined);
    assert.deepEqual(turnDoing([call("1", "web_search"), call("2", "web_fetch")]), { text: "Reading a web page", at: "2" });
    assert.deepEqual(turnDoing([call("1", "web_search"), call("2", "strut_list_peers")]), { text: "Searching the web", at: "1" });
    const deltas = [ev("3", { type: "reply.delta", text: "" } as never), ev("4", { type: "reply.delta", text: "more" } as never)];
    assert.deepEqual(turnDoing([call("1", "web_search"), ...deltas]), { text: "Writing the reply", at: "3" }, "from the reply's first delta");
    assert.deepEqual(turnDoing([call("1", "web_search"), ...deltas, call("5", "web_fetch"), ev("6", { type: "reply.delta", text: "" } as never)]), { text: "Writing the reply", at: "6" }, "a second answer after a tool call is newer");
  });
});
