import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildLingoSavePayload, segmentPromptWithUnknownTerms, unknownTermKey } from "./jamie/src/lib/lingo.js";

describe("jamie inline lingo highlighting", () => {
  it("matches flagged terms whole-word and case-insensitively, preserving original casing", () => {
    const segs = segmentPromptWithUnknownTerms(
      "Deploy QUORIX to staging and check quorix logs.",
      [{ word: "Quorix", suggestion: "Internal deploy tool" }],
    );
    assert.deepEqual(segs, [
      { kind: "text", text: "Deploy " },
      { kind: "term", text: "QUORIX", term: { word: "Quorix", suggestion: "Internal deploy tool" } },
      { kind: "text", text: " to staging and check " },
      { kind: "term", text: "quorix", term: { word: "Quorix", suggestion: "Internal deploy tool" } },
      { kind: "text", text: " logs." },
    ]);
  });

  it("does not match substrings inside larger words or identifiers", () => {
    const segs = segmentPromptWithUnknownTerms(
      "quorixdb myquorix quorix_v2 Quorix's status",
      [{ word: "Quorix" }],
    );
    assert.deepEqual(segs, [
      { kind: "text", text: "quorixdb myquorix quorix_v2 " },
      { kind: "term", text: "Quorix", term: { word: "Quorix" } },
      { kind: "text", text: "'s status" },
    ]);
  });

  it("skips fenced code blocks, inline code, URLs, and slash-separated paths", () => {
    const prompt = [
      "Check Quorix here.",
      "Inline `Quorix` and ``Quorix`` stay plain.",
      "URL https://example.com/quorix and www.quorix.io and mailto:quorix@example.com stay plain.",
      "Path src/quorix/index.ts and /opt/quorix stay plain.",
      "```ts",
      "const x = Quorix;",
      "```",
      "~~~",
      "Quorix",
      "~~~",
      "After fence Quorix matches again.",
    ].join("\n");

    const segs = segmentPromptWithUnknownTerms(prompt, [{ word: "Quorix" }]);
    const termSegs = segs.filter((s) => s.kind === "term");
    assert.equal(termSegs.length, 2);
    assert.equal(segs.map((s) => s.text).join(""), prompt);
  });

  it("prefers longer multi-word phrases over shorter overlapping terms", () => {
    const segs = segmentPromptWithUnknownTerms(
      "Ask Paul Itoi about Itoi notes.",
      [{ word: "Itoi" }, { word: "Paul Itoi", suggestion: "Founder" }],
    );
    assert.deepEqual(segs, [
      { kind: "text", text: "Ask " },
      { kind: "term", text: "Paul Itoi", term: { word: "Paul Itoi", suggestion: "Founder" } },
      { kind: "text", text: " about " },
      { kind: "term", text: "Itoi", term: { word: "Itoi" } },
      { kind: "text", text: " notes." },
    ]);
  });

  it("drops terms already in resolvedKeys (saved or dismissed)", () => {
    const resolved = new Set([unknownTermKey("Quorix")]);
    const segs = segmentPromptWithUnknownTerms(
      "Deploy Quorix with Zynth.",
      [{ word: "Quorix" }, { word: "Zynth" }],
      resolved,
    );
    assert.deepEqual(segs, [
      { kind: "text", text: "Deploy Quorix with " },
      { kind: "term", text: "Zynth", term: { word: "Zynth" } },
      { kind: "text", text: "." },
    ]);
  });

  it("handles regex metacharacters and empty inputs cleanly", () => {
    assert.deepEqual(segmentPromptWithUnknownTerms("", [{ word: "foo" }]), []);
    assert.deepEqual(segmentPromptWithUnknownTerms("plain text", []), [{ kind: "text", text: "plain text" }]);
    const segs = segmentPromptWithUnknownTerms("Use C++ for speed.", [{ word: "C++" }]);
    assert.deepEqual(segs, [
      { kind: "text", text: "Use " },
      { kind: "term", text: "C++", term: { word: "C++" } },
      { kind: "text", text: " for speed." },
    ]);
  });

  it("buildLingoSavePayload builds the lingo/save input contract", () => {
    assert.deepEqual(
      buildLingoSavePayload({
        name: "  Quorix  ",
        description: "  Internal deploy tool  ",
        conversationId: "conv-1",
        runId: "run-9",
        quote: "Deploy Quorix to staging",
      }),
      {
        name: "Quorix",
        description: "Internal deploy tool",
        source: "jamie-chat",
        conversationId: "conv-1",
        runId: "run-9",
        quote: "Deploy Quorix to staging",
      },
    );
    assert.deepEqual(
      buildLingoSavePayload({
        name: "Quorix",
        description: "   ",
        conversationId: null,
      }),
      {
        name: "Quorix",
        source: "jamie-chat",
      },
    );
  });
});
