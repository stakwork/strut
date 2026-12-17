// strut/views' AgentTrace: what it draws of the gallery's multi-agent run,
// its live replay read the way useRunEvents reads a run in flight, and the
// HTML file "Download HTML" saves. The DOM is happy-dom's (the kit's).
import "../../kit/src/test-dom.js";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { foldAgentTrace, type TraceEvent } from "@strut/kit/folds";
import { teardownDom } from "../../kit/src/test-dom.js";
import { createFixtureClient } from "./views/src/fixtures/client.js";
import { WORKFLOW } from "./views/src/fixtures/runs.js";
import { TRACE_EVENTS, TRACE_LIVE_RUN_ID, TRACE_RUN_ID } from "./views/src/fixtures/trace.js";
import { fileName, snapshotHtml } from "./views/src/components/agent-trace/snapshot.js";
import { parsePartialJson, turnTooltip } from "./views/src/components/agent-trace/tooltip.js";

after(teardownDom);

describe("strut/views — AgentTrace", () => {
  it("folds the gallery's run into its agents: three in parallel, then the writer, then the reviewer; two sub-agents", () => {
    const m = foldAgentTrace(TRACE_EVENTS as TraceEvent[]);
    assert.equal(m.finished, true);
    assert.deepEqual(m.agents.map((a) => [a.session.label, a.batch, a.session.status]), [
      ["plan", 0, "success"],
      ["read#0", 0, "success"],
      ["read#1", 0, "success"],
      ["write", 1, "success"],
      ["review", 2, "success"],
    ]);
    assert.deepEqual(m.sessions.filter((s) => s.parent).map((s) => s.label), ["read#1/007-agent", "write/008-agent"]);
    assert.deepEqual({ agents: m.summary.agents, subAgents: m.summary.subAgents, running: m.summary.running }, { agents: 5, subAgents: 2, running: false });
    const rows = m.agents[2]!.rows;
    assert.ok(rows.some((r) => r.kind === "agent" && r.depth === 1), "the sub-agent's lane");
    assert.ok(rows.some((r) => r.kind === "response" && r.merge), "and where it merges back");
    assert.ok(m.agents.flatMap((a) => a.rows).some((r) => r.kind === "node" && r.verb === "created" && r.node.node_type === "Finding"));
  });

  it("the live replay, read as useRunEvents reads it (`skip`), ends as the whole log; a transcript only once its agent ended", async () => {
    const client = createFixtureClient();
    const log: TraceEvent[] = [];
    let reads = 0;
    let sawRunning = false;
    while (!log.some((e) => e.type === "run.end")) {
      const page = await client.run<TraceEvent[]>("run/events", { workflow: WORKFLOW, runId: TRACE_LIVE_RUN_ID, ...(log.length ? { skip: log.length } : {}) });
      log.push(...page);
      const m = foldAgentTrace(log);
      sawRunning ||= m.summary.running;
      if (reads === 1) {
        const running = m.sessions.find((s) => s.status === "running")!;
        await assert.rejects(client.run("run/transcript", { workflow: WORKFLOW, runId: TRACE_LIVE_RUN_ID, path: running.path }), /No transcript/);
      }
      assert.ok(++reads < 200, "the replay ends");
    }
    assert.equal(sawRunning, true);
    assert.deepEqual(log, TRACE_EVENTS);
    const t = await client.run<{ messages: unknown[] }>("run/transcript", { workflow: WORKFLOW, runId: TRACE_RUN_ID, path: `${WORKFLOW}/read#1/007-agent` });
    assert.ok(t.messages.length > 2, "a sub-agent's transcript, by its path");
    const reasoned = foldAgentTrace(TRACE_EVENTS as TraceEvent[], { [`${WORKFLOW}/plan`]: (await client.run<{ messages: unknown[] }>("run/transcript", { workflow: WORKFLOW, runId: TRACE_RUN_ID, path: `${WORKFLOW}/plan` })).messages });
    assert.ok(reasoned.sessions[0]!.turns.some((x) => x.kind === "reasoning"));
  });

  it("Download HTML: the markup without its buttons, the page's stylesheet and the host's theme, in one file", () => {
    document.documentElement.className = "dark";
    document.documentElement.setAttribute("data-theme", "dark");
    const style = document.createElement("style");
    style.textContent = ".text-foreground{color:white}/* </style> */";
    document.head.appendChild(style);
    const el = document.createElement("div");
    el.innerHTML = '<span title="a &quot;tip&quot;">trace</span><button data-snapshot="omit">Download HTML</button>';
    const html = snapshotHtml(el, 'research · 1 · "agents"');
    assert.match(html, /^<!doctype html>\n<html lang="en" class="dark" data-theme="dark">/);
    assert.match(html, /<title>research · 1 · &quot;agents&quot;<\/title>/);
    assert.match(html, /\.text-foreground\{color:white\}\/\* <\\\/style> \*\//, "a `</style` in the stylesheet cannot close it");
    assert.match(html, /<span title="a &quot;tip&quot;">trace<\/span>/);
    assert.doesNotMatch(html, /Download HTML/);
    assert.equal(el.querySelectorAll("button").length, 1, "the page's own element is left alone");
    assert.equal(fileName("acme/review", "179", "agents"), "acme-review-179-agents");
  });
});

describe("strut/views — AgentTrace hover tooltips", () => {
  it("formats a truncated graph/get-ontology (via meta_run_step) result into readable domains and types", () => {
    const raw =
      '{"status":"success","output":{"domains":["codeartifact","content","entity","epistemic","general","legal","strut"],"node_types":{"strut":[' +
      '{"type":"StrutWorkflow","description":"A strut workflow by name"},' +
      '{"type":"StrutWorkflowVersion","description":"One content-hashed version"},' +
      '{"type":"StrutStep","description":"A published strut step type"},' +
      '{"type":"StrutApp","description":"A strut APP by name — a front-end project over wo';
    const tip = turnTooltip(
      { kind: "result", tool: "graph/get-ontology", via: "meta_run_step", text: raw },
      "graph/get-ontology (via meta_run_step) · result",
    );
    assert.match(tip, /^graph\/get-ontology \(via meta_run_step\) · result\n/);
    assert.match(tip, /7 domains: codeartifact, content, entity, epistemic, general, legal, strut/);
    assert.match(tip, /strut \(4\+ types\): StrutWorkflow, StrutWorkflowVersion, StrutStep, StrutApp…/);
    assert.doesNotMatch(tip, /"status"|"node_types"|\{"/);
  });

  it("formats graph/find (via meta_run_step) call and result with filters, counts, and specifics", () => {
    const callText = JSON.stringify({
      type: "graph/find",
      config: {
        node_type: "Concept",
        where: { name: { contains: "Job" }, status: "active" },
        limit: 20,
        count: true,
      },
    });
    const callTip = turnTooltip(
      { kind: "call", tool: "graph/find", via: "meta_run_step", text: callText },
      "graph/find (via meta_run_step) · call",
    );
    assert.match(callTip, /Type: Concept/);
    assert.match(callTip, /Where: name contains "Job", status = "active"/);
    assert.match(callTip, /limit: 20 · with total count/);
    assert.doesNotMatch(callTip, /\{"/);

    const resultText = JSON.stringify({
      status: "success",
      output: {
        node_type: "Concept",
        nodes: [
          { ref_id: "r1", node_type: "Concept", name: "Job", properties: { description: "The kinds of work a job agent does" } },
          { ref_id: "r2", node_type: "Concept", name: "Job Claims" },
        ],
        returned: 2,
        total: 14,
      },
    });
    const resTip = turnTooltip(
      { kind: "result", tool: "graph/find", via: "meta_run_step", text: resultText },
      "graph/find (via meta_run_step) · result",
    );
    assert.match(resTip, /Found 2 of 14 Concept nodes/);
    assert.match(resTip, /• Concept: Job — The kinds of work a job agent does/);
    assert.match(resTip, /• Concept: Job Claims/);
    assert.match(resTip, /… and 12 more/);
  });

  it("formats graph/query call and tabular result", () => {
    const callTip = turnTooltip(
      {
        kind: "call",
        tool: "graph/query",
        text: JSON.stringify({
          cypher: "MATCH (n:Concept {namespace: $ns}) RETURN n.name AS name, count(*) AS cnt",
          params: { ns: "default" },
          maxRows: 50,
        }),
      },
      "graph/query · call",
    );
    assert.match(callTip, /Cypher: MATCH \(n:Concept \{namespace: \$ns\}\) RETURN n\.name AS name, count\(\*\) AS cnt/);
    assert.match(callTip, /max rows: 50 · params: ns: default/);

    const resTip = turnTooltip(
      {
        kind: "result",
        tool: "graph/query",
        text: JSON.stringify({
          columns: ["name", "cnt"],
          rows: [
            { name: "Job", cnt: 12 },
            { name: "Pod", cnt: 5 },
          ],
          rowCount: 2,
          truncated: false,
          elapsedMs: 14,
        }),
      },
      "graph/query · result",
    );
    assert.match(resTip, /Found 2 rows \(14ms · columns: name, cnt\)/);
    assert.match(resTip, /• Job/);
    assert.match(resTip, /• Pod/);
  });

  it("formats graph_graph_search call, empty result, fixture ellipsis array, and nodes+facts result", () => {
    const callTip = turnTooltip(
      { kind: "call", tool: "graph_graph_search", text: JSON.stringify({ q: "arrhythmia risk", type: "Concept", limit: 10 }) },
      "graph_graph_search · call",
    );
    assert.match(callTip, /Query: "arrhythmia risk"/);
    assert.match(callTip, /Type: Concept/);
    assert.match(callTip, /limit: 10/);

    const emptyTip = turnTooltip(
      { kind: "result", tool: "graph_graph_search", text: "[]" },
      "graph_graph_search · result",
    );
    assert.equal(emptyTip, "graph_graph_search · result\nFound 0 results");

    const ellipsisTip = turnTooltip(
      { kind: "result", tool: "graph_graph_search", text: '[{"name":"Arrhythmia",…}]' },
      "graph_graph_search · result",
    );
    assert.match(ellipsisTip, /Found 1\+ results/);
    assert.match(ellipsisTip, /• Arrhythmia/);

    const factsTip = turnTooltip(
      {
        kind: "result",
        tool: "graph_graph_search",
        text: JSON.stringify({
          nodes: [{ ref_id: "n1", node_type: "Person", name: "Ada" }],
          facts: [{ sentence: "Ada works at Stakwork" }],
        }),
      },
      "graph_graph_search · result",
    );
    assert.match(factsTip, /Found 1 node, 1 fact/);
    assert.match(factsTip, /• Person: Ada/);
  });

  it("formats graph/count, single node graph/graph-get, bash, and errors cleanly", () => {
    const countTip = turnTooltip(
      {
        kind: "result",
        tool: "graph/count",
        text: JSON.stringify({
          namespace: "default",
          nodes: { total: 142, by_type: { Concept: 38, StrutRun: 80 } },
          edges: { total: 95, by_type: { PARENT_OF: 37 } },
        }),
      },
      "graph/count · result",
    );
    assert.match(countTip, /Nodes: 142 \(Concept ×38, StrutRun ×80\)/);
    assert.match(countTip, /Edges: 95 \(PARENT_OF ×37\)/);

    const getTip = turnTooltip(
      {
        kind: "result",
        tool: "graph_graph_get",
        text: JSON.stringify({
          ref_id: "c1",
          node_type: "Concept",
          name: "Workflow Builder",
          description: "How workflows are built",
          edges: { PARENT_OF: 4, "<-PARENT_OF": 1 },
          children: [{ name: "App" }, { name: "Glimmer" }],
        }),
      },
      "graph_graph_get · result",
    );
    assert.match(getTip, /Concept: Workflow Builder — How workflows are built/);
    assert.match(getTip, /Edges: 5 \(PARENT_OF ×4, <-PARENT_OF ×1\)/);
    assert.match(getTip, /Children \(2\): App, Glimmer/);

    const bashCall = turnTooltip(
      { kind: "call", tool: "bash", text: JSON.stringify({ command: "ls -la" }) },
      "bash · call",
    );
    assert.equal(bashCall, "bash · call\nCommand: ls -la");

    const bashOut = turnTooltip(
      { kind: "result", tool: "bash", text: "41: blood pressure >= 130/80" },
      "bash · result",
    );
    assert.equal(bashOut, "bash · result\n41: blood pressure >= 130/80");

    const errTip = turnTooltip(
      { kind: "result", tool: "graph/find", via: "meta_run_step", text: JSON.stringify({ status: "error", error: "Unknown type" }) },
      "graph/find (via meta_run_step) · result",
    );
    assert.equal(errTip, "graph/find (via meta_run_step) · result\nError: Unknown type");
  });

  it("parsePartialJson repairs event-log truncated JSON without throwing", () => {
    const res = parsePartialJson('{"a":1,"items":["one","two","thr\n[… truncated for event log …]');
    assert.ok(res);
    assert.equal(res.truncated, true);
    assert.deepEqual(res.value, { a: 1, items: ["one", "two"] });
  });
});
