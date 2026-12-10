import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve, type ServerType } from "@hono/node-server";

import { createStrut, type Strut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { appIdentity, signInTicket } from "../auth.js";
import type { OnWriteMark } from "../core.js";
import { kitForTests } from "../test-util/app-kit.js";
import { setEnv } from "../test-util/public-door.js";
import { STEP_RUN_TOOL } from "./tools.js";
import { WORKERS_APP } from "./workers-app.js";
import { startFakeSphinxDaemon, type FakeSphinxDaemon } from "../../scripts/fake-sphinx-daemon.js";

/**
 * A PACKAGE'S OWN STEPS AS SUPPORT (requires.sphinx, src/packages/fence.ts;
 * on: payout.paid, src/packages/on.ts): the test package `acme/desk`
 * (`__fixtures__/support-package/`) is the box's Workers app and says
 * `requires.sphinx: true`. On a strut on a port, the stand-in daemon pushes
 * each DM record as the real one does — `support/receive` on `strut/workers`
 * — which reaches the package's OWN `support/receive` (package-first); its
 * bag holds no `sphinx`, and the welcome run it starts for its app sends. An
 * admin's call of its own step sends; a member's gets nothing. A worker's
 * payout paid runs its `payout.paid` workflow for its app, which sends its
 * own line.
 */

const KEY = "support-package-key";
const HOST = "support-package-host";
const MESSAGE = "support-package-message";
const PAY = "support-package-pay";
const json = { "content-type": "application/json" };
const quiet = { serveUi: false, enableChat: false, enableMcp: true, scheduler: false, autoResume: false, wakeDelayMs: 0 } as const;
const seedsOff = { jamie: false, knowledge: false, earnings: false, job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false } as const;

const PACKAGE_DIR = fileURLToPath(new URL("./__fixtures__/support-package/", import.meta.url));
const DESK = "acme/desk/workers";
const ADA = `02${"a1".repeat(32)}`;
const ADA_ACTOR = `secp:${ADA.slice(2)}`;
const ADA_ADDRESS = `${ADA}_03${"d".repeat(64)}_1099511627776`;

const until = async <T>(what: string, fn: () => Promise<T | undefined | null | false>, ms = 8000): Promise<T> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("a package's own steps send as Support (requires.sphinx, on: payout.paid)", () => {
  let root: string;
  let strut: Strut;
  let server: ServerType;
  let daemon: FakeSphinxDaemon;
  let restoreEnv: () => void;
  let admin: string;
  let member: string;
  const store = new MemoryRunStore();

  before(async () => {
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_HOST_KEYS: `sphinx:${HOST}`, LIGHTNING_DAEMON_URL: undefined, LIGHTNING_DAEMON_TOKEN: undefined, LIGHTNING_DAEMON_PAY_TOKEN: undefined, LIGHTNING_DAEMON_MESSAGE_TOKEN: undefined, LIGHTNING_NWC_URL: undefined });
    root = await mkdtemp(join(tmpdir(), "strut-support-package-"));
    strut = await createStrut({
      ...quiet,
      ...seedsOff,
      workspace: new WorkspaceManager(join(root, "ws")),
      store,
      kit: await kitForTests(),
      payments: { rate: async () => ({ usdPerBtc: 100_000, at: new Date().toISOString(), source: "test" }) },
    });
    const url = await new Promise<string>((ok) => {
      server = serve({ fetch: strut.app.fetch, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) => ok(`http://127.0.0.1:${info.port}`));
    });
    daemon = await startFakeSphinxDaemon({ port: 0, token: "support-package-receive", payToken: PAY, messageToken: MESSAGE, settleAfterMs: 0, strutUrl: url, strutHostKey: HOST, pushRetryMs: 50 });
    const wallet = await strut.app.request("/earnings/wallet", { method: "PUT", headers: { authorization: `Bearer ${KEY}`, ...json }, body: JSON.stringify({ provider: "sphinx", url: daemon.url, token: "support-package-receive", payToken: PAY, messageToken: MESSAGE }) });
    assert.equal(wallet.status, 200, await wallet.text());
    const installed = await strut.app.request("/packages/install", { method: "POST", headers: { authorization: `Bearer ${KEY}`, ...json }, body: JSON.stringify({ ref: `file:${PACKAGE_DIR}` }) });
    assert.equal(installed.status, 201, await installed.text());
    admin = await signIn("ada-admin", "admin");
    member = await signIn("mo-member", "member");
  });
  after(async () => {
    await daemon?.close();
    server?.close();
    await strut?.close?.().catch(() => {});
    restoreEnv?.();
    await rm(root, { recursive: true, force: true });
  });

  const signIn = async (actor: string, role: "admin" | "member") => {
    const res = await strut.app.request("/auth/session", { method: "POST", headers: json, body: JSON.stringify({ ticket: signInTicket(actor, role)!.ticket }) });
    assert.equal(res.status, 200, await res.clone().text());
    return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  /** The desk's page shown to `cookie`'s viewer: `{ result }` or `{ error }`. */
  const page = async (type: string, config: Record<string, unknown> = {}, cookie = admin): Promise<{ result?: any; error?: string }> => {
    const res = await strut.app.request("/mcp", {
      method: "POST",
      headers: { "x-strut-ui": "1", cookie, ...json, accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type, config, app: appIdentity(DESK, "v1") } } }),
    });
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    const msg = JSON.parse(line ? line.slice(6) : text) as { result?: { isError?: boolean; content: Array<{ text: string }> } };
    const value = JSON.parse(msg.result!.content[0]!.text);
    return msg.result!.isError ? { error: value.error ?? JSON.stringify(value) } : { result: value.result ?? value };
  };
  /** The daemon's own call, as one contact, by the name it uses. */
  const host = async (type: string, config: Record<string, unknown>, account = ADA) => {
    const res = await strut.app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${HOST}`, "x-strut-account": `sphinx:${account}`, ...json, accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { app: WORKERS_APP, type, config } } }),
    });
    const body = (await res.json()) as { result?: { content: Array<{ text: string }> } };
    const value = JSON.parse(body.result?.content[0]?.text ?? "null");
    return { status: res.status, value: value?.result ?? value };
  };
  const feed = async () => ((await (await fetch(`${daemon.url}/dms`, { headers: { authorization: `Bearer ${MESSAGE}` } })).json()) as { dms: Array<Record<string, any>> }).dms;
  const dms = async () => (await strut.services.appDb!.open(DESK)).prepare("SELECT pubkey, kind, from_me, text FROM dms ORDER BY key").all().map((r) => ({ ...r }));

  it("installs with the grant shown, and its app is the box's Workers app", async () => {
    const res = await strut.app.request("/packages", { headers: { authorization: `Bearer ${KEY}` } });
    const { packages } = (await res.json()) as { packages: Array<{ package: string; sphinx?: true }> };
    assert.equal(packages.find((p) => p.package === "acme/desk")?.sphinx, true, "GET /packages says its steps send as Support");
    const apps = (await (await strut.app.request("/apps", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { apps: Array<{ name: string; workers?: boolean }> };
    assert.deepEqual(apps.apps.filter((a) => a.workers).map((a) => a.name), [DESK]);
  });

  it("the daemon's push of support/receive reaches the package's own step, whose bag holds no sphinx; the welcome run it starts for its app sends", async () => {
    const res = await fetch(`${daemon.url}/worker-contact`, { method: "POST", headers: json, body: JSON.stringify({ pubkey: ADA, alias: "Ada" }) });
    assert.equal(res.status, 200, await res.text());
    await daemon.drained();
    assert.deepEqual((await dms())[0], { pubkey: ADA, kind: "contact", from_me: 0, text: null }, "kept by acme/desk/support/receive, in the desk's own table");
    const welcome = await until("the desk's welcome", async () => (await feed()).find((d) => d.fromMe && d.peer.pubkey === ADA && d.text === "Welcome to the desk"));
    assert.equal(welcome.status, "sent");
    const runs = await store.listRuns("acme/desk/welcome");
    assert.equal(runs.length, 1, "one welcome, launched by the package's own step for its app");
    // The push itself sends nothing: no sphinx on a host's bag.
    const again = await host("support/receive", { records: [{ id: "ada-hi", peer: { pubkey: ADA }, kind: "message", text: "hi", fromMe: false }] });
    assert.equal(again.status, 200, JSON.stringify(again.value));
    assert.deepEqual(again.value, { kept: 1, sphinx: false });
    assert.deepEqual((await host("acme/desk/peek", {})).value, { app: DESK, sphinx: false, staff: false });
  });

  it("an admin's call of the package's own step sends as Support; the package's step never gets the staff door; a member gets nothing", async () => {
    assert.deepEqual((await page("acme/desk/peek")).result, { app: DESK, sphinx: true, staff: false });
    const sent = await page("acme/desk/send", { to: ADA, text: "Hi Ada, the desk here" });
    assert.equal(sent.error, undefined, sent.error);
    assert.equal(sent.result.status, "sent");
    assert.ok((await feed()).some((d) => d.fromMe && d.text === "Hi Ada, the desk here"), "the daemon sent it");
    for (const type of ["acme/desk/peek", "acme/desk/send"]) {
      assert.match((await page(type, { to: ADA, text: "x" }, member)).error ?? "", /is an admin's app/, type);
    }
  });

  it("a worker's payout paid runs the package's payout.paid workflow for its app, which sends its own line", async () => {
    // Earned an hour ago, released now; payouts on; the worker withdraws to the address their session gave.
    const ledger = await strut.ledger();
    const now = Date.now();
    await ledger.pay({ lease: "lease-1", task: "task-1", worker: ADA_ACTOR, type: "desk", msat: 5_000_000, at: now - 3_600_000, releases: now });
    const on = await strut.app.request("/tasks/payouts/settings", { method: "PUT", headers: { authorization: `Bearer ${KEY}`, ...json }, body: JSON.stringify({ on: true, minSats: 1_000, workerDaySats: 1_000_000, serverDaySats: 10_000_000 }) });
    assert.equal(on.status, 200, await on.text());
    const paid = await strut.tasks!.worker.withdraw!(ADA_ACTOR, { address: ADA_ADDRESS, msat: 2_000_000 });
    assert.equal(paid.state, "settled", JSON.stringify(paid));

    const line = await until("the desk's payout line", async () => (await feed()).find((d) => d.fromMe && d.text === "Paid you 2000 sats"));
    assert.equal(line.peer.pubkey, ADA);
    const [runId] = await store.listRuns("acme/desk/payout-line");
    assert.ok(runId, "the package's payout.paid workflow ran");
    const start = (await store.getRunEvents("acme/desk/payout-line", runId!)).find((e) => e.type === "run.start") as { onWrite?: OnWriteMark; app?: { name: string }; input?: unknown } | undefined;
    assert.deepEqual(start?.onWrite, { package: "acme/desk", event: "payout.paid", payout: paid.key, by: `payout:${paid.key}`, depth: 1 });
    assert.equal(start?.app?.name, DESK, "for the desk's app, as a run it launched");
    assert.deepEqual(start?.input, { event: "payout.paid", key: paid.key, worker: ADA_ACTOR, msat: 2_000_000 });
  });
});
