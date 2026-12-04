/**
 * "Run the tests" against a REAL browser and strut's real UI (plans/
 * app-journeys.md item 2, "Checked by"): the seeded `journeys` workflow on
 * `strut/tasks`, whose own journeys (src/apps/tasks/journeys/) are the
 * worked example, gives a report with a line per journey and its frames;
 * a deliberately broken journey shows both choices.
 *
 * Skipped unless STRUT_TEST_JOURNEYS=1; needs the UI built and a browser,
 * as journeys.live.test.ts says.
 *
 *   STRUT_TEST_JOURNEYS=1 npm run test:journeys
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { BrowserService } from "../browser/service.js";
import { journeyFiles } from "./runner.js";
import { TASKS_DIR } from "../apps/tasks-seed.js";
import type { JourneysReport } from "./report.js";

const WEB_DIST = join(dirname(new URL(import.meta.url).pathname), "..", "..", "web", "dist");
const skip = process.env["STRUT_TEST_JOURNEYS"] !== "1" ? "STRUT_TEST_JOURNEYS is not 1" : !existsSync(join(WEB_DIST, "index.html")) ? "the UI is not built (cd web && npm run build)" : false;

let root: string;
let strut: Strut;
let browser: BrowserService;

before(async () => {
  if (skip) return;
  root = await mkdtemp(join(tmpdir(), "strut-journeys-tasks-"));
  browser = new BrowserService({
    wsUrl: process.env["BROWSER_WS_URL"] || undefined,
    wsPath: process.env["BROWSER_WS_PATH"] || undefined,
    executablePath: process.env["BROWSER_EXECUTABLE"] || undefined,
  });
  strut = await createStrut({
    workspace: new WorkspaceManager(join(root, "ws")),
    dataDir: join(root, "data"),
    services: { browser },
    store: new MemoryRunStore(),
    kit: await kitForTests(),
    webDist: WEB_DIST,
    scheduler: false,
    enableMcp: true,
    enableChat: false,
    autoResume: false,
    job: false,
    orchestrator: false,
    builder: false,
    jamie: false,
    knowledge: false,
    browserWorkflows: false,
    privacyWorkflows: false,
    mediaWorkflows: false,
  });
});

after(async () => {
  if (skip) return;
  await strut?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  if (process.env["STRUT_TEST_JOURNEYS_KEEP"] === "1") console.log(`[journeys] kept ${root}`);
  else await rm(root, { recursive: true, force: true });
});

async function runTests(input: Record<string, unknown>): Promise<{ out: JourneysReport; runId: string }> {
  const r = await strut.run("journeys", input);
  assert.equal(r.status, "success", JSON.stringify(r.error));
  return { out: r.output as JourneysReport, runId: r.runId };
}

const dump = (out: JourneysReport) => JSON.stringify(out.results.map(({ frames: _f, ...x }) => x), null, 2);

test("the journeys workflow on Tasks: every journey of the worked example passes, with a report line and frames each", { skip }, async () => {
  const names = await journeyFiles(TASKS_DIR);
  assert.ok(names.length >= 3, names.join(", "));
  const { out, runId } = await runTests({ apps: ["strut/tasks"], mode: "free" });
  assert.deepEqual(out.results.map((r) => r.journey), names);
  assert.equal(out.failed, 0, dump(out));
  assert.equal(out.passed, names.length);
  for (const r of out.results) assert.ok(r.frames.length >= 2, `${r.journey}: ${r.frames.length} frames`);
  assert.equal(out.report, "journeys-report/index.html");
  const html = await readFile(join(root, "data", "artifacts", runId, "journeys-report", "index.html"), "utf8");
  for (const n of names) assert.ok(html.includes(`strut/tasks · ${n}`), n);
  const json = JSON.parse(await readFile(join(root, "data", "artifacts", runId, "journeys-report", "report.json"), "utf8")) as JourneysReport;
  assert.equal(json.passed, names.length);
});

test("a deliberately broken journey fails at its step with both choices in the report", { skip }, async () => {
  const dir = join(root, "broken");
  const files: Record<string, string> = {
    "app.yaml": "title: Broken\nicon: bug\ngrants:\n  workflows: []\n  steps: []\n",
    "src/App.tsx": "export default function App() { return <main className=\"p-6\"><h1>Hello</h1><button>Start</button></main>; }\n",
    "journeys/start.yaml": "claim: A person starts from the home page\nsteps:\n  - open: broken-app\n  - expect: { text: [Hello] }\n  - tap: Begin\n",
  };
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(dir, dirname(rel)), { recursive: true });
    await writeFile(join(dir, rel), body);
  }
  const published = await strut.apps.publish(dir, "broken-app", { surface: "person" });
  assert.ok(published.ok, published.ok ? "" : published.errors.join("\n"));
  const { out, runId } = await runTests({ apps: ["broken-app"], mode: "free" });
  assert.equal(out.failed, 1, dump(out));
  const [line] = out.results;
  assert.deepEqual([line!.app, line!.failed!.step, line!.failed!.verb, line!.choices], ["broken-app", 3, "tap", ["fix-app", "update-test"]]);
  assert.ok(line!.frames.at(-1)!.failed, "the last frame shows where it stopped");
  const html = await readFile(join(root, "data", "artifacts", runId, "journeys-report", "index.html"), "utf8");
  assert.match(html, /Fix the app/);
  assert.match(html, /Update the test/);
  assert.match(html, /journeys\/start\.yaml/);
});

test("the starter templates' journeys (journeys/home.yaml, `open: .`) pass on a fresh app made from each", { skip }, async () => {
  const templates = join(dirname(new URL(import.meta.url).pathname), "..", "apps", "templates");
  for (const t of ["default", "game"]) {
    const name = `starter-${t}`;
    const dir = join(root, name); // a copy: a build writes dist/ beside the sources
    await cp(join(templates, t), dir, { recursive: true });
    const published = await strut.apps.publish(dir, name, { surface: "person" });
    assert.ok(published.ok, published.ok ? "" : published.errors.join("\n"));
    const { out } = await runTests({ apps: [name], mode: "free" });
    assert.deepEqual([out.passed, out.failed], [1, 0], dump(out));
  }
});
