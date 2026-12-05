/**
 * "Run the tests" against a REAL browser and strut's real UI (plans/
 * app-journeys.md item 2, "Checked by"; plans/journey-claims.md): the
 * seeded `journeys` workflow on `strut/tasks`, whose own journeys
 * (src/apps/tasks/journeys/) are the worked example, answers each journey's
 * claim with its walkthrough; a deliberately broken journey is refuted at
 * its step. On plain files, as here, nothing is recorded: the statuses are
 * the plays' own (the graph half is src/graph/journey-claims.test.ts).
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
import type { JourneysVerified } from "./runner.js";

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

async function runTests(input: Record<string, unknown>): Promise<JourneysVerified> {
  const r = await strut.run("journeys", input);
  assert.equal(r.status, "success", JSON.stringify(r.error));
  return r.output as JourneysVerified;
}

const dump = (out: JourneysVerified) => JSON.stringify(out.apps, null, 2);

/** A play's walkthrough's frames, read off its manifest in the run's artifacts. */
async function framesOf(url: string | undefined): Promise<Array<{ caption: string; failed?: string }>> {
  const m = /^\/artifacts\/([^/]+)\/(.+)$/.exec(url ?? "");
  assert.ok(m, `a walkthrough in a run's artifacts: ${url}`);
  return (JSON.parse(await readFile(join(root, "data", "artifacts", m[1]!, m[2]!), "utf8")) as { frames: Array<{ caption: string; failed?: string }> }).frames;
}

test("the journeys workflow on Tasks: every journey of the worked example passes, each claim with its walkthrough", { skip }, async () => {
  const names = await journeyFiles(TASKS_DIR);
  assert.ok(names.length >= 3, names.join(", "));
  const out = await runTests({ apps: ["strut/tasks"], mode: "free" });
  assert.equal(out.recorded, false, "plain files keep no claims");
  const [app] = out.apps;
  assert.deepEqual(app!.journeys.map((r) => r.journey), names);
  assert.equal(out.failed, 0, dump(out));
  assert.equal(out.passed, names.length);
  for (const r of app!.journeys) {
    assert.deepEqual([r.status, r.verdict], ["supported", "Every step held."], r.journey);
    assert.ok(r.claim, r.journey);
    const frames = await framesOf(r.walkthrough);
    assert.ok(frames.length >= 2, `${r.journey}: ${frames.length} frames`);
  }
});

test("a deliberately broken journey is refuted at its step, its walkthrough showing where it stopped", { skip }, async () => {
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
  const out = await runTests({ apps: ["broken-app"], mode: "free" });
  assert.equal(out.failed, 1, dump(out));
  const [line] = out.apps[0]!.journeys;
  assert.deepEqual([out.apps[0]!.app, line!.journey, line!.claim, line!.status], ["broken-app", "start", "A person starts from the home page", "refuted"]);
  assert.match(line!.verdict!, /^Stopped at step 3 \(tap\): expected /);
  assert.ok((await framesOf(line!.walkthrough)).at(-1)!.failed, "the last frame shows where it stopped");
});

test("the starter templates' journeys (journeys/home.yaml, `open: .`) pass on a fresh app made from each", { skip }, async () => {
  const templates = join(dirname(new URL(import.meta.url).pathname), "..", "apps", "templates");
  for (const t of ["default", "game"]) {
    const name = `starter-${t}`;
    const dir = join(root, name); // a copy: a build writes dist/ beside the sources
    await cp(join(templates, t), dir, { recursive: true });
    const published = await strut.apps.publish(dir, name, { surface: "person" });
    assert.ok(published.ok, published.ok ? "" : published.errors.join("\n"));
    const out = await runTests({ apps: [name], mode: "free" });
    assert.deepEqual([out.passed, out.failed], [1, 0], dump(out));
  }
});
