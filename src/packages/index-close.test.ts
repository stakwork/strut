/**
 * CLOSING THE INDEX (plans/store-keeps-the-file.md, fix 1a): a catalog the
 * kept store makes current starts a crawl nobody awaits. `close()` waits for
 * it and for the store's sends under way, and starts nothing after, so a
 * caller that deletes the index's folder once it returns never races a write
 * (main's `index-kept.test.ts` failed with ENOTEMPTY doing just that).
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySecretStore } from "../secret-store.js";
import { PackageCache, type CachedPackage } from "./cache.js";
import { canonicalJson, keyFromSeed, sealCard, type UnsignedCatalog } from "./card.js";
import { createPackageIndex, type PackageIndex } from "./index.js";
import { keptCatalogUrl } from "./index-kept.js";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every file under `dir`, with its size and when it was written. */
const snapshot = async (dir: string): Promise<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const s = await stat(file);
    out[file.slice(dir.length + 1)] = `${s.size}@${s.mtimeMs}`;
  }
  return out;
};

/** A cache whose reads wait until the test lets them go: the crawl parks there, mid-page. */
class HeldCache extends PackageCache {
  gets = 0;
  reached!: Promise<void>;
  private arrive!: () => void;
  private held!: Promise<void>;
  letGo!: () => void;
  constructor(root: string) {
    super(root);
    this.reached = new Promise((r) => (this.arrive = r));
    this.held = new Promise((r) => (this.letGo = r));
  }
  override async get(digest: string): Promise<CachedPackage | undefined> {
    this.gets++;
    this.arrive();
    await this.held;
    return super.get(digest);
  }
}

describe("closing the index", () => {
  let root: string;
  let index: PackageIndex | undefined;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-index-close-"));
  });
  afterEach(async () => {
    await index?.close();
    index = undefined;
    await rm(root, { recursive: true, force: true });
  });

  it("waits for a kept catalog's crawl in flight, writes nothing after, and starts nothing new", async () => {
    const cache = new HeldCache(join(root, "cache"));
    index = createPackageIndex({ secrets: new MemorySecretStore(), dir: join(root, "index"), cache, dataDir: root, keep: { floorBytes: 0 } });
    const signer = keyFromSeed(Buffer.alloc(32, 9));
    await index.setRow("acme", { key: signer.key, urls: [keptCatalogUrl("http://store.example", signer.key)] }, { crawl: false });

    // A release the store takes by its tar's sha256 alone: these bytes are no package, so the crawl's page records why.
    const tar = Buffer.from("the bytes the catalog names, not a package");
    const seal = (seq: number) =>
      Buffer.from(canonicalJson(sealCard({
        v: 1,
        key: signer.key,
        seq,
        packages: { "acme/tool": { releases: [{ version: "1.0.0", digest: `sha256:${"cd".repeat(32)}`, tar: { sha256: sha(tar), infohash: "0".repeat(40) } }] } },
      } as UnsignedCatalog, signer.privateKey)));
    assert.deepEqual(await index.kept.putCatalog(signer.key, seal(1)), { current: null, need: [`sha256:${sha(tar)}`] });
    // The last tar makes the catalog current, which starts the crawl nobody awaits.
    assert.deepEqual(await index.kept.putTar(signer.key, sha(tar), tar), { have: [`sha256:${sha(tar)}`], need: [] });
    await cache.reached;

    let closed = false;
    const closing = index.close().then(() => (closed = true));
    await pause(50);
    assert.equal(closed, false, "close waits for the crawl in flight");
    cache.letGo();
    await closing;

    const dir = join(root, "index");
    const files = await snapshot(dir);
    assert.ok(files[join("crawl", "pages", "acme", "tool.json")], "the crawl's page was written before close returned");
    assert.ok(files[join("crawl", "acme.json")], "and its state");
    await pause(100);
    assert.deepEqual(await snapshot(dir), files, "nothing is written once close returns");

    // Nothing new starts after close: no crawl, no send.
    const gets = cache.gets;
    await index.crawl();
    assert.equal(cache.gets, gets, "a crawl asked for after close reads nothing");
    await assert.rejects(index.kept.putCatalog(signer.key, seal(2)), /^Error: kept_closed:/);
    await assert.rejects(index.kept.putTar(signer.key, sha(tar), tar), /^Error: kept_closed:/);
    assert.deepEqual(await snapshot(dir), files);
  });
});
