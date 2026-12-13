/**
 * The box's WORKERS APP (./workers-app.ts): strut ships none; an installed
 * package's app is it. On a box that ran strut's own `strut/workers`, a boot
 * deletes that app (its database stays on disk), the package's install
 * takes its database and viewers' state before its own migrations run, and
 * a boot copies the customers strut's task store kept into the app's own
 * tables, once. The Sphinx daemon's push, which names `strut/staff` or
 * `strut/workers`, reaches the package's app. Its page, shown to an admin,
 * gets strut's staff door and Support's `sphinx`, never the wallet's door;
 * the package's own steps get none of them; and a member is refused every
 * call of an admin's app.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { createStrut, type Strut } from "../createStrut.js";
import { appIdentity, signInTicket } from "../auth.js";
import { FileRunStore } from "../store.js";
import { tasksPath } from "../tasks/tasks.js";
import { kitForTests } from "../test-util/app-kit.js";
import { setEnv } from "../test-util/public-door.js";
import { installWorkersPackage, PACKAGE_WORKERS_APP, WORKERS_PACKAGE_DIR } from "../test-util/workers-package.js";
import { WorkspaceManager } from "../workspace.js";
import type { AppVersionManifest } from "./apps.js";
import { createAppDatabases, migrateDb, readMigrations, type AppDatabases } from "./data.js";
import type { AppManifest } from "./manifest.js";
import { appStateFile, readAppState, updateAppState } from "./state.js";
import { STEP_RUN_TOOL } from "./tools.js";
import { seedBundledApp } from "./views-seed.js";
import { mayBeWorkersApp, takeCustomers, takesOverFrom, takesWorkersPlace, WORKERS_APP, workersAppOf } from "./workers-app.js";

const HELLO = join(dirname(fileURLToPath(import.meta.url)), "__fixtures__", "hello");
const APP_DB = join(WORKERS_PACKAGE_DIR, "apps", "workers");
const workers = (extra: Partial<AppManifest> = {}): AppManifest => ({ title: "W", admin: true, workers: true, entry: "src/App.tsx", grants: { workflows: [], steps: [], sqlite: true, automations: [] }, ...extra });

describe("which app is the box's Workers app", () => {
  const found = (manifest: AppManifest, more: Partial<AppVersionManifest> = {}): AppVersionManifest => ({ version: "v1", manifest, seeded: false, ...more });

  it("a package's own admin app that says workers: true, and no other", () => {
    assert.ok(mayBeWorkersApp("acme/staff/workers", found(workers(), { package: "acme/staff" })));
    assert.ok(!mayBeWorkersApp(WORKERS_APP, found(workers(), { seeded: true })), "strut's own is retired");
    assert.ok(!mayBeWorkersApp("mine", found(workers())), "an app made here (a model's) means nothing by it");
    assert.ok(!mayBeWorkersApp("acme/staff/workers", found(workers({ admin: false }), { package: "acme/staff" })), "an admin's app alone");
    assert.ok(!mayBeWorkersApp("acme/staff/workers", found(workers({ workers: false }), { package: "acme/staff" })));
    assert.ok(!mayBeWorkersApp("acme/staff/workers", null));
  });

  it("the first by name; none when none may be", async () => {
    const apps: Record<string, AppVersionManifest> = {
      "zeta/hr/workers": found(workers(), { package: "zeta/hr" }),
      "acme/staff/workers": found(workers(), { package: "acme/staff" }),
      mine: found(workers()),
    };
    const of = (names: string[]) => workersAppOf(names, async (n) => apps[n] ?? null);
    assert.equal(await of(["zeta/hr/workers", "acme/staff/workers", "mine"]), "acme/staff/workers");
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

  it("another package's Workers app is taken over by one that comes before it by name, and by nothing else", () => {
    assert.equal(takesOverFrom("acme/new/workers", "acme/staff/workers"), "acme/staff/workers");
    assert.equal(takesOverFrom("zeta/hr/workers", "acme/staff/workers"), null, "it comes after: the Workers app stays");
    assert.equal(takesOverFrom("acme/staff/workers", "acme/staff/workers"), null, "a release of the Workers app itself");
    assert.equal(takesOverFrom("acme/staff/workers", null), null, "no Workers app yet");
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

/** The customer tables strut's task store kept (2026-12-01), and a type's `customer_id`. */
const OLD_CUSTOMERS = `
CREATE TABLE IF NOT EXISTS customers (id text primary key, name text not null, status text not null, contact_name text, contact_email text, billing_address text, self_serve integer not null default 0, note text, created_at integer not null, changed_at integer not null, changed_by text) strict;
CREATE TABLE IF NOT EXISTS customer_deposits (id text primary key, customer_id text not null, amount_msat integer not null, kind text not null, reference text, note text, created_at integer not null, created_by text) strict;
CREATE TABLE IF NOT EXISTS customer_requests (id text primary key, customer_id text not null, title text not null, description text, status text not null, task_type text, budget_sats integer, created_at integer not null, changed_at integer not null, changed_by text) strict;
`;
const oldCustomers = (db: DatabaseSync, deposit = 5_000_000) => {
  db.exec(OLD_CUSTOMERS);
  db.prepare("INSERT INTO customers (id, name, status, self_serve, created_at, changed_at, changed_by) VALUES ('acme-corp', 'Acme Corp', 'active', 0, 1, 2, 'ada')").run();
  db.prepare("INSERT INTO customer_deposits (id, customer_id, amount_msat, kind, created_at, created_by) VALUES ('dep_1', 'acme-corp', ?, 'deposit', 3, 'ada')").run(deposit);
  db.prepare("INSERT INTO customer_requests (id, customer_id, title, status, task_type, budget_sats, created_at, changed_at) VALUES ('req_1', 'acme-corp', 'Label photos', 'open', 'pets', 500, 4, 5)").run();
};
const appTables = async () => {
  const db = new DatabaseSync(":memory:");
  const r = migrateDb(db, await readMigrations(APP_DB));
  assert.ok(r.ok, r.errors?.join("; "));
  return db;
};
const rowsOf = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));

