/**
 * A LINKED BOX'S WORK PAGE, SERVED HERE (./peer-pages.ts,
 * plans/peer-work-pages.md): the copy's `app.yaml`, what it relays, and the
 * copy kept fresh — then two struts in one process, as src/peers.test.ts
 * runs them: a page published on B is served to a worker on A, its worker
 * calls run on A as that worker with the peer named on `ctx.app`, and its
 * other calls run on B as A's link account.
 */
import { after, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import { kitForTests } from "../test-util/app-kit.js";
import { keySignIn, publicAppToken, setEnv, stepCall } from "../test-util/public-door.js";
import { WorkspaceManager } from "../workspace.js";
import { loadYaml } from "../yaml.js";
import { existsSync } from "node:fs";
import { UPLOADS_DIR, UPLOAD_PART_BYTES } from "../ai/attachments.js";
import { identityIn, uploadsNamed, withUploads } from "./app-calls.js";
import { copiedFile, copiedManifest, createPeerPages, PEER_PAGE_CHECK_MS, relayed, videoOrigin, type PeerPagesDeps } from "./peer-pages.js";

const isRecord = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

describe("the copy's app.yaml", () => {
  const theirs = {
    title: "Scanner",
    description: "Scan a thesis.",
    icon: "scan-text",
    entry: "src/App.tsx",
    account: { corner: "top-right", style: "handle" },
    permissions: ["camera", "live-video"],
    csp: { resourceDomains: ["https://rooms.example"] },
    worker: "stakwork/client",
    tasks: { scan: { title: "Scan" } },
    data: { graph: { types: { Thesis: {} } } },
    hosts: { tribes: { steps: ["x"] } },
    wallet: { budget: 1 },
    grants: {
      workflows: ["title-online-check"],
      steps: ["stakwork/client/next", "stakwork/client/save", "stakwork/client/withdraw", "stakwork/client/other", "acme/scan/*"],
      sqlite: true,
      automations: [{ workflow: "nightly" }],
    },
  };

  it("grants this box's worker jobs where theirs reach their worker's, keeps their other grants to relay, and drops what reaches out", () => {
    const { manifest, relay } = copiedManifest(theirs, "stakwork/stakwork");
    assert.deepEqual(manifest, {
      title: "Scanner",
      description: "Scan a thesis.",
      icon: "scan-text",
      entry: "src/App.tsx",
      account: { corner: "top-right", style: "handle" },
      permissions: ["camera"],
      worker: "stakwork/stakwork",
      grants: { workflows: [], steps: ["stakwork/stakwork/next", "stakwork/stakwork/withdraw", "stakwork/stakwork/save"], sqlite: false, automations: [] },
    });
    assert.deepEqual(relay, { steps: theirs.grants.steps, workflows: ["title-online-check"], worker: "stakwork/client" });
  });

  it("joins live video rooms only on our worker package's own server, whatever servers theirs names", () => {
    const ours = copiedManifest(theirs, "stakwork/stakwork", "https://video.ours").manifest;
    assert.deepEqual(ours["permissions"], ["camera", "live-video"]);
    assert.deepEqual(ours["csp"], { resourceDomains: ["https://video.ours"] });
    const quiet = copiedManifest({ ...theirs, permissions: ["camera"] }, "stakwork/stakwork", "https://video.ours").manifest;
    assert.deepEqual([quiet["permissions"], quiet["csp"]], [["camera"], undefined], "one that asks for no video gets no server");
    assert.equal(copiedManifest(theirs, undefined, "https://video.ours").manifest["csp"], undefined, "nor one with no worker here");
    const { worker: _w, ...alone } = theirs;
    assert.equal(copiedManifest(alone, "stakwork/stakwork", "https://video.ours").manifest["csp"], undefined, "nor one with no worker of its own");
  });

  it("reads a video server's address as the origin a page may reach", () => {
    assert.equal(videoOrigin("wss://rooms.example"), "https://rooms.example");
    assert.equal(videoOrigin(" https://rooms.example:7443/rtc?x=1 "), "https://rooms.example:7443");
    for (const bad of [undefined, "", "ws://rooms.example", "rooms.example", "javascript:alert(1)"]) assert.equal(videoOrigin(bad), undefined, String(bad));
  });

  it("a glob over their worker grants each job it reaches; with no worker here, none", () => {
    const glob = { title: "G", worker: "acme/work", grants: { steps: ["acme/work/*"] } };
    assert.equal((copiedManifest(glob, "stakwork/stakwork").manifest["grants"] as { steps: string[] }).steps.length, 9);
    const none = copiedManifest(glob, undefined).manifest;
    assert.equal(none["worker"], undefined);
    assert.deepEqual((none["grants"] as { steps: string[] }).steps, []);
  });

  it("relays their own steps and run/* on their workflows, never a worker job of their worker", () => {
    const { relay } = copiedManifest(theirs, "stakwork/stakwork");
    assert.equal(relayed(relay, "acme/scan/check", {}), true);
    assert.equal(relayed(relay, "stakwork/client/other", {}), true);
    assert.equal(relayed(relay, "run/launch", { workflow: "title-online-check" }), true);
    assert.equal(relayed(relay, "run/get", { workflow: "title-online-check", runId: "1" }), true);
    assert.equal(relayed(relay, "run/launch", { workflow: "nightly" }), false);
    assert.equal(relayed(relay, "stakwork/client/next", {}), false);
    assert.equal(relayed(relay, "graph/search", {}), false);
  });

  it("finds every file a call names by an upload, wherever it is, and names theirs in its place", () => {
    const config = {
      workflow: "wf",
      attachments: [{ name: " big.pdf ", upload: "u1" }, { name: "small.txt", data: "aGk=" }, { name: "again.pdf", upload: "u1" }],
      photo: { name: "page.jpg", mediaType: "image/jpeg", upload: "u2" },
      // Not a file: no name, or bytes beside the id.
      note: { upload: "u3" },
      both: { name: "x", upload: "u4", data: "aGk=" },
    };
    assert.deepEqual([...uploadsNamed(config)], [["u1", "big.pdf"], ["u2", "page.jpg"]]);
    const moved = withUploads(config, new Map([["u1", "t1"], ["u2", "t2"]])) as typeof config;
    assert.deepEqual(moved.attachments.map((a) => ("upload" in a ? a.upload : a.data)), ["t1", "aGk=", "t1"]);
    assert.equal(moved.photo.upload, "t2");
    assert.deepEqual([moved.note, moved.both], [{ upload: "u3" }, { name: "x", upload: "u4", data: "aGk=" }]);
    assert.equal(config.photo.upload, "u2", "the call as sent is left as it was");
  });

  it("takes their sources, and leaves out what is theirs alone: the build, the journeys, the database", () => {
    for (const path of ["app.yaml", "src/App.tsx", "public/logo.png", "screenshots/one.png", "src/journeys/list.tsx", "src/db/rows.ts"]) assert.equal(copiedFile(path), true, path);
    for (const path of ["dist/index.html", "journeys/scan-a-document.yaml", "journeys/personas.yaml", "journeys/fixtures/page.jpg", "db/001_notes.sql", "data.db"]) assert.equal(copiedFile(path), false, path);
  });

  it("reads their identity off their document", () => {
    assert.equal(identityIn('<meta name="strut-app-token" content="app:scan@v2.a&amp;b">'), "app:scan@v2.a&b");
    assert.equal(identityIn("<html></html>"), undefined);
  });
});

/** Their box as the copy reaches it: its live version, its files, and its `/mcp`. */
function theirBox() {
  const state = {
    live: "v1",
    down: false,
    paths: [] as string[],
    yaml: "title: Scan\nworker: their/work\ngrants:\n  steps: [their/work/next, their/own]\n  workflows: [wf]\n",
    mcp: (_body: any): Response => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } }),
  };
  const fetch: PeerPagesDeps["fetch"] = async (_peer, path, init) => {
    state.paths.push(path);
    if (state.down) throw new Error("fetch failed");
    if (path === "/apps") return Response.json({ apps: [{ name: "scan", activeVersion: state.live }] });
    if (path === "/mcp") return state.mcp(JSON.parse(String(init?.body)));
    const listing = path.match(/^\/apps\/scan\/(v\d+)\/files$/);
    if (listing) return Response.json({ files: ["app.yaml", "src/App.tsx", "dist/index.html"], token: `T${listing[1]}` });
    const file = path.match(/^\/apps\/scan\/(v\d+)\/files\/(.+)\?t=T(v\d+)$/);
    if (file) {
      const body = file[2] === "app.yaml" ? state.yaml : file[2] === "dist/index.html" ? `<meta name="strut-app-token" content="app:scan@${file[1]}.their">` : "export default () => null;";
      return new Response(body);
    }
    return new Response("not found", { status: 404 });
  };
  return { state, fetch };
}

