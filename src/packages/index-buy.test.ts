/**
 * The PRICE on an index's package page (the plan "Buy for N sats on
 * index.stadeum.ai", item 2): when the index reads a box's own catalog
 * (`<base>/packages/catalog?public=1`) it also reads what the box sells
 * (`<base>/public/buy`, src/payments/sales.ts), and a package the box prices
 * — on a box with a wallet — gets `buy: { at, sats }` on its page. A box that
 * does not answer keeps what was read before; a catalog kept anywhere else,
 * and a package kept in git, never has a price.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MemorySecretStore } from "../secret-store.js";
import { packArchive } from "./archive.js";
import { PackageCache } from "./cache.js";
import { canonicalJson, keyFromSeed, sealCard, type Catalog } from "./card.js";
import { createPackageIndex, type PackageIndex } from "./index.js";
import { baseOfCatalogUrl, catalogUrlOf } from "./listing.js";
import { salesOfferOf } from "../payments/sales.js";

const BOX = "https://strut.acme.stadeum.ai";
const FLOW = (name: string) => `name: ${name}\nsteps:\n  - id: say\n    type: log\n    config: { message: "down" }\n`;

describe("a box's prices on the index's package pages", () => {
  let root: string;
  let index: PackageIndex;
  /** What the box answers, by URL (no query); a function throws or answers. */
  let served: Record<string, Buffer | string | (() => Response)>;
  let fetched: string[];
  const { privateKey, key } = keyFromSeed(Buffer.alloc(32, 5));
  let seq = 0;

  const archive = async (name: string): Promise<{ gz: Buffer; digest: string }> => {
    const dir = join(root, "pkgs", ...name.split("/"));
    await mkdir(join(dir, "workflows"), { recursive: true });
    await writeFile(join(dir, "strut.yaml"), `package: ${name}\nversion: 1.0.0\n`);
    await writeFile(join(dir, "workflows", "land.yaml"), FLOW(`${name}/land`));
    const info = await new PackageCache(join(root, "scratch-cache")).putDir(dir);
    return { gz: await packArchive(dir, info.files), digest: info.digest };
  };
  /** The box's public catalog of these packages, and their archives, served at `base`. */
  const publish = async (base: string, names: string[], path = "/packages/catalog") => {
    const packages: Catalog["packages"] = {};
    const pub: Record<string, string> = {};
    for (const name of names) {
      const a = await archive(name);
      packages[name] = { releases: [{ version: "1.0.0", digest: a.digest }] };
      pub[name] = a.digest;
      served[`${base}/packages/${name}/archive`] = a.gz;
    }
    const card = sealCard({ v: 1, key, seq: ++seq, packages, channels: { public: pub } }, privateKey) as Catalog;
    served[`${base}${path}`] = canonicalJson(card);
  };
  const prices = (on: boolean, packages: Array<{ package: string; sats: unknown }>) => {
    served[`${BOX}/public/buy`] = JSON.stringify({ on, packages });
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-index-buy-"));
    served = {};
    fetched = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      fetched.push(url);
      const body = served[url] ?? served[url.split("?")[0]!];
      if (typeof body === "function") return body();
      return body === undefined ? new Response("no", { status: 404 }) : new Response(body, { status: 200 });
    }) as typeof fetch;
    index = createPackageIndex({ secrets: new MemorySecretStore(), dir: join(root, "index"), cache: new PackageCache(join(root, "cache")), dataDir: root, fetch: fakeFetch });
  });
  afterEach(async () => {
    index.close();
    await rm(root, { recursive: true, force: true });
  });

  it("puts the box's price on a priced package's page, and none on an unpriced one", async () => {
    await publish(BOX, ["acme/voxel", "acme/plain"]);
    prices(true, [{ package: "acme/voxel", sats: 1000 }]);
    const info = await index.setRow("acme", { key, urls: [catalogUrlOf(BOX)] });

    assert.deepEqual((await index.package("acme/voxel"))!.buy, { at: BOX, sats: 1000 });
    assert.equal((await index.package("acme/plain"))!.buy, undefined, "no price: not for sale");
    assert.deepEqual(info.crawled[0]!.buy?.sats, { "acme/voxel": 1000 });
    assert.ok(fetched.includes(`${BOX}/public/buy`));
  });

  it("offers nothing from a box with no wallet, though it lists its prices", async () => {
    await publish(BOX, ["acme/voxel"]);
    prices(false, [{ package: "acme/voxel", sats: 1000 }]);
    await index.setRow("acme", { key, urls: [catalogUrlOf(BOX)] });
    assert.equal((await index.package("acme/voxel"))!.buy, undefined);
  });

  it("keeps what it read when the box does not answer, and follows a price that changed when it does", async () => {
    await publish(BOX, ["acme/voxel"]);
    prices(true, [{ package: "acme/voxel", sats: 1000 }]);
    await index.setRow("acme", { key, urls: [catalogUrlOf(BOX)] });

    // Down: the catalog answers, the price route fails; then the box is gone altogether.
    served[`${BOX}/public/buy`] = () => new Response("bad gateway", { status: 502 });
    await index.crawl({ prefix: "acme" });
    assert.deepEqual((await index.package("acme/voxel"))!.buy, { at: BOX, sats: 1000 }, "a 502 keeps the last read");
    const catalog = served[`${BOX}/packages/catalog`]!;
    served[`${BOX}/packages/catalog`] = () => {
      throw new TypeError("fetch failed");
    };
    served[`${BOX}/public/buy`] = () => {
      throw new TypeError("fetch failed");
    };
    await index.crawl({ prefix: "acme" });
    assert.deepEqual((await index.package("acme/voxel"))!.buy, { at: BOX, sats: 1000 }, "a box that is down keeps the last read");

    // Back, with a new price; then taken off sale.
    served[`${BOX}/packages/catalog`] = catalog;
    prices(true, [{ package: "acme/voxel", sats: 2500 }]);
    await index.crawl({ prefix: "acme" });
    assert.deepEqual((await index.package("acme/voxel"))!.buy, { at: BOX, sats: 2500 });
    prices(true, []);
    await index.crawl({ prefix: "acme" });
    assert.equal((await index.package("acme/voxel"))!.buy, undefined);
  });

  it("reads a box with no such route (a strut from before) as selling nothing", async () => {
    await publish(BOX, ["acme/voxel"]);
    prices(true, [{ package: "acme/voxel", sats: 1000 }]);
    await index.setRow("acme", { key, urls: [catalogUrlOf(BOX)] });
    delete served[`${BOX}/public/buy`];
    await index.crawl({ prefix: "acme" });
    assert.equal((await index.package("acme/voxel"))!.buy, undefined);
  });

  it("keeps only the box's own packages, at prices it may ask: a stranger's answer checked", async () => {
    await publish(BOX, ["acme/voxel", "acme/tiny", "acme/huge"]);
    prices(true, [
      { package: "acme/voxel", sats: 1000 },
      { package: "acme/tiny", sats: 0.5 },
      { package: "acme/huge", sats: 1e12 },
      { package: "other/thing", sats: 10 },
      { package: "acme/ghost", sats: 10 },
    ]);
    const info = await index.setRow("acme", { key, urls: [catalogUrlOf(BOX)] });
    assert.deepEqual(info.crawled[0]!.buy?.sats, { "acme/voxel": 1000 }, "a fraction, too much, another prefix, a name not in the catalog: left out");
    assert.equal(salesOfferOf({ on: "yes", packages: [] }), undefined);
    assert.equal(salesOfferOf(null), undefined);
  });

  it("never reads a price for a catalog kept anywhere but the box's own route", async () => {
    await publish("https://cdn.example", ["acme/voxel"], "/acme/catalog.json");
    prices(true, [{ package: "acme/voxel", sats: 1000 }]);
    await index.setRow("acme", { key, urls: ["https://cdn.example/acme/catalog.json"] });
    assert.ok(await index.package("acme/voxel"));
    assert.equal((await index.package("acme/voxel"))!.buy, undefined);
    assert.ok(!fetched.some((u) => u.includes("/public/buy")), "nothing asked");
    assert.equal(baseOfCatalogUrl("https://cdn.example/acme/catalog.json"), undefined);
    assert.equal(baseOfCatalogUrl(catalogUrlOf("https://swarm.example:3355/lab")), "https://swarm.example:3355/lab");
  });

  it("never puts a price on a package kept in git, even one the box prices", async () => {
    const dir = join(root, "repo");
    await mkdir(dir, { recursive: true });
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    git("-c", "init.defaultBranch=main", "init", "--quiet");
    await mkdir(join(dir, "workflows"), { recursive: true });
    await writeFile(join(dir, "strut.yaml"), "package: acme/lander\nversion: 1.0.0\n");
    await writeFile(join(dir, "workflows", "land.yaml"), FLOW("acme/lander/land"));
    git("add", ".");
    git("commit", "--quiet", "-m", "1");
    const ref = `git+${pathToFileURL(dir).href}@main`;

    // A git-only row: nothing is asked of any box.
    await index.setRow("acme", { key, urls: [], repos: { "acme/lander": ref } });
    assert.ok(await index.package("acme/lander"));
    assert.equal((await index.package("acme/lander"))!.buy, undefined);
    assert.ok(!fetched.some((u) => u.includes("/public/buy")));

    // A box's row that lists the same name from git: the git page wins, with no price.
    await publish(BOX, ["acme/voxel", "acme/lander"]);
    prices(true, [{ package: "acme/voxel", sats: 1000 }, { package: "acme/lander", sats: 1000 }]);
    await index.setRow("acme", { key, urls: [catalogUrlOf(BOX)], repos: { "acme/lander": ref } });
    assert.deepEqual((await index.package("acme/voxel"))!.buy, { at: BOX, sats: 1000 });
    assert.equal((await index.package("acme/lander"))!.source, ref);
    assert.equal((await index.package("acme/lander"))!.buy, undefined);
  });
});
