import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computePopoverPosition,
  describeSelection,
  diffChangedRanges,
  diffTextNodeLists,
  extractChangedTextSnippets,
  formatEditTime,
  formatPdfSelector,
  hasActiveArtifactEdits,
  injectLiveEditBridge,
  jobArtifactOf,
  LIVE_EDIT_MODE_MESSAGE,
  LIVE_EDIT_SELECT_MESSAGE,
  LIVE_EDIT_UPDATE_MESSAGE,
  LIVE_EDIT_UPDATED_MESSAGE,
  newlyAppliedArtifactEdits,
  parseLiveEditSelectMessage,
  parseLiveEditUpdatedMessage,
  parsePdfPage,
  supportsLiveEdit,
} from "./live-edit.ts";

describe("jobArtifactOf & supportsLiveEdit", () => {
  it("parses local job file paths and rejects peers, runs, apps, and directories", () => {
    assert.deepEqual(jobArtifactOf("/jobs/job-123/files/report.html"), { jobId: "job-123", relPath: "report.html" });
    assert.deepEqual(jobArtifactOf("/jobs/team%2Fj1/files/notes/plan.md?t=abc"), { jobId: "team/j1", relPath: "notes/plan.md" });
    assert.equal(jobArtifactOf("/peers/acme/jobs/job-1/files/report.html"), null);
    assert.equal(jobArtifactOf("/artifacts/run-1/report.html"), null);
    assert.equal(jobArtifactOf("/apps/my-app/v1/files/index.html"), null);
    assert.equal(jobArtifactOf("/jobs/job-1/files/"), null);
    assert.equal(jobArtifactOf("/jobs/job-1/files/dir/"), null);
  });

  it("enables Live Edit only for local job HTML, Markdown, text, and PDF artifacts", () => {
    assert.equal(supportsLiveEdit("/jobs/j1/files/index.html", "html"), true);
    assert.equal(supportsLiveEdit("/jobs/j1/files/notes.md", "markdown"), true);
    assert.equal(supportsLiveEdit("/jobs/j1/files/data.txt", "text"), true);
    assert.equal(supportsLiveEdit("/jobs/j1/files/doc.pdf", "pdf"), true);

    assert.equal(supportsLiveEdit("/jobs/j1/files/shot.png", "image"), false);
    assert.equal(supportsLiveEdit("/jobs/j1/files/clip.mp4", "video"), false);
    assert.equal(supportsLiveEdit("/jobs/j1/files/index.html", "html", true), false);
    assert.equal(supportsLiveEdit("/peers/acme/jobs/j1/files/doc.pdf", "pdf"), false);
    assert.equal(supportsLiveEdit("/artifacts/r1/report.md", "markdown"), false);
  });
});

describe("PDF selectors", () => {
  it("formats normalized rects and parses page numbers", () => {
    assert.equal(
      formatPdfSelector(2, { x: 0.123456, y: 0.25, w: 0.5, h: 0.04 }),
      "pdf:page=2;rect=0.1235,0.25,0.5,0.04",
    );
    assert.equal(formatPdfSelector(1, { x: -0.2, y: 1.5, w: 2, h: 0.1 }), "pdf:page=1;rect=0,1,1,0.1");
    assert.equal(formatPdfSelector(3), "pdf:page=3");
    assert.equal(parsePdfPage("pdf:page=4;rect=0.1,0.2,0.3,0.05"), 4);
    assert.equal(parsePdfPage("pdf:page=1"), 1);
    assert.equal(parsePdfPage("body > h1"), null);
    assert.equal(parsePdfPage(undefined), null);
  });
});

