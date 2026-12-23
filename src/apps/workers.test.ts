import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStrut, type Strut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { appIdentity, signInTicket } from "../auth.js";
import { hostConfigFromEnv } from "../server.js";
import { kitForTests } from "../test-util/app-kit.js";
import { STEP_RUN_TOOL } from "./tools.js";
import { WORKERS_APP } from "./workers-app.js";
import { installWorkersPackage, PACKAGE_WORKERS_APP } from "../test-util/workers-package.js";
import { inProcessDoor, STAFF_ROUTES } from "../steps/lib/_admin-door.js";
import payoutsStep from "../steps/lib/staff/payouts.js";
import payoutReadStep from "../steps/lib/staff/payout-read.js";

/**
 * The `staff/payout*` steps: the payout routes (src/payments/payout-routes.ts)
 * as the box's Workers app calls them — an installed package's admin app
 * (./workers-app.ts; here the test package, src/test-util/workers-package.ts).
 * Their door (only an admin's page shown to an admin, and `/tasks/payouts`
 * alone); the app's listing (full scope alone); and its calls as an admin,
 * a member, a visitor and a peer. The page's own code is the package's,
 * tested there.
 */

const KEY = "staff-app-key";
const PEER_KEY = "staff-peer-key";
const quiet = { serveUi: false, enableChat: false, enableMcp: true, scheduler: false, autoResume: false, wakeDelayMs: 0 } as const;
const seedsOff = { jamie: false, knowledge: false, earnings: false, job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false } as const;
const PAYOUT = "a".repeat(64);

