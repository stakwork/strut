import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { FrameLocator } from "playwright-core";
import { tapCandidates } from "./driver.js";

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
});
