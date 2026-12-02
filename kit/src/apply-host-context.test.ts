import { teardownDom } from "./test-dom.js";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyHostContext, readsOn } from "./apply-host-context.js";

after(teardownDom);

describe("applying the host context", () => {
  it("replaces the last set of variables whole: a theme's palette leaves nothing behind", () => {
    const html = document.documentElement;
    applyHostContext({ theme: "dark", styles: { variables: { "--color-background-primary": "#0d3b29", "--color-background-inverse": "#d0ff4f" } } }, document);
    assert.equal(html.style.getPropertyValue("--color-background-primary"), "#0d3b29");
    applyHostContext({ theme: "light", styles: { variables: { "--color-background-inverse": "#0f766e" } } }, document);
    assert.equal(html.style.getPropertyValue("--color-background-primary"), "", "the dark page is gone");
    assert.equal(html.style.getPropertyValue("--color-background-inverse"), "#0f766e");
  });

  it("marks the page when the brand's color reads as words on it", () => {
    const html = document.documentElement;
    // Lime on dark green: it reads.
    applyHostContext({ theme: "dark", styles: { variables: { "--color-background-primary": "#0d3b29", "--color-background-inverse": "#d0ff4f" } } }, document);
    assert.equal(html.hasAttribute("data-brand-text"), true);
    // Lime on the kit's white page: it does not.
    applyHostContext({ theme: "light", styles: { variables: { "--color-background-inverse": "#d0ff4f" } } }, document);
    assert.equal(html.hasAttribute("data-brand-text"), false);
    // Teal on the kit's white page: it does.
    applyHostContext({ theme: "light", styles: { variables: { "--color-background-inverse": "#0f766e" } } }, document);
    assert.equal(html.hasAttribute("data-brand-text"), true);
    // No brand color: the page's own text.
    applyHostContext({ theme: "light", styles: { variables: {} } }, document);
    assert.equal(html.hasAttribute("data-brand-text"), false);
  });

  it("reads contrast from hex colors only", () => {
    assert.equal(readsOn("#000000", "#ffffff"), true);
    assert.equal(readsOn("#fff", "#eee"), false);
    assert.equal(readsOn("oklch(0.5 0.1 100)", "#ffffff"), false);
  });
});
