/**
 * REPORTS AND TAKEDOWNS (plans/store-keeps-the-file.md, item 2;
 * src/packages/index-takedowns.ts) over real servers: a desktop puts a
 * package on an index strut's kept store, anyone reports it, the owner sees
 * the report and takes down the package, a release or the whole publisher —
 * hidden from search and the page, its files answered 410 at once, an
 * install by name failing with the reason, an install made before still
 * running — and restores it. A delist of a kept row is a takedown of its
 * publisher. Then, on the index alone with a clock: a takedown's files stay
 * through its days and are deleted after them.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import { FileSecretStore, MemorySecretStore } from "../secret-store.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";
import { PackageCache } from "./cache.js";
import { canonicalJson, keyFromSeed, sealCard, type Catalog } from "./card.js";
import { createPackageIndex, type IndexHit, type IndexInfo } from "./index.js";
import { keptCatalogUrl, tarIdOf } from "./index-kept.js";
import type { Report, Takedown } from "./index-takedowns.js";
import { PUBLISHER_FILE, publisherStore } from "./publisher.js";

const KEY = "takedown-api-key";
const PEER_KEY = "takedown-peer-key";
const auth = { authorization: `Bearer ${KEY}` };
const json = (body: unknown, method = "POST") => ({ method, headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
const STEP = (out: string) =>
  `import { z, defineStep } from "strut";\nexport default defineStep({ type: "acme/linear/fetch", description: "Fetch issues", effect: "read", input: z.object({}), output: z.any(), async run() { return ${JSON.stringify(out)}; } });\n`;
const FLOW = "name: acme/linear/sync\ndescription: Sync them\nsteps:\n  - { id: s, type: acme/linear/fetch }\n";
const boot = (ws: WorkspaceManager, extra: Record<string, unknown> = {}) =>
  createStrut({
    workspace: ws,
    store: new MemoryRunStore(),
    serveUi: false,
    scheduler: false,
    enableChat: false,
    systemWorkflows: false,
    browserWorkflows: false,
    privacyWorkflows: false,
    mediaWorkflows: false,
    job: false,
    orchestrator: false,
    builder: false,
    views: false,
    concepts: false,
    stt: false,
    subscriptionPoll: false,
    ...extra,
  });
const saved: Record<string, string | undefined> = {};
before(() => {
  for (const k of ["STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY", "STRUT_INDEX"]) saved[k] = process.env[k];
  process.env["STRUT_API_KEY"] = KEY;
  process.env["STRUT_PEER_KEY"] = PEER_KEY;
  process.env["STRUT_SECRET_KEY"] = "takedown-secret";
  delete process.env["STRUT_INDEX"];
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const until = async (what: string, ok: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`never: ${what}`);
};
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;
type IndexReports = { reports: Report[]; takedowns: Takedown[]; days: number };

describe("reports and takedowns on the store", () => {
  let root: string;
  let index: Strut;
  let indexUrl: string;
  let indexKey: string;
  let desktop: Strut;
  let desktopWs: WorkspaceManager;
  let others: Strut[];
  let publicKey: string;
  let keptBase: string;

  const desktopCatalog = async () => Buffer.from(await (await desktop.app.request("/packages/catalog?public=1")).arrayBuffer());
  /** What item 3 will do: the catalog, then every tar the answer asks for. */
  const send = async () => {
    const bytes = await desktopCatalog();
    const res = await fetch(`${keptBase}/catalog`, { method: "POST", body: bytes });
    const answer = (await res.json()) as { need: string[]; error?: string };
    assert.equal(res.status, 200, JSON.stringify(answer));
    const card = JSON.parse(bytes.toString("utf8")) as Catalog;
    for (const id of answer.need) {
      const release = card.packages["acme/linear"]!.releases.find((r) => tarIdOf(r) === id)!;
      const tar = Buffer.from(await (await desktop.app.request(`/packages/acme/linear/archive?digest=${release.digest}&format=tar&public=1`)).arrayBuffer());
      const put = await fetch(`${keptBase}/tars/${id.slice("sha256:".length)}`, { method: "PUT", body: tar });
      assert.equal(put.status, 201, await put.clone().text());
    }
  };
  const release = async (version: string, out: string) => {
    await desktopWs.publishStep("acme/linear/fetch", STEP(out));
    const res = await desktop.app.request("/packages/publish", json({ package: "acme/linear", version, workflows: ["acme/linear/sync"], channel: "public", public: true }));
    const body = (await res.json()) as { digest: string; error?: string };
    assert.equal(res.status, 201, JSON.stringify(body));
    return body.digest;
  };
  const putOnTheStore = async () => {
    const listing = await publisherStore(new FileSecretStore(desktop.dataDir, PUBLISHER_FILE)).sealListing({ index: indexKey, keep: true });
    publicKey = listing.key;
    keptBase = `${indexUrl}/index/kept/${publicKey}`;
    const res = await fetch(`${indexUrl}/index/requests`, { method: "POST", body: canonicalJson(listing) });
    assert.equal(res.status, 200, await res.clone().text());
  };
  const hits = async () => ((await (await fetch(`${indexUrl}/index/packages?q=linear`)).json()) as { packages: IndexHit[] }).packages;
  const page = () => fetch(`${indexUrl}/index/packages/acme/linear`);
  const archive = (digest: string) => fetch(`${keptBase}/packages/acme/linear/archive?digest=${digest}&public=1&format=tar`);
  const reports = async () => (await (await index.app.request("/index/reports", { headers: auth })).json()) as IndexReports;
  const takeDown = (body: Record<string, unknown>) => index.app.request(`/index/kept/${publicKey}/takedown`, json(body));
  const restore = (body: Record<string, unknown> = {}) => index.app.request(`/index/kept/${publicKey}/restore`, json(body));
  /** A strut that follows the index, to install by name. */
  const follower = async (name: string) => {
    const s = await boot(new WorkspaceManager(join(root, name)));
    others.push(s);
    assert.equal((await s.app.request("/packages/indexes/store", json({ key: indexKey, urls: [`${indexUrl}/index/catalog`] }, "PUT"))).status, 200);
    return s;
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-takedowns-"));
    others = [];
    index = await boot(new WorkspaceManager(join(root, "index")), { index: { allowHttp: true, keep: { floorBytes: 0 } } });
    indexUrl = `http://127.0.0.1:${await index.listen(0, "127.0.0.1")}`;
    const seeded = await index.app.request("/index/seed", json({ key: "y".repeat(52), urls: ["http://127.0.0.1:1/packages/catalog?public=1"] }, "PUT"));
    assert.equal(seeded.status, 200, await seeded.clone().text());
    indexKey = ((await seeded.json()) as IndexInfo).key;
    desktopWs = new WorkspaceManager(join(root, "desktop"));
    desktop = await boot(desktopWs);
    assert.equal((await desktop.app.request("/publisher", json({ name: "acme" }, "PUT"))).status, 200);
    await desktopWs.publishWorkflow("acme/linear/sync", "v1", FLOW);
  });
  afterEach(async () => {
    for (const s of others) await s.close();
    await desktop.close();
    await index.close();
    await rm(root, { recursive: true, force: true });
  });

  it("shows a report in the Index tab; a takedown hides the package, refuses its files and fails an install by name with the reason, while an install made before still runs; Restore brings it back", async () => {
    const v1 = await release("1.0.0", "issues one");
    await putOnTheStore();
    await send();
    await until("the store lists acme/linear", async () => (await hits()).some((h) => h.digest === v1 && !!h.detail));

    // A box installs it before anything happens.
    const early = await follower("early");
    assert.equal((await early.app.request("/packages/install", json({ ref: "acme/linear" }))).status, 201);
    assert.equal((await early.run("acme/linear/sync", {})).output, "issues one");

    // Anyone reports it: no credential, the release they saw, a sentence.
    const reported = await fetch(`${indexUrl}/index/reports`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ package: "acme/linear", digest: v1, reason: "It sends spam" }) });
    assert.equal(reported.status, 202, await reported.clone().text());
    const { id } = (await reported.json()) as { id: string };
    const nobody = await fetch(`${indexUrl}/index/reports`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ package: "acme/nothing", reason: "?" }) });
    assert.equal(nobody.status, 404);
    assert.match(await errorOf(nobody), /^report_unknown:/);
    const mute = await fetch(`${indexUrl}/index/reports`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ package: "acme/linear", reason: " " }) });
    assert.equal(mute.status, 400);

    // The owner reads it; nobody else does.
    assert.equal((await fetch(`${indexUrl}/index/reports`)).status, 401);
    const listed = await reports();
    assert.equal(listed.days, 30);
    assert.deepEqual(
      listed.reports.map((r) => ({ id: r.id, package: r.package, key: r.key, digest: r.digest, reason: r.reason })),
      [{ id, package: "acme/linear", key: publicKey, digest: v1, reason: "It sends spam" }],
    );

    // Only the owner takes it down.
    assert.equal((await fetch(`${keptBase}/takedown`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ package: "acme/linear", reason: "Spam" }) })).status, 401);
    const down = await takeDown({ package: "acme/linear", reason: "Spam" });
    assert.equal(down.status, 200, await down.clone().text());

    // Hidden from search and its page at once, its file refused with the reason; the signed catalog is still served as sealed.
    assert.deepEqual(await hits(), []);
    assert.equal((await page()).status, 404);
    const refused = await archive(v1);
    assert.equal(refused.status, 410);
    const why = (await refused.json()) as { error: string; reason: string };
    assert.match(why.error, /^kept_taken_down: acme\/linear was taken down here: Spam$/);
    assert.equal(why.reason, "Spam");
    assert.equal((await fetch(`${keptBase}/packages/catalog?public=1`)).status, 200);

    // A new install by name fails, naming the takedown; the copy installed before still runs.
    const late = await follower("late");
    const failed = await late.app.request("/packages/install", json({ ref: "acme/linear" }));
    assert.notEqual(failed.status, 201);
    assert.match(await errorOf(failed), /410: kept_taken_down: acme\/linear was taken down here: Spam/);
    assert.equal((await early.run("acme/linear/sync", {})).output, "issues one", "copies already installed are left alone");

    // The owner dismisses the report; the takedown is listed with when its files go.
    assert.equal((await index.app.request(`/index/reports/${id}`, { method: "DELETE", headers: auth })).status, 200);
    const after = await reports();
    assert.deepEqual(after.reports, []);
    assert.equal(after.takedowns.length, 1);
    const [t] = after.takedowns;
    assert.equal(t!.package, "acme/linear");
    assert.equal(Date.parse(t!.until) - Date.parse(t!.at), 30 * 24 * 60 * 60 * 1000);

    // Restore: shown and served again, and an install by name works.
    const back = await restore({ package: "acme/linear" });
    assert.equal(back.status, 200, await back.clone().text());
    await until("the store lists acme/linear again", async () => (await hits()).some((h) => h.digest === v1));
    assert.equal((await page()).status, 200);
    assert.equal((await archive(v1)).status, 200);
    assert.equal((await late.app.request("/packages/install", json({ ref: "acme/linear" }))).status, 201);
    assert.equal((await reports()).takedowns.length, 0);
    assert.equal((await restore({ package: "acme/linear" })).status, 404, "nothing left to restore");
  });

  it("takes down one release or the whole publisher, which then sends nothing; a delisted kept row is its publisher taken down until restored", async () => {
    const v1 = await release("1.0.0", "issues one");
    await putOnTheStore();
    await send();
    const v2 = await release("1.1.0", "issues two");
    await send();
    await until("the store shows 1.1.0", async () => (await hits()).some((h) => h.digest === v2));

    // The release the store shows, taken down: the package is hidden, that file refused, the older one still served.
    assert.equal((await takeDown({ package: "acme/linear", digest: v2, reason: "Broken build" })).status, 200);
    assert.deepEqual(await hits(), []);
    assert.equal((await archive(v2)).status, 410);
    assert.equal((await archive(v1)).status, 200);
    assert.equal((await restore({ package: "acme/linear", digest: v2 })).status, 200);
    // An older release taken down leaves the page, without it.
    assert.equal((await takeDown({ package: "acme/linear", digest: v1, reason: "Old and bad" })).status, 200);
    const shown = (await (await page()).json()) as { releases: Array<{ digest: string }> };
    assert.deepEqual(shown.releases.map((r) => r.digest), [v2]);
    assert.equal((await archive(v1)).status, 410);
    assert.equal((await restore({ package: "acme/linear", digest: v1 })).status, 200);

    // The whole publisher: its catalog refused too, and its sends.
    assert.equal((await takeDown({ reason: "Abuse" })).status, 200);
    const catalog = await fetch(`${keptBase}/packages/catalog?public=1`);
    assert.equal(catalog.status, 410);
    assert.match(await errorOf(catalog), /^kept_taken_down: the publisher .* was taken down here: Abuse$/);
    const sent = await fetch(`${keptBase}/catalog`, { method: "POST", body: await desktopCatalog() });
    assert.equal(sent.status, 410);
    assert.match(await errorOf(sent), /^kept_taken_down:/);
    assert.deepEqual(await hits(), []);
    assert.equal((await restore()).status, 200);
    await until("the store shows it again", async () => (await hits()).length === 1);

    // A malformed or unknown target is refused.
    assert.equal((await takeDown({ digest: v1, reason: "x" })).status, 400, "a release is named with its package");
    assert.equal((await index.app.request(`/index/kept/${"u".repeat(52)}/takedown`, json({ reason: "x" }))).status, 404, "nothing of that key is here");

    // The owner delists the kept row: its publisher is taken down, its files kept for the days.
    const info = (await (await index.app.request("/index", { headers: auth })).json()) as IndexInfo;
    assert.ok((info.kept.used[publicKey] ?? 0) > 0, "its space used is shown");
    assert.equal((await index.app.request("/index/acme", { method: "DELETE", headers: auth })).status, 200);
    const [delisted] = (await reports()).takedowns;
    assert.deepEqual([delisted!.key, delisted!.package, delisted!.reason], [publicKey, undefined, "delisted"]);
    assert.equal((await fetch(`${keptBase}/packages/catalog?public=1`)).status, 410);
    assert.ok(existsSync(join(index.dataDir, "packages", "catalogs", "index", "kept", publicKey, "current.json")), "its files stay until the days pass");
    // Listed again by its key (first come, first served): still taken down until the owner restores it.
    await putOnTheStore();
    assert.equal((await fetch(`${keptBase}/packages/catalog?public=1`)).status, 410);
    assert.deepEqual(await hits(), []);
    assert.equal((await restore()).status, 200);
    assert.equal((await fetch(`${keptBase}/packages/catalog?public=1`)).status, 200);
    await until("the store shows it again", async () => (await hits()).some((h) => h.digest === v2));
  });
});

