import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LocalText } from "@strut/kit";
import { taskCardDescription, taskCardIconName } from "./task-card";

const resolve = (locale: string) => (text: LocalText): string | undefined => {
  if (typeof text === "string") return text;
  return text[locale] ?? text.en ?? Object.values(text)[0];
};

describe("task-card helpers", () => {
  it("prefers localized intro over description and collapses whitespace", () => {
    const type = {
      intro: {
        en: "  Photograph every page in order.\n  Keep it flat and sharp. ",
        de: "Fotografiere jede Seite der Reihe nach.",
      },
      description: "Scan a dissertation page by page.",
    };
    assert.equal(
      taskCardDescription(type, resolve("en")),
      "Photograph every page in order. Keep it flat and sharp.",
    );
    assert.equal(
      taskCardDescription(type, resolve("de")),
      "Fotografiere jede Seite der Reihe nach.",
    );
  });

  it("falls back to description when intro is absent, and returns undefined with neither", () => {
    assert.equal(
      taskCardDescription({ description: "Scan books page by page on your phone." }, resolve("en")),
      "Scan books page by page on your phone.",
    );
    assert.equal(taskCardDescription({ intro: "   " }, resolve("en")), undefined);
    assert.equal(taskCardDescription({}, resolve("en")), undefined);
  });

  it("resolves icon name with lock, known lucide icon, starter/practice, and neutral fallback", () => {
    assert.equal(taskCardIconName({ icon: "book-open", locked: { type: "starter" } }), "lock");
    assert.equal(taskCardIconName({ icon: "book-open" }), "book-open");
    assert.equal(taskCardIconName({ icon: "SCAN-TEXT" }), "scan-text");
    assert.equal(taskCardIconName({ icon: "not-a-real-icon" }), "clipboard-list");
    assert.equal(taskCardIconName({ starter: true }), "sparkles");
    assert.equal(taskCardIconName({ phase: "practicing" }), "sparkles");
    assert.equal(taskCardIconName({}), "clipboard-list");
  });
});
