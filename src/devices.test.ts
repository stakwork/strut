import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { createStrut, type Strut } from "./createStrut.js";
import { createRegistry } from "./steps/registry.js";
import { defineStep } from "./core.js";
import { FileWorkspaceStore } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { appIdentity, hostKeys, pairPoll } from "./auth.js";
import { normalCode } from "./devices.js";
import { kitForTests } from "./test-util/app-kit.js";

/**
 * A device pairs with an app (src/devices.ts): it asks for a code, an admin
 * types the code into the app (`device/pair`), and its poll gets a paired
 * token. The token calls the app's `hosts.device` steps on `POST /mcp`, as
 * the device, and nothing else; removing the device ends it at once.
 */

const KEY = "devices-key";
const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

/** What a device's call sees: who it runs as, the host and the app. */
const receive = defineStep({
  type: "test/receive",
  input: z.object({}),
  output: z.any(),
  run: async (_cfg, ctx) => ({ host: ctx.host ?? null, app: ctx.app?.name ?? null, actor: ctx.actor ?? null }),
});
const other = defineStep({ type: "test/other", input: z.object({}), output: z.any(), run: async () => ({ ok: true }) });

/** A tool result's body: the step's output, or `{ error }`. */
const toolResult = (text: string): { result?: any; error?: string } => {
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  const r = JSON.parse(line ? line.slice(6) : text).result as { isError?: boolean; structuredContent?: unknown; content: Array<{ text: string }> };
  const raw = r.content[0]!.text;
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    body = raw;
  }
  if (r.isError) return { error: typeof body === "object" && body?.error ? String(body.error) : String(raw) };
  return { result: r.structuredContent ?? body };
};

