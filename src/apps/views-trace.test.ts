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
import { conceptTooltip, harnessStepTooltip, parsePartialJson, turnSummaryLine, turnTooltip } from "./views/src/components/agent-trace/tooltip.js";
import { extractRunSetup, findFirstErrorSpan, formatOffset, groupAgentRows, inspectorTargetKey, timingPercent } from "./views/src/components/agent-trace/timeline-model.js";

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

  it("formats graph/find, graph/query, graph_graph_search, graph/count, graph_graph_get, bash, and errors cleanly", () => {
    const callTip = turnTooltip(
      {
        kind: "call",
        tool: "graph/find",
        via: "meta_run_step",
        text: JSON.stringify({
          type: "graph/find",
          config: { node_type: "Concept", where: { name: { contains: "Job" }, status: "active" }, limit: 20, count: true },
        }),
      },
      "graph/find (via meta_run_step) · call",
    );
    assert.match(callTip, /Type: Concept/);
    assert.match(callTip, /Where: name contains "Job", status = "active"/);
    assert.doesNotMatch(callTip, /\{"/);

    const resTip = turnTooltip(
      {
        kind: "result",
        tool: "graph/query",
        text: JSON.stringify({
          columns: ["name", "cnt"],
          rows: [{ name: "Job", cnt: 12 }, { name: "Pod", cnt: 5 }],
          rowCount: 2,
          truncated: false,
          elapsedMs: 14,
        }),
      },
      "graph/query · result",
    );
    assert.match(resTip, /Found 2 rows \(14ms · columns: name, cnt\)/);
    assert.match(resTip, /• Job/);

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

  it("formats Concept pill tooltips, harness step tooltips, and single-line summaries without raw JSON", () => {
    const cTip = conceptTooltip({
      name: "Job",
      description: "The kinds of work a job agent does",
      injected: true,
      listed: 24,
      peer: "acme-web",
    });
    assert.match(cTip, /^Concept: Job \(@acme-web\)/);
    assert.match(cTip, /Injected into prompt · 24 listed/);
    assert.doesNotMatch(cTip, /\{"/);

    const hTip = harnessStepTooltip({
      stepType: "context/concept",
      status: "success",
      durationMs: 42,
      input: { name: "Orchestrator" },
      output: { text: "Orchestrator docs", listed: 12 },
    });
    assert.match(hTip, /^context\/concept · success \(42ms\)/);
    assert.match(hTip, /Name: Orchestrator/);
    assert.doesNotMatch(hTip, /\{"/);

    const line = turnSummaryLine({
      kind: "call",
      tool: "graph_graph_search",
      text: JSON.stringify({ q: "trace panel", type: "Concept" }),
    });
    assert.equal(line, 'Query: "trace panel"');
  });
});

describe("strut/views — TraceTimeline model", () => {
  it("extractRunSetup separates injected root Concepts with listed counts, Recent Work, System Prompt, and other harness steps", () => {
    const events: TraceEvent[] = [
      { type: "run.start", ts: "2026-12-17T10:00:00.000Z" },
      { type: "step.start", path: "wf/c1", stepType: "context/concept", ts: "2026-12-17T10:00:00.100Z", input: { name: "Job" } },
      {
        type: "step.end",
        path: "wf/c1",
        stepType: "context/concept",
        ts: "2026-12-17T10:00:00.200Z",
        output: { text: "Job docs", listed: 24 },
        nodes: [{ ref_id: "c-job", node_type: "Concept", name: "Job" }],
      },
      { type: "step.start", path: "wf/recent", stepType: "context/recent", ts: "2026-12-17T10:00:00.200Z" },
      { type: "step.end", path: "wf/recent", stepType: "context/recent", ts: "2026-12-17T10:00:00.300Z", output: { text: "Recent apps" } },
      { type: "step.start", path: "wf/checkout", stepType: "git/checkout", ts: "2026-12-17T10:00:00.300Z", input: { repo: "https://github.com/stakwork/strut" } },
      { type: "step.end", path: "wf/checkout", stepType: "git/checkout", ts: "2026-12-17T10:00:01.300Z", output: { path: "/tmp/strut" } },
      { type: "step.start", path: "wf/agent", stepType: "agent", ts: "2026-12-17T10:00:01.400Z", input: { system: "You are Jamie.", prompt: "Hello" } },
      { type: "step.end", path: "wf/agent", stepType: "agent", ts: "2026-12-17T10:00:02.400Z", output: { text: "Hi!" } },
      { type: "run.end", ts: "2026-12-17T10:00:02.500Z" },
    ];
    const model = foldAgentTrace(events);
    const { setup, otherHarnessSteps } = extractRunSetup(model);
    assert.equal(setup.injectedConcepts.length, 1);
    assert.equal(setup.injectedConcepts[0]!.name, "Job");
    assert.equal(setup.injectedConcepts[0]!.listed, 24);
    assert.equal(setup.recentWork?.stepType, "context/recent");
    assert.equal(setup.systemPrompt, "You are Jamie.");
    assert.deepEqual(otherHarnessSteps.map((s) => s.stepType), ["git/checkout"]);
  });

  it("formats elapsed offsets, timing bars, grouped walks/sub-agents, first error jump, and InspectorTarget keys", () => {
    const t0 = 1_700_000_000_000;
    assert.equal(formatOffset(t0, t0), "+0.0s");
    assert.equal(formatOffset(t0 + 12_400, t0), "+12.4s");
    assert.equal(formatOffset(t0 + 64_000, t0), "+1m04s");
    assert.equal(timingPercent(500, 1000), 50);
    assert.equal(timingPercent(0, 1000), 0);

    const model = foldAgentTrace(TRACE_EVENTS as TraceEvent[]);
    const grouped = groupAgentRows(model.agents[2]!.rows, "r1");
    assert.ok(grouped.some((i) => i.kind === "subagent" && i.children.length > 0), "sub-agent rows nest under their subagent item");

    assert.equal(inspectorTargetKey({ kind: "concept", refId: "c1", name: "Job" }), "concept:c1");
    assert.equal(inspectorTargetKey({ kind: "walk", rootRefId: "c1", nodes: [] }), "walk:c1");
    assert.equal(inspectorTargetKey({ kind: "deliverable", artifact: { id: "pr-1", kind: "pull_request", title: "PR" } }), "deliverable:pr-1");
    assert.deepEqual(findFirstErrorSpan(model, "r1"), {
      id: "r1:turn:research/read#0:30",
      pillId: "r1:pill:research/read#0:29",
    });
  });
});