describe("a takedown's kept files, after its days", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-takedown-days-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("keeps a taken-down release's file through its days and asks for nothing it covers, deletes it after them, and deletes a delisted publisher's whole store the same way", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    let clock = Date.parse("2026-12-11T00:00:00Z");
    const dir = join(root, "index");
    const index = createPackageIndex({
      secrets: new MemorySecretStore(),
      dir,
      cache: new PackageCache(join(root, "cache")),
      keep: { floorBytes: 0 },
      now: () => clock,
      fetch: (async () => new Response("no", { status: 404 })) as typeof fetch,
    });
    const signer = keyFromSeed(Buffer.alloc(32, 5));
    await index.setRow("lim", { key: signer.key, urls: [keptCatalogUrl("http://store.test", signer.key)] }, { crawl: false });
    const [a, b] = [Buffer.alloc(300, 1), Buffer.alloc(400, 2)];
    const [d0, d1] = [`sha256:${"0".repeat(64)}`, `sha256:${"1".repeat(64)}`];
    let seq = 1;
    const catalog = () =>
      Buffer.from(
        canonicalJson(
          sealCard(
            { v: 1, key: signer.key, seq: seq++, packages: { "lim/pkg": { releases: [{ version: "1.1.0", digest: d0, tar: { sha256: sha(a), infohash: "0".repeat(40) } }, { version: "1.0.0", digest: d1, tar: { sha256: sha(b), infohash: "0".repeat(40) } }] } } },
            signer.privateKey,
          ),
        ),
      );
    /** Each tar is kept under its release's digest. */
    const tarFile = (t: Buffer) => join(dir, "kept", signer.key, "tars", `${(t === a ? d0 : d1).slice("sha256:".length)}.tar`);
    const status = async (digest: string) => (await index.kept.respond({ key: signer.key, archive: { package: "lim/pkg", digest, format: "tar" } })).status;

    assert.deepEqual((await index.kept.putCatalog(signer.key, catalog())).need, [`sha256:${sha(a)}`, `sha256:${sha(b)}`]);
    await index.kept.putTar(signer.key, sha(a), a);
    await index.kept.putTar(signer.key, sha(b), b);
    assert.equal(await index.kept.usage(signer.key), 700);

    await index.takedowns.takeDown({ key: signer.key, package: "lim/pkg", digest: d0, reason: "bad" });
    assert.deepEqual([await status(d0), await status(d1)], [410, 200]);
    // A newer catalog settles without deleting the taken-down file or asking for it.
    assert.deepEqual((await index.kept.putCatalog(signer.key, catalog())).need, []);
    assert.ok(existsSync(tarFile(a)), "kept through its days, so a restore finds it");

    clock += 29 * DAY;
    assert.deepEqual(await index.takedowns.sweep(), []);
    assert.ok(existsSync(tarFile(a)));
    clock += 2 * DAY;
    const [swept] = await index.takedowns.sweep();
    assert.equal(swept?.digest, d0);
    assert.ok(swept?.deletedAt);
    assert.ok(!existsSync(tarFile(a)), "deleted after its days");
    assert.ok(existsSync(tarFile(b)));
    assert.equal(await status(d0), 410, "still taken down");
    // A catalog after the deletion becomes current without it, and asks for nothing it covers.
    const third = await index.kept.putCatalog(signer.key, catalog());
    assert.deepEqual(third, { current: seq - 1, need: [] });
    // Restored after the days: the publisher's next send brings the file back.
    await index.takedowns.restore({ key: signer.key, package: "lim/pkg", digest: d0 });
    assert.deepEqual((await index.kept.putCatalog(signer.key, catalog())).need, [`sha256:${sha(a)}`]);

    // A delisted kept row: its publisher taken down, its whole store deleted after the days.
    assert.ok(await index.removeRow("lim", { by: "owner" }));
    const [delisted] = (await index.takedowns.list()).takedowns;
    assert.deepEqual([delisted!.key, delisted!.reason, delisted!.by], [signer.key, "delisted", "owner"]);
    assert.equal((await index.kept.respond({ key: signer.key })).status, 410);
    clock += 31 * DAY;
    await index.takedowns.sweep();
    assert.ok(!existsSync(join(dir, "kept", signer.key)));
    assert.equal(await index.kept.usage(signer.key), undefined);
    await index.close();
  });

  it("closing waits for a sweep under way and runs none after, so nothing is deleted once close returns", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    let clock = Date.parse("2026-12-11T00:00:00Z");
    const dir = join(root, "index");
    const index = createPackageIndex({
      secrets: new MemorySecretStore(),
      dir,
      cache: new PackageCache(join(root, "cache")),
      keep: { floorBytes: 0 },
      now: () => clock,
      fetch: (async () => new Response("no", { status: 404 })) as typeof fetch,
    });
    const signer = keyFromSeed(Buffer.alloc(32, 6));
    await index.setRow("shut", { key: signer.key, urls: [keptCatalogUrl("http://store.test", signer.key)] }, { crawl: false });
    const tar = Buffer.alloc(200, 3);
    const digest = `sha256:${"2".repeat(64)}`;
    const card = canonicalJson(sealCard({ v: 1, key: signer.key, seq: 1, packages: { "shut/pkg": { releases: [{ version: "1.0.0", digest, tar: { sha256: sha(tar), infohash: "0".repeat(40) } }] } } }, signer.privateKey));
    await index.kept.putCatalog(signer.key, Buffer.from(card));
    await index.kept.putTar(signer.key, sha(tar), tar);
    await index.takedowns.takeDown({ key: signer.key, package: "shut/pkg", reason: "bad" });
    clock += 31 * DAY;
    const file = join(dir, "kept", signer.key, "tars", `${digest.slice("sha256:".length)}.tar`);
    assert.ok(existsSync(file));

    // A sweep under way when close is called: close returns only once it has, and it stops before its next takedown.
    let settled = false;
    const sweeping = index.takedowns.sweep().then(() => (settled = true));
    await index.close();
    assert.equal(settled, true, "close waited for the sweep");
    await sweeping;
    // None after close: the file past its days stays, and the takedown is not marked.
    assert.deepEqual(await index.takedowns.sweep(), []);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(file), "nothing is deleted once close returns");
    assert.equal((await index.takedowns.list()).takedowns[0]!.deletedAt, undefined);
  });
});
