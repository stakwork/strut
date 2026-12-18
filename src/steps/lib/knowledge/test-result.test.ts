/**
 * A test's result, and how a job hears it (knowledge/test-result,
 * knowledge/test's follow-up): per check, how often it held without the
 * change and with it; settled once none of the test's runs is going; and in
 * a budgeted job's turn, knowledge/test asks strut to follow up with that
 * read, so the job gets a turn with the result instead of waiting.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { StepContext } from "../../../core.js";
import type { FollowUpAsk } from "../../../jobs.js";
import type { Batch, ChecksView, Sample, TestView } from "../../../trials.js";
import addCheck from "./add-check.js";
import testResult from "./test-result.js";
import testStep from "./test.js";

const verdicts = (held: number, failed: number, cost = 0.5): Sample[] => [
  ...Array.from({ length: held }, (_, i) => ({ run: `h${i}`, supports: true, cost })),
  ...Array.from({ length: failed }, (_, i) => ({ run: `f${i}`, supports: false, cost })),
];

function view(o: { tried?: "page" | "change"; running?: Batch[] } = {}): ChecksView {
  const test: TestView = {
    id: "t1",
    at: "2026-12-18T00:00:00.000Z",
    page: { version: "v1", docs: "Ask first.", samples: { c1: verdicts(1, 3), c2: verdicts(2, 0) } },
    change: { version: "v2", docs: "Ask what they need first.", samples: { c1: verdicts(3, 1) } },
    live: true,
    tried: o.tried ?? "change",
  };
  return {
    concept: "Plan",
    ref_id: "r",
    version: "v1",
    docs: "Ask first.",
    checks: [
      { id: "c1", text: "It asks before it plans.", cases: [], samples: [] },
      { id: "c2", text: "Each question has a default.", cases: [], samples: [] },
    ] as unknown as ChecksView["checks"],
    tests: [test],
    running: o.running ?? [],
  };
}

const ctxWith = (services: Record<string, unknown>, extra: Partial<StepContext> = {}): StepContext =>
  ({ runId: "run-1", path: "test", scope: {}, input: undefined, emit: async () => {}, services, ...extra }) as StepContext;

describe("knowledge/test-result", () => {
  const run = (v: ChecksView | null, input = { concept: "Plan", test: "t1" }) =>
    testResult.run(testResult.input.parse(input), ctxWith({ trials: { checks: async () => v } }));

  it("says, per check, how often it held without the change and with it, and what those runs cost", async () => {
    assert.deepEqual(await run(view()), {
      settled: true,
      test: "t1",
      concept: "Plan",
      checks: [
        { claim: "c1", text: "It asks before it plans.", before: { held: 1, of: 4, costUsd: 2 }, after: { held: 3, of: 4, costUsd: 2 } },
        { claim: "c2", text: "Each question has a default.", before: { held: 2, of: 2, costUsd: 1 }, after: { held: 0, of: 0, costUsd: 0 } },
      ],
    });
  });

  it("is not settled while a run of the test is going, and says how far it got", async () => {
    const out = (await run(view({ running: [{ id: "b1", concept: "Plan", test: "t1", total: 8, done: 3, errors: ["a run failed"] }, { id: "b2", concept: "Plan", test: "t0", total: 2, done: 0, errors: [] }] }))) as Record<string, unknown>;
    assert.equal(out["settled"], false);
    assert.deepEqual(out["running"], { done: 3, total: 8 });
    assert.deepEqual(out["errors"], ["a run failed"]);
  });

  it("reads the change as `after` once it is the page's wording", async () => {
    const out = (await run(view({ tried: "page" }))) as { checks: Array<{ before: { held: number }; after: { held: number } }> };
    assert.deepEqual(out.checks[0], { claim: "c1", text: "It asks before it plans.", before: { held: 3, of: 4, costUsd: 2 }, after: { held: 1, of: 4, costUsd: 2 } });
  });

  it("is settled with an error when there is no such page or test, so nothing waits on it", async () => {
    assert.deepEqual(await run(null), { settled: true, error: 'no Concept named "Plan": names are exact' });
    assert.deepEqual(await run(view(), { concept: "Plan", test: "nope" }), { settled: true, error: 'no test "nope" on "Plan"' });
  });
});

describe("knowledge/test in a job's turn", () => {
  const started = { ok: true as const, test: "t1", batch: { id: "b1", concept: "Plan", test: "t1", total: 8, done: 0, errors: [] } };
  const services = (asked: FollowUpAsk[], refuse?: string) => ({
    trials: { test: async () => started, markEval: async () => {} },
    jobs: {
      budget: async () => ({ usd: 20, spentUsd: 0, leftUsd: 20 }),
      followUp: async (a: FollowUpAsk) => {
        if (refuse) throw new Error(refuse);
        asked.push(a);
        return { id: a.id ?? a.look.type, until: "later" };
      },
    },
  });
  const input = testStep.input.parse({ concept: "Plan", docs: "Ask what they need first.", n: 2 });

  it("asks strut to follow up with the test's result, so the job ends its turn and hears it", async () => {
    const asked: FollowUpAsk[] = [];
    const out = await testStep.run(input, ctxWith(services(asked), { job: "job-1", budgetJob: "job-1" }));
    assert.deepEqual(out, { ...started, followUp: true });
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0]!.look, { type: "knowledge/test-result", input: { concept: "Plan", test: "t1" } });
    assert.equal(asked[0]!.job, "job-1");
    assert.equal(asked[0]!.runId, "run-1");
  });

  it("still runs the test when strut will not follow up, and says to read it", async () => {
    const out = (await testStep.run(input, ctxWith(services([], "not a run of the job"), { job: "job-1", budgetJob: "job-1" }))) as Record<string, unknown>;
    assert.equal(out["followUp"], false);
    assert.match(String(out["note"]), /not a run of the job.*knowledge\/test-result/);
  });

  it("is refused in a job with no budget", async () => {
    const none = { ...services([]), jobs: { budget: async () => undefined } };
    await assert.rejects(async () => testStep.run(input, ctxWith(none, { job: "job-1", budgetJob: "job-1" })), /a budgeted job's/);
  });
});

describe("a check a job asked for on a card", () => {
  const services = (added: unknown[]) => ({
    trials: {
      addCheck: async (c: unknown) => {
        added.push(c);
        return { ok: true as const, id: "c9" };
      },
      markEval: async () => {},
    },
  });
  const input = addCheck.input.parse({ concept: "Plan", text: "A plan asks at most two questions." });

  it("is added when the person accepts the card: their yes stands in for the budget the apply does not carry", async () => {
    const added: unknown[] = [];
    const accepted = ctxWith(services(added), { job: "job-1", proposal: { id: "p1", by: { workflow: "job", runId: "run-1" } } });
    assert.deepEqual(await addCheck.run(input, accepted), { ok: true, id: "c9" });
    assert.deepEqual(added, [{ concept: "Plan", text: "A plan asks at most two questions." }]);
    await assert.rejects(async () => addCheck.run(input, ctxWith(services([]), { job: "job-1" })), /a budgeted job's/, "with neither a yes nor a budget, nothing is added");
  });

  it("names the page and the rule on the card", async () => {
    assert.deepEqual(await addCheck.describe!(input, ctxWith({})), { title: "Add a check to Plan", summary: "A plan asks at most two questions." });
  });
});
