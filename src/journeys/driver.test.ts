import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { FrameLocator } from "playwright-core";
import type { Locator } from "playwright-core";
import { offFor, tapCandidates } from "./driver.js";

/** A stand-in for the app's frame: each locator says how it was asked for. */
function scope(): FrameLocator {
  return {
    getByRole: (role: string, o: { name?: string; exact?: boolean }) => `${role} ${o.exact ? "=" : "~"} ${o.name}`,
    getByText: (text: string, o: { exact?: boolean }) => `text ${o.exact ? "=" : "~"} ${text}`,
  } as unknown as FrameLocator;
}

describe("what a tap's words find", () => {
  it("a button named exactly so comes before one whose name holds the words: Post, not New post", () => {
    assert.deepEqual(tapCandidates(scope(), { text: "Post" }) as unknown as string[], [
      "button = Post",
      "link = Post",
      "tab = Post",
      "button ~ Post",
      "link ~ Post",
      "tab ~ Post",
      "text = Post",
      "text ~ Post",
    ]);
  });

  it("`exact` asks for the exact name alone", () => {
    assert.deepEqual(tapCandidates(scope(), { text: "Post", exact: true }) as unknown as string[], ["button = Post", "link = Post", "tab = Post", "text = Post"]);
  });

  it("a control that stays turned off is tapped as a person would, to no effect; one that turns on is tapped", async () => {
    const off = { isDisabled: async () => true } as unknown as Locator;
    assert.equal(await offFor(off, 200), true);
    let n = 0;
    const turnsOn = { isDisabled: async () => ++n < 3 } as unknown as Locator;
    assert.equal(await offFor(turnsOn, 1_000), false, "a form's Save that turns on a moment later is clicked");
    const plain = { isDisabled: async () => { throw new Error("not a control"); } } as unknown as Locator;
    assert.equal(await offFor(plain, 200), false, "text that is no control is clicked");
  });
});
