/**
 * The box's WORKERS APP (./workers-app.ts): strut/workers, until an installed
 * package's app takes its place. The install moves strut/workers' database
 * and viewers' state into the package's app before its migrations run, and
 * strut/workers goes, at once and at every boot after. The Sphinx daemon's
 * push, which still names `strut/staff`, reaches whichever is the Workers
 * app. The package's page, shown to an admin, gets strut's staff door and
 * Support's `sphinx`, never the wallet's door; the package's own steps get
 * none of them.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createStrut, type Strut } from "../createStrut.js";
import { appIdentity, signInTicket } from "../auth.js";
import { FileRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { setEnv } from "../test-util/public-door.js";
import { WorkspaceManager } from "../workspace.js";
import type { AppVersionManifest } from "./apps.js";
import { createAppDatabases, type AppDatabases } from "./data.js";
import type { AppManifest } from "./manifest.js";
import { appStateFile, readAppState, updateAppState } from "./state.js";
import { STEP_RUN_TOOL } from "./tools.js";
import { mayBeWorkersApp, takesWorkersPlace, workersAppOf } from "./workers-app.js";
import { WORKERS_APP, WORKERS_DIR } from "./workers-seed.js";

const workers = (extra: Partial<AppManifest> = {}): AppManifest => ({ title: "W", admin: true, workers: true, entry: "src/App.tsx", grants: { workflows: [], steps: [], sqlite: true, automations: [] }, ...extra });

describe("which app is the box's Workers app", () => {
  const found = (manifest: AppManifest, more: Partial<AppVersionManifest> = {}): AppVersionManifest => ({ version: "v1", manifest, seeded: false, ...more });

  it("strut/workers at a seeded version, or a package's own admin app that says workers: true", () => {
    assert.ok(mayBeWorkersApp(WORKERS_APP, found(workers(), { seeded: true })));
    assert.ok(!mayBeWorkersApp(WORKERS_APP, found(workers())), "not seeded: never strut's");
    assert.ok(mayBeWorkersApp("acme/staff/workers", found(workers(), { package: "acme/staff" })));
    assert.ok(!mayBeWorkersApp("mine", found(workers())), "an app made here (a model's) means nothing by it");
    assert.ok(!mayBeWorkersApp("acme/staff/workers", found(workers({ admin: false }), { package: "acme/staff" })), "an admin's app alone");
    assert.ok(!mayBeWorkersApp("acme/staff/workers", found(workers({ workers: false }), { package: "acme/staff" })));
    assert.ok(!mayBeWorkersApp("strut/jamie", found(workers(), { seeded: true })), "strut's other apps are not");
    assert.ok(!mayBeWorkersApp("acme/staff/workers", null));
  });

  it("a package's over strut's own, the first by name; none when none may be", async () => {
    const apps: Record<string, AppVersionManifest> = {
      [WORKERS_APP]: found(workers(), { seeded: true }),
      "zeta/hr/workers": found(workers(), { package: "zeta/hr" }),
      "acme/staff/workers": found(workers(), { package: "acme/staff" }),
      mine: found(workers()),
    };
    const of = (names: string[]) => workersAppOf(names, async (n) => apps[n] ?? null);
    assert.equal(await of([WORKERS_APP, "mine"]), WORKERS_APP);
    assert.equal(await of([WORKERS_APP, "zeta/hr/workers", "acme/staff/workers"]), "acme/staff/workers");
    assert.equal(await of(["mine"]), null);
    assert.equal(await of([]), null);
  });

  it("an install's publish of the package's own app takes strut/workers' place; no other publish does", () => {
    const upstream = { package: "acme/staff" } as never;
    assert.ok(takesWorkersPlace("acme/staff/workers", workers(), upstream));
    assert.ok(!takesWorkersPlace("acme/staff/workers", workers(), undefined), "a publish made here");
    assert.ok(!takesWorkersPlace("other/app", workers(), upstream), "outside the package's prefix");
    assert.ok(!takesWorkersPlace("acme/staff/workers", workers({ workers: false }), upstream));
  });
});

describe("an app's database moved to another (AppDatabases.move)", () => {
  const roundTrip = async (dbs: AppDatabases) => {
    (await dbs.open("old")).exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept')");
    assert.equal(await dbs.move("old", "new"), true);
    assert.equal(dbs.has("old"), false);
    assert.deepEqual((await dbs.open("new")).prepare("SELECT v FROM t").all().map((r) => ({ ...r })), [{ v: "kept" }]);
    assert.equal(await dbs.move("old", "new"), false, "nothing left to move");
    await dbs.open("other");
    assert.equal(await dbs.move("other", "new"), false, "never over a database of its own");
    dbs.close();
  };

  it("on disk: the connection closed, the file renamed", async () => {
    const root = await mkdtemp(join(tmpdir(), "strut-app-db-move-"));
    try {
      await roundTrip(createAppDatabases({ dataDir: root }));
      assert.ok(!existsSync(join(root, "apps", "old", "data.db")));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("in memory: the open database handed over", async () => {
    await roundTrip(createAppDatabases({ memory: true }));
  });
});

const KEY = "workers-app-key";
const HOST = "workers-app-host";
const PKG_APP = "acme/staff/workers";
const json = { "content-type": "application/json" };
const quiet = { serveUi: false, enableChat: false, enableMcp: true, scheduler: false, autoResume: false, wakeDelayMs: 0 } as const;
/** strut/views stays: strut/workers imports its TaskForm. */
const seedsOff = { jamie: false, knowledge: false, earnings: false, job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false, tasksApp: false } as const;
const pubkey = (n: number) => `0${2 + (n % 2)}${n.toString(16).padStart(2, "0").repeat(32)}`;
const ADA = pubkey(0xa1);
const BO = pubkey(0xb2);
const said = (seq: number, who: string, text: string) => ({ seq, id: `${who.slice(0, 8)}-${seq}`, time: "2030-01-01T00:00:00Z", fromMe: false, peer: { pubkey: who }, kind: "message", text });

