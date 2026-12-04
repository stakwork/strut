/**
 * WEB journeys against a REAL browser (docs/apps.md "Web journeys"): a small
 * web app this test serves itself — a door a fresh session walks in
 * through (as a link minted per session works), a sign-in form, a page, an
 * upload, a framed page and a page that is ready only the second time — and
 * a folder of journeys played through `ctx.services.journeys.web` with a
 * stand-in shell:
 *
 * - a journey with two personas (one signs in with steps, its password read
 *   through `{{ env.* }}`; one lands signed in through a link) and a second
 *   session of the first passes: upload, a tap inside a frame, `check.run`;
 * - a broken journey fails at its step, with both choices and a frame;
 * - a journey that fails once is reported flaky, never passed;
 * - `journeys/play` plays a plain URL, where a journey that needs a shell
 *   fails at step 0 saying so.
 *
 * Skipped unless STRUT_TEST_JOURNEYS=1; needs a browser: the local Chrome by
 * default, BROWSER_EXECUTABLE, or a Playwright server through BROWSER_WS_URL
 * + BROWSER_WS_PATH.
 *
 *   STRUT_TEST_JOURNEYS=1 npm run test:journeys
 *
 * STRUT_TEST_JOURNEYS_KEEP=1 keeps the temp directory, walkthroughs and all.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { BrowserService } from "../browser/service.js";
import type { ShotSink } from "../browser/shot.js";
import type { StepContext } from "../core.js";
import { jobRoot } from "../jobs.js";
import type { JourneysCapability } from "./runner.js";
import type { JourneyResult, JourneysRun } from "./result.js";
import { writeJourneysReport } from "./report.js";
import type { Shell } from "./web.js";

const skip = process.env["STRUT_TEST_JOURNEYS"] !== "1" ? "STRUT_TEST_JOURNEYS is not 1" : false;

// ── The app under test ─────────────────────────────────────────────────────

const uploads: Array<{ name: string; bytes: number; who: string }> = [];
let flakyHits = 0;
let doors = 0;

const html = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const UPLOAD = `<h1>Upload</h1><label for="photo">Photo</label><input id="photo" type="file"><p id="out">No photo yet</p>
<script>
document.getElementById("photo").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  const r = await fetch("/upload", { method: "POST", body: f, headers: { "x-name": f.name } });
  document.getElementById("out").textContent = await r.text();
});
</script>`;

async function body(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  return Buffer.concat(parts);
}

function app(): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url!, "http://app");
    const cookie = req.headers.cookie ?? "";
    const who = decodeURIComponent(/(?:^|; )who=([^;]+)/.exec(cookie)?.[1] ?? "");
    const send = (status: number, text: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
      res.end(text);
    };
    // The door: a link a fresh session must open first (a pod's link sets
    // its cookie so); everything else turns a session without it away.
    if (url.pathname === "/door") return send(303, "", { location: "/", "set-cookie": "door=1; Path=/" });
    if (!/(?:^|; )door=1/.test(cookie)) return send(403, html("Closed", "<p>Knock first</p>"));
    if (url.pathname === "/signin" && req.method === "POST") {
      const form = new URLSearchParams((await body(req)).toString());
      if (form.get("password") !== "letmein") return send(401, html("Sign in", "<p>Wrong password</p>"));
      return send(303, "", { location: "/", "set-cookie": `who=${encodeURIComponent(form.get("email") ?? "")}; Path=/` });
    }
    if (url.pathname === "/signin") {
      return send(200, html("Sign in", '<form method="post"><label for="email">Email</label><input id="email" name="email"><label for="pw">Password</label><input id="pw" name="password" type="password"><button>Sign in</button></form>'));
    }
    if (url.pathname === "/dev") return send(303, "", { location: "/", "set-cookie": `who=${encodeURIComponent(url.searchParams.get("as") ?? "")}; Path=/` });
    if (url.pathname === "/flaky") return send(200, html("Flaky", ++flakyHits === 1 ? "<p>Not yet</p>" : "<p>Ready</p>"));
    if (!who) return send(303, "", { location: "/signin" });
    if (url.pathname === "/") return send(200, html("Home", `<h1>Hello, ${who}</h1><a href="/upload">Upload a photo</a> <a href="/framed">Framed</a>`));
    if (url.pathname === "/upload" && req.method === "POST") {
      const bytes = (await body(req)).length;
      const name = String(req.headers["x-name"] ?? "");
      uploads.push({ name, bytes, who });
      return send(200, `Got ${name} (${bytes} bytes)`, { "content-type": "text/plain" });
    }
    if (url.pathname === "/upload") return send(200, html("Upload", UPLOAD));
    if (url.pathname === "/framed") return send(200, html("Framed", '<h1>A host</h1><iframe src="/inner" style="width:600px;height:160px"></iframe>'));
    if (url.pathname === "/inner") return send(200, html("Inner", `<button onclick="this.textContent='Clicked inside'">Inside</button>`));
    send(404, html("Not found", "<p>Not found</p>"));
  });
}

// ── The journeys ───────────────────────────────────────────────────────────

const PERSONAS = `alice:
  sign_in:
    - open: /signin
    - fill: { label: Email, value: alice@example.com }
    - fill: { label: Password, value: "{{ env.ALICE_PASSWORD }}" }
    - tap: Sign in
    - expect: { text: ["Hello, alice@example.com"] }
bob:
  link: { path: "/dev?as=Bob" }
`;

const TWO_PEOPLE = `claim: Alice signs in and uploads a photo; Bob, let in by a link, sees his own name; Alice's phone is still signed in
as: alice
seed: { run: reset }
steps:
  - open: /
  - tap: Upload a photo
  - expect: { url: "**/upload" }
  - upload: { label: Photo, file: fixtures/photo.png }
  - expect: { text: [Got photo.png] }
  - check: { run: uploads, expect: { count: 1, last: photo.png, by: alice@example.com, exit: 0 } }
  - as: bob
  - open: /
  - expect: { text: ["Hello, Bob"], no_text: [alice] }
  - as: alice@2
  - open: /framed
  - tap: Inside
  - expect: { text: [Clicked inside] }
  - judge: Alice sees a button that says it was clicked