/** The app store as the copy writes it: each publish a version, what it
 *  published kept; while `refuse.errors` is set, a publish does not build. */
function store(existing?: string) {
  const versions: Array<{ yaml: string }> = [];
  let active = existing;
  const refuse = { errors: undefined as string[] | undefined };
  const apps: PeerPagesDeps["apps"] = {
    async publish(dir) {
      if (refuse.errors) return { ok: false, errors: refuse.errors };
      versions.push({ yaml: await readFile(join(dir, "app.yaml"), "utf8") });
      active = `v${versions.length + (existing ? 1 : 0)}`;
      return { ok: true, version: active, live: true };
    },
    async manifestOf() {
      return active ? { version: active } : null;
    },
    async promote() {
      return {};
    },
  };
  return { apps, versions, refuse };
}

describe("the copy, kept fresh", () => {
  it("a page that joins rooms is copied again when our video server moves; another page is not", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-peer-video-"));
    try {
      for (const joins of [true, false]) {
        const box = theirBox();
        if (joins) box.state.yaml += "permissions: [live-video]\ncsp: { resourceDomains: [https://theirs.example] }\n";
        const { apps, versions } = store();
        let t = 1_000;
        let video: string | undefined;
        const pages = createPeerPages({ file: join(dir, `${joins}.json`), fetch: box.fetch, apps, worker: () => "ours/work", video: async () => video, now: () => t });
        const look = async () => {
          t += PEER_PAGE_CHECK_MS;
          await pages.ensure("bco/scan", "bco");
          return versions.length;
        };
        assert.equal(await look(), 1);
        assert.doesNotMatch(versions[0]!.yaml, /live-video|theirs\.example/);
        video = "https://video.ours";
        assert.equal(await look(), joins ? 2 : 1);
        if (joins) assert.match(versions[1]!.yaml, /live-video[\s\S]*https:\/\/video\.ours/);
        assert.equal(await look(), joins ? 2 : 1, "and once");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  let root = "";
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-peer-pages-"));
  });
  after(() => rm(root, { recursive: true, force: true }));

  it("copies what their box has live, asks again only after a minute, and copies a new version", async () => {
    const box = theirBox();
    const { apps, versions } = store();
    let t = 1_000;
    const pages = createPeerPages({ file: join(root, "fresh.json"), fetch: box.fetch, apps, worker: () => "ours/work", now: () => t });
    await pages.ensure("acme/scan", "acme");
    assert.equal(versions.length, 1);
    const copied = loadYaml(versions[0]!.yaml) as Record<string, any>;
    assert.equal(copied["worker"], "ours/work");
    assert.deepEqual(copied["grants"]["steps"], ["ours/work/next"]);
    assert.ok(!box.state.paths.some((p) => p.includes("/dist/") && !p.endsWith("index.html?t=Tv1")), "only the document of dist/ is read, for the identity");
    assert.deepEqual(await pages.of("acme/scan", "v1"), { peer: "acme", app: "scan", version: "v1", relay: { steps: ["their/work/next", "their/own"], workflows: ["wf"], worker: "their/work" } });
    // Within the minute their box is not asked.
    box.state.live = "v2";
    const asked = box.state.paths.length;
    await pages.ensure("acme/scan", "acme");
    assert.equal(box.state.paths.length, asked);
    // After it, the new version is copied.
    t += PEER_PAGE_CHECK_MS;
    await pages.ensure("acme/scan", "acme");
    assert.equal(versions.length, 2);
    assert.equal((await pages.of("acme/scan", "v2"))?.version, "v2");
    // The same version live again: asked, nothing copied.
    t += PEER_PAGE_CHECK_MS;
    await pages.ensure("acme/scan", "acme");
    assert.equal(versions.length, 2);
    // The record outlives the process.
    const again = createPeerPages({ file: join(root, "fresh.json"), fetch: box.fetch, apps, worker: () => "ours/work" });
    assert.equal((await again.of("acme/scan", "v1"))?.peer, "acme");
    assert.equal(await again.of("acme/scan", "v9"), undefined);
  });

  it("never replaces an app of ours that no copy made", async () => {
    const box = theirBox();
    const { apps, versions } = store("v1");
    const lines: string[] = [];
    const pages = createPeerPages({ file: join(root, "ours.json"), fetch: box.fetch, apps, worker: () => "ours/work", log: (l) => lines.push(l) });
    await pages.ensure("acme/scan", "acme");
    assert.equal(versions.length, 0);
    assert.match(lines.join("\n"), /is an app of this box that no copy made/);
    assert.equal(await pages.of("acme/scan", "v1"), undefined);
  });

  it("their box down: the copy stays, and a relayed call says so", async () => {
    const box = theirBox();
    const { apps } = store();
    let t = 0;
    const lines: string[] = [];
    const pages = createPeerPages({ file: join(root, "down.json"), fetch: box.fetch, apps, worker: () => "ours/work", now: () => t, log: (l) => lines.push(l) });
    await pages.ensure("acme/scan", "acme");
    const page = (await pages.of("acme/scan", "v1"))!;
    assert.deepEqual(await pages.relay(page, { type: "their/own", config: {} }), { result: { ok: true } });
    box.state.down = true;
    t += PEER_PAGE_CHECK_MS;
    await pages.ensure("acme/scan", "acme");
    assert.match(lines.join("\n"), /fetch failed/);
    assert.ok(await pages.of("acme/scan", "v1"), "the copy here stays");
    assert.match(((await pages.relay(page, { type: "their/own", config: {} })) as { error: string }).error, /acme could not be reached: fetch failed/);
  });

  it("keeps a page's last failed copy, which of their versions, when and why, for that peer alone, until the copy here is their live version", async () => {
    const box = theirBox();
    const { apps, versions, refuse } = store();
    let t = Date.parse("2026-12-15T10:00:00Z");
    const at = () => new Date(t).toISOString();
    const lines: string[] = [];
    const file = join(root, "failed.json");
    const pages = createPeerPages({ file, fetch: box.fetch, apps, worker: () => "ours/work", now: () => t, log: (l) => lines.push(l) });
    const journey = 'journeys/scan-a-document.yaml: no app "documents" on this server';

    // Their first version does not build here: no copy, and why.
    refuse.errors = [journey];
    await pages.ensure("acme/scan", "acme");
    assert.equal(versions.length, 0);
    assert.match(lines.join("\n"), /\[peer-pages\] acme\/scan: the copy of acme's scan@v1 did not build: journeys\/scan-a-document\.yaml: no app "documents" on this server/);
    assert.deepEqual(await pages.list("acme"), [{ name: "acme/scan", app: "scan", failed: { version: "v1", at: at(), why: journey } }]);
    assert.deepEqual(await pages.list("bolt"), [], "another peer's pages alone");
    assert.equal(await pages.of("acme/scan", "v1"), undefined);

    // It builds: the failure is over.
    refuse.errors = undefined;
    t += PEER_PAGE_CHECK_MS;
    await pages.ensure("acme/scan", "acme");
    assert.equal(versions.length, 1);
    assert.deepEqual(await pages.list("acme"), [{ name: "acme/scan", app: "scan" }]);

    // Their next version does not build: the copy here stays, and the failure names theirs.
    box.state.live = "v2";
    refuse.errors = ["src/App.tsx: broken", "src/b.ts: broken too"];
    t += PEER_PAGE_CHECK_MS;
    await pages.ensure("acme/scan", "acme");
    assert.deepEqual((await pages.list("acme"))[0]?.failed, { version: "v2", at: at(), why: "src/App.tsx: broken; src/b.ts: broken too" });
    assert.ok(await pages.of("acme/scan", "v1"), "the copy here stays");
    // Kept across a restart.
    const again = createPeerPages({ file, fetch: box.fetch, apps, worker: () => "ours/work" });
    assert.deepEqual((await again.list("acme"))[0]?.failed?.version, "v2");

    // Their box out of reach: no version to name.
    box.state.down = true;
    t += PEER_PAGE_CHECK_MS;
    await pages.ensure("acme/scan", "acme");
    assert.deepEqual((await pages.list("acme"))[0]?.failed, { at: at(), why: "fetch failed" });

    // Back, with the copied version live again: nothing to copy, and the failure is over.
    box.state.down = false;
    box.state.live = "v1";
    t += PEER_PAGE_CHECK_MS;
    await pages.ensure("acme/scan", "acme");
    assert.equal(versions.length, 1);
    assert.deepEqual(await pages.list("acme"), [{ name: "acme/scan", app: "scan" }]);
    assert.deepEqual(await createPeerPages({ file, fetch: box.fetch, apps, worker: () => "ours/work" }).list("acme"), [{ name: "acme/scan", app: "scan" }]);
  });

  it("relays a call with their identity, and answers their refusal as an error", async () => {
    const box = theirBox();
    const { apps } = store();
    const pages = createPeerPages({ file: join(root, "relay.json"), fetch: box.fetch, apps, worker: () => "ours/work" });
    await pages.ensure("acme/scan", "acme");
    const page = (await pages.of("acme/scan", "v1"))!;
    let sent: any;
    box.state.mcp = (body) => {
      sent = body;
      return Response.json({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "step_run refused: no" }) }] } });
    };
    assert.deepEqual(await pages.relay(page, { type: "run/launch", config: { workflow: "wf" }, input: { a: 1 } }), { error: "step_run refused: no" });
    assert.deepEqual(sent.params, { name: "step_run", arguments: { app: "app:scan@v1.their", type: "run/launch", config: { workflow: "wf" }, input: { a: 1 } } });
  });
});

