/**
 * Dataset builds (src/datasets.ts, plans/datasets-and-training.md item 5),
 * the pure part: what of a sample is trained, which samples are held out,
 * and what is masked. The trial-level filters (passing samples only, arms,
 * cases, the file) are in src/graph/trial-runs.test.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { conversationsOf, heldOutOf, MASKED, scrubber, type DatasetSample } from "./datasets.js";
import type { RecordedLoop } from "./model-calls.js";

const loop = (o: Partial<RecordedLoop> & Pick<RecordedLoop, "at" | "messages" | "from">): RecordedLoop => ({
  run: "r1",
  step: "job/work",
  model: "anthropic/claude-haiku-4-5",
  last: o.at,
  calls: 1,
  system: "sys",
  tools: [{ name: "look", description: "Look.", parameters: { type: "object", properties: {} } }],
  ...o,
});
const call = (id: string) => ({ role: "assistant" as const, content: "", tool_calls: [{ id, type: "function" as const, function: { name: "look", arguments: "{}" } }] });
const result = (id: string) => ({ role: "tool" as const, tool_call_id: id, name: "look", content: "ok" });

describe("conversationsOf: what of a sample is trained", () => {
  it("trains every assistant message a loop made itself, and none it was handed", () => {
    const s: DatasetSample = {
      run: "s1",
      case: "c1",
      arm: "main",
      loops: [
        loop({
          at: 10,
          // A session's earlier turn, then this turn's message, then the loop's own work.
          messages: [{ role: "user", content: "first" }, { role: "assistant", content: "earlier reply" }, { role: "user", content: "now this" }, call("a"), result("a"), { role: "assistant", content: "done" }],
          from: 3,
        }),
      ],
    };
    const [line, ...rest] = conversationsOf(s, "train");
    assert.equal(rest.length, 0);
    assert.deepEqual(
      line!.messages.map((m) => [m.role, m.trainable]),
      [["user", undefined], ["assistant", false], ["user", undefined], ["assistant", true], ["tool", undefined], ["assistant", true]],
    );
    assert.deepEqual([line!.sample, line!.case, line!.arm, line!.split, line!.system, line!.tools.length], ["s1", "c1", "main", "train", "sys", 1]);
  });

  it("where the case's person answered, keeps only the loops after their last message", () => {
    const before = loop({ at: 10, messages: [{ role: "user", content: "build it" }, { role: "assistant", content: "a narrow first try" }], from: 1 });
    const sub = loop({ at: 15, step: "job/work/003-agent", messages: [{ role: "user", content: "research" }, { role: "assistant", content: "found" }], from: 1 });
    const afterIt = loop({ at: 30, messages: [{ role: "user", content: "build it" }, { role: "assistant", content: "a narrow first try" }, { role: "user", content: "no, wider" }, { role: "assistant", content: "the wider build" }], from: 3 });
    const lines = conversationsOf({ run: "s1", case: "c1", arm: "main", answeredAt: 20, loops: [afterIt, before, sub] }, "train");
    assert.equal(lines.length, 1, "the turn the person turned down, and its sub-agent, are left out");
    assert.deepEqual(lines[0]!.messages.filter((m) => m.trainable).map((m) => m.content), ["the wider build"]);
    assert.equal(lines[0]!.messages[1]!.trainable, false, "the first try is in the history, never trained");
    // Nobody answered: every loop, oldest first.
    assert.deepEqual(conversationsOf({ run: "s1", case: "c1", arm: "main", loops: [afterIt, before, sub] }, "train").map((l) => l.step), ["job/work", "job/work/003-agent", "job/work"]);
  });

  it("leaves out a loop with nothing to train", () => {
    const handed = loop({ at: 10, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }], from: 2 });
    assert.deepEqual(conversationsOf({ run: "s1", case: "c1", arm: "main", loops: [handed] }, "train"), []);
  });

  it("masks secrets in the system prompt, every message and every call's arguments", () => {
    const scrub = scrubber(["hunter2-very-secret"]);
    const s: DatasetSample = {
      run: "s1",
      case: "c1",
      arm: "main",
      loops: [
        loop({
          at: 1,
          system: "key hunter2-very-secret",
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "bash", arguments: '{"cmd":"curl -H \\"Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345\\""}' } }] },
            { role: "tool", tool_call_id: "a", name: "bash", content: "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 and hunter2-very-secret" },
            { role: "assistant", content: "done" },
          ],
          from: 1,
        }),
      ],
    };
    const text = JSON.stringify(conversationsOf(s, "train", scrub));
    assert.ok(!text.includes("hunter2-very-secret") && !text.includes("ghp_") && !text.includes("abcdefghijklmnopqrstuvwxyz012345"), text);
    assert.ok(text.includes(`Bearer ${MASKED}`), text);
  });
});

describe("heldOutOf: whole samples held out", () => {
  it("holds out n samples, the same ones however often it is built", () => {
    const runs = ["a", "b", "c", "d", "e"];
    const held = heldOutOf(runs, 2);
    assert.equal(held.size, 2);
    assert.deepEqual([...heldOutOf([...runs].reverse(), 2)].sort(), [...held].sort());
    assert.equal(heldOutOf(runs, 0).size, 0);
    assert.equal(heldOutOf(runs, 9).size, 5);
  });
});

describe("scrubber: what is masked", () => {
  it("masks the deployment's values and common token shapes, and leaves short values and plain words", () => {
    const scrub = scrubber(["s3cr3t-value-123", "1", "true"]);
    assert.equal(scrub("use s3cr3t-value-123 now"), `use ${MASKED} now`);
    assert.equal(scrub("true or 1"), "true or 1");
    for (const t of [
      "sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      "github_pat_11ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefgh",
      "xoxb-1234567890-abcdefghij",
      "AKIAABCDEFGHIJKLMNOP",
      "AIzaSyA-abcdefghijklmnopqrstuvwxyz01234",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3Bl\n-----END OPENSSH PRIVATE KEY-----",
    ]) {
      assert.equal(scrub(`x ${t} y`), `x ${MASKED} y`, t);
    }
    assert.equal(scrub("a plain sentence about keys"), "a plain sentence about keys");
  });
});
