import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { waitingParts, workersAppOf } from "./waiting";

describe("a waiting run's links (plans/human-steps.md §9.1)", () => {
  it("a task opens the box's Workers app on it, for a viewer the app is listed to; anything else is text", () => {
    assert.deepEqual(waitingParts(["task:4f2c", "ans:k1"], "strut/workers"), [{ text: "task:4f2c", app: { name: "strut/workers", input: "task=4f2c" } }, { text: "ans:k1" }]);
    assert.deepEqual(waitingParts(["task:4f2c"], undefined), [{ text: "task:4f2c" }], "a member is not listed the app");
    assert.equal(new URLSearchParams(`app=strut%2Fworkers&input=${encodeURIComponent(waitingParts(["task:a b"], "strut/workers")[0]!.app!.input)}`).get("input"), "task=a+b");
    assert.deepEqual(waitingParts(undefined, "strut/workers"), []);
  });

  it("the Workers app is the one the listing marks, never a peer's: a package's in strut/workers' place", () => {
    assert.equal(workersAppOf([{ name: "strut/workers", workers: true }]), "strut/workers");
    assert.equal(workersAppOf([{ name: "strut/jamie" }, { name: "acme/staff/workers", workers: true }]), "acme/staff/workers");
    assert.equal(workersAppOf([{ name: "strut/workers", workers: true, peer: "other" }]), undefined);
    assert.equal(workersAppOf([{ name: "strut/workers" }]), undefined, "listed but not marked: a member's list, or none on this box");
  });
});
