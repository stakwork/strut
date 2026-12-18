/**
 * A scale run's PHONES in a real browser (plans/scale-tests.md item 6):
 * the target's own UI, hosted in this strut's Chrome through the fetch
 * that sends each of the page's requests to the target at its own address
 * with the test's token, the visitor's session in the page's storage, the
 * app opened as the public view serves it — recorded on the target, its
 * copies replayed behind it, the tile's frames on the wall.
 *
 * `STRUT_TEST_SCALE=1 npm run test:scale` (a local Chrome, or
 * `BROWSER_WS_URL`); the UI built first (`cd web && npm run build`).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createStrut, type Strut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { setEnv } from "../test-util/public-door.js";
import { BrowserService } from "../browser/service.js";
import type { JourneyCalls } from "../journeys/calls.js";
import { createScale } from "./scale.js";
import type { ScaleResult } from "./run.js";

const WEB_DIST = join(dirname(new URL(import.meta.url).pathname), "..", "..", "web", "dist");
const skip = process.env["STRUT_TEST_SCALE"] !== "1" ? "STRUT_TEST_SCALE is not 1" : !existsSync(join(WEB_DIST, "index.html")) ? "the UI is not built (cd web && npm run build)" : false;

const KEY = "scale-live-key";
const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };

const GAME = `import { useEffect, useState } from "react";
import { useStrutClient } from "@strut/kit";
export default function App() {
  const client = useStrutClient();
  const [said, setSaid] = useState("Ready");
  useEffect(() => {
    client.run("app/state", { set: { round: "a long round name" } }).then(() => setSaid("Round saved"), (e: Error) => setSaid("Failed " + e.message));
  }, []);
  return <main className="p-6"><h1>game</h1><p>{said}</p></main>;
}`;
const PLAY = "claim: A visitor opens the game and it saves\nsteps:\n  - open: .\n  - expect: { text: [Round saved], no_text: [Got it] }\n";

let root: string;
let restore: () => void;
let target: Strut;
let local: Strut;
let browser: BrowserService;
let server: Server;
let base: string;

before(async () => {
  if (skip) return;
  restore = setEnv({ STRUT_API_KEY: KEY });
  root = await mkdtemp(join(tmpdir(), "strut-scale-live-"));
  target = await createStrut({
    workspace: new WorkspaceManager(join(root, "target-ws")), dataDir: join(root, "target-data"), store: new MemoryRunStore(), kit: await kitForTests(), webDist: WEB_DIST,
    scheduler: false, enableChat: false, enableMcp: true, autoResume: false, job: false, orchestrator: false, builder: false, jamie: false, knowledge: false,
    browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false, journeyWorkflows: false,
    publicRequestsPerMinute: 30,
  });
  const dir = join(root, "apps", "game");
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "journeys"), { recursive: true });
  await writeFile(join(dir, "app.yaml"), "title: game\n");
  await writeFile(join(dir, "src", "App.tsx"), GAME);
  await writeFile(join(dir, "journeys", "play.yaml"), PLAY);
  const r = await target.apps.publish(dir, "game", { surface: "person" });
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  const view = await target.app.request("/public-view", { method: "PUT", headers: auth, body: JSON.stringify({ apps: [{ name: "game" }], visitors: { signIn: ["key"] } }) });
  assert.equal(view.status, 200, await view.text());
  base = await new Promise<string>((ok) => {
    server = serve({ fetch: target.app.fetch, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) => ok(`http://127.0.0.1:${info.port}`)) as Server;
  });
  browser = new BrowserService({
    wsUrl: process.env["BROWSER_WS_URL"] || undefined,
    wsPath: process.env["BROWSER_WS_PATH"] || undefined,
    executablePath: process.env["BROWSER_EXECUTABLE"] || undefined,
  });
  const localData = join(root, "local-data");
  local = await createStrut({
    workspace: new WorkspaceManager(join(root, "local-ws")), dataDir: localData, store: new MemoryRunStore(), kit: await kitForTests(),
    scheduler: false, enableChat: false, autoResume: false, job: false, orchestrator: false, builder: false, jamie: false, knowledge: false, views: false,
    browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false, journeyWorkflows: false, scale: true,
    services: { browser, scale: createScale({ browser: () => browser, dataDir: localData, timing: { tickMs: 250, coolMs: 500, windowS: 2, brokenS: 4, deleteTriesMs: 10_000 } }) },
  });
  assert.equal((await local.app.request("/peers/target", { method: "PUT", headers: auth, body: JSON.stringify({ baseUrl: base, token: KEY }) })).status, 200);
});

after(async () => {
  if (skip) return;
  await browser?.close().catch(() => undefined);
  await local?.close?.().catch(() => undefined);
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  await target?.close?.().catch(() => undefined);
  await rm(root, { recursive: true, force: true });
  restore();
});

test("a phone plays the target's public page in Chrome as a test person, records it there, and streams its tile while copies replay it", { skip, timeout: 180_000 }, async () => {
  const running = local.run("scale", { peer: "target", journeys: [{ app: "game", journey: "play", copies: 3 }], ramp: 1, hold: 8 });
  // The wall, read while the run goes: the run's id from the wall's own step once it is known.
  let runId: string | undefined;
  const frames: number[] = [];
  const widths: number[] = [];
  const reading = (async () => {
    const seen: number[] = [];
    let since = -1;
    for (const until = Date.now() + 150_000; Date.now() < until; ) {
      if (!runId) {
        const runs = (await (await local.app.request("/workflows/scale/runs", { headers: auth })).json()) as { runs?: Array<{ runId: string }> } | Array<{ runId: string }>;
        runId = (Array.isArray(runs) ? runs : runs.runs ?? [])[0]?.runId;
        if (!runId) {
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }
      }
      // Once the tile has shown, a wall page focuses it: full phone size from then on.
      const focus = frames.length ? { viewer: "page-1", focus: 0 } : {};
      const res = await local.app.request("/steps/app/scale-wall/run", { method: "POST", headers: auth, body: JSON.stringify({ config: { run: runId, seen, since, wait: 1000, ...focus } }) });
      const w = ((await res.json()) as { output?: any }).output;
      if (!w?.found) {
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      const t = w.tiles[0];
      if (t?.frame) {
        seen[0] = t.seq;
        frames.push(Buffer.from(t.frame.split(",")[1], "base64").length);
        widths.push(jpegWidth(Buffer.from(t.frame.split(",")[1], "base64")) ?? 0);
        if (process.env["STRUT_TEST_SCALE_FRAME"]) await writeFile(process.env["STRUT_TEST_SCALE_FRAME"], Buffer.from(t.frame.split(",")[1], "base64"));
      }
      if (w.pulse.length) since = w.pulse[w.pulse.length - 1].t;
      if (!w.live) return;
    }
  })();
  const r = await running;
  await reading;
  assert.equal(r.status, "success", JSON.stringify(r.error));
  assert.ok(widths[0]! > 0 && widths[0]! <= 195, `a tile's frames at half the phone's width: ${widths.join(",")}`);
  assert.ok(widths.some((w) => w === 390), `focused, at the phone's full width: ${widths.join(",")}`);
  const out = r.output as ScaleResult;
  const j = out.journeys[0]!;
  assert.equal(j.failed, undefined, j.failed);
  assert.equal(j.recording, "played");
  assert.ok(j.phone && j.phone.plays >= 1, JSON.stringify(j.phone));
  assert.equal(j.phone!.failed, 0, j.phone!.lastFailure);
  assert.deepEqual(j.errors, {});
  assert.ok(j.calls > 30, `past the address's budget under the pass: ${j.calls}`);
  assert.equal(out.test.deleted, true);
  assert.ok(frames.length >= 2, `the tile streamed: ${frames.length} frames`);
  assert.ok(frames.every((n) => n > 500), "real JPEG frames");

  const version = ((await (await target.app.request("/apps/game", { headers: auth })).json()) as { version: string }).version;
  const kept = JSON.parse(await readFile(join(root, "local-data", "scale", "recordings", encodeURIComponent(new URL(base).host), "game", version, "play", "calls.json"), "utf8")) as JourneyCalls;
  assert.equal(kept.recordedOn, new URL(base).origin);
  assert.ok(kept.calls.length >= 1 && kept.calls.every((c) => c.public), JSON.stringify(kept.calls));
  assert.deepEqual(((await (await target.app.request("/tests", { headers: auth })).json()) as { tests: unknown[] }).tests, []);
});

/** A JPEG's width, from its start-of-frame segment. */
function jpegWidth(b: Buffer): number | undefined {
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) return undefined;
    const m = b[i + 1]!;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return b.readUInt16BE(i + 7);
    i += 2 + b.readUInt16BE(i + 2);
  }
  return undefined;
}
