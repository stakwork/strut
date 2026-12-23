import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  detectBodyKind,
  formatJsonValue,
  humanizeKey,
  readableLabel,
  readableText,
  readableValue,
} from "./views/src/lib/readable.js";

describe("strut/views: readable JSON and markup formatting", () => {
  it("humanizes snake_case, kebab-case, and camelCase keys while preserving acronyms", () => {
    assert.equal(humanizeKey("node_type"), "node type");
    assert.equal(humanizeKey("node_type", true), "Node type");
    assert.equal(humanizeKey("pullNumber"), "pull number");
    assert.equal(humanizeKey("max-items", true), "Max items");
    assert.equal(humanizeKey("HTMLContent"), "HTML content");
    assert.equal(humanizeKey("apiURL"), "api URL");
  });

  it("formats embedded JSON in node labels (e.g. StrutToolCall) into clean text", () => {
    assert.equal(
      readableLabel('graph_graph_get {"node_type":"Concept","name":"Pod","required":false}'),
      "graph_graph_get — node type: Concept, name: Pod, required: false",
    );
    assert.equal(
      readableLabel('Error: {"code":404,"message":"Not found"}'),
      "Error: code: 404, message: Not found",
    );
    assert.equal(
      readableLabel('tool_call {}'),
      "tool_call",
    );
  });

  it("formats truncated JSON object previews without raw braces or quotes", () => {
    assert.equal(
      readableLabel('graph_graph_get {"node_type":"Concept","name":"Pod","long_text":"cut off mid string'),
      "graph_graph_get — node type: Concept, name: Pod…",
    );
  });

  it("formats pure JSON objects and arrays inline and multiline", () => {
    const obj = { node_type: "Concept", name: "Pod", required: false, tags: ["infra", "dev"] };
    assert.equal(
      readableLabel(JSON.stringify(obj)),
      "node type: Concept, name: Pod, required: false, tags: infra, dev",
    );
    assert.equal(
      readableText(JSON.stringify(obj), { multiline: true }),
      "Node type: Concept\nName: Pod\nRequired: false\nTags: infra, dev",
    );
    assert.equal(readableValue(["alpha", "beta"]), "alpha, beta");
    assert.equal(
      formatJsonValue({ user: { first_name: "Ada", role: "admin" } }),
      "user: (first name: Ada, role: admin)",
    );
    assert.equal(
      formatJsonValue({ user: { first_name: "Ada", role: "admin" } }, { multiline: true }),
      "User:\n  First name: Ada\n  Role: admin",
    );
  });

  it("strips HTML/XML markup and decodes entities while keeping math comparisons intact", () => {
    assert.equal(
      readableLabel("<p>Hello <strong>world</strong> &amp; <a href='https://example.com'>friends</a></p>"),
      "Hello world & friends",
    );
    assert.equal(
      readableText("<script>alert(1)</script><style>.x{color:red}</style><div>Line 1</div><div>Line 2</div>", { multiline: true }),
      "Line 1\nLine 2",
    );
    assert.equal(readableText("a < b and c > d"), "a < b and c > d");
    assert.equal(readableText("Tom&#39;s &mdash; &ldquo;notes&rdquo;"), "Tom's — “notes”");
  });

  it("strips Markdown syntax in inline/plain contexts while preserving snake_case identifiers", () => {
    assert.equal(
      readableText("# Overview\n\nSee **important** [docs](https://example.com) and `graph_graph_get`."),
      "Overview See important docs and graph_graph_get.",
    );
    assert.equal(
      readableText("This is _emphasized_ and uses `node_type` with ~~old~~ text."),
      "This is emphasized and uses node_type with old text.",
    );
    assert.equal(readableLabel("![diagram](img.png) Architecture"), "diagram Architecture");
  });

  it("leaves plain text untouched", () => {
    assert.equal(readableLabel("Pod"), "Pod");
    assert.equal(readableLabel("Workflow Language"), "Workflow Language");
    assert.equal(readableText("stakwork/strut"), "stakwork/strut");
    assert.equal(readableText("2026-12-12T00:00:00Z"), "2026-12-12T00:00:00Z");
  });

  it("detects body kind as json, html, or markdown", () => {
    assert.equal(detectBodyKind('{"a": 1, "b": "two"}'), "json");
    assert.equal(detectBodyKind('[{"name": "Ada"}]'), "json");
    assert.equal(detectBodyKind("<div><p>Hello</p></div>"), "html");
    assert.equal(detectBodyKind("<!DOCTYPE html><html><body>Hi</body></html>"), "html");
    assert.equal(detectBodyKind("# Concept\n\nSome markdown text."), "markdown");
    assert.equal(detectBodyKind("Plain text with {not json} inside."), "markdown");
  });
});
