import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sentBackReason } from "./work-history";
import { isCode, plainFields } from "./shown-fields";

describe("work history", () => {
  const at = 0;
  it("a verdict the task's own run gave reads as what its reply said, never its why", () => {
    assert.deepEqual(sentBackReason({ verdict: "rejected", why: "retake needed: not_a_page", at, byRun: true }, "Cover – not a book page, retake it"), {
      text: "Cover – not a book page, retake it",
      fromReply: true,
    });
  });
  it("a why that is a code is never shown: the reply speaks for it, or nothing does", () => {
    assert.deepEqual(sentBackReason({ verdict: "rejected", why: "retake needed: not_a_page", at }, "Page 2 - not a book page, retake it"), { text: "Page 2 - not a book page, retake it", fromReply: true });
    assert.equal(sentBackReason({ verdict: "rejected", why: "retake needed: not_a_page", at, byRun: true }, undefined), undefined);
  });
  it("the run's why in words when its reply says nothing; a person's why in words always", () => {
    assert.deepEqual(sentBackReason({ verdict: "rejected", why: "blurry", at, byRun: true }, undefined), { text: "blurry", fromReply: false });
    assert.deepEqual(sentBackReason({ verdict: "rejected", why: "the wrong book", at }, "Page 3 – pending review"), { text: "the wrong book", fromReply: false }, "staff's verdict after a pending reply");
  });
  it("nothing on an ok, no review, or a rejection with no words", () => {
    assert.equal(sentBackReason({ verdict: "ok", at, byRun: true }, "OK"), undefined);
    assert.equal(sentBackReason(undefined, "OK"), undefined);
    assert.equal(sentBackReason({ verdict: "rejected", why: "  ", at }, undefined), undefined);
  });
  it("codes are identifiers joined by _, wherever they stand; words are not", () => {
    for (const c of ["not_a_page", "retake needed: not_a_page", "ERR_TIMEOUT", "flag=bad_photo"]) assert.equal(isCode(c), true, c);
    for (const t of ["Page 2 - not a book page, retake it", "The label is blurry.", "no es una página de libro", "12.40", "Thinking, Fast and Slow"]) assert.equal(isCode(t), false, t);
  });
  it("a reply's fields for a worker leave out the ones that are codes", () => {
    assert.deepEqual(plainFields({ ask: "Page 2", flag: "not_a_page", total: "$12.40" }), [["total", "$12.40"]]);
  });
});
