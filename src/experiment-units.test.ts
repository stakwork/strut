/**
 * The pure parts of an Experiment (plans/job-evals.md item 6): a test's
 * estimate, the wake's prompt, a page strut ships as its file, and a pull
 * request's src/concepts/ files as a test's change.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JUDGE_CALL_MS, JUDGE_CALL_USD, estimateTest, ownPagePath, testDonePrompt } from "./trials.js";
import { pageChangesOf, parsePrRef } from "./concept-ref.js";

describe("a test's estimate", () => {
  it("is each replay at its original's cost, two judge calls a pair, and the time in waves of 4", () => {
    const a = { case: "a", request: "apples", costUsd: 0.5, ms: 60_000, paired: true };
    const b = { case: "b", request: "pears", costUsd: 1, ms: 120_000, paired: true };
    // Two cases, three replays a side, in the order the test runs them.
    const samples = [a, a, a, a, a, a, b, b, b, b, b, b].map((s, i) => ({ ...s, side: (i % 6 < 3 ? "base" : "change") as "base" | "change" }));
    const e = estimateTest(samples);
    assert.equal(e.replays, 12);
    assert.equal(e.pairs, 6);
    assert.equal(e.costUsd, Math.round((6 * 0.5 + 6 * 1 + 6 * 2 * JUDGE_CALL_USD) * 100) / 100);
    // Waves: [a a a a] 60s, [a a b b] 120s, [b b b b] 120s, then the last pair's judge.
    assert.equal(e.ms, 60_000 + 120_000 + 120_000 + 2 * JUDGE_CALL_MS);
    assert.equal(e.unknown, 0);
    assert.deepEqual(e.cases.map((c) => [c.case, c.replays]), [["a", 6], ["b", 6]]);
  });

  it("counts a written case's replays as unknown and judges none of them", () => {
    const e = estimateTest([{ case: "w", request: "hi", side: "base" }, { case: "w", request: "hi", side: "change" }]);
    assert.deepEqual([e.replays, e.pairs, e.costUsd, e.ms, e.unknown], [2, 0, 0, 0, 2]);
  });
});

describe("the wake when a test is done", () => {
  it("opens with [test-done] and the tally, then carries the wake as data", () => {
    const text = testDonePrompt({ kind: "test-done", test: "t1", job: "j1", summary: { wins: 3, losses: 1, same: 1, p: 0.625, costUsd: 4.5 } });
    assert.match(text, /^\[test-done\] Test t1 finished: every pair is judged\. The change won 3, lost 1 and tied 1 \(sign test p = 0\.625\); the test spent \$4\.50\./);
    assert.deepEqual(JSON.parse(text.split("\n\n")[1]!), { kind: "test-done", test: "t1", summary: { wins: 3, losses: 1, same: 1, p: 0.625, costUsd: 4.5 } });
  });
});

describe("strut's own pages", () => {
  it("are files under src/concepts/ in strut's repository; another set's are not", () => {
    assert.equal(ownPagePath("strut/concepts/", "Orchestrator.md"), "src/concepts/Orchestrator.md");
    assert.equal(ownPagePath("strut/concepts/personal/", "Personal.md"), "src/concepts/personal/Personal.md");
    assert.equal(ownPagePath("pkg/acme/pods/", "Pod.md"), null);
  });
});

describe("a test's change from a pull request", () => {
  it("names a pull request by its URL or owner/repo#n", () => {
    assert.deepEqual(parsePrRef("https://github.com/stakwork/strut/pull/1396"), { owner: "stakwork", repo: "strut", number: 1396 });
    assert.deepEqual(parsePrRef("stakwork/strut#1396"), { owner: "stakwork", repo: "strut", number: 1396 });
    assert.equal(parsePrRef("#1396"), null);
  });

  it("is the pages its src/concepts/ files hold: edits, a new page under its parent, a removal; nothing else", () => {
    const changes = pageChangesOf([
      { path: "src/concepts/Orchestrator.md", status: "modified", text: "---\ndescription: The assistant\n---\nRoute less." },
      { path: "src/concepts/Routing.md", status: "added", text: "---\ndescription: How to route\nparent: Orchestrator\n---\nPick one kind." },
      { path: "src/concepts/Old.md", status: "removed", before: "---\ndescription: gone\n---\nOld text." },
      { path: "src/trials.ts", status: "modified", text: "code" },
    ]);
    assert.deepEqual(changes, [
      { concept: "Orchestrator", docs: "Route less.", description: "The assistant" },
      { concept: "Routing", docs: "Pick one kind.", description: "How to route", parent: "Orchestrator" },
      { concept: "Old", docs: null },
    ]);
  });
});
