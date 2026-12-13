/**
 * A journey's copy of a server with a package that holds `requires.pay` and
 * `requires.invites` (./copy.ts). The copy runs the server's registry, so
 * the package's steps there are the server's, behind the server's fence:
 * what they book and the invites they make must still be the copy's own.
 * The pay a package books in a copy is on the copy's ledger and never the
 * server's; its invites are the copy's, and none of the server's is in its
 * reach.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AppRef } from "../core.js";
import { createStrut, type Strut } from "../createStrut.js";
import { packageCache } from "../packages/cache.js";
import { listInstalledPackages } from "../packages/installed.js";
import { runSingleStep } from "../run-step.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { WorkspaceManager } from "../workspace.js";
import { openCopy, sourcePackages, type JourneySource } from "./copy.js";
import { parseJourney } from "./journey.js";
import { Recorder } from "./recorded.js";

const PKG = "acme/paid";
/** What a step holds of the pay and invites, on its bag. */
const HOLDS = `const holds = (ctx) => Object.fromEntries(["pay", "invites", "payDoor", "invitesDoor"].map((k) => [k, k in ctx.services]));`;
/** Does what its config says through the package's `pay` or `invites`. */
const DOOR = `import { z, defineStep } from "strut";
${HOLDS}
export default defineStep({
  type: "${PKG}/door",
  input: z.object({ door: z.enum(["pay", "invites"]), op: z.string(), args: z.any().optional() }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.op === "holds") return { result: holds(ctx) };
    const door = ctx.services[cfg.door];
    if (!door) throw new Error("no " + cfg.door + " on this step's bag");
    return { result: await door[cfg.op](cfg.args) };
  },
});
`;
const PAID: Record<string, string> = {
  "strut.yaml": `package: ${PKG}\nversion: 0.1.0\nrequires:\n  pay: true\n  invites: true\n`,
  "steps/door.ts": DOOR,
};
/** An admin on one of the package's own pages: who makes and lists its invites. */
const DESK: AppRef = { name: `${PKG}/desk`, version: "v1", admin: true };

async function writeTree(dir: string, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}

