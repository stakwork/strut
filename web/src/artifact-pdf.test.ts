import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  artifactTitle,
  capturePlan,
  chunkIndexOf,
  injectSnapshotScript,
  markdownHeading,
  pageHeightPx,
  pageRanges,
  parseSnapshotMessage,
  pdfFilename,
  pdfModeOf,
  SNAPSHOT_MESSAGE,
  supportsPdf,
} from "./artifact-pdf.ts";

describe("pdfModeOf & supportsPdf", () => {
  it("maps convertible kinds to their PDF mode", () => {
    assert.equal(pdfModeOf("markdown"), "markdown");
    assert.equal(pdfModeOf("text"), "text");
    assert.equal(pdfModeOf("image"), "image");
    assert.equal(pdfModeOf("html"), "html");
    assert.equal(supportsPdf("markdown"), true);
    assert.equal(supportsPdf("html"), true);
  });

  it("returns null for kinds that have no PDF export", () => {
    for (const kind of ["pdf", "video", "audio", "walkthrough", "directory", null] as const) {
      assert.equal(pdfModeOf(kind), null);
      assert.equal(supportsPdf(kind), false);
    }
  });
});

describe("pdfFilename", () => {
  it("sanitizes unsafe characters and ensures a single .pdf extension", () => {
    assert.equal(pdfFilename("OpenMower Snow Variants / ROS 2"), "OpenMower Snow Variants - ROS 2.pdf");
    assert.equal(pdfFilename("report.pdf"), "report.pdf");
    assert.equal(pdfFilename("report.PDF"), "report.pdf");
    assert.equal(pdfFilename("   "), "artifact.pdf");
    assert.equal(pdfFilename(".pdf"), "artifact.pdf");
  });
});

describe("markdownHeading", () => {
  it("extracts a leading H1 and strips inline formatting", () => {
    assert.equal(markdownHeading("# **OpenMower** `Snow` Variants\n\nBody"), "OpenMower Snow Variants");
    assert.equal(markdownHeading("\n\n# [Report](https://example.com) ##\n"), "Report");
    assert.equal(markdownHeading("## Not an H1\n# Later"), null);
    assert.equal(markdownHeading("Paragraph first\n# Heading"), null);
    assert.equal(markdownHeading(null), null);
  });
});

describe("artifactTitle", () => {
  it("prefers explicit title, then walkthrough title, then markdown H1, then basename", () => {
    const p = "/jobs/a0889b52-1659-4a04-816b-055a933ab7ca/files/openmower-snow-and-ros.md";
    assert.equal(artifactTitle(p, { title: "OpenMower Snow Variants", kind: "markdown", text: "# Other" }), "OpenMower Snow Variants");
    assert.equal(artifactTitle(p, { kind: "walkthrough", walkthroughTitle: "Sign-in flow" }), "Sign-in flow");
    assert.equal(artifactTitle(p, { kind: "markdown", text: "# OpenMower Snow Variants\n\nShort answer" }), "OpenMower Snow Variants");
    assert.equal(artifactTitle(p, { kind: "markdown", text: "No heading here" }), "openmower-snow-and-ros.md");
    assert.equal(artifactTitle("/jobs/j1/files/sub/dir/"), "dir");
    assert.equal(artifactTitle("/jobs/j1/files/my%20report.txt"), "my report.txt");
  });
});

describe("HTML -> PDF layout & snapshot bridge", () => {
  it("cuts a tall page into A4 ranges and canvas-sized chunks", () => {
    const step = pageHeightPx(1024);
    const pages = pageRanges(step * 2.5, 1024);
    assert.equal(pages.length, 3);
    assert.equal(pages[0]!.top, 0);
    assert.ok(Math.abs(pages[2]!.height - step * 0.5) < 1);

    const plan = capturePlan(step * 3, 1024);
    assert.equal(plan.scale, 2);
    assert.ok(plan.chunks.length >= 1);
    assert.equal(chunkIndexOf(plan, pages[0]!), 0);
  });

  it("drops to 1.5x scale for very long pages (> 20 pages)", () => {
    const step = pageHeightPx(1024);
    const plan = capturePlan(step * 25, 1024);
    assert.equal(plan.scale, 1.5);
  });

  it("validates snapshot messages by type and nonce", () => {
    assert.deepEqual(
      parseSnapshotMessage({ type: SNAPSHOT_MESSAGE, nonce: "n1", html: "<!DOCTYPE html><html></html>", width: 1024, height: 900 }, "n1"),
      { html: "<!DOCTYPE html><html></html>", width: 1024, height: 900 },
    );
    assert.equal(parseSnapshotMessage({ type: SNAPSHOT_MESSAGE, nonce: "wrong", html: "<html></html>" }, "n1"), null);
    assert.equal(parseSnapshotMessage({ type: "other", nonce: "n1", html: "<html></html>" }, "n1"), null);
    assert.equal(parseSnapshotMessage(null, "n1"), null);
  });

  it("injects storage shim before first script and snapshot script before </body>", () => {
    const out = injectSnapshotScript("<html><body><script>window.x=1</script></body></html>", "abc");
    const shimIdx = out.indexOf("localStorage");
    const userScriptIdx = out.indexOf("window.x=1");
    const snapIdx = out.indexOf(SNAPSHOT_MESSAGE);
    const bodyEndIdx = out.indexOf("</body>");
    assert.ok(shimIdx > 0 && shimIdx < userScriptIdx);
    assert.ok(snapIdx > userScriptIdx && snapIdx < bodyEndIdx);
  });
});