// ── Two struts ─────────────────────────────────────────────────────────────

const KEY = "peer-pages-key";
const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const quiet = {
  scheduler: false,
  serveUi: false,
  enableChat: false,
  enableMcp: true,
  autoResume: false,
  wakeDelayMs: 0,
  views: false,
  jamie: false,
  knowledge: false,
  concepts: false,
  job: false,
  orchestrator: false,
  builder: false,
  systemWorkflows: false,
  browserWorkflows: false,
  privacyWorkflows: false,
  mediaWorkflows: false,
  stt: false,
} as const;

const step = (type: string, flags: string, body: string) =>
  `import { z, defineStep } from "strut";\nexport default defineStep({ type: ${JSON.stringify(type)}, ${flags} input: z.object({}).passthrough(), output: z.any(), async run(cfg, ctx) {${body}} });\n`;

/** Their box's package: a step of its own the page calls, which says who ran it. */
const THEIRS: Record<string, string> = {
  "strut.yaml": "package: bco/scan\nversion: 0.1.0\n",
  "steps/whoami.ts": step("bco/scan/whoami", "", `return { actor: ctx.actor ?? null, app: ctx.app ?? null, said: cfg.say ?? null };`),
};

/** Our box's package: it answers `human`, and its worker steps say who called and from which page. */
const OURS: Record<string, string> = {
  "strut.yaml": "package: stak/work\nversion: 0.1.0\nprovides:\n  human:\n    ask: ask\n    settled: settled\n  worker: [next, me, history]\n",
  "steps/ask.ts": step("stak/work/ask", "", `return { status: "none" };`),
  "steps/settled.ts": step("stak/work/settled", "", `return { settled: false };`),
  // What it reads of a linked box's pages here.
  "steps/pages.ts": step("stak/work/pages", 'effect: "read",', `return { pages: await ctx.services.peerPages?.list(cfg.peer) ?? null, reads: "peerPagesDoor" in ctx.services };`),
  // What a customer's declaration of its work does: their page, in the public view.
  "steps/show.ts": step("stak/work/show", 'effect: "write",', `return await ctx.services.peerPages.show(cfg.peer, cfg.app);`),
  ...Object.fromEntries(
    ["next", "me", "history"].map((job) => [`steps/${job}.ts`, step(`stak/work/${job}`, "worker: true,", `return { job: ${JSON.stringify(job)}, actor: ctx.actor ?? null, app: ctx.app ?? null };`)]),
  ),
};