describe("a device pairs with an app (src/devices.ts)", () => {
  const saved = { api: process.env["STRUT_API_KEY"], hosts: process.env["STRUT_HOST_KEYS"] };
  let root: string;
  let strut: Strut;
  const versions: Record<string, string> = {};

  const publish = async (name: string, yaml: string) => {
    const dir = join(root, "src", name);
    for (const [rel, text] of Object.entries({ "app.yaml": yaml, "src/App.tsx": 'export default function App() { return <p className="p-2">hi</p>; }\n' })) {
      await mkdir(join(dir, dirname(rel)), { recursive: true });
      await writeFile(join(dir, rel), text, "utf8");
    }
    const published = await strut.apps.publish(dir, name, { surface: "person" });
    versions[name] = published.version;
  };

  /** The app's page calls `type` (with the key: an admin's call, unless `headers` say otherwise). */
  const page = async (app: string, type: string, config: Record<string, unknown>, headers: Record<string, string> = { authorization: `Bearer ${KEY}` }) => {
    const res = await strut.app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "step_run", arguments: { type, config, app: appIdentity(app, versions[app]!) } } }),
    });
    return toolResult(await res.text());
  };

  /** A device's call of `step_run` with its paired token. */
  const device = async (token: string, args: { app: string; type: string; config?: unknown }) => {
    const res = await strut.app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "step_run", arguments: { config: {}, ...args } } }),
    });
    const text = await res.text();
    // The gate's refusal is plain JSON; the door's answer is JSON-RPC.
    return { status: res.status, text, ...(text.includes('"jsonrpc"') ? toolResult(text) : {}) } as { status: number; text: string; result?: any; error?: string };
  };

  const start = async () => {
    const res = await strut.app.request("/devices/pair", { method: "POST" });
    assert.equal(res.status, 200);
    return (await res.json()) as { code: string; poll: string; expiresAt: number; interval: number };
  };
  const poll = (handle: string) => strut.app.request("/devices/pair/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ poll: handle }) });

  /** Pairs a new device with `app` as `name`: its id and token. */
  const pairNew = async (app: string, name: string) => {
    const started = await start();
    const paired = await page(app, "device/pair", { code: started.code, name });
    assert.equal(paired.error, undefined, paired.error);
    const res = await poll(started.poll);
    assert.equal(res.status, 200);
    return (await res.json()) as { token: string; device: string; app: string; name?: string };
  };

  before(async () => {
    process.env["STRUT_API_KEY"] = KEY;
    delete process.env["STRUT_HOST_KEYS"];
    root = await mkdtemp(join(tmpdir(), "strut-devices-"));
    strut = await createStrut({
      workspace: new FileWorkspaceStore(join(root, "ws")),
      store: new MemoryRunStore(),
      registry: await createRegistry([receive, other]),
      kit: await kitForTests(),
      scheduler: false,
      serveUi: false,
      enableChat: false,
      enableMcp: true,
      job: false,
      orchestrator: false,
      builder: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
      views: false,
    });
    const grants = "grants:\n  steps: [device/pair, device/list, device/remove, test/receive]\n";
    await publish("rover", `title: Rover\nhosts:\n  device:\n    steps: [test/receive]\n${grants}`);
    await publish("garden", `title: Garden\nhosts:\n  device:\n    steps: [test/receive]\n${grants}`);
    await publish("closed", `title: Closed\n${grants}`);
  });

  after(async () => {
    await strut.close?.();
    await rm(root, { recursive: true, force: true });
    if (saved.api === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = saved.api;
    if (saved.hosts === undefined) delete process.env["STRUT_HOST_KEYS"];
    else process.env["STRUT_HOST_KEYS"] = saved.hosts;
  });

  it("asks for a code with no credential, waits, and gets its token once an admin types it", async () => {
    const started = await start();
    assert.match(started.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    assert.equal(started.interval, 5);
    assert.ok(started.expiresAt > Date.now());

    const waiting = await poll(started.poll);
    assert.equal(waiting.status, 202);
    assert.deepEqual(await waiting.json(), { pending: true });

    // Typed as a person types it: lower case, no dash.
    const paired = await page("rover", "device/pair", { code: started.code.replace("-", "").toLowerCase(), name: "Rover 1" });
    assert.equal(paired.error, undefined, paired.error);
    assert.equal(paired.result.name, "Rover 1");

    const got = await poll(started.poll);
    assert.equal(got.status, 200);
    const body = (await got.json()) as { token: string; device: string; app: string; name: string };
    assert.match(body.token, /^strut-paired\./);
    assert.equal(body.device, paired.result.device);
    assert.equal(body.app, "rover");
    assert.equal(body.name, "Rover 1");

    // Once: the same poll again is refused, and the code is spent.
    assert.equal((await poll(started.poll)).status, 401);
    assert.match((await page("rover", "device/pair", { code: started.code, name: "Rover 2" })).error ?? "", /no device is showing/);
  });

  it("calls its app's hosts.device steps as itself, and nothing else", async () => {
    const { token, device: id } = await pairNew("rover", "Rover 3");
    const ok = await device(token, { app: "rover", type: "test/receive" });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(ok.result, { host: { name: "device", account: `device:${id}`, unlinked: false }, app: "rover", actor: `device:${id}` });

    // A step its app does not list for devices.
    const notListed = await device(token, { app: "rover", type: "test/other" });
    assert.equal(notListed.status, 403);
    assert.match(notListed.error ?? "", /hosts\.device/);

    // Another app, even one that takes devices.
    const elsewhere = await device(token, { app: "garden", type: "test/receive" });
    assert.notEqual(elsewhere.status, 200);
    assert.match(elsewhere.error ?? "", /paired with rover/);

    // Every other route.
    for (const [method, path] of [["GET", "/apps"], ["GET", "/workflows"], ["POST", "/workflows/x/run"], ["GET", "/people/places"], ["POST", "/mcp/builder"]] as const) {
      const res = await strut.app.request(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
      assert.equal(res.status, 403, `${method} ${path}`);
    }
  });

  it("is listed by its app, and removing it ends its token at once", async () => {
    const { token, device: id } = await pairNew("rover", "Rover 4");
    const listed = await page("rover", "device/list", {});
    assert.ok((listed.result.devices as Array<{ device: string; name?: string }>).some((d) => d.device === id && d.name === "Rover 4"));
    assert.ok(!((await page("garden", "device/list", {})).result.devices as Array<{ device: string }>).some((d) => d.device === id));

    // Another app cannot remove it.
    assert.deepEqual((await page("garden", "device/remove", { device: id })).result, { removed: false });
    assert.equal((await device(token, { app: "rover", type: "test/receive" })).status, 200);

    assert.deepEqual((await page("rover", "device/remove", { device: id })).result, { removed: true });
    const after = await device(token, { app: "rover", type: "test/receive" });
    assert.equal(after.status, 401);
    assert.match(after.text ?? "", /no longer paired/);
    assert.ok(!((await page("rover", "device/list", {})).result.devices as Array<{ device: string }>).some((d) => d.device === id));
  });

  it("refuses a code nobody shows, an app that takes no device, and anyone but an admin's page", async () => {
    assert.match((await page("rover", "device/pair", { code: "ABCD-EFGH", name: "Typo" })).error ?? "", /no device is showing "ABCD-EFGH"/);

    const started = await start();
    assert.match((await page("closed", "device/pair", { code: started.code, name: "Nope" })).error ?? "", /lets no device call it/);

    // A member's page.
    const ticket = (await (
      await strut.app.request("/auth/ticket", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` }, body: JSON.stringify({ actor: "mia-1", role: "member" }) })
    ).json()) as { ticket: string };
    const session = await strut.app.request("/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: ticket.ticket }) });
    const cookie = (session.headers.get("set-cookie") ?? "").split(";")[0]!;
    const member = await page("rover", "device/pair", { code: started.code, name: "Mine" }, { cookie, "x-strut-ui": "1" });
    assert.match(member.error ?? "", /only an admin/);

    // The code still waits for an admin.
    assert.equal((await poll(started.poll)).status, 202);
  });

  it("tells a device whose code no longer waits to ask again, and refuses a poll it did not sign", async () => {
    const res = await poll(pairPoll("never-asked", Date.now() + 60_000));
    assert.equal(res.status, 404);
    assert.match(((await res.json()) as { error: string }).error, /ask for a new one/);
    assert.equal((await poll("strut-pair.forged.sig")).status, 401);
    assert.equal((await strut.app.request("/devices/pair/token", { method: "POST", body: "not json" })).status, 401);
  });

  it("takes no host key named device", () => {
    process.env["STRUT_HOST_KEYS"] = "device:sneaky,sphinx:fine";
    try {
      assert.deepEqual([...hostKeys().keys()], ["sphinx"]);
    } finally {
      delete process.env["STRUT_HOST_KEYS"];
    }
  });
});

describe("a pairing code as typed (normalCode)", () => {
  it("takes any case, dashes and spaces, and nothing outside the code's letters", () => {
    assert.equal(normalCode("kq7m-2pxd"), "KQ7M2PXD");
    assert.equal(normalCode(" KQ7M 2PXD "), "KQ7M2PXD");
    assert.equal(normalCode("KQ7M-2PX0"), undefined); // 0 is never in a code
    assert.equal(normalCode("KQ7M"), undefined);
    assert.equal(normalCode(42), undefined);
  });
});