describe("iframe postMessage bridge", () => {
  it("injects base href inside head and bridge script before </body>", () => {
    const html = "<!DOCTYPE html><html><head><title>Demo</title></head><body><h1>Hi</h1></body></html>";
    const out = injectLiveEditBridge(html, "https://example.test/jobs/j1/files/", { textEnabled: true, pickObject: false });
    assert.ok(out.includes('<base href="https://example.test/jobs/j1/files/">'));
    assert.ok(out.indexOf("<base") > out.indexOf("<head>") && out.indexOf("<base") < out.indexOf("</head>"));
    assert.ok(out.includes(LIVE_EDIT_MODE_MESSAGE));
    assert.ok(out.includes(LIVE_EDIT_SELECT_MESSAGE));
    assert.ok(out.indexOf(LIVE_EDIT_SELECT_MESSAGE) < out.indexOf("</body>"));
  });

  it("does not duplicate an existing <base> tag", () => {
    const html = '<html><head><base href="/custom/"></head><body><p>Hi</p></body></html>';
    const out = injectLiveEditBridge(html, "https://example.test/jobs/j1/files/");
    assert.equal(out.match(/<base/gi)?.length, 1);
    assert.ok(out.includes('href="/custom/"'));
  });

  it("parses valid select messages and rejects malformed or unrelated ones", () => {
    const parsed = parseLiveEditSelectMessage({
      type: LIVE_EDIT_SELECT_MESSAGE,
      targetKind: "text",
      quote: "  Revenue grew 20%  ",
      selector: "body > p:nth-of-type(2)",
      rect: { top: 40, left: 20, width: 140, height: 18 },
    });
    assert.deepEqual(parsed, {
      targetKind: "text",
      quote: "Revenue grew 20%",
      selector: "body > p:nth-of-type(2)",
      rect: { top: 40, left: 20, width: 140, height: 18 },
    });

    const el = parseLiveEditSelectMessage({
      type: LIVE_EDIT_SELECT_MESSAGE,
      targetKind: "element",
      quote: "Sales chart",
      selector: "#chart-1",
      tagName: "SVG",
      rect: { top: 10, left: 10, width: 300, height: 200 },
    });
    assert.equal(el?.tagName, "svg");
    assert.equal(el?.targetKind, "element");

    assert.equal(parseLiveEditSelectMessage({ type: "other" }), null);
    assert.equal(parseLiveEditSelectMessage({ type: LIVE_EDIT_SELECT_MESSAGE, targetKind: "text", quote: "   ", selector: "p", rect: { top: 0, left: 0, width: 1, height: 1 } }), null);
    assert.equal(parseLiveEditSelectMessage(null), null);
  });
});

describe("popover positioning & formatting", () => {
  it("places popover below selection when room exists and flips above near bottom", () => {
    const below = computePopoverPosition(
      { top: 100, left: 200, width: 80, height: 20 },
      { width: 800, height: 600, scrollTop: 0, scrollLeft: 0 },
      { width: 320, height: 180 },
    );
    assert.equal(below.top, 128);
    assert.ok(below.left >= 12 && below.left <= 800 - 320 - 12);

    const above = computePopoverPosition(
      { top: 520, left: 750, width: 40, height: 20 },
      { width: 800, height: 600, scrollTop: 0, scrollLeft: 0 },
      { width: 320, height: 180 },
    );
    assert.equal(above.top, 520 - 180 - 8);
    assert.equal(above.left, 800 - 320 - 12);
  });

  it("formats selection previews and edit timestamps", () => {
    assert.equal(
      describeSelection({ targetKind: "text", quote: "Q3 margin", selector: "pdf:page=2;rect=0.1,0.2,0.3,0.04" }),
      'Page 2 · "Q3 margin"',
    );
    assert.equal(
      describeSelection({ targetKind: "element", quote: "Sales table", selector: "table", tagName: "table" }),
      '<table> — "Sales table"',
    );
    const now = Date.parse("2026-12-27T15:00:00Z");
    assert.equal(formatEditTime("2026-12-27T14:59:40Z", now), "just now");
    assert.equal(formatEditTime("2026-12-27T14:55:00Z", now), "5m ago");
    assert.equal(formatEditTime("2026-12-27T12:00:00Z", now), "3h ago");
    assert.equal(formatEditTime("2026-12-20T12:00:00Z", now), "Dec 20");
  });
});

describe("live reload change detection", () => {
  it("detects active edits and newly applied transitions in seq order", () => {
    const initial = [
      { editId: "e1", seq: 1, status: "applied" as const, appliedAt: "2026-12-27T14:00:00Z" },
      { editId: "e2", seq: 2, status: "in_progress" as const },
      { editId: "e3", seq: 3, status: "pending" as const },
    ];
    assert.equal(hasActiveArtifactEdits(initial), true);
    assert.deepEqual(newlyAppliedArtifactEdits(initial, initial), []);

    const afterSecond = [
      initial[0]!,
      { editId: "e2", seq: 2, status: "applied" as const, appliedAt: "2026-12-27T14:01:00Z" },
      { editId: "e3", seq: 3, status: "in_progress" as const },
    ];
    assert.equal(hasActiveArtifactEdits(afterSecond), true);
    assert.deepEqual(
      newlyAppliedArtifactEdits(initial, afterSecond).map((e) => e.editId),
      ["e2"],
    );

    const allDone = [
      initial[0]!,
      afterSecond[1]!,
      { editId: "e3", seq: 3, status: "failed" as const },
    ];
    assert.equal(hasActiveArtifactEdits(allDone), false);
    assert.deepEqual(newlyAppliedArtifactEdits(afterSecond, allDone), []);
  });
});