/** Another package of ours, which does not answer `human`. */
const OTHER: Record<string, string> = {
  "strut.yaml": "package: else/look\nversion: 0.1.0\n",
  "steps/pages.ts": step("else/look/pages", 'effect: "read",', `return { peerPages: "peerPages" in ctx.services, reads: "peerPagesDoor" in ctx.services };`),
};

/** Their page: a work page on their worker package, with a step and a workflow of its own. */
const page = (n: number) => ({
  "app.yaml": [
    "title: Scanner",
    "icon: scan-text",
    "permissions: [camera]",
    "account:\n  corner: top-right\n  style: handle",
    "csp:\n  resourceDomains: [https://img.example]",
    "worker: bco/client",
    "grants:",
    "  workflows: [title-check]",
    "  steps: [bco/client/next, bco/client/me, bco/client/history, bco/scan/whoami]",
    "  sqlite: true",
    "",
  ].join("\n"),
  "src/App.tsx": `export default function App() { return <p>scanner ${n}</p>; }\n`,
  // Theirs alone: a journey that ends in their Documents app, which our box
  // does not have, and their database's migrations.
  "journeys/scan-a-document.yaml": "claim: A worker scans a page and finds it in Documents\nsteps:\n  - open: .\n  - open: documents\n",
  "db/001_notes.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT);\n",
});

