// strut/views' AgentTrace: what it draws of the gallery's multi-agent run,
// and its live replay read the way useRunEvents reads a run in flight.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { foldAgentTrace, type TraceEvent } from "@strut/kit/folds";
import { createFixtureClient } from "./views/src/fixtures/client.js";
import { WORKFLOW } from "./views/src/fixtures/runs.js";
import { TRACE_EVENTS, TRACE_LIVE_RUN_ID, TRACE_RUN_ID } from "./views/src/fixtures/trace.js";
import { conceptTooltip, harnessStepTooltip, parsePartialJson, turnSummaryLine, turnTooltip, unwrapReplyText } from "./views/src/components/agent-trace/tooltip.js";
import {
  extractRunSetup, findActiveReplaySpan, findFirstCompactionSpan, findFirstErrorSpan, formatOffset, groupAgentRows, groupHarnessSteps, hasRecentWorkText, inspectorTargetKey, interleaveCompactions, isPlumbingStep, modelHasConcepts, timingPercent,
  type InspectorTarget,
} from "./views/src/components/agent-trace/timeline-model.js";
import { deriveTelemetry, deriveWalkGraph, formatOverviewEntries, parsePayloadForOverview, popNavHistory, pushNavHistory } from "./views/src/components/agent-trace/inspector-model.js";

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

    const seededTip = conceptTooltip({
      name: "Job",
      seeded: true,
      seededRepo: "github.com/stakwork/strut",
    });
    assert.match(seededTip, /Seeded Concept \(from git: github\.com\/stakwork\/strut\) — stored and edited in GitHub\./);

    const seededNoRepoTip = conceptTooltip({
      name: "Job",
      seeded: true,
    });
    assert.match(seededNoRepoTip, /Seeded Concept \(from git\) — stored and edited in GitHub\./);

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

  it("formats span payloads into strictly zero-JSON Overview entries", () => {
    // Valid JSON string (e.g. tool call arguments)
    const entries = formatOverviewEntries(
      JSON.stringify({
        command: "npm test",
        repo: "https://github.com/stakwork/strut",
        dryRun: false,
        tags: ["trace", "views"],
        nested: { retries: 2, status: "ok" },
        emptyField: "",
      }),
    );
    assert.deepEqual(
      entries.map((e) => [e.key, e.label, e.kind]),
      [
        ["command", "Command", "mono"],
        ["repo", "Repo", "link"],
        ["dryRun", "Dry run", "scalar"],
        ["tags", "Tags", "chips"],
        ["nested", "Nested", "chips"],
      ],
    );
    assert.equal(entries[1]!.text, "stakwork/strut");
    assert.equal(entries[2]!.text, "No");
    assert.deepEqual(entries[3]!.items, ["trace", "views"]);
    assert.deepEqual(entries[4]!.items, ["Retries: 2", "Status: ok"]);

    // Truncated JSON preview still parses cleanly without leaking raw JSON syntax
    const partial = formatOverviewEntries('{"path":"src/apps/jamie/App.tsx","summary":"Updated trace panel');
    assert.ok(partial.length >= 1);
    assert.equal(partial[0]!.kind, "mono");
    assert.equal(partial[0]!.text, "src/apps/jamie/App.tsx");
    assert.ok(partial.every((e) => !e.text?.includes("{") && !e.text?.includes("}")));

    // Plain prose string with no JSON
    assert.equal(parsePayloadForOverview("Plain output text"), "Plain output text");
    const prose = formatOverviewEntries("Plain output text", "result");
    assert.equal(prose.length, 1);
    assert.equal(prose[0]!.label, "Result");
    assert.equal(prose[0]!.text, "Plain output text");
  });

  it("derives Model, Context & Cache telemetry from a TraceSession", () => {
    const t = deriveTelemetry({
      path: "orchestrator/agent",
      parent: null,
      label: "agent",
      status: "success",
      startedAt: 1000,
      endedAt: 5000,
      model: "claude-sonnet-4",
      reasoning: "medium",
      prompt: "hi",
      usage: { inputTokens: 20_000, cacheReadTokens: 80_000, cacheWriteTokens: 0, outputTokens: 3_500, totalTokens: 103_500 },
      context: { used: 120_000, limit: 200_000 },
      compactions: [{ at: 3000, where: "mid-turn", messages: 42, tokens: 95_000 }],
      cost: 0.12,
      modelCalls: 2,
      toolCalls: 4,
      errors: 0,
      retries: 0,
    });
    assert.ok(t);
    assert.equal(t.model, "claude-sonnet-4");
    assert.equal(t.reasoning, "medium");
    assert.equal(t.contextPct, 60);
    assert.equal(t.cachePct, 80);
    assert.equal(t.freshInput, 20_000);
    assert.equal(t.outputTokens, 3_500);
    assert.equal(t.compactions.length, 1);
  });

  it("derives a branching Walked SVG mini-graph with labeled PARENT_OF edges and fallback links", () => {
    const nodes = [
      { ref_id: "c-root", node_type: "Concept", name: "Architecture Principles" },
      { ref_id: "c-a", node_type: "Concept", name: "Frontend" },
      { ref_id: "c-b", node_type: "Concept", name: "Keep It Simple" },
      { ref_id: "c-orphan", node_type: "Concept", name: "Naming Concepts" },
    ];
    const layout = deriveWalkGraph("c-root", nodes, {
      edges: [
        { source: "c-root", target: "c-a", edge_type: "PARENT_OF" },
        { source: "c-root", target: "c-b", edge_type: "PARENT_OF" },
      ],
      ancestors: [],
      truncated: false,
    });
    assert.equal(layout.rootName, "Architecture Principles");
    assert.equal(layout.nodes.length, 4);
    const rootNode = layout.nodes.find((n) => n.isRoot)!;
    assert.equal(rootNode.refId, "c-root");
    assert.equal(rootNode.depth, 0);
    const parentEdges = layout.edges.filter((e) => e.explicit && e.label === "PARENT_OF");
    assert.equal(parentEdges.length, 2);
    const fallbackEdges = layout.edges.filter((e) => !e.explicit);
    assert.equal(fallbackEdges.length, 1);
    assert.equal(fallbackEdges[0]!.to, "c-orphan");
  });

  it("maintains ← Back navigation history across drill-downs and deduplicates repeated clicks", () => {
    const walkTarget: InspectorTarget = {
      kind: "walk",
      rootRefId: "c-root",
      nodes: [{ ref_id: "c-root", node_type: "Concept", name: "Job" }],
    };
    const rootConcept: InspectorTarget = { kind: "concept", refId: "c-root", name: "Job", injected: true, listed: 5 };
    const childConcept: InspectorTarget = { kind: "concept", refId: "c-child", name: "Code Change" };

    let history: InspectorTarget[] = [];
    // First click from empty selection pushes nothing
    history = pushNavHistory(history, null, walkTarget);
    assert.equal(history.length, 0);

    // Drill from walk -> root concept -> child concept
    history = pushNavHistory(history, walkTarget, rootConcept);
    assert.equal(history.length, 1);
    // Clicking the same target again does not duplicate
    history = pushNavHistory(history, rootConcept, rootConcept);
    assert.equal(history.length, 1);

    history = pushNavHistory(history, rootConcept, childConcept);
    assert.equal(history.length, 2);

    // Pop back step-by-step
    const step1 = popNavHistory(history);
    assert.equal(inspectorTargetKey(step1.target), "concept:c-root");
    assert.equal(step1.history.length, 1);

    const step2 = popNavHistory(step1.history);
    assert.equal(inspectorTargetKey(step2.target), "walk:c-root");
    assert.equal(step2.history.length, 0);

    const step3 = popNavHistory(step2.history);
    assert.equal(step3.target, null);
    assert.equal(step3.history.length, 0);
  });

  it("unwrapReplyText unwraps structured JSON and truncated JSON replies to plain human-readable text", () => {
    assert.equal(unwrapReplyText("Plain reply text"), "Plain reply text");
    assert.equal(
      unwrapReplyText(JSON.stringify({ text: "Checked commit b6f2b9ec.", context: { foo: "bar" } })),
      "Checked commit b6f2b9ec.",
    );
    assert.equal(
      unwrapReplyText(JSON.stringify({ object: { text: "Nested reply text" } })),
      "Nested reply text",
    );
    assert.equal(
      unwrapReplyText(JSON.stringify({ ask: { message: "Which branch should I push to?" } })),
      "Which branch should I push to?",
    );
    // Double-wrapped structured JSON (step.end output wrapping a JSON reply string)
    assert.equal(
      unwrapReplyText(JSON.stringify({ text: JSON.stringify({ text: "Double unwrapped cleanly.", context: { a: 1 } }), model: "claude" })),
      "Double unwrapped cleanly.",
    );
    // Truncated mid-string JSON preview from event log
    assert.equal(
      unwrapReplyText('{"text":"Line 1\\nLine 2 with \\"quotes\\" and more text [… truncated]'),
      'Line 1\nLine 2 with "quotes" and more text',
    );
    assert.equal(unwrapReplyText(""), "");
  });

  it("findActiveReplaySpan picks the latest timeline row at or before the replay cursor", () => {
    const model = foldAgentTrace(TRACE_EVENTS as TraceEvent[]);
    assert.equal(findActiveReplaySpan(model, TRACE_RUN_ID, null), null);
    const firstAt = model.summary.startedAt!;
    const beforeStart = findActiveReplaySpan(model, TRACE_RUN_ID, firstAt - 10_000);
    assert.equal(beforeStart, null);

    // At the end of the run, should resolve to a span with timestamp <= endedAt
    const endSpan = findActiveReplaySpan(model, TRACE_RUN_ID, (model.summary.endedAt ?? firstAt) + 1000);
    assert.ok(endSpan, "resolves an active span at run end");
    assert.ok(endSpan.id.startsWith(`${TRACE_RUN_ID}:`));
    assert.ok(endSpan.at <= (model.summary.endedAt ?? firstAt) + 1000);
  });

  it("interleaves compactions chronologically: open before prompt, step split between tool calls", () => {
    const T = (sec: number) => new Date(Date.UTC(2026, 11, 17, 10, 0, sec)).toISOString();
    const events: TraceEvent[] = [
      { type: "run.start", path: "orchestrator", workflow: "orchestrator", ts: T(0) },
      { type: "step.start", path: "orchestrator/turn", stepType: "agent", ts: T(1), input: { prompt: "Fix pagination" } },
      { type: "step.start", path: "orchestrator/turn/001-compaction", stepType: "compaction", ts: T(2), input: { at: "open", messages: 32, tokens: 170_000 } },
      { type: "step.end", path: "orchestrator/turn/001-compaction", stepType: "compaction", ts: T(3), output: "Open summary text", durationMs: 1000 },
      { type: "step.start", path: "orchestrator/turn/002-bash", stepType: "tool:bash", ts: T(4), input: { command: "git status" } },
      { type: "step.end", path: "orchestrator/turn/002-bash", stepType: "tool:bash", ts: T(5), output: "clean" },
      { type: "step.start", path: "orchestrator/turn/003-bash", stepType: "tool:bash", ts: T(6), input: { command: "rg foo" } },
      { type: "step.end", path: "orchestrator/turn/003-bash", stepType: "tool:bash", ts: T(7), output: "match" },
      { type: "step.start", path: "orchestrator/turn/004-compaction", stepType: "compaction", ts: T(8), input: { at: "step", messages: 18, tokens: 181_000 } },
      { type: "step.end", path: "orchestrator/turn/004-compaction", stepType: "compaction", ts: T(9), output: "Mid-turn summary text", durationMs: 950 },
      { type: "step.start", path: "orchestrator/turn/005-bash", stepType: "tool:bash", ts: T(10), input: { command: "npm test" } },
      { type: "step.end", path: "orchestrator/turn/005-bash", stepType: "tool:bash", ts: T(11), output: "ok" },
      { type: "step.end", path: "orchestrator/turn", stepType: "agent", ts: T(12), output: { result: "Done" } },
      { type: "run.end", path: "orchestrator", ts: T(13) },
    ];
    const model = foldAgentTrace(events);
    const agent = model.agents[0]!;
    const items = groupAgentRows(agent.rows, "r-comp", 0, agent.session.compactions, agent.session.path);

    assert.deepEqual(
      items.map((it) => (it.kind === "compaction" ? `compaction:${it.compaction.where}:${it.index}` : it.kind === "pill" ? `pill:${it.row.calls}` : it.kind)),
      ["compaction:open:0", "prompt", "pill:2", "compaction:step:1", "pill:1", "response"],
    );

    // Fallback when afterCalls is absent: timestamp interleaving still splits the pill cleanly.
    const withoutAfterCalls = agent.session.compactions!.map(({ afterCalls: _drop, ...rest }) => rest);
    const byTime = interleaveCompactions(groupAgentRows(agent.rows, "r-comp"), withoutAfterCalls, agent.session.path, "r-comp");
    assert.deepEqual(
      byTime.map((it) => (it.kind === "compaction" ? `compaction:${it.compaction.where}:${it.index}` : it.kind === "pill" ? `pill:${it.row.calls}` : it.kind)),
      ["compaction:open:0", "prompt", "pill:2", "compaction:step:1", "pill:1", "response"],
    );

    const hit = findFirstCompactionSpan(model, "r-comp");
    assert.ok(hit);
    assert.equal(hit.id, "r-comp:compaction:orchestrator/turn:0");
    assert.equal(hit.compaction.summary, "Open summary text");
  });

  it("a context/memory root shows on the turn whose prompt carried it, a continued one too, and not while the session already has it", () => {
    const turn = (text: string): TraceEvent[] => [
      { type: "run.start", ts: "2026-12-17T10:00:00.000Z" },
      { type: "step.start", path: "wf/memory", stepType: "context/memory", ts: "2026-12-17T10:00:00.050Z", input: { name: "Organization" } },
      { type: "step.end", path: "wf/memory", stepType: "context/memory", ts: "2026-12-17T10:00:00.100Z", output: { text, hash: "m" }, nodes: [{ ref_id: "c-org", node_type: "Concept", name: "Organization" }] },
      { type: "step.start", path: "wf/agent", stepType: "agent", ts: "2026-12-17T10:00:00.200Z", input: { system: "You are Jamie.", prompt: "Follow up" } },
      { type: "step.end", path: "wf/agent", stepType: "agent", ts: "2026-12-17T10:00:01.000Z", output: { text: "Done!", session: { id: "s1", turn: 1, offset: 4, keptSystem: true } } },
      { type: "run.end", ts: "2026-12-17T10:00:01.100Z" },
    ];
    for (const [text, names] of [["[Memory: …]", ["Organization"]], ["", []]] as const) {
      const model = foldAgentTrace(turn(text));
      const { setup, otherHarnessSteps } = extractRunSetup(model);
      assert.deepEqual(setup.injectedConcepts.map((c) => c.name), names);
      assert.deepEqual(otherHarnessSteps, []);
      assert.equal(modelHasConcepts(model), names.length > 0);
    }
  });

  it("of what a context/memory or context/pages step opened, only the Concepts whose text it sent this turn show; picked lines alone are a step like any other", () => {
    const nodes = [{ ref_id: "c-org", node_type: "Concept", name: "Organization" }, { ref_id: "c-ref", node_type: "Concept", name: "Refunds" }];
    for (const stepType of ["context/memory", "context/pages"]) for (const [sent, names, steps] of [[["c-org", "c-ref"], ["Organization", "Refunds"], 0], [["c-ref"], ["Refunds"], 0], [[], [], 1]] as const) {
      const model = foldAgentTrace([
        { type: "run.start", ts: "2026-12-17T10:00:00.000Z" },
        { type: "step.start", path: "wf/memory", stepType, ts: "2026-12-17T10:00:00.050Z", input: { name: "Organization" } },
        { type: "step.end", path: "wf/memory", stepType, ts: "2026-12-17T10:00:00.100Z", output: { text: "[Memory: …]", hash: "m", sent: [...sent] }, nodes },
        { type: "run.end", ts: "2026-12-17T10:00:01.100Z" },
      ]);
      const { setup, otherHarnessSteps } = extractRunSetup(model);
      assert.deepEqual(setup.injectedConcepts.map((c) => c.name), names);
      assert.equal(otherHarnessSteps.length, steps);
    }
  });

  it("extractRunSetup omits injected root Concepts, System Prompt, and empty Recent Work on Turn 2+ (keptSystem)", () => {
    // Continued turn with keptSystem: true and empty context/recent text -> setup is completely empty
    const turn2Empty: TraceEvent[] = [
      { type: "run.start", ts: "2026-12-17T10:00:00.000Z" },
      { type: "step.start", path: "wf/rules", stepType: "context/concept", ts: "2026-12-17T10:00:00.050Z", input: { name: "Orchestrator" } },
      {
        type: "step.end",
        path: "wf/rules",
        stepType: "context/concept",
        ts: "2026-12-17T10:00:00.100Z",
        output: { text: "Orchestrator docs" },
        nodes: [{ ref_id: "c-orch", node_type: "Concept", name: "Orchestrator" }],
      },
      { type: "step.start", path: "wf/recent", stepType: "context/recent", ts: "2026-12-17T10:00:00.100Z" },
      { type: "step.end", path: "wf/recent", stepType: "context/recent", ts: "2026-12-17T10:00:00.150Z", output: { text: "", hash: "abc123" } },
      { type: "step.start", path: "wf/agent", stepType: "agent", ts: "2026-12-17T10:00:00.200Z", input: { system: "You are Jamie.", prompt: "Follow up" } },
      { type: "step.end", path: "wf/agent", stepType: "agent", ts: "2026-12-17T10:00:01.000Z", output: { text: "Done!", session: { id: "s1", turn: 1, offset: 4, keptSystem: true } } },
      { type: "run.end", ts: "2026-12-17T10:00:01.100Z" },
    ];
    const mEmpty = foldAgentTrace(turn2Empty);
    const rEmpty = extractRunSetup(mEmpty);
    assert.deepEqual(rEmpty.setup.injectedConcepts, []);
    assert.equal(rEmpty.setup.systemPrompt, undefined);
    assert.equal(rEmpty.setup.recentWork, undefined);
    assert.deepEqual(rEmpty.otherHarnessSteps, []);
    assert.equal(modelHasConcepts(mEmpty), false, "discarded Turn 2+ context/concept does not trigger Concepts filter");

    // Continued turn with keptSystem: true, non-empty Recent Work, and an explicit Concept read during the turn
    const turn2WithRecentAndRead: TraceEvent[] = [
      { type: "run.start", ts: "2026-12-17T10:00:00.000Z" },
      { type: "step.start", path: "wf/rules", stepType: "context/concept", ts: "2026-12-17T10:00:00.050Z", input: { name: "Orchestrator" } },
      {
        type: "step.end",
        path: "wf/rules",
        stepType: "context/concept",
        ts: "2026-12-17T10:00:00.100Z",
        output: { text: "Orchestrator docs" },
        nodes: [{ ref_id: "c-orch", node_type: "Concept", name: "Orchestrator" }],
      },
      { type: "step.start", path: "wf/recent", stepType: "context/recent", ts: "2026-12-17T10:00:00.100Z" },
      { type: "step.end", path: "wf/recent", stepType: "context/recent", ts: "2026-12-17T10:00:00.150Z", output: { text: "[Recent Work]\n- strut", hash: "def456" } },
      { type: "step.start", path: "wf/agent", stepType: "agent", ts: "2026-12-17T10:00:00.200Z", input: { system: "You are Jamie.", prompt: "Check Code Change" } },
      { type: "step.start", path: "wf/agent/001-graph_graph_get", stepType: "tool:graph_graph_get", ts: "2026-12-17T10:00:00.300Z", input: { name: "Code Change" } },
      {
        type: "step.end",
        path: "wf/agent/001-graph_graph_get",
        stepType: "tool:graph_graph_get",
        ts: "2026-12-17T10:00:00.400Z",
        output: { name: "Code Change" },
        nodes: [{ ref_id: "c-cc", node_type: "Concept", name: "Code Change" }],
      },
      { type: "step.end", path: "wf/agent", stepType: "agent", ts: "2026-12-17T10:00:01.000Z", output: { text: "Read it!", session: { id: "s1", turn: 2, offset: 8 } } },
      { type: "run.end", ts: "2026-12-17T10:00:01.100Z" },
    ];
    const mWithRecent = foldAgentTrace(turn2WithRecentAndRead);
    const rWithRecent = extractRunSetup(mWithRecent);
    assert.deepEqual(rWithRecent.setup.injectedConcepts, []);
    assert.equal(rWithRecent.setup.systemPrompt, undefined);
    assert.equal(rWithRecent.setup.recentWork?.stepType, "context/recent");
    assert.equal(modelHasConcepts(mWithRecent), true, "explicit Concept read via graph/graph-get still shows on Turn 2+");

    // hasRecentWorkText handles objects, JSON strings, and empty/whitespace text
    assert.equal(hasRecentWorkText({ output: { text: "", hash: "h" } }), false);
    assert.equal(hasRecentWorkText({ output: { text: "   ", hash: "h" } }), false);
    assert.equal(hasRecentWorkText({ output: { text: "Recent apps", hash: "h" } }), true);
    assert.equal(hasRecentWorkText({ output: '{"text":"","hash":"h"}' }), false);
    assert.equal(hasRecentWorkText({ output: '{"text":"[Recent Work]\\n- strut","hash":"h"}' }), true);
    assert.equal(hasRecentWorkText({ output: undefined }), false);
  });

  it("groupHarnessSteps folds consecutive structural plumbing steps by step type (never duration) and never hides failures", () => {
    const mk = (path: string, stepType: string, durationMs: number, status: "success" | "error" = "success", error?: string) => ({
      path,
      stepType,
      status,
      startedAt: 1000,
      endedAt: 1000 + durationMs,
      durationMs,
      ...(error ? { error } : {}),
    });

    // Plumbing classification is strictly by stepType (never duration)
    assert.equal(isPlumbingStep(mk("wf/if", "if", 5000)), true);
    assert.equal(isPlumbingStep(mk("wf/pack", "pack", 1)), true);
    assert.equal(isPlumbingStep(mk("wf/dir", "job/dir", 0)), true);
    assert.equal(isPlumbingStep(mk("wf/checkout", "git/checkout", 0)), false);
    assert.equal(isPlumbingStep(mk("wf/verify", "meta/verify-job", 0)), false);
    assert.equal(isPlumbingStep(mk("wf/start", "job/start", 0)), false);
    assert.equal(isPlumbingStep(mk("wf/bad-if", "if", 1, "error", "bad expr")), false);

    const steps = [
      mk("wf/dir", "job/dir", 2),
      mk("wf/if1", "if", 1),
      mk("wf/checkout", "git/checkout", 0), // 0ms real action step must NOT be folded
      mk("wf/if2", "if", 5000), // slow plumbing step still folds by type
      mk("wf/pack1", "pack", 3),
      mk("wf/bad-pack", "pack", 1, "error", "pack failed"), // failing plumbing step must stay visible
      mk("wf/noop", "noop", 0),
    ];

    const grouped = groupHarnessSteps(steps, "r1");
    assert.equal(grouped.length, 5);

    assert.equal(grouped[0]!.kind, "plumbing");
    if (grouped[0]!.kind === "plumbing") {
      assert.equal(grouped[0]!.summary, "2 steps · job/dir, if");
      assert.equal(grouped[0]!.steps.length, 2);
      assert.equal(grouped[0]!.durationMs, 3);
    }

    assert.equal(grouped[1]!.kind, "step");
    if (grouped[1]!.kind === "step") {
      assert.equal(grouped[1]!.step.stepType, "git/checkout");
    }

    assert.equal(grouped[2]!.kind, "plumbing");
    if (grouped[2]!.kind === "plumbing") {
      assert.equal(grouped[2]!.summary, "2 steps · if, pack");
      assert.equal(grouped[2]!.steps.length, 2);
    }

    assert.equal(grouped[3]!.kind, "step");
    if (grouped[3]!.kind === "step") {
      assert.equal(grouped[3]!.step.stepType, "pack");
      assert.equal(grouped[3]!.step.status, "error");
    }

    assert.equal(grouped[4]!.kind, "plumbing");
    if (grouped[4]!.kind === "plumbing") {
      assert.equal(grouped[4]!.summary, "1 step · noop");
    }
  });
});
