/**
 * THE KEPT STORE (plans/store-keeps-the-file.md, item 1;
 * src/packages/index-kept.ts) over real servers: a publisher strut that
 * nobody can reach (it never listens) asks an index strut to keep its name,
 * sends its sealed public catalog and the tars the answer asks for, and is
 * stopped; a third strut installs the package by name from the store and
 * updates from it. The store keeps the newest releases and what a channel
 * points at, refuses what is not the publisher's own bytes, and holds each
 * send to its limits.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import { FileSecretStore } from "../secret-store.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";
import { canonicalJson, keyFromSeed, sealCard, type Catalog, type UnsignedCatalog } from "./card.js";
import type { IndexHit, IndexInfo } from "./index.js";
import { tarIdOf } from "./index-kept.js";
import { sealListing } from "./listing.js";
import { PUBLISHER_FILE, publisherStore } from "./publisher.js";

const KEY = "kept-api-key";
const PEER_KEY = "kept-peer-key";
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
  process.env["STRUT_SECRET_KEY"] = "kept-secret";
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

describe("the kept store: a publisher no one reaches puts a package on the store", () => {
  let root: string;
  let index: Strut;
  let indexUrl: string;
  let indexKey: string;
  let desktop: Strut | undefined;
  let desktopWs: WorkspaceManager;
  let desktopDir: string;
  let third: Strut | undefined;
  let publicKey: string;
  let keptBase: string;

  /** The desktop's catalog sealed by its PUBLIC key, as it serves it. */
  const desktopCatalog = async () => Buffer.from(await (await desktop!.app.request("/packages/catalog?public=1")).arrayBuffer());
  /** What item 3 will do: the catalog, then every tar the answer asks for. */
  const send = async (catalog?: Buffer) => {
    const bytes = catalog ?? (await desktopCatalog());
    const res = await fetch(`${keptBase}/catalog`, { method: "POST", body: bytes });
    const answer = (await res.json()) as { current: number | null; need: string[]; error?: string };
    assert.equal(res.status, 200, JSON.stringify(answer));
    const card = JSON.parse(bytes.toString("utf8")) as Catalog;
    let last: { have: string[]; need: string[] } = { have: [], need: answer.need };
    for (const id of answer.need) {
      const [pkg, release] = Object.entries(card.packages).flatMap(([p, e]) => e.releases.map((r) => [p, r] as const)).find(([, r]) => tarIdOf(r) === id)!;
      const tar = Buffer.from(await (await desktop!.app.request(`/packages/${pkg}/archive?digest=${release.digest}&format=tar&public=1`)).arrayBuffer());
      const put = await fetch(`${keptBase}/tars/${id.slice("sha256:".length)}`, { method: "PUT", body: tar });
      last = (await put.json()) as typeof last;
      assert.equal(put.status, 201, JSON.stringify(last));
    }
    return { answer, last, card };
  };
  const release = async (version: string, out: string) => {
    await desktopWs.publishStep("acme/linear/fetch", STEP(out));
    const res = await desktop!.app.request("/packages/publish", json({ package: "acme/linear", version, workflows: ["acme/linear/sync"], channel: "public", public: true }));
    const body = (await res.json()) as { digest: string; error?: string };
    assert.equal(res.status, 201, JSON.stringify(body));
    return body.digest;
  };
  const keptCatalog = async () => {
    const res = await fetch(`${keptBase}/packages/catalog?public=1`);
    return res.ok ? (JSON.parse(await res.text()) as Catalog) : undefined;
  };
  const archive = (digest: string) => fetch(`${keptBase}/packages/acme/linear/archive?digest=${digest}&public=1&format=tar`);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-kept-"));
    // No floor of free disk here: the limits are the next suite's.
    index = await boot(new WorkspaceManager(join(root, "index")), { index: { allowHttp: true, keep: { floorBytes: 0 } } });
    indexUrl = `http://127.0.0.1:${await index.listen(0, "127.0.0.1")}`;
    // The operator's first row mints the index key.
    const seeded = await index.app.request("/index/seed", json({ key: "y".repeat(52), urls: ["http://127.0.0.1:1/packages/catalog?public=1"] }, "PUT"));
    assert.equal(seeded.status, 200, await seeded.clone().text());
    indexKey = ((await seeded.json()) as IndexInfo).key;

    // The desktop: it never listens, so no index could read a base of its.
    desktopWs = new WorkspaceManager(join(root, "desktop"));
    desktop = await boot(desktopWs);
    desktopDir = desktop.dataDir;
    assert.equal((await desktop.app.request("/publisher", json({ name: "acme" }, "PUT"))).status, 200);
    await desktopWs.publishWorkflow("acme/linear/sync", "v1", FLOW);
  });
  afterEach(async () => {
    await desktop?.close();
    await third?.close();
    await index.close();
    desktop = third = undefined;
    // A kept catalog's crawl runs on its own (`onCurrent`) and may still be
    // writing under crawl/ as the index closes: retry, as rm does on ENOTEMPTY.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  /** The desktop asks the index to keep its name: a listing sealed by its public key, with keep and no base. */
  const putOnTheStore = async () => {
    const pub = publisherStore(new FileSecretStore(desktopDir, PUBLISHER_FILE));
    const listing = await pub.sealListing({ index: indexKey, keep: true, description: "Acme's tools" });
    publicKey = listing.key;
    keptBase = `${indexUrl}/index/kept/${publicKey}`;
    return fetch(`${indexUrl}/index/requests`, { method: "POST", body: canonicalJson(listing) });
  };

  it("lists a kept name at once, keeps what the desktop sends, and serves it to a strut that installs and updates by name with the desktop stopped", async () => {
    const v1 = await release("1.0.0", "issues one");
    // Nothing is kept for a key with no kept row.
    const early = await fetch(`${indexUrl}/index/kept/${"y".repeat(52)}/catalog`, { method: "POST", body: "{}" });
    assert.equal(early.status, 403);
    assert.match(((await early.json()) as { error: string }).error, /^kept_not_listed:/);

    const asked = await putOnTheStore();
    const answer = (await asked.json()) as { status: string; row: { key: string; urls: string[]; description?: string } };
    assert.equal(asked.status, 200, JSON.stringify(answer));
    assert.deepEqual(answer, {
      status: "listed",
      prefix: "acme",
      row: { key: publicKey, urls: [`${keptBase}/packages/catalog?public=1`], description: "Acme's tools" },
    }, "listed at once, its row naming the store's own copy");
    assert.equal((await fetch(`${keptBase}/packages/catalog?public=1`)).status, 404, "nothing served before a whole catalog arrives");

    // The catalog first: the answer names the tar still to send, and nothing is served until it lands.
    const catalog = await desktopCatalog();
    const first = (await (await fetch(`${keptBase}/catalog`, { method: "POST", body: catalog })).json()) as { current: number | null; need: string[] };
    const card = JSON.parse(catalog.toString("utf8")) as Catalog;
    const r1 = card.packages["acme/linear"]!.releases[0]!;
    assert.deepEqual(first, { current: null, need: [`sha256:${r1.tar!.sha256}`] });
    assert.equal((await fetch(`${keptBase}/packages/catalog`)).status, 404);
    const { last } = await send(catalog);
    assert.deepEqual(last, { have: [`sha256:${r1.tar!.sha256}`], need: [] });
    // Served byte for byte as the desktop sealed it, open to anyone.
    const served = await fetch(`${keptBase}/packages/catalog?public=1`);
    assert.equal(served.status, 200);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), catalog);
    const tar = await archive(v1);
    assert.equal(tar.status, 200);
    assert.equal(sha(Buffer.from(await tar.arrayBuffer())), r1.tar!.sha256, "the plain tar the catalog names");
    assert.equal((await fetch(`${keptBase}/packages/acme/linear/archive?digest=${v1}`)).headers.get("content-type"), "application/gzip", "an older strut's .tar.gz");

    // The index reads the kept row from its own copy: search shows it.
    const hits = async () => ((await (await fetch(`${indexUrl}/index/packages?q=linear`)).json()) as { packages: IndexHit[] }).packages;
    await until("the store lists acme/linear", async () => (await hits()).some((h) => h.digest === v1 && !!h.detail));
    assert.deepEqual((await hits())[0]!.urls, [`${keptBase}/packages/catalog?public=1`]);

    // A second release, sent before the desktop is switched off.
    const v2 = await release("1.1.0", "issues two");
    await send();
    await desktop!.close();
    desktop = undefined;

    // A third strut follows the index and installs by name, from the store alone: first the older release, then the update.
    third = await boot(new WorkspaceManager(join(root, "third")));
    assert.equal((await third.app.request("/packages/indexes/store", json({ key: indexKey, urls: [`${indexUrl}/index/catalog`] }, "PUT"))).status, 200);
    const installed = await third.app.request("/packages/install", json({ ref: "acme/linear", digest: v1 }));
    const out = (await installed.json()) as { digest: string; packages: Array<{ source: { ref: string; url?: string } }> };
    assert.equal(installed.status, 201, JSON.stringify(out));
    assert.equal(out.digest, v1);
    assert.deepEqual(out.packages.at(-1)!.source, { ref: `pk:${publicKey}/acme/linear`, url: `${keptBase}/packages/catalog?public=1` }, "pinned to the publisher's key, read from the store");
    assert.equal((await third.run("acme/linear/sync", {})).output, "issues one");
    const sub = await third.app.request("/packages/subscriptions/store", json({ key: publicKey, url: keptBase, channel: "public", package: "acme/linear" }, "PUT"));
    assert.equal(sub.status, 200, await sub.clone().text());
    const synced = await third.subscriptions.sync("store");
    assert.notEqual(synced.status, "error", synced.error);
    assert.equal((await third.run("acme/linear/sync", {})).output, "issues two", "updated from the store, the desktop off");
    assert.equal((await (await fetch(`${keptBase}/packages/catalog`)).text()).includes(v2), true);

    // Put on the store is not undone by the key: its removal is refused.
    const remove = await fetch(`${indexUrl}/index/requests`, {
      method: "POST",
      body: canonicalJson(await publisherStore(new FileSecretStore(desktopDir, PUBLISHER_FILE)).sealListing({ index: indexKey, remove: true })),
    });
    assert.equal(remove.status, 409);
    assert.match(((await remove.json()) as { error: string }).error, /^listing_kept:/);
  });

  it("keeps the newest three releases and what a channel points at: a dropped one answers 410, and a roll back is served only once its file is back", async () => {
    const digests: string[] = [];
    for (const [i, out] of ["one", "two", "three", "four"].entries()) {
      digests.push(await release(`1.${i}.0`, `issues ${out}`));
      // The first Make public mints the key the listing is sealed with.
      if (i === 0) assert.equal((await putOnTheStore()).status, 200);
      await send();
    }
    const [v1, v2, v3, v4] = digests as [string, string, string, string];
    for (const d of [v2, v3, v4]) assert.equal((await archive(d)).status, 200, d);
    const dropped = await archive(v1);
    assert.equal(dropped.status, 410);
    const why = (await dropped.json()) as { error: string; kept: string[] };
    assert.match(why.error, /^kept_dropped:/);
    assert.deepEqual(why.kept, [v4, v3, v2], "naming the releases still kept");
    assert.ok((await keptCatalog())!.packages["acme/linear"]!.releases.some((r) => r.digest === v1), "its entry stays in the signed catalog");
    const nowServed = (await keptCatalog())!.seq;

    // The desktop rolls back to the first: the new catalog needs its file again, and until it lands the one before is served.
    const back = await desktop!.app.request("/packages/channels/public", json({ package: "acme/linear", digest: v1 }, "PUT"));
    assert.equal(back.status, 200, await back.clone().text());
    const catalog = await desktopCatalog();
    const rolled = JSON.parse(catalog.toString("utf8")) as Catalog;
    const r1 = rolled.packages["acme/linear"]!.releases.find((r) => r.digest === v1)!;
    const asked = (await (await fetch(`${keptBase}/catalog`, { method: "POST", body: catalog })).json()) as { current: number; need: string[] };
    assert.deepEqual(asked, { current: nowServed, need: [`sha256:${r1.tar!.sha256}`] });
    assert.equal((await keptCatalog())!.seq, nowServed, "a laptop shut mid-send leaves the whole catalog before");
    assert.equal((await archive(v1)).status, 410);
    await send(catalog);
    assert.equal((await keptCatalog())!.seq, rolled.seq);
    assert.equal((await archive(v1)).status, 200, "a release rolled back to stays kept");
    for (const d of [v2, v3, v4]) assert.equal((await archive(d)).status, 200, `${d}: still among the newest three`);
  });

  it("refuses what is not the publisher's own bytes, an older catalog and another key's, each with its code", async () => {
    await release("1.0.0", "issues one");
    assert.equal((await putOnTheStore()).status, 200);
    const older = await desktopCatalog();
    await release("1.1.0", "issues two");
    const catalog = await desktopCatalog();
    const asked = (await (await fetch(`${keptBase}/catalog`, { method: "POST", body: catalog })).json()) as { need: string[] };
    assert.equal(asked.need.length, 2, "both releases are kept");
    const code = async (res: Response) => [res.status, /^([a-z_]+):/.exec(((await res.json()) as { error: string }).error)?.[1]];

    // A tar with other bytes than its name: refused. One no release names: not asked for.
    assert.deepEqual(await code(await fetch(`${keptBase}/tars/${asked.need[0]!.slice(7)}`, { method: "PUT", body: "not the tar" })), [409, "kept_mismatch"]);
    const stranger = Buffer.from("a tar nobody named");
    assert.deepEqual(await code(await fetch(`${keptBase}/tars/${sha(stranger)}`, { method: "PUT", body: stranger })), [404, "kept_not_asked"]);
    // A catalog older than the one accepted.
    assert.deepEqual(await code(await fetch(`${keptBase}/catalog`, { method: "POST", body: older })), [409, "catalog_rollback"]);
    // Another key's catalog, and one that names this key but is sealed by another.
    const other = keyFromSeed(Buffer.alloc(32, 7));
    const card = JSON.parse(catalog.toString("utf8")) as UnsignedCatalog;
    const theirs = sealCard({ ...card, key: other.key, seq: card.seq + 1 } as UnsignedCatalog, other.privateKey);
    assert.deepEqual(await code(await fetch(`${keptBase}/catalog`, { method: "POST", body: canonicalJson(theirs) })), [401, "catalog_key"]);
    const forged = { ...sealCard({ ...card, seq: card.seq + 1 } as UnsignedCatalog, other.privateKey), key: publicKey };
    assert.deepEqual(await code(await fetch(`${keptBase}/catalog`, { method: "POST", body: canonicalJson(forged) })), [401, "catalog_seal"]);
    assert.equal(await keptCatalog(), undefined, "none of that is served");

    // A release from before `tar` names none: its plain tar is taken when it unpacks to the release's digest.
    const pub = publisherStore(new FileSecretStore(desktopDir, PUBLISHER_FILE));
    const { sig: _sig, key: _key, ...unsigned } = JSON.parse(catalog.toString("utf8")) as Catalog;
    for (const entry of Object.values(unsigned.packages)) for (const r of entry.releases) delete r.tar;
    const untarred = await pub.sealPublic({ ...unsigned, seq: unsigned.seq + 1 });
    const [r2, r1] = untarred.packages["acme/linear"]!.releases as [{ digest: string }, { digest: string }];
    const bare = (await (await fetch(`${keptBase}/catalog`, { method: "POST", body: canonicalJson(untarred) })).json()) as { need: string[] };
    assert.deepEqual(bare.need, [r2.digest, r1.digest], "named by their digests");
    const plain = async (d: string, format = "&format=tar") => Buffer.from(await (await desktop!.app.request(`/packages/acme/linear/archive?digest=${d}&public=1${format}`)).arrayBuffer());
    const gz = await plain(r1.digest, "");
    assert.deepEqual(await code(await fetch(`${keptBase}/tars/${sha(gz)}`, { method: "PUT", body: gz })), [409, "kept_mismatch"], "the plain tar, not gzipped");
    const t1 = await plain(r1.digest);
    const put1 = await fetch(`${keptBase}/tars/${sha(t1)}`, { method: "PUT", body: t1 });
    assert.equal(put1.status, 201);
    assert.deepEqual(await put1.json(), { have: [r1.digest], need: [r2.digest] });
    const t2 = await plain(r2.digest);
    assert.equal((await fetch(`${keptBase}/tars/${sha(t2)}`, { method: "PUT", body: t2 })).status, 201);
    assert.equal((await keptCatalog())!.seq, untarred.seq);
    assert.equal((await archive(r1.digest)).status, 200);

    // A kept listing names no base, and a second name for the key waits for the operator.
    const withBase = await fetch(`${indexUrl}/index/requests`, { method: "POST", body: canonicalJson({ ...(await pub.sealListing({ index: indexKey, keep: true })), base: "https://acme.example" }) });
    assert.equal(withBase.status, 400);
    assert.equal((await desktop!.app.request("/publisher", json({ name: "acme2" }, "PUT"))).status, 200);
    // Read afresh: the store read before holds the old name.
    const renamed = publisherStore(new FileSecretStore(desktopDir, PUBLISHER_FILE));
    const second = await fetch(`${indexUrl}/index/requests`, { method: "POST", body: canonicalJson(await renamed.sealListing({ index: indexKey, keep: true })) });
    assert.equal(second.status, 202);
    assert.equal(((await second.json()) as { reason: string }).reason, "second name");
    const pending = ((await (await index.app.request("/index/requests", { headers: auth })).json()) as { pending: Array<{ prefix: string; keep?: boolean; base?: string }> }).pending;
    assert.deepEqual(pending.map((p) => [p.prefix, p.keep, p.base]), [["acme2", true, undefined]]);
  });
});