describe("in-place update bridge & diff highlighting", () => {
  it("tags the injected bridge script and supports update + fallback init messages", () => {
    const html = "<!DOCTYPE html><html><head><title>Demo</title></head><body><p>Hello</p></body></html>";
    const out = injectLiveEditBridge(html, "https://example.test/jobs/j1/files/", {
      textEnabled: true,
      pickObject: false,
      initialScroll: { x: 0, y: 420 },
      initialHighlight: { selector: "#section-2", texts: ["Updated revenue"] },
    });
    assert.ok(out.includes('data-strut-live-edit-bridge="1"'));
    assert.ok(out.includes(LIVE_EDIT_UPDATE_MESSAGE));
    assert.ok(out.includes(LIVE_EDIT_UPDATED_MESSAGE));
    assert.ok(out.includes('"y":420'));
    assert.ok(out.includes('"Updated revenue"'));
  });

  it("parses valid updated ack messages and rejects unrelated ones", () => {
    assert.deepEqual(
      parseLiveEditUpdatedMessage({
        type: LIVE_EDIT_UPDATED_MESSAGE,
        editId: "e1",
        highlightedCount: 2,
        scrollX: 10,
        scrollY: 350,
      }),
      { editId: "e1", highlightedCount: 2, scrollX: 10, scrollY: 350 },
    );
    assert.deepEqual(
      parseLiveEditUpdatedMessage({
        type: LIVE_EDIT_UPDATED_MESSAGE,
        highlightedCount: 0,
        scrollX: 0,
        scrollY: 120,
        needsReload: true,
      }),
      { highlightedCount: 0, scrollX: 0, scrollY: 120, needsReload: true },
    );
    assert.equal(parseLiveEditUpdatedMessage({ type: "other" }), null);
    assert.equal(parseLiveEditUpdatedMessage(null), null);
  });

  it("diffs single-line and multi-line text into changed ranges", () => {
    const prev = "Revenue grew 20% in Q3.";
    const next = "Revenue grew 35% in Q3.";
    const ranges = diffChangedRanges(prev, next);
    assert.deepEqual(
      ranges.map(([s, e]) => next.slice(s, e)),
      ["35%"],
    );

    const expanded = "Revenue grew 35% in Q3 with strong enterprise demand.";
    const expRanges = diffChangedRanges(prev, expanded);
    assert.deepEqual(
      expRanges.map(([s, e]) => expanded.slice(s, e)),
      ["35% in Q3 with strong enterprise demand."],
    );

    const multiPrev = "Line 1\nOld metric: 10\nLine 3";
    const multiNext = "Line 1\nOld metric: 42\nAdded note\nLine 3";
    const multiRanges = diffChangedRanges(multiPrev, multiNext);
    assert.deepEqual(
      multiRanges.map(([s, e]) => multiNext.slice(s, e)),
      ["42", "Added note"],
    );

    assert.deepEqual(diffChangedRanges("same", "same"), []);
    assert.deepEqual(diffChangedRanges("Hello world", "Hello"), []);
  });

  it("diffs rendered text node lists without highlighting shifted unchanged nodes", () => {
    const prev = ["Heading", "Intro paragraph.", "Footer note."];
    const next = ["Heading", "Intro paragraph.", "Brand new callout.", "Footer note."];
    const diff = diffTextNodeLists(prev, next);
    assert.deepEqual([...diff.keys()], [2]);
    assert.deepEqual(
      diff.get(2)!.map(([s, e]) => next[2]!.slice(s, e)),
      ["Brand new callout."],
    );

    const editedNext = ["Heading", "Updated intro paragraph.", "Footer note."];
    const editDiff = diffTextNodeLists(prev, editedNext);
    assert.deepEqual([...editDiff.keys()], [1]);
    assert.deepEqual(
      editDiff.get(1)!.map(([s, e]) => editedNext[1]!.slice(s, e)),
      ["Updated intro"],
    );
  });

  it("extracts short changed text snippets for fallback highlights", () => {
    const snippets = extractChangedTextSnippets("<p>Old value</p>", "<p>New value</p>");
    assert.deepEqual(snippets, ["New"]);
  });
});
