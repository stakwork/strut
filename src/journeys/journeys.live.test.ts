/**
 * `app/journey` against a REAL browser and strut's real UI (plans/
 * app-journeys.md item 1, "Checked by"): two fixture apps — a launcher that
 * opens a camera app as the page — and one journey kept with the launcher.
 * It shoots two fixture photos through the host's own camera sheet (the
 * fake camera), saves them through a workflow, goes back with the host's
 * Back and checks the workflow's runs, passing in free mode on a throwaway
 * copy of this strut. Then a broken camera app fails at the right step, with
 * a walkthrough whose last frame shows where it stopped.
 *
 * Skipped unless STRUT_TEST_JOURNEYS=1; needs the UI built (`cd web && npm
 * run build`) and a browser: the local Chrome by default, BROWSER_EXECUTABLE,
 * or a Playwright server through BROWSER_WS_URL + BROWSER_WS_PATH.
 *
 *   STRUT_TEST_JOURNEYS=1 npm run test:journeys
 *
 * STRUT_TEST_JOURNEYS_KEEP=1 keeps the temp directory, walkthroughs and all.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { BrowserService } from "../browser/service.js";
import type { JourneyCalls } from "./calls.js";
import type { JourneyResult } from "./runner.js";

const WEB_DIST = join(dirname(new URL(import.meta.url).pathname), "..", "..", "web", "dist");
const skip = process.env["STRUT_TEST_JOURNEYS"] !== "1" ? "STRUT_TEST_JOURNEYS is not 1" : !existsSync(join(WEB_DIST, "index.html")) ? "the UI is not built (cd web && npm run build)" : false;

const LAUNCHER = `import { appLink, useHost } from "@strut/kit";
export default function App() {
  const host = useHost();
  return <main className="p-6"><h1>Launcher</h1>
    <button onClick={() => host.openLink(appLink("journey-camera", { from: "launcher" }, { open: "page" }))}>Scan</button></main>;
}`;

const camera = (label: string) => `import { useCamera, useLaunch } from "@strut/kit";
import { useState } from "react";
export default function App() {
  const camera = useCamera();
  const save = useLaunch("count-photos");
  const [said, setSaid] = useState("Ready");
  const take = async () => {
    let n = 0;
    for (let i = 0; i < 2; i++) if (await camera.capture({ review: false })) n++;
    await save.launch({ photos: n });
    setSaid("Saved " + n + " photos");
  };
  return <main className="p-6"><h1>Camera</h1><p>{said}</p><button onClick={take}>${label}</button></main>;
}`;

const COUNT = `name: count-photos
steps:
  - id: out
    type: pack
    config:
      photos: "{{ input.photos }}"
`;

const JOURNEY = `claim: A person opens the camera from the launcher, takes two photos, saves them and comes back
viewport: phone
fakes:
  camera: [fixtures/page-1.jpg, fixtures/page-2.jpg]
steps:
  - open: journey-launcher
  - tap: Scan
  - expect: { app: journey-camera, text: [Ready] }
  - tap: Take 2 photos
  - shoot: 2
  - expect: { text: [Saved 2 photos] }
  - check: { step: run/list, config: { workflow: count-photos }, expect: { "0.status": success } }
  - back: host
  - expect: { app: journey-launcher, text: [Launcher] }
  - judge: The launcher is shown again
`;

let root: string;
let strut: Strut;
let browser: BrowserService;

before(async () => {
  if (skip) return;
  root = await mkdtemp(join(tmpdir(), "strut-journeys-live-"));
  const workspace = new WorkspaceManager(join(root, "ws"));
  browser = new BrowserService({
    wsUrl: process.env["BROWSER_WS_URL"] || undefined,
    wsPath: process.env["BROWSER_WS_PATH"] || undefined,
    executablePath: process.env["BROWSER_EXECUTABLE"] || undefined,
  });
  strut = await createStrut({
    workspace,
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
  await workspace.publishWorkflowByContent("count-photos", COUNT);
  const sharp = (await import("sharp")).default;
  const photo = (r: number) => sharp({ create: { width: 600, height: 800, channels: 3, background: { r, g: 120, b: 80 } } }).jpeg().toBuffer();
  await publish("journey-camera", { "app.yaml": cameraManifest, "src/App.tsx": camera("Take 2 photos") });
  await publish("journey-launcher", {
    "app.yaml": "title: Launcher\nicon: rocket\ngrants:\n  workflows: []\n  steps: []\n",
    "src/App.tsx": LAUNCHER,
    "journeys/scan-and-back.yaml": JOURNEY,
    "journeys/fixtures/page-1.jpg": await photo(40),
    "journeys/fixtures/page-2.jpg": await photo(200),
  });
});

after(async () => {
  if (skip) return;
  await strut?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  // STRUT_TEST_JOURNEYS_KEEP=1 keeps the walkthroughs to look at.
  if (process.env["STRUT_TEST_JOURNEYS_KEEP"] === "1") console.log(`[journeys] kept ${root}`);
  else await rm(root, { recursive: true, force: true });
});

const cameraManifest = "title: Camera\nicon: camera\npermissions: [camera]\ngrants:\n  workflows: [count-photos]\n  steps: []\n";

async function publish(name: string, files: Record<string, string | Buffer>): Promise<void> {
  const dir = await mkdtemp(join(root, "src-"));
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(dir, dirname(rel)), { recursive: true });
    await writeFile(join(dir, rel), body);
  }
  const r = await strut.apps.publish(dir, name, { surface: "person" });
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
}

async function play(): Promise<JourneyResult> {
  const res = await strut.app.request("/steps/app/journey/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config: { app: "journey-launcher", mode: "free" } }),
  });
  const out = (await res.json()) as { status: string; output?: { results: JourneyResult[] }; error?: unknown };
  assert.equal(out.status, "success", JSON.stringify(out.error));
  assert.equal(out.output!.results.length, 1);
  return out.output!.results[0]!;
}

async function manifestOf(r: JourneyResult): Promise<{ frames: Array<{ caption: string; file: string; failed?: string }>; status: string }> {
  const m = /^\/artifacts\/([^/]+)\/(.+)$/.exec(r.walkthrough!);
  assert.ok(m, r.walkthrough);
  return JSON.parse(await readFile(join(root, "data", "artifacts", m[1]!, m[2]!), "utf8"));
}

test("a journey across two apps passes in free mode: the fake camera's photos, a workflow's runs, the host's Back", { skip }, async () => {
  const r = await play();
  assert.equal(r.pass, true, JSON.stringify(r, null, 2));
  assert.deepEqual(r.notJudged, [10]);
  assert.equal(r.cost, 0);
  const walk = await manifestOf(r);
  assert.equal(walk.status, "done");
  assert.equal(walk.frames.length, 10);
  assert.equal(walk.frames[4]!.caption, "shoot: 2");
  // The page's calls are kept beside the walkthrough (plans/scale-tests.md item 2).
  assert.ok(r.calls && r.calls.count > 0, JSON.stringify(r.calls));
  const calls = JSON.parse(await readFile(join(dirname(join(root, "data", "artifacts", r.walkthrough!.replace(/^\/artifacts\//, ""))), "calls.json"), "utf8")) as JourneyCalls;
  assert.equal(calls.journey, "scan-and-back");
  const launch = calls.calls.find((c) => c.type === "run/launch");
  assert.ok(launch, JSON.stringify(calls.calls.map((c) => c.type)));
  assert.equal(launch.app, "journey-camera", "the app that made the call, by name");
  // Nothing reached this server: the run, its pay and its data were the copy's.
  assert.deepEqual(await strut.store.listRuns("count-photos"), []);
});

test("a broken camera app fails at the step that broke, with both choices and a frame of where it stopped", { skip }, async () => {
  await publish("journey-camera", { "app.yaml": cameraManifest, "src/App.tsx": camera("Snap") });
  const r = await play();
  assert.equal(r.pass, false);
  assert.equal(r.failed!.step, 4);
  assert.equal(r.failed!.verb, "tap");
  assert.match(r.failed!.seen, /Take 2 photos/);
  assert.deepEqual(r.choices, ["fix-app", "update-test"]);
  const walk = await manifestOf(r);
  assert.equal(walk.status, "stopped");
  assert.match(walk.frames.at(-1)!.failed!, /Take 2 photos/);
});
