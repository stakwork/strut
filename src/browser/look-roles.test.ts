// What the page of an app look may do (auth.ts `lookRequest`, src/apps/tools.ts
// `look`): it has the role of the person the run is for, an admin's only on a
// clear yes; it reaches the routes an app's page uses and no other; and an
// admin's rights read there, never write. The page's requests are made here
// as the browser service makes them, with no browser.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { appIdentity } from "../auth.js";
import { EARNINGS_APP } from "../apps/earnings-seed.js";
import { STEP_RUN_TOOL } from "../apps/tools.js";
import { defineStep } from "../core.js";
import { createStrut, type Strut } from "../createStrut.js";
import { FakePayer, FakeWallet } from "../payments/fake-wallet.js";
import { lightningCapability } from "../payments/lightning.js";
import { runSingleStep } from "../run-step.js";
import { createRegistry } from "../steps/registry.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { FileWorkspaceStore } from "../workspace.js";
import { BrowserService, type StrutChannelSocket, type StrutFetch } from "./service.js";

type LookInput = Parameters<BrowserService["lookAtApp"]>[1];

/** Keeps what a look asked for, and what strut answers its page with. */
class StandIn extends BrowserService {
  asked: LookInput[] = [];
  override async lookAtApp(_run: string, input: LookInput): ReturnType<BrowserService["lookAtApp"]> {
    this.asked.push(input);
    return { dir: "/tmp", path: "001.png", rendered: true, text: "", errors: [], small: Buffer.from("") } as never;
  }
}

const whoami = defineStep({
  type: "test/whoami",
  effect: "read",
  input: z.object({}),
  output: z.any(),
  run: async (_cfg, ctx) => ({ actor: ctx.actor ?? null, admin: ctx.app?.admin === true }),
});
const save = defineStep({
  type: "test/save",
  effect: "write",
  input: z.object({}),
  output: z.any(),
  run: async (_cfg, ctx) => ({ saved: true, admin: ctx.app?.admin === true }),
});