async function writeTree(dir: string, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}

describe("a linked box's work page, served to a worker here", () => {
  let root = "";
  let there: Strut;
  let here: Strut;
  let restoreEnv: (() => void) | undefined;
  let identity = "";
  const req = (path: string, init: RequestInit = {}) => here.app.request(`http://ours.test${path}`, init);
  const call = (token: string | undefined, type: string, config: Record<string, unknown> = {}) =>
    stepCall(req, "/public/mcp", type, config, token ? { authorization: `Bearer ${token}` } : {}, identity);

  before(async () => {
    restoreEnv = setEnv({ STRUT_API_KEY: KEY });
    root = await mkdtemp(join(tmpdir(), "strut-peer-work-page-"));
    const kit = await kitForTests();

    // Their box: its package, its workflow, its page.
    there = await createStrut({ workspace: new WorkspaceManager(join(root, "theirs")), kit, ...quiet });
    const theirReq = (path: string, init: RequestInit = {}) => there.app.request(`http://theirs.test${path}`, init);
    assert.equal((await theirReq("/packages/install", { method: "POST", headers: auth, body: JSON.stringify({ ref: `file:${await writeTree(join(root, "src", "theirs"), THEIRS)}` }) })).status, 201);
    await there.workspace.publishWorkflow("title-check", "v1", { steps: [{ id: "check", type: "pack", config: { page: "{{ input.page }}", online: false } }] });
    // Their Documents app, which their page's journey ends in: on their box alone.
    const documents = await theirReq("/apps", { method: "POST", headers: auth, body: JSON.stringify({ name: "documents", files: { "app.yaml": "title: Documents\n", "src/App.tsx": "export default function App() { return <p>Documents</p>; }\n" } }) });
    assert.equal(documents.status, 201, await documents.clone().text());
    const published = await theirReq("/apps", { method: "POST", headers: auth, body: JSON.stringify({ name: "scan", files: page(1) }) });
    assert.equal(published.status, 201, await published.clone().text());
    // The link: a person token for the apps alone, minted there for our account.
    const minted = await theirReq("/peers/tokens", { method: "POST", headers: auth, body: JSON.stringify({ actor: "stakwork", apps: true }) });
    const { token } = (await minted.json()) as { token: string };
    const baseUrl = `http://127.0.0.1:${await there.listen(0, "127.0.0.1")}`;

    // Our box: the worker package, the link, and their page in the public view.
    here = await createStrut({ workspace: new WorkspaceManager(join(root, "ours")), kit, ...quiet, peers: [{ id: "bco", baseUrl, token, label: "BCo" }] });
    assert.equal((await req("/packages/install", { method: "POST", headers: auth, body: JSON.stringify({ ref: `file:${await writeTree(join(root, "src", "ours"), OURS)}` }) })).status, 201);
    const view = await req("/public-view", { method: "PUT", headers: auth, body: JSON.stringify({ apps: [{ name: "bco/scan", peer: "bco" }], visitors: { signIn: ["key"] } }) });
    assert.equal(view.status, 200, await view.clone().text());
  });
  after(async () => {
    await here?.close?.().catch(() => {});
    await there?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    restoreEnv?.();
  });

  it("a public view entry names a linked box's page as <peer>/<app>", async () => {
    const bad = await req("/public-view", { method: "PUT", headers: auth, body: JSON.stringify({ apps: [{ name: "scan", peer: "bco" }] }) });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /named <peer>\/<its name there>: bco\/<app>/);
  });

  it("serves a copy of their page as one of ours: our worker package, our identity, their worker grants moved over and nothing else of theirs", async () => {
    const info = await req("/public/apps/bco/scan");
    assert.equal(info.status, 200, await info.clone().text());
    const read = (await info.json()) as { name: string; version: string; title: string; permissions?: string[] };
    assert.deepEqual([read.name, read.version, read.title, read.permissions], ["bco/scan", "v1", "Scanner", ["camera"]]);
    const html = await (await req("/public/apps/bco/scan/document")).text();
    assert.match(html, /<meta name="strut-worker" content="stak\/work">/);
    assert.match(html, /<p>scanner 1<\/p>|scanner 1/);
    identity = await publicAppToken(req, "bco/scan");
    assert.match(identity, /^app:bco\/scan@v1\./);
    const rec = await here.workspace.getApp("bco/scan");
    assert.equal(rec?.manifest.worker, "stak/work");
    assert.deepEqual(rec?.manifest.grants, { workflows: [], steps: ["stak/work/next", "stak/work/me", "stak/work/history"], sqlite: false, automations: [] });
    assert.equal(rec?.manifest.csp, undefined);
    assert.equal(rec?.publisher, "peer:bco");
    // Their journey (which opens an app we don't have) and their migrations stayed theirs.
    const filesOf = async (strut: Strut, name: string) =>
      ((await (await strut.app.request(`/apps/${encodeURIComponent(name)}/v1/files`, { headers: auth })).json()) as { files: string[] }).files;
    const theirs = await filesOf(there, "scan");
    assert.ok(theirs.includes("journeys/scan-a-document.yaml") && theirs.includes("db/001_notes.sql"), theirs.join(", "));
    const ours = await filesOf(here, "bco/scan");
    assert.ok(ours.includes("src/App.tsx"), ours.join(", "));
    assert.deepEqual(ours.filter((f) => f.startsWith("journeys/") || f.startsWith("db/")), []);
    assert.equal(await here.workspace.getApp("documents").catch(() => null), null, "and their Documents app is nowhere here");
  });

  it("a worker call runs here, as the signed-in worker, with the peer on ctx.app", async () => {
    const worker = await keySignIn(req);
    const me = await call(worker.token, "stak/work/me");
    assert.equal(me.error, undefined);
    assert.equal(me.result?.["actor"], worker.actor);
    assert.ok(isRecord(me.result?.["app"]));
    assert.deepEqual([me.result!["app"].name, me.result!["app"].version, me.result!["app"].peer], ["bco/scan", "v1", "bco"]);
  });

  it("a step their page grants runs on their box, as our account there, under their page's identity", async () => {
    const worker = await keySignIn(req);
    const who = await call(worker.token, "bco/scan/whoami", { say: "hi" });
    assert.equal(who.error, undefined);
    assert.equal(who.result?.["actor"], "stakwork");
    assert.equal(who.result?.["said"], "hi");
    assert.deepEqual([who.result!["app"].name, who.result!["app"].version, who.result!["app"].peer], ["scan", "v1", undefined]);
  });

  it("a workflow their page grants launches and is read on their box", async () => {
    const worker = await keySignIn(req);
    const launched = await call(worker.token, "run/launch", { workflow: "title-check", input: { page: 1 } });
    assert.equal(launched.error, undefined);
    const runId = launched.result?.["runId"] as string;
    assert.ok(runId);
    let status = "";
    for (let i = 0; i < 200 && status !== "success"; i++) {
      const got = await call(worker.token, "run/get", { workflow: "title-check", runId });
      assert.equal(got.error, undefined);
      status = got.result?.["status"] ?? got.result?.["summary"]?.["status"];
      if (status !== "success") await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(status, "success");
    assert.equal((await there.store.getRunSummary("title-check", runId))?.status, "success", "the run is their box's");
    assert.equal(await here.store.getRunSummary("title-check", runId), null, "and not ours");
  });

  it("refuses a relayed call from someone not signed in, a step nobody granted, and their worker's own steps", async () => {
    assert.match((await call(undefined, "bco/scan/whoami")).error ?? "", /runs on bco, where this page lives — sign in first/);
    const worker = await keySignIn(req);
    assert.match((await call(worker.token, "bco/scan/other")).error ?? "", /not granted to this app/);
    assert.match((await call(worker.token, "bco/client/next")).error ?? "", /not granted to this app/);
    assert.match((await call(worker.token, "run/launch", { workflow: "elsewhere" })).error ?? "", /not granted to this app/);
  });

  /** How many calls of `type` B's copy of the app took, as its monitor counts them. */
  const callsThere = async (type: string): Promise<number> => {
    const usage = (await (await there.app.request("/apps/scan/usage", { headers: auth })).json()) as { types: Array<{ type: string; calls: number }> };
    return usage.types.find((t) => t.type === type)?.calls ?? 0;
  };
  const ranThere = async (runId: string) => {
    for (let i = 0; i < 400; i++) {
      const s = await there.store.getRunSummary("title-check", runId);
      if (s && s.status !== "running") return s;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`title-check ${runId} did not end on their box`);
  };

  it("a launch of their workflow with a file over 10 MB sends the file to their box in parts, and their run reads the same bytes", async () => {
    const worker = await keySignIn(req);
    const bytes = Buffer.alloc(UPLOAD_PART_BYTES + 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 4096) bytes.writeUInt32BE(i, i);
    // The page sends it in parts here, as the kit's fileData does: app/upload runs on our box.
    let upload: string | undefined;
    for (let at = 0; at < bytes.length; at += UPLOAD_PART_BYTES) {
      const part = await call(worker.token, "app/upload", { ...(upload ? { upload } : {}), at, data: bytes.subarray(at, at + UPLOAD_PART_BYTES).toString("base64") });
      assert.equal(part.error, undefined);
      upload = part.result!["upload"] as string;
    }
    assert.ok(existsSync(join(UPLOADS_DIR, upload!)));
    const partsBefore = await callsThere("app/upload");
    const launched = await call(worker.token, "run/launch", { workflow: "title-check", input: { page: 1 }, attachments: [{ name: "thesis.pdf", mediaType: "application/pdf", upload }] });
    assert.equal(launched.error, undefined);
    const runId = launched.result!["runId"] as string;
    assert.equal((await ranThere(runId)).status, "success");
    assert.ok(Buffer.from(await there.services.artifacts!.read(runId, "attachments/thesis.pdf")).equals(bytes), "their run has the same bytes");
    // It went there in two parts, through their own app/upload; the call took ours.
    assert.equal((await callsThere("app/upload")) - partsBefore, 2);
    assert.equal(existsSync(join(UPLOADS_DIR, upload!)), false);
  });

  it("a launch with a file inside the call is relayed as it is", async () => {
    const worker = await keySignIn(req);
    const partsBefore = await callsThere("app/upload");
    const launched = await call(worker.token, "run/launch", { workflow: "title-check", input: { page: 2 }, attachments: [{ name: "note.txt", data: Buffer.from("page two").toString("base64") }] });
    assert.equal(launched.error, undefined);
    const runId = launched.result!["runId"] as string;
    assert.equal((await ranThere(runId)).status, "success");
    assert.equal(Buffer.from(await there.services.artifacts!.read(runId, "attachments/note.txt")).toString(), "page two");
    assert.equal(await callsThere("app/upload"), partsBefore, "nothing sent in parts");
  });

  it("refuses a relayed call naming an upload this box does not have, and sends their box nothing", async () => {
    const worker = await keySignIn(req);
    const [partsBefore, launchesBefore] = [await callsThere("app/upload"), await callsThere("run/launch")];
    for (const upload of ["A".repeat(24), "not-an-upload"]) {
      const refused = await call(worker.token, "run/launch", { workflow: "title-check", input: { page: 3 }, attachments: [{ name: "x.pdf", upload }] });
      assert.match(refused.error ?? "", /step_run refused: run\/launch \(x\.pdf\): no upload/);
    }
    assert.deepEqual([await callsThere("app/upload"), await callsThere("run/launch")], [partsBefore, launchesBefore]);
  });

  it("a page of theirs that does not build here: no copy, and the package that answers human reads why, for that peer alone, until a good copy", async () => {
    const theirReq = (path: string, init: RequestInit = {}) => there.app.request(`http://theirs.test${path}`, init);
    const publishThere = async (name: string, files: Record<string, string>) => {
      const res = await theirReq("/apps", { method: "POST", headers: auth, body: JSON.stringify({ name, files }) });
      assert.equal(res.status, 201, await res.clone().text());
    };
    // Their page imports a kit of theirs (plans/apps.md §3.4), which this box does not have.
    await publishThere("bco/ui", { "app.yaml": "title: UI\n", "src/index.ts": 'export const PILL = "theirs";\n', "src/App.tsx": "export default () => null;\n" });
    await publishThere("ledger", { "app.yaml": "title: Ledger\n", "src/App.tsx": 'import { PILL } from "bco/ui";\nexport default function App() { return <p>{PILL}</p>; }\n' });
    const view = await req("/public-view", { method: "PUT", headers: auth, body: JSON.stringify({ apps: [{ name: "bco/scan", peer: "bco" }, { name: "bco/ledger", peer: "bco" }], visitors: { signIn: ["key"] } }) });
    assert.equal(view.status, 200, await view.clone().text());
    assert.equal((await req("/public/apps/bco/ledger")).status, 404, "no copy");

    const run = async (type: string, config: Record<string, unknown>) => {
      const res = await req(`/steps/${type}/run`, { method: "POST", headers: auth, body: JSON.stringify({ config }) });
      const out = (await res.json()) as { status: string; output?: any; error?: { message?: string } };
      assert.equal(out.status, "success", JSON.stringify(out.error));
      return out.output;
    };
    const read = await run("stak/work/pages", { peer: "bco" });
    assert.equal(read.reads, false, "the server's own read is never on a package's bag");
    assert.deepEqual(
      read.pages.map((p: any) => ({ ...p, ...(p.failed ? { failed: { ...p.failed, at: typeof p.failed.at } } : {}) })),
      [
        { name: "bco/ledger", app: "ledger", failed: { version: "v1", at: "string", why: read.pages[0].failed.why } },
        { name: "bco/scan", app: "scan" },
      ],
    );
    assert.match(read.pages[0].failed.why, /^src\/App\.tsx:1: "bco\/ui" is not in the app kit/);
    assert.ok(Math.abs(Date.parse(read.pages[0].failed.at) - Date.now()) < 60_000);
    assert.deepEqual((await run("stak/work/pages", { peer: "elsewhere" })).pages, []);

    // A package that does not answer human has none of it.
    assert.equal((await req("/packages/install", { method: "POST", headers: auth, body: JSON.stringify({ ref: `file:${await writeTree(join(root, "src", "other"), OTHER)}` }) })).status, 201);
    assert.deepEqual(await run("else/look/pages", {}), { peerPages: false, reads: false });

    // Their next version builds here: once the minute is past, it is copied, and the failure is over.
    await publishThere("ledger", { "app.yaml": "title: Ledger\n", "src/App.tsx": "export default function App() { return <p>ledger</p>; }\n" });
    mock.timers.enable({ apis: ["Date"], now: Date.now() + PEER_PAGE_CHECK_MS + 1_000 });
    try {
      const info = await req("/public/apps/bco/ledger");
      assert.equal(info.status, 200, await info.clone().text());
    } finally {
      mock.timers.reset();
    }
    assert.deepEqual((await run("stak/work/pages", { peer: "bco" })).pages, [
      { name: "bco/ledger", app: "ledger" },
      { name: "bco/scan", app: "scan" },
    ]);
  });

  it("the package that answers human puts a linked box's page in the public view, once, for a linked box alone, and never under a name of ours", async () => {
    const theirReq = (path: string, init: RequestInit = {}) => there.app.request(`http://theirs.test${path}`, init);
    const published = await theirReq("/apps", { method: "POST", headers: auth, body: JSON.stringify({ name: "intake", files: { "app.yaml": "title: Intake\n", "src/App.tsx": "export default function App() { return <p>intake</p>; }\n" } }) });
    assert.equal(published.status, 201, await published.clone().text());
    const show = async (config: Record<string, unknown>) => {
      const res = await req("/steps/stak/work/show/run", { method: "POST", headers: auth, body: JSON.stringify({ config }) });
      return (await res.json()) as { status: string; output?: any; error?: { message?: string } };
    };
    const view = async () => ((await (await req("/public-view", { headers: auth })).json()) as { surface: { apps: Array<{ name: string; peer?: string }> } }).surface.apps;
    const before = await view();

    const shown = await show({ peer: "bco", app: "intake" });
    assert.equal(shown.status, "success", JSON.stringify(shown.error));
    assert.deepEqual(shown.output, { name: "bco/intake", added: true });
    assert.deepEqual(await view(), [...before, { name: "bco/intake", peer: "bco" }]);
    // Declared again: nothing changes.
    assert.deepEqual((await show({ peer: "bco", app: "intake" })).output, { name: "bco/intake", added: false });
    assert.deepEqual(await view(), [...before, { name: "bco/intake", peer: "bco" }]);
    // The first worker who opens it gets the copy.
    const info = await req("/public/apps/bco/intake");
    assert.equal(info.status, 200, await info.clone().text());

    // A box this one has no link to: refused.
    assert.match((await show({ peer: "nobody", app: "intake" })).error?.message ?? "", /^peer_unknown:/);
    // A name that is an app of ours no copy made: refused, and the view is as it was.
    const ours = await req("/apps", { method: "POST", headers: auth, body: JSON.stringify({ name: "bco/mine", files: { "app.yaml": "title: Mine\n", "src/App.tsx": "export default function App() { return <p>mine</p>; }\n" } }) });
    assert.equal(ours.status, 201, await ours.clone().text());
    assert.match((await show({ peer: "bco", app: "mine" })).error?.message ?? "", /^peer_page_taken: "bco\/mine" is an app of this box/);
    assert.deepEqual(await view(), [...before, { name: "bco/intake", peer: "bco" }]);
  });

  it("their box down: the page and its worker calls still work here, and only the relayed calls fail", async () => {
    await there.close();
    const worker = await keySignIn(req);
    assert.equal((await req("/public/apps/bco/scan/document")).status, 200);
    assert.equal((await call(worker.token, "stak/work/next")).result?.["actor"], worker.actor);
    assert.match((await call(worker.token, "bco/scan/whoami")).error ?? "", /bco could not be reached/);
  });
});
