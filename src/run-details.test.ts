import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { turnDetails } from "./run-details.js";
import type { RunEvent, RunSummary } from "./core.js";

const ev = (e: Partial<RunEvent>) => ({ ts: "t", workflow: "orchestrator", runId: "r", ...e }) as RunEvent;

const baseSummary = (): RunSummary =>
  ({
    runId: "r",
    workflow: "orchestrator",
    startedAt: "2026-12-04T19:16:28.710Z",
    finishedAt: "2026-12-04T19:16:37.702Z",
    durationMs: 8992,
    status: "success",
    input: {},
    stepCounts: {},
  }) as RunSummary;

describe("turnDetails — context window telemetry", () => {
  it("surfaces context { used, limit } from the first agent step's step.end output", () => {
    const events: RunEvent[] = [
      ev({ type: "step.start", path: "o/turn", stepType: "agent", input: { model: "claude-opus-5-5", reasoning: "high" } }),
      ev({ type: "step.end", path: "o/turn", stepType: "agent", output: { result: "ok", context: { used: 142500, limit: 1000000 } } }),
    ];
    const d = turnDetails(baseSummary(), events);
    assert.deepEqual(d.context, { used: 142500, limit: 1000000 });
    assert.equal(d.model, "claude-opus-5-5");
    assert.equal(d.reasoning, "high");
  });

  it("parses context when step.end output is stored as a JSON string", () => {
    const events: RunEvent[] = [
      ev({ type: "step.start", path: "o/turn", stepType: "agent", input: { model: "claude-sonnet-5-5" } }),
      ev({ type: "step.end", path: "o/turn", stepType: "agent", output: JSON.stringify({ result: "ok", context: { used: 88000, limit: 200000 } }) }),
    ];
    assert.deepEqual(turnDetails(baseSummary(), events).context, { used: 88000, limit: 200000 });
  });

  it("omits context when absent or invalid (e.g., limit <= 0)", () => {
    const eventsNoCtx: RunEvent[] = [
      ev({ type: "step.start", path: "o/turn", stepType: "agent", input: { model: "claude-sonnet-5-5" } }),
      ev({ type: "step.end", path: "o/turn", stepType: "agent", output: { result: "ok" } }),
    ];
    assert.equal(turnDetails(baseSummary(), eventsNoCtx).context, undefined);

    const eventsBadCtx: RunEvent[] = [
      ev({ type: "step.start", path: "o/turn", stepType: "agent", input: { model: "claude-sonnet-5-5" } }),
      ev({ type: "step.end", path: "o/turn", stepType: "agent", output: { result: "ok", context: { used: 10, limit: 0 } } }),
    ];
    assert.equal(turnDetails(baseSummary(), eventsBadCtx).context, undefined);
  });

  it("counts compaction step.start events into details.compactions and omits when 0", () => {
    const noComp: RunEvent[] = [
      ev({ type: "step.start", path: "o/turn", stepType: "agent", input: { model: "claude-sonnet-5-5" } }),
      ev({ type: "step.end", path: "o/turn", stepType: "agent", output: { result: "ok" } }),
    ];
    assert.equal(turnDetails(baseSummary(), noComp).compactions, undefined);

    const withComp: RunEvent[] = [
      ev({ type: "step.start", path: "o/turn", stepType: "agent", input: { model: "claude-sonnet-5-5" } }),
      ev({ type: "step.start", path: "o/turn/001-compaction", stepType: "compaction", input: { at: "open", messages: 30, tokens: 160000 } }),
      ev({ type: "step.end", path: "o/turn/001-compaction", stepType: "compaction", output: "summary" }),
      ev({ type: "step.start", path: "o/turn/003-compaction", stepType: "compaction", input: { at: "step", messages: 12, tokens: 170000 } }),
      ev({ type: "step.end", path: "o/turn/003-compaction", stepType: "compaction", output: "summary 2" }),
      ev({ type: "step.end", path: "o/turn", stepType: "agent", output: { result: "ok" } }),
    ];
    assert.equal(turnDetails(baseSummary(), withComp).compactions, 2);
  });
});

describe("turnDetails — failed steps and retries", () => {
  it("counts every step.error (tool calls included) and every step.retry", () => {
    const events: RunEvent[] = [
      ev({ type: "step.start", path: "o/turn", stepType: "agent", input: { model: "claude-sonnet-5-5" } }),
      ev({ type: "step.start", path: "o/turn/0", stepType: "tool:graph/find" }),
      ev({ type: "step.error", path: "o/turn/0", stepType: "tool:graph/find", error: { message: "boom" } }),
      ev({ type: "step.start", path: "o/fetch", stepType: "http" }),
      ev({ type: "step.retry", path: "o/fetch", stepType: "http", iteration: 1 }),
      ev({ type: "step.retry", path: "o/fetch", stepType: "http", iteration: 2 }),
      ev({ type: "step.end", path: "o/fetch", stepType: "http", output: {} }),
      ev({ type: "step.end", path: "o/turn", stepType: "agent", output: { result: "ok" } }),
    ];
    const d = turnDetails(baseSummary(), events);
    assert.equal(d.errors, 1);
    assert.equal(d.retries, 2);
  });

  it("leaves both out when nothing failed", () => {
    const d = turnDetails(baseSummary(), [ev({ type: "step.end", path: "o/turn", stepType: "agent", output: {} })]);
    assert.equal("errors" in d, false);
    assert.equal("retries" in d, false);
  });
});