describe("the staff door, outside a page", () => {
  it("a staff/* step refuses a workflow, a model-written page, a member's view of strut's own, and a call with no door", async () => {
    const door = { staffAdmin: { call: async () => ({ ok: true, status: 200, body: { payouts: [] } }) } };
    const run = (ctx: object) => payoutsStep.run({}, { services: door, ...ctx } as never);
    await assert.rejects(() => run({}), /an admin's/);
    await assert.rejects(() => run({ app: { name: "acme/x", version: "v1", admin: true } }), /an admin's/, "a model-written page, even granted it");
    await assert.rejects(() => run({ app: { name: "strut/earnings", version: "v1", firstParty: true } }), /an admin's/, "strut's own page shown to a member");
    await assert.rejects(() => run({ app: { name: PACKAGE_WORKERS_APP, version: "v1", packageAdmin: true } }), /an admin's/, "a package's admin app shown to a member");
    await assert.rejects(() => payoutsStep.run({}, { app: { name: PACKAGE_WORKERS_APP, version: "v1", packageAdmin: true, admin: true }, services: {} } as never), /door is not on this call/);
    // A package's own admin app shown to an admin (./workers-app.ts), and strut's own admin page.
    assert.deepEqual(await run({ app: { name: PACKAGE_WORKERS_APP, version: "v1", packageAdmin: true, admin: true } }), { payouts: [] });
    assert.deepEqual(await run({ app: { name: "strut/earnings", version: "v1", firstParty: true, admin: true } }), { payouts: [] });
  });

  it("the door reaches /tasks/payouts alone; a refusal comes back as the step's error, its code first", async () => {
    const sent: string[] = [];
    const door = inProcessDoor(async (req) => (sent.push(new URL(req.url).pathname), new Response(JSON.stringify({ error: "unknown_payout: no such payout", code: "unknown_payout" }), { status: 404 })), STAFF_ROUTES, "staff");
    await assert.rejects(() => door.call("GET", "/earnings/wallet"), /reaches its own routes alone/);
    await assert.rejects(() => door.call("GET", "/tasks/payoutsx"), /reaches its own routes alone/);
    await assert.rejects(() => door.call("GET", "/tasks/types"), /reaches its own routes alone/, "nothing else answers under /tasks");
    assert.deepEqual(await door.call("POST", `/tasks/payouts/${PAYOUT}/read`), { ok: false, status: 404, body: { error: "unknown_payout: no such payout", code: "unknown_payout" } });
    assert.deepEqual(sent, [`/tasks/payouts/${PAYOUT}/read`]);
    await assert.rejects(() => payoutReadStep.run({ key: PAYOUT }, { app: { name: PACKAGE_WORKERS_APP, version: "v1", packageAdmin: true, admin: true }, services: { staffAdmin: door } } as never), /^Error: unknown_payout: no such payout$/);
  });
});

// ── a strut ────────────────────────────────────────────────────────────────

describe("the Workers app — a package's, an admin's, and its page's calls", () => {
  let strut: Strut;
  let root: string;
  const saved = { api: process.env["STRUT_API_KEY"], peer: process.env["STRUT_PEER_KEY"] };

  before(async () => {
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_PEER_KEY"] = PEER_KEY;
    const kit = await kitForTests();
    root = await mkdtemp(join(tmpdir(), "strut-staff-app-"));
    const workspace = new WorkspaceManager(join(root, "ws"));
    strut = await createStrut({ ...quiet, ...seedsOff, workspace, kit });
    await installWorkersPackage((path, init) => strut.app.request(path, init), { authorization: `Bearer ${KEY}` });
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true });
    for (const [k, v] of [["STRUT_API_KEY", saved.api], ["STRUT_PEER_KEY", saved.peer]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const auth = { authorization: `Bearer ${KEY}` };
  const peer = { authorization: `Bearer ${PEER_KEY}` };
  const signIn = async (actor: string, role: "admin" | "member") => {
    const res = await strut.app.request("/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: signInTicket(actor, role)!.ticket }) });
    assert.equal(res.status, 200, await res.clone().text());
    return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  /** A page's call through a door, as its host relays it: `{ result }` or `{ error }`. */
  const door = async (path: string, headers: Record<string, string>, type: string, config: Record<string, unknown> = {}, app = appIdentity(PACKAGE_WORKERS_APP, "v1")) => {
    const res = await strut.app.request(path, {
      method: "POST",
      headers: { "x-strut-ui": "1", "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type, config, app } } }),
    });
    const text = await res.text();
    if (res.status !== 200) return { error: `HTTP ${res.status}: ${text}`, result: undefined as any };
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    const msg = JSON.parse(line ? line.slice(6) : text) as { result?: { isError?: boolean; content: Array<{ text: string }> }; error?: unknown };
    if (!msg.result) return { error: JSON.stringify(msg.error), result: undefined as any };
    const value = JSON.parse(msg.result.content[0]!.text) as any;
    return msg.result.isError ? { error: JSON.stringify(value) as string, result: undefined as any } : { error: undefined, result: value };
  };
  const page = (cookie: Promise<string>) => async (type: string, config: Record<string, unknown> = {}) => door("/mcp", { cookie: await cookie }, type, config);
  it("strut seeds none: the package's app is the Workers app, marked on GET /apps; a host config's `workersApp: false` is still taken and changes nothing", async () => {
    assert.equal(await strut.workspace.getApp(WORKERS_APP).catch(() => null), null);
    const listed = ((await (await strut.app.request("/apps", { headers: auth })).json()) as { apps: Array<{ name: string; workers?: true }> }).apps;
    assert.deepEqual(listed.filter((a) => a.workers).map((a) => a.name), [PACKAGE_WORKERS_APP]);
    const file = join(root, "host.json");
    await writeFile(file, JSON.stringify({ workersApp: false }));
    assert.deepEqual(hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), {});
    await writeFile(file, JSON.stringify({ workersApp: true }));
    assert.throws(() => hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), /"workersApp" must be false/);
  });

  it("is an admin's: GET /apps lists it to full scope alone; its files, versions and usage refuse a member and a peer", async () => {
    const names = async (headers: Record<string, string>) => ((await (await strut.app.request("/apps", { headers })).json()) as { apps?: Array<{ name: string }> }).apps?.map((a) => a.name) ?? [];
    assert.ok((await names(auth)).includes(PACKAGE_WORKERS_APP));
    assert.ok((await names({ cookie: await signIn("ada", "admin") })).includes(PACKAGE_WORKERS_APP), "an admin's session");
    const member = await signIn("bo", "member");
    assert.ok(!(await names({ cookie: member })).includes(PACKAGE_WORKERS_APP), "never a member's");
    assert.ok(!(await names(peer)).includes(PACKAGE_WORKERS_APP), "never a peer's");
    const at = `/apps/${encodeURIComponent(PACKAGE_WORKERS_APP)}`;
    for (const path of [`${at}/v1/files`, `${at}/v1/files/dist/index.html`, `${at}/versions`, `${at}/usage`]) {
      assert.equal((await strut.app.request(path, { headers: { cookie: member, "x-strut-ui": "1" } })).status, 403, path);
      assert.notEqual((await strut.app.request(path, { headers: peer })).status, 200, path);
    }
  });

  it("an admin's page reads the payouts and saves their settings; the routes themselves are full scope's alone", async () => {
    const admin = page(signIn("ada", "admin"));
    const read = await admin("staff/payouts");
    assert.equal(read.error, undefined, read.error);
    assert.deepEqual(read.result.payouts, []);
    assert.equal(read.result.settings.on, false, "off until an admin turns them on");
    const savedSettings = await admin("staff/save-payouts", { on: true, minSats: 1_000, workerDaySats: 100_000, serverDaySats: 1_000_000 });
    assert.equal(savedSettings.error, undefined, savedSettings.error);
    assert.equal((await admin("staff/payouts")).result.settings.on, true);
    assert.match((await admin("staff/payout-read", { key: PAYOUT })).error ?? "", /unknown_payout/);
    // The route itself.
    assert.equal((await strut.app.request("/tasks/payouts")).status, 401, "no key");
    assert.equal((await strut.app.request("/tasks/payouts", { headers: auth })).status, 200);
    assert.equal((await strut.app.request("/tasks/payouts", { headers: peer })).status, 403, "a peer's read");
    assert.equal((await strut.app.request("/tasks/payouts", { headers: { cookie: await signIn("bo", "member"), "x-strut-ui": "1" } })).status, 403, "a member's session");
  });

  it("a member's session on the same page, a visitor and a peer are refused every staff/* step", async () => {
    const member = page(signIn("bo", "member"));
    const configs: Record<string, Record<string, unknown>> = {
      "staff/save-payouts": { on: true, minSats: 1, workerDaySats: 1, serverDaySats: 1 },
      "staff/payout-read": { key: PAYOUT },
      "staff/payout-resolve": { key: PAYOUT, action: "drop" },
    };
    for (const type of ["staff/payouts", "staff/save-payouts", "staff/payout-read", "staff/payout-resolve"]) {
      const r = await member(type, configs[type] ?? {});
      assert.ok(r.error, type);
      assert.match(r.error, /admin/, type);
    }
    // A visitor: the Workers app is not in the public view (and its steps are an admin's).
    assert.ok((await door("/public/mcp", {}, "staff/payouts")).error, "a visitor gets nothing");
    // A peer: its key holds no full scope here.
    assert.ok((await door("/mcp", peer, "staff/payouts")).error, "a peer gets nothing");
    assert.ok((await door("/mcp", peer, "staff/payout-resolve", { key: PAYOUT, action: "drop" })).error, "nor settles a payout");
  });

  it("nothing else answers under /tasks: the task store strut once kept is gone", async () => {
    for (const path of ["/tasks/types", "/tasks/stats", "/tasks/workers", "/tasks/invites", "/tasks"]) {
      assert.equal((await strut.app.request(path, { headers: auth })).status, 404, path);
    }
  });
});
