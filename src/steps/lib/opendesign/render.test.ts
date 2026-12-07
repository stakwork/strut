import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import renderStep from "./render.js";
import { BoardDataSchema, renderBoardHtml } from "./_render.js";
import { SHELL_CSS, SHELL_JS } from "./_shell.js";
import { PEEL_FIXTURE_BOARD } from "./_peel-fixture.js";
import { createRegistry } from "../../registry.js";
import { jobWorkflowYaml } from "../../../job-seed.js";
import { jobRoot } from "../../../jobs.js";
import type { StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

describe("OpenDesign schema and HTML renderer", () => {
  it("validates the Peel-style fixture board (matrix + frame pages)", () => {
    const parsed = BoardDataSchema.parse(PEEL_FIXTURE_BOARD);
    assert.equal(parsed.title, "Peel floating call pill");
    assert.equal(parsed.theme, "dark");
    assert.equal(parsed.pages.length, 2);
    assert.equal(parsed.pages[0]!.artboards[0]!.kind, "matrix");
    assert.equal(parsed.pages[1]!.artboards[0]!.kind, "frame");
  });

  it("rejects invalid BoardData inputs with clear errors", () => {
    assert.throws(() => BoardDataSchema.parse({ title: "", pages: [] }));
    assert.throws(() =>
      BoardDataSchema.parse({
        title: "Empty",
        pages: [{ id: "p1", name: "P1", artboards: [] }],
      }),
    );
    assert.throws(() =>
      BoardDataSchema.parse({
        title: "Bad frame",
        pages: [
          {
            id: "p1",
            name: "P1",
            artboards: [{ kind: "frame", id: "f1", title: "Too small", width: 20, height: 20, html: "<div/>" }],
          },
        ],
      }),
    );
  });

  it("produces zero-network HTML with embedded JSON and safely escaped </script> tags", () => {
    assert.doesNotMatch(SHELL_CSS, /https?:\/\//i, "shell CSS has no external network URLs");
    // Allow SVG xmlns="http://www.w3.org/2000/svg" only; no other external URLs
    const jsWithoutSvgNs = SHELL_JS.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "");
    assert.doesNotMatch(jsWithoutSvgNs, /https?:\/\//i, "shell JS has no external network URLs");

    const tricky = {
      title: "Escape <test>",
      theme: "dark" as const,
      pages: [
        {
          id: "p1",
          name: "Page 1",
          artboards: [
            {
              kind: "frame" as const,
              id: "f1",
              title: "With script",
              width: 320,
              height: 200,
              html: "<div>Hello</div><script>window.x = '</script>';</script>",
            },
          ],
        },
      ],
    };

    const html = renderBoardHtml(tricky);
    assert.ok(html.startsWith("<!doctype html>"));
    assert.ok(html.includes("<title>Escape &lt;test&gt;</title>"));
    const match = /<script type="application\/json" id="opendesign-data">([\s\S]*?)<\/script>/.exec(html);
    assert.ok(match, "embedded opendesign-data script tag present");
    assert.ok(!match[1]!.includes("</script>"), "raw </script> must not appear inside JSON script tag");
    const roundTripped = JSON.parse(match[1]!);
    assert.equal(roundTripped.title, "Escape <test>");
    assert.equal(roundTripped.pages[0].artboards[0].html, tricky.pages[0].artboards[0].html);
  });
});

describe("opendesign/render step", () => {
  let dataDir: string;
  let ctx: StepContext<StrutCapabilities>;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "strut-opendesign-"));
    ctx = {
      runId: "run-1",
      job: "job-od-test",
      services: { dataDir } as StrutCapabilities,
      registry: {},
      emit: () => {},
    } as unknown as StepContext<StrutCapabilities>;
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it("renders inline data into board.html and board.json in the job directory", async () => {
    const res = await renderStep.run({ data: PEEL_FIXTURE_BOARD }, ctx);
    assert.equal(res.htmlPath, "board.html");
    assert.equal(res.dataPath, "board.json");
    assert.equal(res.pages, 2);
    assert.equal(res.artboards, 3);
    assert.ok(res.bytes > 10000);

    const root = jobRoot(dataDir, "job-od-test");
    const html = await readFile(join(root, "board.html"), "utf8");
    const json = JSON.parse(await readFile(join(root, "board.json"), "utf8"));
    assert.ok(html.includes("Peel floating call pill"));
    assert.equal(json.title, "Peel floating call pill");
    assert.equal(json.pages.length, 2);
  });

  it("reads from dataPath in a subdirectory and writes board.html beside it", async () => {
    const root = jobRoot(dataDir, "job-od-test");
    await mkdir(join(root, "boards", "call-pill"), { recursive: true });
    await writeFile(join(root, "boards", "call-pill", "board.json"), JSON.stringify(PEEL_FIXTURE_BOARD), "utf8");

    const res = await renderStep.run({ dataPath: "boards/call-pill/board.json" }, ctx);
    assert.equal(res.htmlPath, "boards/call-pill/board.html");
    assert.equal(res.dataPath, "boards/call-pill/board.json");
    const html = await readFile(join(root, "boards/call-pill/board.html"), "utf8");
    assert.ok(html.includes("Window, sidebar card, floating bar: one design"));
  });

  it("rejects missing data/dataPath and path traversal", async () => {
    await assert.rejects(() => renderStep.run({}, ctx), /provide either/);
    await assert.rejects(
      () => renderStep.run({ data: PEEL_FIXTURE_BOARD, outPath: "../escape.html" }, ctx),
      /invalid path/,
    );
  });

  it("is auto-discovered in the lib registry and granted in src/workflows/job.yaml", async () => {
    const registry = await createRegistry([]);
    assert.ok(registry["opendesign/render"], "opendesign/render should be registered");
    const yaml = await jobWorkflowYaml();
    assert.ok(yaml.includes("- opendesign/render"), "job.yaml should grant opendesign/render");
  });
});
