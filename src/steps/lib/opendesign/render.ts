import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { jobFilePath, jobRoot } from "../../../jobs.js";
import { BoardDataSchema, renderBoardHtml } from "./_render.js";

const EXAMPLE = `- id: render_board
  type: opendesign/render
  config:
    dataPath: board.json
    outPath: board.html`;

type Ctx = StepContext<StrutCapabilities>;

function dataDirOf(ctx: Ctx): string {
  return ctx.services?.dataDir ?? join(tmpdir(), "strut");
}

async function normalizeOwnPath(ctx: Ctx, raw: string): Promise<string> {
  const cleaned = raw.trim();
  if (!cleaned) throw new Error("opendesign/render: path must not be empty");
  if (isAbsolute(cleaned)) {
    const root = ctx.job
      ? jobRoot(dataDirOf(ctx), ctx.job)
      : await ctx.services?.artifacts?.dir(ctx.runId);
    if (!root) throw new Error("opendesign/render: no job or artifacts directory available");
    const rel = relative(root, cleaned);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`opendesign/render: ${cleaned} is outside this run's directory (${root})`);
    }
    return rel.split(sep).join("/");
  }
  const rel = posix.normalize(cleaned.replace(/\\/g, "/")).replace(/^\.?\/+/, "");
  if (!rel || rel === "." || rel.startsWith("..") || rel.includes("/../")) {
    throw new Error(`opendesign/render: invalid path "${raw}"`);
  }
  return rel;
}

async function readRunFile(ctx: Ctx, relPath: string): Promise<string> {
  if (ctx.job) {
    const abs = jobFilePath(jobRoot(dataDirOf(ctx), ctx.job), relPath);
    try {
      return await readFile(abs, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new Error(`opendesign/render: file not found "${relPath}" in job ${ctx.job}`);
      }
      throw err;
    }
  }
  const artifacts = ctx.services?.artifacts;
  if (!artifacts) throw new Error("opendesign/render: this run has no job and no artifacts capability");
  try {
    const bytes = await artifacts.read(ctx.runId, relPath);
    return Buffer.from(bytes).toString("utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(`opendesign/render: file not found "${relPath}" in run ${ctx.runId}`);
    }
    throw err;
  }
}

async function writeRunFile(ctx: Ctx, relPath: string, content: string): Promise<void> {
  if (ctx.job) {
    const abs = jobFilePath(jobRoot(dataDirOf(ctx), ctx.job), relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
    return;
  }
  const artifacts = ctx.services?.artifacts;
  if (!artifacts) throw new Error("opendesign/render: this run has no job and no artifacts capability");
  await artifacts.write(ctx.runId, relPath, content);
}

export default defineStep({
  type: "opendesign/render",
  effect: "write",
  description:
    `Render an OpenDesign interactive HTML design board from BoardData JSON. ` +
    `Pass either inline \`data\` or \`dataPath\` (relative to the job directory, e.g. \`board.json\` or \`boards/call-pill/board.json\`). ` +
    `Validates BoardData with Zod, injects it into the prebuilt zero-network OpenDesign canvas shell (pan/zoom, top bar, matrix & frame artboards, element selection, comment pins, Ask Jamie bridge), and writes both \`board.html\` (with embedded JSON) and normalized \`board.json\` beside it. ` +
    `List the resulting \`htmlPath\` in the job's \`artifacts\` as \`{ id: "design-board", kind: "html", title: data.title, path: htmlPath }\`. Output: { htmlPath, dataPath, pages, artboards, bytes }\n\n${EXAMPLE}`,
  input: z.object({
    data: BoardDataSchema.optional().describe("Inline BoardData object to validate and render."),
    dataPath: z.string().min(1).optional().describe("Path to a board.json file relative to the job directory (e.g. board.json or boards/call-pill/board.json)."),
    outPath: z.string().min(1).optional().describe("Output HTML path relative to the job directory. Defaults to board.html (or board.html beside dataPath)."),
  }),
  output: z.object({
    htmlPath: z.string(),
    dataPath: z.string(),
    pages: z.number(),
    artboards: z.number(),
    bytes: z.number(),
  }),
  async run(cfg, ctx: Ctx) {
    if (!cfg.data && !cfg.dataPath) {
      throw new Error("opendesign/render: provide either `data` or `dataPath`");
    }

    let rawData: unknown = cfg.data;
    let resolvedDataPath: string | undefined;

    if (cfg.dataPath) {
      resolvedDataPath = await normalizeOwnPath(ctx, cfg.dataPath);
      if (!rawData) {
        const text = await readRunFile(ctx, resolvedDataPath);
        try {
          rawData = JSON.parse(text);
        } catch (err) {
          throw new Error(`opendesign/render: invalid JSON in "${resolvedDataPath}": ${(err as Error).message}`);
        }
      }
    }

    const parsed = BoardDataSchema.safeParse(rawData);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      throw new Error(`opendesign/render: invalid BoardData — ${issues}`);
    }
    const board = parsed.data;

    let htmlPath: string;
    if (cfg.outPath) {
      htmlPath = await normalizeOwnPath(ctx, cfg.outPath);
    } else if (resolvedDataPath) {
      const dir = posix.dirname(resolvedDataPath);
      htmlPath = dir === "." ? "board.html" : posix.join(dir, "board.html");
    } else {
      htmlPath = "board.html";
    }

    const htmlDir = posix.dirname(htmlPath);
    const outDataPath =
      resolvedDataPath && posix.dirname(resolvedDataPath) === htmlDir
        ? resolvedDataPath
        : htmlDir === "."
          ? "board.json"
          : posix.join(htmlDir, "board.json");

    const html = renderBoardHtml(board);
    const normalizedJson = JSON.stringify(board, null, 2) + "\n";

    await writeRunFile(ctx, htmlPath, html);
    await writeRunFile(ctx, outDataPath, normalizedJson);

    const artboards = board.pages.reduce((sum, p) => sum + p.artboards.length, 0);

    return {
      htmlPath,
      dataPath: outDataPath,
      pages: board.pages.length,
      artboards,
      bytes: Buffer.byteLength(html, "utf8"),
    };
  },
});