describe("a journey's copy books its package's pay and invites on itself, never on the server", () => {
  const savedKey = process.env["STRUT_API_KEY"];
  let root = "";
  let kit: Awaited<ReturnType<typeof kitForTests>>;
  let strut: Strut;
  let source: JourneySource;
  let appDir = "";

  /** A strut as the tests here need it; `registry`: the server's, as a journey's copy runs it. */
  const make = (dir: string, base: string, registry?: Strut) =>
    createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      dataDir: join(dir, "data"),
      store: new MemoryRunStore(),
      kit,
      publicUrl: base,
      ...(registry ? { registry: registry.getRegistry(), registryHoldsPackages: true } : {}),
      serveUi: false,
      scheduler: false,
      enableChat: false,
      autoResume: false,
      systemWorkflows: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
      job: false,
      orchestrator: false,
      builder: false,
      jamie: false,
      knowledge: false,
      views: false,
      concepts: false,
      stt: false,
      tasksApp: false,
    });
  /** The package, and an app that calls its step, online in the public view (an invite opens it). */
  const setUp = async (s: Strut) => {
    const res = await s.app.request("/packages/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ref: `file:${join(root, "src", "paid")}` }) });
    assert.equal(res.status, 201, await res.text());
    const published = await s.apps.publish(appDir, "paid-app", { surface: "person" });
    assert.ok(published.ok, published.ok ? "" : published.errors.join("\n"));
    const put = await s.app.request("/public-view", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ apps: [{ name: "paid-app" }] }) });
    assert.equal(put.status, 200, await put.text());
  };
  /** The package's step on `s`, as `actor` (an admin on its desk page with `desk`). */
  const door = async (s: Strut, config: Record<string, unknown>, o: { actor?: string; desk?: true } = {}) => {
    const actor = o.actor ?? "staff-1";
    const r = await runSingleStep(`${PKG}/door`, s.getRegistry(), s.services, { config, literalConfig: true, package: PKG, actor, principal: actor, ...(o.desk ? { app: DESK } : {}) });
    if (r.status !== "success") throw new Error(r.error?.message ?? r.status);
    return (r.output as { result: unknown }).result;
  };
  const earned = (s: Strut, actor: string) => door(s, { door: "pay", op: "earned", args: actor });
  const inviteCodes = async (s: Strut) => ((await door(s, { door: "invites", op: "list" }, { desk: true })) as { invites: Array<{ code: string; revokedAt?: string }> }).invites;

  before(async () => {
    delete process.env["STRUT_API_KEY"];
    root = await mkdtemp(join(tmpdir(), "strut-journey-doors-"));
    kit = await kitForTests();
    await writeTree(join(root, "src", "paid"), PAID);
    appDir = await writeTree(join(root, "src", "paid-app"), {
      "app.yaml": `title: Paid\nicon: coins\ngrants:\n  workflows: []\n  steps: [${PKG}/door]\n`,
      "src/App.tsx": "export default function App() { return <main>Paid</main>; }\n",
    });
    strut = await make(join(root, "server"), "https://server.example");
    await setUp(strut);
    const cache = packageCache(join(root, "server", "data"));
    source = {
      workspace: strut.workspace,
      apps: strut.apps,
      registry: () => strut.getRegistry(),
      request: async (path, init = {}) => strut.app.request(path, init),
      kit,
      // As createStrut hands them to its journeys.
      packages: async () => sourcePackages(await listInstalledPackages({ workspace: strut.workspace, cache }), (d) => cache.dirOf(d)),
    };
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    if (savedKey !== undefined) process.env["STRUT_API_KEY"] = savedKey;
  });

  it("the pay a package books in a journey's copy is on the copy's ledger alone", async () => {
    const copy = await openCopy(source, {
      journey: parseJourney("claim: A worker is paid for a scan\nas: worker\napps: []\nsteps:\n  - open: .\n", "paid"),
      apps: [{ name: "paid-app" }],
      fixtures: join(root, "fixtures"),
      recorder: await Recorder.open(join(root, "rec", "paid.json"), "free"),
    });
    try {
      const booked = (await copy.check({ step: `${PKG}/door`, config: { door: "pay", op: "book", args: { ref: "scan-1", to: "ada", msat: 5000 } } })) as { result: { existing: boolean } };
      assert.equal(booked.result.existing, false);
      assert.deepEqual(await copy.check({ step: `${PKG}/door`, config: { door: "pay", op: "earned", args: "ada" } }), { result: 5000 });
    } finally {
      await copy.close();
    }
    assert.equal(await earned(strut, "ada"), 0, "the server's ledger has no row of the copy's");
  });

  it("a strut on the server's registry, as a copy is, books pay and makes invites on itself", async () => {
    const dir = join(root, "copy");
    const copy = await make(dir, "https://copy.example", strut);
    try {
      await setUp(copy);
      // The server's own invite, made on the server by its admin.
      const theirs = (await door(strut, { door: "invites", op: "create", args: { app: "paid-app", peel: false, name: "Ana" } }, { desk: true })) as { code: string; link: string };
      assert.ok(theirs.link.startsWith("https://server.example/"), theirs.link);

      // Invites: the copy's, its links on the copy; the server's out of its reach.
      const mine = (await door(copy, { door: "invites", op: "create", args: { app: "paid-app", peel: false, name: "Cy" } }, { desk: true })) as { code: string; link: string };
      assert.ok(mine.link.startsWith("https://copy.example/"), mine.link);
      assert.deepEqual((await inviteCodes(copy)).map((i) => i.code), [mine.code]);
      assert.deepEqual((await inviteCodes(strut)).map((i) => i.code), [theirs.code]);
      await assert.rejects(door(copy, { door: "invites", op: "cancel", args: theirs.code }, { desk: true }));
      assert.equal((await inviteCodes(strut))[0]?.revokedAt, undefined, "the server's invite is not revoked");

      // Pay: the copy's ledger, never the server's.
      await door(copy, { door: "pay", op: "book", args: { ref: "scan-2", to: "bo", msat: 7000 } });
      assert.equal(await earned(copy, "bo"), 7000);
      assert.equal(await earned(strut, "bo"), 0);
    } finally {
      await copy.close();
    }
  });

  it("the server's doors are on no step's bag but strut's own", async () => {
    assert.ok((strut.services as Record<string, unknown>)["payDoor"] && (strut.services as Record<string, unknown>)["invitesDoor"], "the server's own bag holds them");
    // A package's step holds its own pay and invites, bound, and not the doors they are bound from.
    assert.deepEqual(await door(strut, { door: "pay", op: "holds" }), { pay: true, invites: true, payDoor: false, invitesDoor: false });
    // A step the workspace wrote itself holds none of them.
    await strut.workspace.publishStep("mine/holds", `import { z, defineStep } from "strut";\n${HOLDS}\nexport default defineStep({ type: "mine/holds", input: z.object({}), output: z.any(), async run(_cfg, ctx) { return holds(ctx); } });\n`);
    await strut.rebuildRegistry();
    const r = await runSingleStep("mine/holds", strut.getRegistry(), strut.services, { config: {}, literalConfig: true, actor: "staff-1", principal: "staff-1" });
    assert.equal(r.status, "success", r.error?.message);
    assert.deepEqual(r.output, { pay: false, invites: false, payDoor: false, invitesDoor: false });
  });
});