describe("the task store's customers, copied into the Workers app (takeCustomers)", () => {
  it("copies every row and a type's customer once, while the app's tables are empty", async () => {
    const from = new DatabaseSync(":memory:");
    from.exec("CREATE TABLE task_types (name TEXT PRIMARY KEY, changed_at INTEGER, changed_by TEXT, customer_id TEXT)");
    from.exec("INSERT INTO task_types VALUES ('pets', 6, 'ada', 'acme-corp'), ('other', 7, 'bo', NULL)");
    oldCustomers(from);
    const to = await appTables();
    assert.deepEqual(takeCustomers(from, to), { copied: { customers: 1, deposits: 1, requests: 1, types: 1 } });
    assert.deepEqual(rowsOf(to, "SELECT id, name, status, created_at, changed_by FROM customers"), [{ id: "acme-corp", name: "Acme Corp", status: "active", created_at: 1, changed_by: "ada" }]);
    assert.deepEqual(rowsOf(to, "SELECT id, amount_msat, kind FROM customer_deposits"), [{ id: "dep_1", amount_msat: 5_000_000, kind: "deposit" }]);
    assert.deepEqual(rowsOf(to, "SELECT type, customer_id, changed_by FROM customer_types"), [{ type: "pets", customer_id: "acme-corp", changed_by: "ada" }]);
    assert.deepEqual(takeCustomers(from, to), { skipped: "has_its_own" }, "never twice");
  });

  it("nothing to copy, no tables to copy into, and a row the app refuses: nothing changes", async () => {
    assert.deepEqual(takeCustomers(new DatabaseSync(":memory:"), await appTables()), { skipped: "none" });
    const from = new DatabaseSync(":memory:");
    oldCustomers(from, 0);
    assert.deepEqual(takeCustomers(from, new DatabaseSync(":memory:")), { skipped: "no_tables" });
    const to = await appTables();
    assert.throws(() => takeCustomers(from, to), /CHECK constraint failed/, "a deposit of nothing is refused");
    assert.deepEqual(rowsOf(to, "SELECT id FROM customers"), [], "the whole copy rolled back");
  });
});

