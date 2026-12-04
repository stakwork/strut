import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fixLine } from "./work-history";

describe("work history", () => {
  const at = 0;
  it("a verdict the task's own run gave reads as what its reply said, never its why", () => {
    assert.deepEqual(fixLine({ verdict: "rejected", why: "retake needed: not_a_page", at, byRun: true }, "Cover – not a book page, retake it"), {
      text: "Cover – not a book page, retake it",
      fromReply: true,
    });
  });
  it("the run's why when its reply says nothing; a person's why always", () => {
    assert.deepEqual(fixLine({ verdict: "rejected", why: "blurry", at, byRun: true }, undefined), { text: "blurry", fromReply: false });
    assert.deepEqual(fixLine({ verdict: "rejected", why: "the wrong book", at }, "Page 3 – pending review"), { text: "the wrong book", fromReply: false }, "staff's verdict after a pending reply");
  });
  it("nothing to fix on an ok, no review, or a rejection with no words", () => {
    assert.equal(fixLine({ verdict: "ok", at, byRun: true }, "OK"), undefined);
    assert.equal(fixLine(undefined, "OK"), undefined);
    assert.equal(fixLine({ verdict: "rejected", why: "  ", at }, undefined), undefined);
  });
});