/** What a package's own step's bag holds. */
const PEEK = `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/staff/peek",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx) {
    const s = ctx.services ?? {};
    return { app: ctx.app?.name ?? null, staff: !!s.staffAdmin, earnings: !!s.earningsAdmin, sphinx: !!s.sphinx };
  },
});
`;

describe("a package's Workers app takes strut/workers' place", () => {
  let root = "";
  let dataDir = "";
  let strut: Strut;
  let restoreEnv: () => void;
  let admin = "";
  let member = "";

  const boot = async () =>
    createStrut({ ...quiet, ...seedsOff, workspace: new WorkspaceManager(dataDir), store: new FileRunStore(dataDir), kit: await kitForTests() });
  const signIn = async (actor: string, role: "admin" | "member") => {
    const res = await strut.app.request("/auth/session", { method: "POST", headers: json, body: JSON.stringify({ ticket: signInTicket(actor, role)!.ticket }) });
    assert.equal(res.status, 200, await res.clone().text());
    return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  /** The app's page, as its host relays a call: `{ result }` or `{ error }`. */
  const page = async (app: string, type: string, config: Record<string, unknown>, cookie: string): Promise<{ result?: any; error?: string }> => {
    const res = await strut.app.request("/mcp", {
      method: "POST",
      headers: { "x-strut-ui": "1", cookie, ...json, accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type, config, app: appIdentity(app, "v1") } } }),
    });
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    const msg = JSON.parse(line ? line.slice(6) : text) as { result?: { isError?: boolean; content: Array<{ text: string }> } };
    const value = JSON.parse(msg.result!.content[0]!.text);
    return msg.result!.isError ? { error: value.error ?? JSON.stringify(value) } : { result: value.result ?? value };
  };
  /** The Sphinx daemon's call, naming the app as it does. */
  const host = async (app: string, type: string, config: Record<string, unknown>, account = ADA) => {
    const res = await strut.app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${HOST}`, "x-strut-account": `sphinx:${account}`, ...json, accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { app, type, config } } }),
    });
    const body = (await res.json()) as { result?: { content: Array<{ text: string }> } };
    return { status: res.status, value: JSON.parse(body.result?.content[0]?.text ?? "null") };
  };
  const listed = async () => ((await (await strut.app.request("/apps", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { apps: Array<{ name: string; workers?: true }> }).apps;
  const texts = async (app: string) =>
    (await strut.services.appDb!.open(app)).prepare("SELECT text FROM messages WHERE kind = 'message' ORDER BY key").all().map((r) => (r as { text: string }).text);

  before(async () => {
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_HOST_KEYS: `sphinx:${HOST}`, STRUT_PEER_KEY: undefined });
    root = await mkdtemp(join(tmpdir(), "strut-workers-app-"));
    dataDir = join(root, "data");
    strut = await boot();
    admin = await signIn("ada-admin", "admin");
    member = await signIn("bo-member", "member");
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    restoreEnv?.();
    await rm(root, { recursive: true, force: true });
  });

  it("before: strut/workers is the Workers app, and the daemon's push reaches it by its old name too", async () => {
    assert.deepEqual((await listed()).filter((a) => a.workers).map((a) => a.name), [WORKERS_APP]);
    for (const [name, seq] of [["strut/staff", 1], [WORKERS_APP, 2]] as const) {
      const r = await host(name, "support/receive", { records: [said(seq, ADA, `hi from ${name}`)] });
      assert.equal(r.status, 200, JSON.stringify(r.value));
      assert.equal(r.value.result?.kept ?? r.value.kept, 1, JSON.stringify(r.value));
    }
    assert.deepEqual(await texts(WORKERS_APP), ["hi from strut/staff", "hi from strut/workers"]);
    await updateAppState(dataDir, WORKERS_APP, "ada-admin", { tab: "support" });
  });

  it("the install moves strut/workers' database and viewers' state into the package's app, and strut/workers goes", async () => {
    const src = join(root, "acme-staff");
    const files: Record<string, string> = {
      "strut.yaml": "package: acme/staff\nversion: 0.1.0\n",
      "steps/peek.ts": PEEK,
      "apps/workers/app.yaml": [
        "title: Acme Workers",
        "admin: true",
        "workers: true",
        "grants:",
        "  sqlite: true",
        "  steps: [staff/types, earnings/read, earnings/wallet, support/send, acme/staff/peek]",
        "hosts:",
        "  sphinx:",
        "    steps: [support/receive, acme/staff/peek]",
        "    unlinked: true",
        "",
      ].join("\n"),
      // strut/workers' migration as it is, then the package's own.
      "apps/workers/db/001-support.sql": await readFile(join(WORKERS_DIR, "db", "001-support.sql"), "utf8"),
      "apps/workers/db/002-customers.sql": "CREATE TABLE customers (id TEXT PRIMARY KEY, name TEXT NOT NULL);\n",
      "apps/workers/src/App.tsx": "export default function App() { return <p>acme workers</p>; }\n",
    };
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(dirname(join(src, rel)), { recursive: true });
      await writeFile(join(src, rel), text);
    }
    const res = await strut.app.request("/packages/install", { method: "POST", headers: { authorization: `Bearer ${KEY}`, ...json }, body: JSON.stringify({ ref: `file:${src}` }) });
    assert.equal(res.status, 201, await res.clone().text());

    assert.equal(await strut.workspace.getApp(WORKERS_APP).catch(() => null), null, "strut/workers is gone");
    assert.deepEqual(await texts(PKG_APP), ["hi from strut/staff", "hi from strut/workers"], "Support's history came along");
    const db = await strut.services.appDb!.open(PKG_APP);
    assert.deepEqual(db.prepare("SELECT name FROM _strut_migrations ORDER BY name").all().map((r) => (r as { name: string }).name), ["001-support.sql", "002-customers.sql"]);
    assert.ok(!existsSync(join(dataDir, "apps", "strut", "workers", "data.db")));
    assert.deepEqual(await readAppState(dataDir, PKG_APP, "ada-admin"), { tab: "support" });
    assert.ok(!existsSync(appStateFile(dataDir, WORKERS_APP, "ada-admin")));
    assert.deepEqual((await listed()).filter((a) => a.workers).map((a) => a.name), [PKG_APP]);
  });

  it("the daemon's push, by either name, reaches the package's app", async () => {
    const r = await host("strut/staff", "support/receive", { records: [said(3, ADA, "still here")] });
    assert.equal(r.status, 200, JSON.stringify(r.value));
    assert.deepEqual((await texts(PKG_APP)).at(-1), "still here");
    const peek = await host(WORKERS_APP, "acme/staff/peek", {});
    assert.equal(peek.status, 200, JSON.stringify(peek.value));
    assert.deepEqual(peek.value.result ?? peek.value, { app: PKG_APP, staff: false, earnings: false, sphinx: false }, "a host's bag holds no door");
  });

  it("its page, shown to an admin, has strut's staff door and Support's sphinx — never the wallet's; its own steps see none", async () => {
    const types = await page(PKG_APP, "staff/types", {}, admin);
    assert.equal(types.error, undefined, types.error);
    const read = await page(PKG_APP, "earnings/read", { by: "total" }, admin);
    assert.equal(read.error, undefined, read.error);
    assert.match((await page(PKG_APP, "earnings/wallet", {}, admin)).error ?? "", /door is not on this call/);
    assert.match((await page(PKG_APP, "support/send", { worker: "secp:nobody", text: "hello" }, admin)).error ?? "", /^no_conversation/, "sphinx is on the bag: the send got as far as the conversation");
    const peek = await page(PKG_APP, "acme/staff/peek", {}, admin);
    assert.deepEqual(peek.result, { app: PKG_APP, staff: false, earnings: false, sphinx: false });
    // A member's session: no admin, so no door, whatever the page grants.
    assert.match((await page(PKG_APP, "staff/types", {}, member)).error ?? "", /is an admin's/);
    assert.match((await page(PKG_APP, "earnings/read", { by: "total" }, member)).error ?? "", /admin's read/);
  });

  it("a restart seeds no strut/workers: the package's app stays the Workers app", async () => {
    await strut.close();
    strut = await boot();
    assert.equal(await strut.workspace.getApp(WORKERS_APP).catch(() => null), null);
    assert.deepEqual((await listed()).filter((a) => a.workers).map((a) => a.name), [PKG_APP]);
    assert.deepEqual((await texts(PKG_APP)).at(-1), "still here");
  });
});