const KEY = "workers-app-key";
const HOST = "workers-app-host";
const json = { "content-type": "application/json" };
const quiet = { serveUi: false, enableChat: false, enableMcp: true, scheduler: false, autoResume: false, wakeDelayMs: 0 } as const;
const seedsOff = { views: false, jamie: false, knowledge: false, earnings: false, tasksApp: false, job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false } as const;
const pubkey = (n: number) => `0${2 + (n % 2)}${n.toString(16).padStart(2, "0").repeat(32)}`;
const ADA = pubkey(0xa1);
const said = (seq: number, who: string, text: string) => ({ seq, id: `${who.slice(0, 8)}-${seq}`, time: "2030-01-01T00:00:00Z", fromMe: false, peer: { pubkey: who }, kind: "message", text });

describe("a box that ran strut/workers, once a package's app takes its place", () => {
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
  const host = async (app: string, type: string, config: Record<string, unknown>) => {
    const res = await strut.app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${HOST}`, "x-strut-account": `sphinx:${ADA}`, ...json, accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { app, type, config } } }),
    });
    const body = (await res.json()) as { result?: { content: Array<{ text: string }> } };
    return { status: res.status, value: JSON.parse(body.result?.content[0]?.text ?? "null") };
  };
  const listed = async () => ((await (await strut.app.request("/apps", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { apps: Array<{ name: string; workers?: true }> }).apps;
  const texts = async (app: string) =>
    (await strut.services.appDb!.open(app)).prepare("SELECT text FROM messages WHERE kind = 'message' ORDER BY key").all().map((r) => (r as { text: string }).text);
  const customersIn = async (app: string) => rowsOf(await strut.services.appDb!.open(app), "SELECT id FROM customers");

  before(async () => {
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_HOST_KEYS: `sphinx:${HOST}`, STRUT_PEER_KEY: undefined });
    root = await mkdtemp(join(tmpdir(), "strut-workers-app-"));
    dataDir = join(root, "data");
    // What strut's own Workers app left on a box: its record, Support's
    // tables with a message, a viewer's state.
    const kit = await kitForTests();
    await seedBundledApp({ workspace: new WorkspaceManager(dataDir), name: WORKERS_APP, dir: HELLO, kit });
    const old = createAppDatabases({ dataDir });
    const db = await old.open(WORKERS_APP);
    assert.ok(migrateDb(db, (await readMigrations(APP_DB)).filter((m) => m.name === "001-support.sql")).ok);
    db.prepare("INSERT INTO conversations (pubkey, actor, first_at) VALUES (?, ?, 1)").run(ADA, `secp:${ADA.slice(2)}`);
    db.prepare("INSERT INTO messages (pubkey, id, from_me, kind, text, at) VALUES (?, 'old-1', 0, 'message', 'hi from before', 1)").run(ADA);
    old.close();
    await updateAppState(dataDir, WORKERS_APP, "ada-admin", { tab: "support" });
    strut = await boot();
    admin = await signIn("ada-admin", "admin");
    member = await signIn("bo-member", "member");
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    restoreEnv?.();
    await rm(root, { recursive: true, force: true });
  });

  it("a boot deletes strut/workers and keeps its database: no Workers app yet, the daemon's push is refused and held", async () => {
    assert.equal(await strut.workspace.getApp(WORKERS_APP).catch(() => null), null);
    assert.ok(existsSync(join(dataDir, "apps", "strut", "workers", "data.db")));
    assert.deepEqual((await listed()).filter((a) => a.workers), []);
    const r = await host("strut/staff", "support/receive", { records: [said(2, ADA, "held")] });
    assert.notEqual(r.status, 200, "refused: the daemon keeps it and sends it again");
  });

  it("the install moves strut/workers' database and the viewers' state into the package's app", async () => {
    // The task store as strut kept customers (2026-12-01): a type, and the rows.
    assert.equal((await strut.app.request("/tasks/types/pets", { method: "PUT", headers: { authorization: `Bearer ${KEY}`, ...json }, body: JSON.stringify({ app: "acme/staff/workers", answer: { type: "boolean" } }) })).status, 200);
    await strut.close();
    const tasks = new DatabaseSync(tasksPath(dataDir));
    tasks.exec("ALTER TABLE task_types ADD COLUMN customer_id text");
    oldCustomers(tasks);
    tasks.exec("UPDATE task_types SET customer_id = 'acme-corp' WHERE name = 'pets'");
    tasks.close();
    strut = await boot();
    await installWorkersPackage((path, init) => strut.app.request(path, init), { authorization: `Bearer ${KEY}` });
    assert.deepEqual(await texts(PACKAGE_WORKERS_APP), ["hi from before"], "Support's history came along");
    assert.ok(!existsSync(join(dataDir, "apps", "strut", "workers", "data.db")));
    assert.deepEqual(await readAppState(dataDir, PACKAGE_WORKERS_APP, "ada-admin"), { tab: "support" });
    assert.ok(!existsSync(appStateFile(dataDir, WORKERS_APP, "ada-admin")));
    const db = await strut.services.appDb!.open(PACKAGE_WORKERS_APP);
    assert.deepEqual(rowsOf(db, "SELECT name FROM _strut_migrations ORDER BY name").map((r) => r["name"]), ["001-support.sql", "002-customers.sql"]);
    assert.deepEqual((await listed()).filter((a) => a.workers).map((a) => a.name), [PACKAGE_WORKERS_APP]);
    assert.deepEqual(await customersIn(PACKAGE_WORKERS_APP), [], "customers come at the next boot");
  });

  it("the daemon's push, by either name, reaches the package's app; a host's bag holds no door", async () => {
    for (const [name, seq] of [["strut/staff", 3], [WORKERS_APP, 4]] as const) {
      const r = await host(name, "support/receive", { records: [said(seq, ADA, `by ${name}`)] });
      assert.equal(r.status, 200, JSON.stringify(r.value));
    }
    assert.deepEqual((await texts(PACKAGE_WORKERS_APP)).slice(-2), ["by strut/staff", "by strut/workers"]);
    const peek = await host(WORKERS_APP, "acme/staff/peek", {});
    assert.deepEqual(peek.value.result ?? peek.value, { app: PACKAGE_WORKERS_APP, staff: false, earnings: false, sphinx: false });
  });

  it("its page, shown to an admin, has strut's staff door and Support's sphinx — never the wallet's; its own steps see none; a member gets nothing", async () => {
    assert.equal((await page(PACKAGE_WORKERS_APP, "staff/types", {}, admin)).error, undefined);
    assert.equal((await page(PACKAGE_WORKERS_APP, "earnings/read", { by: "total" }, admin)).error, undefined);
    assert.match((await page(PACKAGE_WORKERS_APP, "earnings/wallet", {}, admin)).error ?? "", /door is not on this call/);
    assert.match((await page(PACKAGE_WORKERS_APP, "support/send", { worker: "secp:nobody", text: "hello" }, admin)).error ?? "", /^no_conversation/, "sphinx is on the bag");
    assert.deepEqual((await page(PACKAGE_WORKERS_APP, "acme/staff/peek", {}, admin)).result, { app: PACKAGE_WORKERS_APP, staff: false, earnings: false, sphinx: false });
    // A member holding the app's token: an admin's app answers an admin alone,
    // its database and Support's files included.
    for (const [type, config] of [["staff/types", {}], ["sqlite/query", { sql: "SELECT text FROM messages" }], ["support/file", { key: 1 }], ["earnings/read", { by: "total" }]] as const) {
      assert.match((await page(PACKAGE_WORKERS_APP, type, config, member)).error ?? "", /is an admin's app/, type);
    }
  });

  it("a restart copies the task store's customers in, once", async () => {
    await strut.close();
    strut = await boot();
    assert.deepEqual(await customersIn(PACKAGE_WORKERS_APP), [{ id: "acme-corp" }]);
    const db = await strut.services.appDb!.open(PACKAGE_WORKERS_APP);
    assert.deepEqual(rowsOf(db, "SELECT type, customer_id FROM customer_types"), [{ type: "pets", customer_id: "acme-corp" }]);
    assert.deepEqual(rowsOf(db, "SELECT id FROM customer_deposits"), [{ id: "dep_1" }]);
    await strut.close();
    strut = await boot();
    assert.deepEqual(await customersIn(PACKAGE_WORKERS_APP), [{ id: "acme-corp" }], "never twice");
    assert.equal(await strut.workspace.getApp(WORKERS_APP).catch(() => null), null, "and no strut/workers comes back");
    assert.ok((await readFile(tasksPath(dataDir))).byteLength > 0, "strut's own tables stay");
  });

  it("another package's Workers app that comes first by name takes Support over, history and all; one that comes after does not", async () => {
    const history = await texts(PACKAGE_WORKERS_APP);
    const dbOf = (app: string) => join(dataDir, "apps", ...app.split("/"), "data.db");
    await installCopy("zeta/hr");
    assert.deepEqual((await listed()).filter((a) => a.workers).map((a) => a.name), [PACKAGE_WORKERS_APP], "it comes after: nothing moves");
    assert.deepEqual(await texts(PACKAGE_WORKERS_APP), history);
    await installCopy("acme/new");
    const NEW = "acme/new/workers";
    assert.deepEqual((await listed()).filter((a) => a.workers).map((a) => a.name), [NEW]);
    assert.deepEqual(await texts(NEW), history, "Support's history came along");
    assert.deepEqual(await customersIn(NEW), [{ id: "acme-corp" }], "and the customers");
    assert.deepEqual(await readAppState(dataDir, NEW, "ada-admin"), { tab: "support" });
    assert.ok(!existsSync(dbOf(PACKAGE_WORKERS_APP)), "the old app keeps no copy");
    assert.ok(await strut.workspace.getApp(PACKAGE_WORKERS_APP), "and stays installed: an uninstall is a person's");
    const db = await strut.services.appDb!.open(NEW);
    assert.deepEqual(rowsOf(db, "SELECT name FROM _strut_migrations ORDER BY name").map((r) => r["name"]), ["001-support.sql", "002-customers.sql"], "its own copies of the files were applied already");
    const r = await host(WORKERS_APP, "support/receive", { records: [said(5, ADA, "after the move")] });
    assert.equal(r.status, 200, JSON.stringify(r.value));
    assert.deepEqual((await texts(NEW)).slice(-1), ["after the move"], "the daemon's push reaches it");
  });

  /** The test package again under another name (`acme/staff` → `pkg`), installed. */
  const installCopy = async (pkg: string) => {
    const dir = join(root, pkg.replace("/", "-"));
    await cp(WORKERS_PACKAGE_DIR, dir, { recursive: true });
    for (const f of ["strut.yaml", join("steps", "peek.ts"), join("apps", "workers", "app.yaml")]) {
      await writeFile(join(dir, f), (await readFile(join(dir, f), "utf8")).replaceAll("acme/staff", pkg));
    }
    const res = await strut.app.request("/packages/install", { method: "POST", headers: { authorization: `Bearer ${KEY}`, ...json }, body: JSON.stringify({ ref: `file:${dir}` }) });
    assert.equal(res.status, 201, await res.clone().text());
  };
});