describe("the kept store's limits", () => {
  let root: string;
  let index: Strut;
  let indexUrl: string;
  const signer = keyFromSeed(Buffer.alloc(32, 9));

  const start = async (keep: Record<string, number>) => {
    index = await boot(new WorkspaceManager(join(root, "index")), { index: { allowHttp: true, keep: { floorBytes: 0, ...keep } } });
    indexUrl = `http://127.0.0.1:${await index.listen(0, "127.0.0.1")}`;
    const seeded = await index.app.request("/index/seed", json({ key: "y".repeat(52), urls: ["http://127.0.0.1:1/packages/catalog?public=1"] }, "PUT"));
    const indexKey = ((await seeded.json()) as IndexInfo).key;
    const listing = sealListing({ v: 1, index: indexKey, prefix: "lim", key: signer.key, keep: true, seq: Date.now() * 1000 }, signer.privateKey);
    const listed = await fetch(`${indexUrl}/index/requests`, { method: "POST", body: canonicalJson(listing) });
    assert.equal(listed.status, 200, await listed.clone().text());
  };
  /** A catalog whose releases name these tars (the store checks a tar by the sha256 its release names). */
  const catalogOf = (tars: Buffer[]) =>
    canonicalJson(
      sealCard(
        {
          v: 1,
          key: signer.key,
          seq: Date.now() * 1000,
          packages: { "lim/pkg": { releases: tars.map((t, i) => ({ version: `1.${i}.0`, digest: `sha256:${String(i).repeat(64)}`, tar: { sha256: sha(t), infohash: "0".repeat(40) } })) } },
        },
        signer.privateKey,
      ),
    );
  const sendTar = (tar: Buffer) => fetch(`${indexUrl}/index/kept/${signer.key}/tars/${sha(tar)}`, { method: "PUT", body: tar });
  const refusal = async (res: Response) => {
    const body = (await res.json()) as { error: string };
    return [res.status, body.error];
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-kept-limits-"));
  });
  afterEach(async () => {
    await index.close();
    await rm(root, { recursive: true, force: true });
  });

  it("refuses a release's tar past its size", async () => {
    await start({ releaseBytes: 1000 });
    const big = Buffer.alloc(2000, 1);
    assert.equal((await fetch(`${indexUrl}/index/kept/${signer.key}/catalog`, { method: "POST", body: catalogOf([big]) })).status, 200);
    const [status, error] = await refusal(await sendTar(big));
    assert.equal(status, 413);
    assert.match(error as string, /^kept_over_limit: .*STRUT_INDEX_KEEP_PACKAGE_MB/);
  });

  it("refuses a send past the publisher's space", async () => {
    await start({ bytes: 1500 });
    const [a, b] = [Buffer.alloc(900, 1), Buffer.alloc(900, 2)];
    assert.equal((await fetch(`${indexUrl}/index/kept/${signer.key}/catalog`, { method: "POST", body: catalogOf([a, b]) })).status, 200);
    assert.equal((await sendTar(a)).status, 201);
    const [status, error] = await refusal(await sendTar(b));
    assert.equal(status, 413);
    assert.match(error as string, /^kept_over_limit: .*STRUT_INDEX_KEEP_GB/);
  });

  it("takes nothing new below the disk's floor, and no catalog past 4 MB", async () => {
    await start({ floorBytes: Number.MAX_SAFE_INTEGER });
    const [status, error] = await refusal(await fetch(`${indexUrl}/index/kept/${signer.key}/catalog`, { method: "POST", body: catalogOf([Buffer.alloc(10)]) }));
    assert.equal(status, 413);
    assert.match(error as string, /^kept_over_limit: .*STRUT_INDEX_KEEP_FLOOR_GB/);
    const huge = await fetch(`${indexUrl}/index/kept/${signer.key}/catalog`, { method: "POST", body: Buffer.alloc(4 * 1024 * 1024 + 1, 32) });
    assert.equal(huge.status, 413);
  });
});
