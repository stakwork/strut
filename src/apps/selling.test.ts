import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStrut, type Strut } from "../createStrut.js";
import { FileWorkspaceStore } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { appIdentity, signInTicket } from "../auth.js";
import { treeHash } from "../version.js";
import { FakeWallet } from "../payments/fake-wallet.js";
import { lightningCapability } from "../payments/lightning.js";
import { kitForTests } from "../test-util/app-kit.js";
import type { KitLocation } from "./kit.js";
import { STEP_RUN_TOOL } from "./tools.js";
import { SELLING_APP, SELLING_DIR, seedSellingApp } from "./selling-seed.js";
import viewStep from "../steps/lib/selling/view.js";

/**
 * `strut/selling` (specs/API.md §14.14): what anyone may run here and for
 * how much, as an app a host frames for an admin. Its seed beside
 * `strut/earnings`; that it is an ADMIN's; and that its `selling/*` steps
 * read and save the public view's record in process for strut's own page
 * shown to an admin, and for nothing else.
 */

const KEY = "selling-app-key";
const quiet = { serveUi: false, enableChat: false, enableMcp: true, scheduler: false } as const;
const seedsOff = { views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false } as const;

describe("strut/selling: its steps outside its page", () => {
  it("refuse a workflow, an agent's tool, and any page but strut's own shown to an admin", async () => {
    const door = { sellingAdmin: { call: async () => ({ ok: true, status: 200, body: { surface: {} } }) } };
    await assert.rejects(viewStep.run({}, { services: door } as never), /admin's: only strut's own Selling page/);
    await assert.rejects(viewStep.run({}, { services: door, app: { name: "acme/x", version: "v1", firstParty: false, admin: true } } as never), /admin's/);
    await assert.rejects(viewStep.run({}, { services: {}, app: { name: SELLING_APP, version: "v1", firstParty: true, admin: true } } as never), /door is not on this call/);
  });
});

describe("strut/selling — seeded, an admin's, and its page's calls", () => {
  let kit: KitLocation;
  let strut: Strut;
  let saved: string | undefined;
  const dirs: string[] = [];
  const tmp = async (p: string) => {
    const d = await mkdtemp(join(tmpdir(), p));
    dirs.push(d);
    return d;
  };

  before(async () => {
    kit = await kitForTests();
    saved = process.env["STRUT_API_KEY"];
    process.env["STRUT_API_KEY"] = KEY;
    strut = await createStrut({
      ...quiet,
      ...seedsOff,
      workspace: new FileWorkspaceStore(await tmp("strut-selling-app-")),
      store: new MemoryRunStore(),
      kit,
      services: { lightning: lightningCapability(new FakeWallet()) },
    });
    await strut.workspace.createWorkflow("summarize", 'name: summarize\ninput:\n  q: { type: string }\nsteps:\n  - id: say\n    type: log\n    config:\n      message: "{{ input.q }}"\n');
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    if (saved === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = saved;
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  const signIn = async (actor: string, role: "admin" | "member") => {
    const ticket = signInTicket(actor, role)!.ticket;
    const res = await strut.app.request("/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket }) });
    assert.equal(res.status, 200, await res.clone().text());
    return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  /** The page's call through strut's own MCP door, as a framed page's host relays it. */
  const call = async (cookie: string, type: string, config: Record<string, unknown> = {}) => {
    const res = await strut.app.request("/mcp", {
      method: "POST",
      headers: { cookie, "x-strut-ui": "1", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type, config, app: appIdentity(SELLING_APP, "v1") } } }),
    });
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    const msg = JSON.parse(line ? line.slice(6) : text) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    const body = msg.result.content[0]!.text;
    return { isError: !!msg.result.isError, value: (() => { try { return JSON.parse(body); } catch { return body; } })() as any };
  };

  it("is seeded at boot beside Earnings: built, first-party, `admin: true`; a reboot is a no-op; `earnings: false` seeds neither", async () => {
    const app = await strut.apps.get(SELLING_APP);
    assert.ok(app, "seeded");
    assert.deepEqual([app.version, app.publisher, app.versions[app.version]?.source, app.stale], ["v1", "strut", "seed", false]);
    assert.equal(app.hash, await treeHash(SELLING_DIR));
    assert.equal(app.manifest.admin, true);
    assert.equal(app.manifest.title, "Selling");
    const info = JSON.parse(await readFile(join(app.dir, "dist", "build.json"), "utf8"));
    assert.deepEqual(info.warnings, []);
    assert.match(await readFile(join(app.dir, "dist", "index.html"), "utf8"), /Reading what is public/);
    assert.deepEqual(await seedSellingApp({ workspace: strut.workspace, kit }), { version: "v1", changed: false });

    const off = await createStrut({ ...quiet, ...seedsOff, workspace: new FileWorkspaceStore(await tmp("strut-selling-off-")), store: new MemoryRunStore(), kit, earnings: false });
    assert.equal(await off.apps.get(SELLING_APP), null);
    await off.close?.();
  });

  it("is listed to an admin's session, never to a member's", async () => {
    const names = async (cookie: string) => ((await (await strut.app.request("/apps", { headers: { cookie } })).json()) as { apps: Array<{ name: string }> }).apps.map((a) => a.name);
    assert.ok((await names(await signIn("ada-1", "admin"))).includes(SELLING_APP));
    assert.ok(!(await names(await signIn("bo-1", "member"))).includes(SELLING_APP));
  });

  it("an admin's page reads the record, the workflows and what one reaches, and saves the record whole; a refusal names the item", async () => {
    const admin = await signIn("ada-1", "admin");
    const view = await call(admin, "selling/view");
    assert.equal(view.isError, false, JSON.stringify(view.value));
    assert.deepEqual(view.value.surface.runnable, []);

    const list = await call(admin, "selling/workflows");
    assert.equal(list.isError, false, JSON.stringify(list.value));
    assert.deepEqual(list.value.workflows.find((w: { name: string }) => w.name === "summarize"), { name: "summarize" });

    const item = await call(admin, "selling/item", { workflow: "summarize" });
    assert.equal(item.isError, false, JSON.stringify(item.value));
    assert.deepEqual([item.value.can, item.value.input, item.value.wallet], [{ spends: false, acts: false, code: false }, true, true]);

    const surface = { ...view.value.surface, workflows: [{ name: "summarize" }], runnable: [{ kind: "workflow", name: "summarize", base: 0.25 }], visitors: { signIn: ["sphinx", "lnurl"] } };
    const put = await call(admin, "selling/save", { surface });
    assert.equal(put.isError, false, JSON.stringify(put.value));
    assert.deepEqual(put.value.surface.runnable, [{ kind: "workflow", name: "summarize", base: 0.25 }]);
    const kept = (await (await strut.app.request("/public-view", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { surface: { runnable: unknown[]; visitors: unknown } };
    assert.deepEqual([kept.surface.runnable, kept.surface.visitors], [[{ kind: "workflow", name: "summarize", base: 0.25 }], { signIn: ["sphinx", "lnurl"] }]);

    const refused = await call(admin, "selling/save", { surface: { ...surface, runnable: [{ kind: "workflow", name: "summarize", markup: 2 }] } });
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused.value), /markup needs a per-run cap/);
  });

  it("a member's session is refused every selling step", async () => {
    const member = await signIn("bo-1", "member");
    for (const [type, config] of [["selling/view", {}], ["selling/workflows", {}], ["selling/item", { workflow: "summarize" }], ["selling/save", { surface: {} }]] as const) {
      const r = await call(member, type, config);
      assert.equal(r.isError, true, type);
      assert.match(JSON.stringify(r.value), /admin/, type);
    }
  });
});