`;

const BROKEN = `claim: Alice deletes her photo
as: alice
timeoutMs: 3000
steps:
  - open: /
  - tap: Delete my photo
`;

const FLAKY = `claim: The page is ready
timeoutMs: 2000
steps:
  - open: /flaky
  - expect: { text: [Ready] }
`;

let root: string;
let server: Server;
let base: string;
let strut: Strut;
let browser: BrowserService;

before(async () => {
  if (skip) return;
  root = await mkdtemp(join(tmpdir(), "strut-web-journeys-live-"));
  server = app();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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
    serveUi: false,
    enableChat: false,
    scheduler: false,
    autoResume: false,
    stt: false,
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
  await new Promise((r) => server?.close(r));
  if (process.env["STRUT_TEST_JOURNEYS_KEEP"] === "1") console.log(`[web journeys] kept ${root}`);
  else await rm(root, { recursive: true, force: true });
});

/** A walkthrough's manifest, read off the job's directory. */
async function manifestOf(jobDir: string, r: JourneyResult): Promise<{ status: string; frames: Array<{ caption: string; failed?: string }> }> {
  const rel = /\/files\/(.+)$/.exec(r.walkthrough ?? "")?.[1];
  assert.ok(rel, r.walkthrough);
  return JSON.parse(await readFile(join(jobDir, decodeURIComponent(rel)), "utf8"));
}

test("a folder of web journeys through ctx.services.journeys.web: two personas pass, a broken one fails at its step, one that fails once is flaky", { skip, timeout: 240_000 }, async () => {
  const sharp = (await import("sharp")).default;
  const photo = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 200, g: 80, b: 40 } } }).png().toBuffer();
  const enc = (s: string) => new TextEncoder().encode(s);
  const asked: string[] = [];
  const shell: Shell = async (cmd) => {
    asked.push(cmd);
    if (cmd === "printenv ALICE_PASSWORD") return { output: "letmein\n", exit: 0 };
    if (cmd === "reset") {
      uploads.length = 0;
      return { output: "", exit: 0 };
    }
    if (cmd === "uploads") return { output: JSON.stringify({ count: uploads.length, last: uploads.at(-1)?.name, by: uploads.at(-1)?.who }), exit: 0 };
    return { output: `${cmd}: not found`, exit: 127 };
  };
  // The calling step's context, as a package's step hands it over: its
  // shots land in its job's directory.
  const jobDir = jobRoot(strut.dataDir, "web-live");
  await mkdir(jobDir, { recursive: true });
  const step = { runId: "web-live", job: "web-live", services: strut.services } as unknown as StepContext<unknown>;
  const sink: ShotSink = { artifacts: undefined as unknown as ShotSink["artifacts"], runId: "web-live", job: { name: "web-live", root: jobDir } };
  const journeys = (strut.services as { journeys: JourneysCapability }).journeys;
  const run: JourneysRun = await journeys.web({
    what: "test-app",
    files: { "two-people.yaml": enc(TWO_PEOPLE), "broken.yaml": enc(BROKEN), "flaky.yaml": enc(FLAKY), "personas.yaml": enc(PERSONAS), "fixtures/photo.png": photo },
    // A fresh door for each session, as a link minted per session.
    links: { pod: async () => `${base}/door?n=${++doors}` },
    shell,
    mode: "free",
    commits: { "acme/app": "0123456789abcdef" },
    step,
  });
  const by = Object.fromEntries(run.results.map((r) => [r.journey, r]));

  const two = by["two-people"]!;
  assert.equal(two.pass, true, JSON.stringify(two, null, 2));
  assert.equal(two.flaky, undefined);
  assert.deepEqual(two.notJudged, [14]);
  assert.deepEqual(uploads.map((u) => [u.name, u.bytes, u.who]), [["photo.png", photo.length, "alice@example.com"]]);
  assert.deepEqual(asked.slice(0, 3), ["printenv ALICE_PASSWORD", "reset", "uploads"]);
  const walk = await manifestOf(jobDir, two);
  assert.equal(walk.status, "done");
  assert.equal(walk.frames.length, 5 + 14, "a frame for each sign-in step and each step");
  assert.equal(walk.frames[0]!.caption, "alice signs in · open: /signin");

  const broken = by["broken"]!;
  assert.equal(broken.pass, false);
  assert.deepEqual([broken.failed?.step, broken.failed?.verb], [2, "tap"]);
  assert.match(broken.failed!.seen, /Delete my photo/);
  assert.deepEqual(broken.choices, ["fix-app", "update-test"]);
  const stopped = await manifestOf(jobDir, broken);
  assert.equal(stopped.status, "stopped");
  assert.match(stopped.frames.at(-1)!.failed!, /Delete my photo/);

  const flaky = by["flaky"]!;
  assert.deepEqual([flaky.pass, flaky.flaky, flaky.failed?.step], [true, true, 2]);
  assert.equal(flakyHits, 2);

  assert.ok(doors >= 6, `every session walked in through a door of its own (${doors})`);
  const report = await writeJourneysReport(sink, [run], "free");
  assert.deepEqual([report.passed, report.failed, report.flaky], [1, 1, 1]);
  const page = await readFile(join(jobDir, report.report), "utf8");
  assert.match(page, /1 of 3 passed · 1 failed · 1 flaky/);
  assert.match(page, /Web <b>test-app<\/b> · acme\/app <code>0123456<\/code>/);
});

test("journeys/play plays a plain URL with no shell: a journey that needs one fails at step 0 saying so", { skip, timeout: 120_000 }, async () => {
  const dir = join(jobRoot(strut.dataDir, "web-play"), "journeys");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "signed-out.yaml"), "claim: A visitor is sent to sign in\nsteps:\n  - open: /\n  - expect: { url: \"**/signin\", text: [Sign in] }\n");
  await writeFile(join(dir, "needs-shell.yaml"), "claim: x\nsteps:\n  - open: /\n  - check: { run: uploads, expect: { exit: 0 } }\n");
  const res = await strut.app.request("/steps/journeys/play/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config: { url: `${base}/door`, dir: "journeys", job: "web-play", mode: "free" } }),
  });
  const out = (await res.json()) as { status: string; output?: JourneysRun; error?: unknown };
  assert.equal(out.status, "success", JSON.stringify(out.error));
  assert.equal(out.output!.target, "web");
  const by = Object.fromEntries(out.output!.results.map((r) => [r.journey, r]));
  assert.equal(by["signed-out"]!.pass, true, JSON.stringify(by["signed-out"]));
  assert.deepEqual([by["needs-shell"]!.pass, by["needs-shell"]!.failed?.step, by["needs-shell"]!.failed?.verb], [false, 0, "shell"]);

  const checked = await strut.app.request("/steps/journeys/check/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config: { dir: "journeys", job: "web-play" } }),
  });
  const c = (await checked.json()) as { output?: { ok: boolean; journeys: string[] } };
  assert.deepEqual(c.output, { ok: true, journeys: ["needs-shell", "signed-out"], errors: [], warnings: [] });
});