describe("the page of an app look", () => {
  const saved = process.env["STRUT_API_KEY"];
  const browser = new StandIn();
  const wallet = new FakeWallet({ bolt11: true, startMsat: 50_000_000 });
  const elsewhere = new FakeWallet({ bolt11: true });
  let root: string;
  let strut: Strut;

  before(async () => {
    process.env["STRUT_API_KEY"] = "deploy-key";
    root = await mkdtemp(join(tmpdir(), "strut-look-roles-"));
    strut = await createStrut({
      workspace: new FileWorkspaceStore(join(root, "ws")),
      store: new MemoryRunStore(),
      kit: await kitForTests(),
      registry: await createRegistry([whoami, save]),
      services: { browser, lightning: lightningCapability(wallet) },
      payments: { payer: new FakePayer(), rate: async () => ({ usdPerBtc: 100_000, at: new Date().toISOString(), source: "test" }) },
      enableMcp: true,
      scheduler: false, enableChat: false, job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false, views: false, jamie: false, knowledge: false, concepts: false,
    });
    const src = join(root, "src", "notes");
    for (const [rel, text] of Object.entries({
      "app.yaml": "title: Notes\ngrants:\n  workflows: []\n  steps: [test/whoami, test/save]\n",
      "src/App.tsx": "export default function App() { return <p>notes</p>; }\n",
    })) {
      await mkdir(join(src, dirname(rel)), { recursive: true });
      await writeFile(join(src, rel), text, "utf8");
    }
    const published = await strut.apps.publish(src, "notes", { surface: "person" });
    assert.ok(published.ok, published.ok ? "" : published.errors.join("\n"));
  });
  after(async () => {
    await strut?.close();
    await rm(root, { recursive: true, force: true });
    if (saved === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = saved;
  });

  /** One request of the page, as `openApp` sends it. */
  const ask = (admin: boolean | undefined, path: string, init: RequestInit = {}) => {
    const fetch = (browser as unknown as { strut: StrutFetch }).strut;
    return fetch(new Request(`http://strut.invalid${path}`, init), "ann-1", admin);
  };
  const post = (admin: boolean | undefined, path: string, body: unknown) =>
    ask(admin, path, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-strut-ui": "1" }, body: JSON.stringify(body) });
  const rpc = async (admin: boolean | undefined, method: string, params: unknown) => {
    const text = await (await post(admin, "/mcp", { jsonrpc: "2.0", id: 1, method, params })).text();
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    return (JSON.parse(line ? line.slice(6) : text) as { result: any }).result;
  };
  const call = async (admin: boolean | undefined, app: string, type: string, config: Record<string, unknown> = {}) => {
    const r = await rpc(admin, "tools/call", { name: STEP_RUN_TOOL, arguments: { type, config, app: appIdentity(app, "v1") } });
    return { refused: r.isError === true, text: r.content[0].text as string };
  };
  const files = (app: string) => `/apps/${encodeURIComponent(app)}/v1/files`;

  it("has the role the run gives its person: an admin's only on a clear yes; a member is shown no admin's app", async () => {
    const look = (name: string, personIsAdmin?: boolean) =>
      runSingleStep("app/look", strut.getRegistry(), { ...(strut.services as object), proposals: { personIsAdmin: async () => personIsAdmin } }, { config: { name }, actor: "ann-1" });
    for (const [says, admin] of [[true, true], [false, undefined], [undefined, undefined]] as const) {
      const res = await look("notes", says);
      assert.equal(res.status, "success", res.error?.message);
      assert.deepEqual([browser.asked.at(-1)?.actor, browser.asked.at(-1)?.admin], ["ann-1", admin], String(says));
    }
    const opened = browser.asked.length;
    for (const says of [false, undefined]) {
      const res = await look(EARNINGS_APP, says);
      assert.equal(res.status, "error");
      assert.match(res.error?.message ?? "", /is an admin's/);
    }
    assert.equal(browser.asked.length, opened, "no page opened");
    assert.equal((await look(EARNINGS_APP, true)).status, "success");
    assert.equal(browser.asked.at(-1)?.admin, true);
  });

  it("a member's: an app they may open works, an admin's app is refused at every door", async () => {
    for (const admin of [false, undefined]) {
      assert.equal((await ask(admin, files("notes"))).status, 200);
      assert.equal((await ask(admin, "/apps/notes/versions")).status, 200);
      assert.equal((await post(admin, "/apps/notes/channel-ticket", { version: "v1" })).status, 200);
      assert.deepEqual(JSON.parse((await call(admin, "notes", "test/whoami")).text), { actor: "ann-1", admin: false });
      assert.deepEqual(JSON.parse((await call(admin, "notes", "test/save")).text), { saved: true, admin: false });

      const { apps } = (await (await ask(admin, "/apps")).json()) as { apps: Array<{ name: string }> };
      assert.ok(apps.some((a) => a.name === "notes") && !apps.some((a) => a.name === EARNINGS_APP));
      assert.equal((await ask(admin, files(EARNINGS_APP))).status, 403);
      assert.equal((await ask(admin, `/apps/${encodeURIComponent(EARNINGS_APP)}/versions`)).status, 403);
      assert.equal((await post(admin, `/apps/${encodeURIComponent(EARNINGS_APP)}/channel-ticket`, { version: "v1" })).status, 403);
      const read = await call(admin, EARNINGS_APP, "earnings/read");
      assert.ok(read.refused);
      assert.match(read.text, /an admin's app/);
    }
  });

  it("an admin's: their app is drawn with what it reads, and no call moves money or changes anything", async () => {
    assert.equal((await ask(true, files(EARNINGS_APP))).status, 200);
    const books = await call(true, EARNINGS_APP, "earnings/read", { by: "item", wallet: true });
    assert.equal(books.refused, false, books.text);
    assert.equal(JSON.parse(books.text).wallet.balance.msat, 50_000_000);

    const { invoice } = await elsewhere.makeInvoice({ msat: 1_000_000, description: "to cold storage" });
    const hash = "ab".repeat(32);
    const writes: Array<[string, Record<string, unknown>]> = [
      ["earnings/withdraw", { invoice, msat: 1_000_000 }],
      ["earnings/deposit", { sats: 10 }],
      ["earnings/withdrawal-resolve", { paymentHash: hash, outcome: "failed" }],
      ["earnings/drop-purchase", { seller: "https://shop.example" }],
    ];
    for (const [type, config] of writes) {
      const r = await call(true, EARNINGS_APP, type, config);
      assert.ok(r.refused, type);
      assert.match(r.text, /a look at an admin's app only reads/, type);
    }
    assert.equal(JSON.parse((await call(true, EARNINGS_APP, "earnings/read", { by: "item", wallet: true })).text).wallet.balance.msat, 50_000_000);

    // In any other app the admin mark goes on a read alone.
    assert.deepEqual(JSON.parse((await call(true, "notes", "test/whoami")).text), { actor: "ann-1", admin: true });
    assert.deepEqual(JSON.parse((await call(true, "notes", "test/save")).text), { saved: true, admin: false });
  });

  it("reaches what an app's page uses and no other route, an admin's too; its MCP door is step_run alone", async () => {
    for (const admin of [true, false]) {
      for (const path of ["/secrets", "/workflows", "/runs/active", "/people", "/earnings", "/conversations"]) {
        assert.equal((await ask(admin, path)).status, 403, `${admin} GET ${path}`);
      }
      for (const path of ["/peers/tokens", "/mcp/builder", "/earnings/withdraw", "/workflows/x/run", "/steps/exec/run"]) {
        assert.equal((await post(admin, path, {})).status, 403, `${admin} POST ${path}`);
      }
      const { tools } = await rpc(admin, "tools/list", {});
      assert.deepEqual((tools as Array<{ name: string }>).map((t) => t.name), [STEP_RUN_TOOL]);
    }
  });

  it("its channel socket has that role too", async () => {
    const open = (browser as unknown as { channelSocket: StrutChannelSocket }).channelSocket;
    const transport = { send: () => undefined };
    const { ticket } = (await (await post(false, "/apps/notes/channel-ticket", { version: "v1" })).json()) as { ticket: string };
    const joined = await open(`wss://strut.invalid/channels?ticket=${encodeURIComponent(ticket)}`, "ann-1", transport);
    assert.ok(!("error" in joined), "error" in joined ? joined.error : "");
    joined.close(true);
    // A look names its app by a ticket; the credential's way is no page's.
    for (const admin of [true, false]) {
      const refused = await open(`wss://strut.invalid/channels?app=${encodeURIComponent(`${EARNINGS_APP}@v1`)}`, "ann-1", transport, admin);
      assert.ok("error" in refused && /403/.test(refused.error));
    }
  });
});
