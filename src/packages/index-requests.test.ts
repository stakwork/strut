/**
 * The index's REQUESTS DESK (plans/index-listing.md §1–§8) —
 * src/packages/index-requests.ts — over a real index (./index.ts) and a
 * stubbed network: each publisher is a host serving its public catalog at
 * `<base>/packages/catalog?public=1`, sealed by its own key.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySecretStore } from "../secret-store.js";
import { PackageCache } from "./cache.js";
import { canonicalJson, keyFromSeed, sealCard, type UnsignedCatalog } from "./card.js";
import { createPackageIndex, type PackageIndex } from "./index.js";
import { createRequestsDesk, type ListingAnswer, type RequestsDesk } from "./index-requests.js";
import { catalogUrlOf, sealListing, type UnsignedListing } from "./listing.js";
import { keptCatalogUrl } from "./index-kept.js";

const DIGEST = `sha256:${"ab".repeat(32)}`;
type Signer = ReturnType<typeof keyFromSeed>;
let seedByte = 10;
const newSigner = (): Signer => keyFromSeed(Buffer.alloc(32, seedByte++));

describe("the index's requests desk", () => {
  let root: string;
  let clock: number;
  let seq: number;
  let served: Map<string, string>;
  let fetched: string[];
  let crawls: Array<{ key?: string; prefix?: string }>;
  let index: PackageIndex;
  let desk: RequestsDesk;
  let indexKey: string;

  const stubFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    fetched.push(url);
    const body = served.get(url);
    return body ? new Response(body, { headers: { "content-type": "application/json" } }) : new Response("not here", { status: 404 });
  }) as typeof fetch;

  /** A publisher: its key, serving a public catalog with `packages` at `base`. */
  const serve = (signer: Signer, base: string, packages: string[] = []) => {
    const card = sealCard(
      { v: 1, key: signer.key, seq: Math.floor(clock * 1000) + seq++, packages: Object.fromEntries(packages.map((p) => [p, { releases: [{ version: "1.0.0", digest: DIGEST }] }])) } as UnsignedCatalog,
      signer.privateKey,
    );
    served.set(catalogUrlOf(base), canonicalJson(card));
  };
  /** A request's bytes, sealed by `signer`. */
  const ask = (signer: Signer, fields: Partial<UnsignedListing> & { prefix: string }) =>
    canonicalJson(sealListing({ v: 1, index: indexKey, key: signer.key, seq: Math.floor(clock * 1000) + seq++, ...fields }, signer.privateKey));
  const submit = (signer: Signer, fields: Partial<UnsignedListing> & { prefix: string }) => desk.submit(ask(signer, fields));
  const rows = async () => (await index.info())!.publishers;

  /** `network`: the real one, plain http allowed (a test's loopback servers). */
  const boot = (opts: { autoHosts?: string[]; network?: boolean } = {}) => {
    desk?.close();
    desk = createRequestsDesk({
      index: { ...index, crawl: async (f) => (crawls.push(f ?? {}), []) },
      dir: join(root, "index", "requests"),
      cache: new PackageCache(join(root, "cache")),
      autoHosts: opts.autoHosts ?? ["*.sphinx.chat:3355"],
      reserved: ["acme-corp"],
      keptUrls: (key) => [keptCatalogUrl("https://store.example", key)],
      ...(opts.network ? { allowHttp: true } : { fetch: stubFetch }),
      now: () => clock,
    });
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-requests-"));
    clock = Date.parse("2026-11-09T12:00:00Z");
    seq = 0;
    served = new Map();
    fetched = [];
    crawls = [];
    index = createPackageIndex({ secrets: new MemorySecretStore(), dir: join(root, "index"), cache: new PackageCache(join(root, "cache")), fetch: stubFetch, now: () => clock });
    boot();
  });
  afterEach(async () => {
    desk.close();
    await rm(root, { recursive: true, force: true });
  });

  /** The index's first row is its operator's, which mints its key. */
  const mint = async () => {
    const info = await index.setRow("seed", { key: newSigner().key, urls: ["https://elsewhere.example/packages/catalog?public=1"] }, { crawl: false });
    indexKey = info.key;
  };

  it("answers 'no key yet' before the operator's first row", async () => {
    indexKey = newSigner().key;
    const acme = newSigner();
    await assert.rejects(submit(acme, { prefix: "acme", base: "https://a.sphinx.chat:3355/lab" }), /^Error: index_no_key:/);
  });

  it("lists a free name from an auto host at once, one name per swarm; everything else waits with its reason", async () => {
    await mint();
    const acme = newSigner();
    serve(acme, "https://acme1.sphinx.chat:3355/lab", ["acme/linear"]);
    const listed = await submit(acme, { prefix: "acme", base: "https://acme1.sphinx.chat:3355/lab/", description: "Acme's tools", url: "https://acme.example" });
    assert.deepEqual(listed, { status: "listed", prefix: "acme", row: { key: acme.key, urls: ["https://acme1.sphinx.chat:3355/lab/packages/catalog?public=1"], description: "Acme's tools", url: "https://acme.example" } });
    assert.deepEqual((await rows())["acme"], listed.status === "listed" ? listed.row : undefined);
    assert.deepEqual(crawls, [{ prefix: "acme" }], "the publisher is read once listed, detached");

    // The same key, a second name: waits.
    serve(acme, "https://acme1.sphinx.chat:3355/lab", ["acme/linear", "acme2/x"]);
    assert.equal(((await submit(acme, { prefix: "acme2", base: "https://acme1.sphinx.chat:3355/lab" })) as { reason: string }).reason, "second name");
    // Another key on a host that holds a row: waits.
    const other = newSigner();
    serve(other, "https://acme1.sphinx.chat:3355", ["other/y"]);
    assert.equal(((await submit(other, { prefix: "other", base: "https://acme1.sphinx.chat:3355" })) as { reason: string }).reason, "same host");
    // A host not on the auto list: waits.
    const box = newSigner();
    serve(box, "https://strut.box.example", ["box/z"]);
    const waiting = (await submit(box, { prefix: "box", base: "https://strut.box.example" })) as ListingAnswer & { status: "pending" };
    assert.equal(waiting.status, "pending");
    assert.equal(waiting.reason, "host");
    assert.deepEqual(Object.keys(await rows()).sort(), ["acme", "seed"], "nothing else was listed");

    const { pending } = await desk.list();
    assert.deepEqual(pending.map((p) => [p.prefix, p.reason]).sort(), [["acme2", "second name"], ["box", "host"], ["other", "same host"]]);
    const boxed = pending.find((p) => p.prefix === "box")!;
    assert.deepEqual(boxed.catalog.packages, ["box/z"]);
    assert.equal(boxed.host, "strut.box.example");

    // The operator approves the box: listed; refuses the second name: answered for 30 days, with no fetch.
    const approved = await desk.approve(boxed.id, "operator");
    assert.equal(approved.status, "listed");
    assert.equal((await rows())["box"]!.key, box.key);
    const second = (await desk.list()).pending.find((p) => p.prefix === "acme2")!;
    await desk.refuse(second.id, "one name per publisher", "operator");
    const before = fetched.length;
    await assert.rejects(submit(acme, { prefix: "acme2", base: "https://acme1.sphinx.chat:3355/lab" }), /^Error: listing_refused: one name per publisher/);
    assert.equal(fetched.length, before, "a refusal is answered without a fetch");
    assert.deepEqual((await desk.list()).refused.map((r) => [r.prefix, r.reason, r.by]), [["acme2", "one name per publisher", "operator"]]);
    clock += 31 * 86_400_000;
    assert.deepEqual((await desk.list()).refused, [], "a refusal lasts 30 days");

    // The log holds every outcome.
    const log = (await readFile(join(root, "index", "requests", "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { prefix: string; outcome: string });
    assert.deepEqual(log.map((l) => `${l.prefix} ${l.outcome}`), ["acme listed", "acme2 waiting", "other waiting", "box waiting", "box approved", "acme2 refused"]);
  });

  it("checks the request before it fetches anything, and the catalog before it decides", async () => {
    await mint();
    const acme = newSigner();
    const base = "https://acme1.sphinx.chat:3355/lab";
    serve(acme, base, ["acme/linear"]);
    const cheap = async (bytes: string, code: RegExp) => {
      const before = fetched.length;
      await assert.rejects(desk.submit(bytes), code);
      assert.equal(fetched.length, before, `no fetch for ${code}`);
    };
    // Another index's key.
    await cheap(canonicalJson(sealListing({ v: 1, index: newSigner().key, prefix: "acme", key: acme.key, base, seq: clock * 1000 }, acme.privateKey)), /listing_invalid: this request is for the index/);
    // A bad seal: signed by a key other than the one it names.
    const thief = newSigner();
    await cheap(canonicalJson(sealListing({ v: 1, index: indexKey, prefix: "acme", key: acme.key, base, seq: clock * 1000 }, thief.privateKey)), /listing_invalid: the seal is not/);
    // Stale, and replayed.
    await cheap(ask(acme, { prefix: "acme", base, seq: (clock - 11 * 60_000) * 1000 }), /listing_rollback: the request was signed at/);
    const once = ask(acme, { prefix: "acme", base });
    assert.equal((await desk.submit(once)).status, "listed");
    await cheap(once, /listing_rollback: a request from this key at seq/);
    // A reserved name, built in or the operator's.
    await cheap(ask(newSigner(), { prefix: "stakwork", base: "https://x.sphinx.chat:3355" }), /listing_reserved: stakwork/);
    await cheap(ask(newSigner(), { prefix: "acme-corp", base: "https://y.sphinx.chat:3355" }), /listing_reserved: acme-corp/);
    // A base that is a file, or carries a query: never a request.
    await cheap(ask(newSigner(), { prefix: "q", base: "https://z.sphinx.chat:3355/jobs/x/files" }), /listing_invalid: base is the server's root or its mount/);
    await cheap(ask(newSigner(), { prefix: "q", base: "https://z.sphinx.chat:3355/lab?t=abc" }), /listing_invalid: base has no query/);

    // A catalog served as a job file with a token on a trusted host never lists: the index reads only <base>/packages/catalog?public=1.
    const squatter = newSigner();
    const fileUrl = "https://z.sphinx.chat:3355/jobs/files?t=abc";
    served.set(fileUrl, served.get(catalogUrlOf(base))!.replace(acme.key, squatter.key));
    await assert.rejects(submit(squatter, { prefix: "q", base: "https://z.sphinx.chat:3355/jobs" }), /listing_no_catalog: https:\/\/z\.sphinx\.chat:3355\/jobs\/packages\/catalog\?public=1: package_fetch_failed/);
    // A catalog sealed by another key, and one with nothing under the name.
    const imposter = newSigner();
    await assert.rejects(submit(imposter, { prefix: "imp", base }), /listing_no_catalog: .*catalog_key/);
    const empty = newSigner();
    serve(empty, "https://empty.sphinx.chat:3355", ["someone/else"]);
    await assert.rejects(submit(empty, { prefix: "empty", base: "https://empty.sphinx.chat:3355" }), /listing_no_catalog: .*lists no package under empty\//);
    assert.ok(!(await rows())["empty"]);
  });

  it("lets the row's key edit and remove its row; a move or another key waits for the operator", async () => {
    await mint();
    const acme = newSigner();
    const base = "https://acme1.sphinx.chat:3355/lab";
    serve(acme, base, ["acme/linear"]);
    await submit(acme, { prefix: "acme", base, description: "first" });

    // An edit on the same host: at once.
    assert.equal((await submit(acme, { prefix: "acme", base, description: "second", live: true })).status, "listed");
    assert.equal((await rows())["acme"]!.description, "second");
    assert.deepEqual((await index.info())!.live["acme"], { url: base, description: "second" }, "a live row rides on the request, at the base");
    assert.equal((await submit(acme, { prefix: "acme", base, description: "second", live: false })).status, "listed");
    assert.deepEqual((await index.info())!.live, {});

    // A move to another host: waits, marked; the row stays where it was.
    const moved = "https://acme2.sphinx.chat:3355/lab";
    serve(acme, moved, ["acme/linear"]);
    const move = (await submit(acme, { prefix: "acme", base: moved })) as ListingAnswer & { status: "pending" };
    assert.equal(move.reason, "move");
    assert.equal((await desk.list()).pending[0]!.from, "acme1.sphinx.chat:3355");
    assert.deepEqual((await rows())["acme"]!.urls, [catalogUrlOf(base)]);

    // Another key for the held name: a takeover, marked; approving it replaces the key.
    const heir = newSigner();
    serve(heir, "https://acme3.sphinx.chat:3355", ["acme/linear"]);
    const takeover = (await submit(heir, { prefix: "acme", base: "https://acme3.sphinx.chat:3355" })) as ListingAnswer & { status: "pending" };
    assert.equal(takeover.reason, "takeover");
    const pending = (await desk.list()).pending.find((p) => p.reason === "takeover")!;
    assert.equal(pending.heldBy, acme.key);
    await desk.approve(pending.id);
    assert.equal((await rows())["acme"]!.key, heir.key);

    // Removal by a key that neither holds the row nor waits for it: refused.
    await assert.rejects(submit(newSigner(), { prefix: "acme", remove: true }), /listing_not_listed/);
    // The old key's waiting move: withdrawn from the queue; the row is the heir's still.
    assert.deepEqual(await submit(acme, { prefix: "acme", remove: true }), { status: "removed", prefix: "acme" });
    assert.deepEqual((await desk.list()).pending, []);
    assert.equal((await rows())["acme"]!.key, heir.key);
    // By the holder: gone, with no fetch.
    const before = fetched.length;
    assert.deepEqual(await submit(heir, { prefix: "acme", remove: true }), { status: "removed", prefix: "acme" });
    assert.equal(fetched.length, before);
    assert.ok(!(await rows())["acme"]);
  });

  it("reads the base and nothing else: a redirect is refused, and a body is read no further than the cap", async () => {
    await mint();
    boot({ network: true });
    const servers: Server[] = [];
    const listen = (srv: Server) => new Promise<string>((done) => (servers.push(srv), srv.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(srv.address() as { port: number }).port}`))));
    try {
      // A base that answers with a redirect: the address it names is never asked.
      const inside: string[] = [];
      const elsewhere = await listen(createServer((req, res) => (inside.push(req.url ?? ""), res.writeHead(403).end("not for you"))));
      const redirecting = await listen(createServer((_req, res) => res.writeHead(302, { location: `${elsewhere}/admin` }).end()));
      await assert.rejects(submit(newSigner(), { prefix: "acme", base: redirecting }), /^Error: listing_no_catalog: .*answered a redirect/);
      assert.deepEqual(inside, [], "the redirect was not followed");

      // A body with no end: the read stops at the cap, long before the server is done.
      const TOTAL = 64 * 1024 * 1024;
      let sent = 0;
      const endless = await listen(
        createServer((_req, res) => {
          const chunk = Buffer.alloc(256 * 1024, 0x20);
          const pump = () => {
            while (sent < TOTAL && !res.destroyed) {
              sent += chunk.length;
              if (!res.write(chunk)) return void res.once("drain", pump);
            }
            res.end();
          };
          pump();
        }),
      );
      await assert.rejects(submit(newSigner(), { prefix: "acme", base: endless }), /^Error: listing_no_catalog: .*the catalog is more than 4194304 bytes/);
      assert.ok(sent < TOTAL / 2, `the server had sent ${sent} of ${TOTAL} bytes when the read stopped`);
    } finally {
      for (const srv of servers) await new Promise((done) => (srv.closeAllConnections(), srv.close(done)));
    }
  });

  it("reads a view-only request's public view at the base alone: a redirect is refused", async () => {
    await mint();
    boot({ network: true });
    const signer = newSigner();
    const inside: string[] = [];
    const elsewhere = createServer((req, res) => (inside.push(req.url ?? ""), res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ workflows: [{ name: "x" }] }))));
    let elsewhereUrl = "";
    const server = createServer((req, res) => {
      if (req.url === "/packages/catalog?public=1") {
        const card = sealCard({ v: 1, key: signer.key, seq: Math.floor(clock * 1000) + seq++, packages: {} } as UnsignedCatalog, signer.privateKey);
        return void res.writeHead(200, { "content-type": "application/json" }).end(canonicalJson(card));
      }
      res.writeHead(302, { location: `${elsewhereUrl}/public` }).end();
    });
    const listen = (srv: Server) => new Promise<string>((done) => srv.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(srv.address() as { port: number }).port}`)));
    try {
      elsewhereUrl = await listen(elsewhere);
      const base = await listen(server);
      await assert.rejects(submit(signer, { prefix: "redir", base, live: true }), /^Error: listing_no_catalog: http:\/\/127\.0\.0\.1:\d+\/public: it answered a redirect/);
      assert.deepEqual(inside, [], "the redirect was not followed");
    } finally {
      for (const srv of [server, elsewhere]) await new Promise((done) => (srv.closeAllConnections(), srv.close(done)));
    }
  });

  it("holds a name the operator lists as a live row alone: it waits, and the live row is the operator's to move", async () => {
    await mint();
    await index.setLive("docs", { url: "https://docs.operator.example" }, { crawl: false });
    const asker = newSigner();
    const base = "https://asker.sphinx.chat:3355/lab";
    serve(asker, base, ["docs/guide"]);
    const waiting = (await submit(asker, { prefix: "docs", base, live: true })) as ListingAnswer & { status: "pending" };
    assert.deepEqual([waiting.status, waiting.reason], ["pending", "live row"], "an auto host does not take the name");
    assert.equal((await desk.list()).pending[0]!.from, "docs.operator.example");
    assert.ok(!(await rows())["docs"]);
    assert.deepEqual((await index.info())!.live["docs"], { url: "https://docs.operator.example" }, "the live row is as the operator left it");

    // The operator approves: the key is listed under the name, and the live row moves as the request asked.
    await desk.approve(waiting.id, "operator");
    assert.equal((await rows())["docs"]!.key, asker.key);
    assert.equal((await index.info())!.live["docs"]!.url, base);
  });

  /** A server's public view at `base`, as `GET <base>/public` answers it. */
  const showView = (base: string, view: { workflows?: string[]; runnable?: string[] } = {}) =>
    served.set(
      `${base.replace(/\/+$/, "")}/public`,
      JSON.stringify({
        host: { remote: 1 },
        workflows: (view.workflows ?? []).map((name) => ({ name, activeVersion: "v1", versions: ["v1"], runs: false })),
        steps: [],
        concepts: [],
        types: ["Node"],
        apps: [],
        runnable: (view.runnable ?? []).map((name) => ({ kind: "workflow", name, base: 0, markup: 0, capUsd: null, reserve: 0, results: "output" })),
      }),
    );

  it("lists a server's public view with no package (plans/public-view-listing.md): an empty catalog proves the key, the view that the name is used", async () => {
    await mint();
    const echo = newSigner();
    const base = "https://echo1.sphinx.chat:3355/lab";
    serve(echo, base, []);
    showView(base, { runnable: ["public-echo"] });
    const listed = await submit(echo, { prefix: "echo", base, description: "A free echo", live: true });
    assert.equal(listed.status, "listed");
    assert.deepEqual((await rows())["echo"], { key: echo.key, urls: [catalogUrlOf(base)], description: "A free echo" }, "an ordinary keyed row, its catalog empty");
    assert.deepEqual((await index.info())!.live["echo"], { url: base, description: "A free echo" });
    assert.ok(fetched.includes(`${base}/public`));

    // The row's own key: an edit on the same host, at once; the view is still what keeps the name.
    assert.equal((await submit(echo, { prefix: "echo", base, description: "Echo, free", live: true })).status, "listed");
    // Without the view, a row with no package would list nothing.
    await assert.rejects(submit(echo, { prefix: "echo", base, live: false }), /^Error: listing_no_catalog: .*take the row off instead \(remove\)/);
    assert.ok((await index.info())!.live["echo"], "the refused change left the live row");

    // Not asking for the view: refused before the view is read.
    const quiet = newSigner();
    const quietBase = "https://quiet.sphinx.chat:3355/lab";
    serve(quiet, quietBase, []);
    showView(quietBase, { workflows: ["hello"] });
    await assert.rejects(submit(quiet, { prefix: "quiet", base: quietBase }), /^Error: listing_no_catalog: .*lists no package under quiet\/ — publish one and make it public first, name the packages it keeps in git \(repos\), or ask for this server's public view \(live: true\)/);
    assert.ok(!fetched.includes(`${quietBase}/public`));
    // Asking for a view that shows nothing (node types do not count): refused.
    const blank = newSigner();
    const blankBase = "https://blank.sphinx.chat:3355/lab";
    serve(blank, blankBase, []);
    showView(blankBase);
    await assert.rejects(submit(blank, { prefix: "blank", base: blankBase, live: true }), /^Error: listing_no_catalog: .*its public view at https:\/\/blank\.sphinx\.chat:3355\/lab\/public shows nothing/);
    // A view that does not answer: refused, naming it.
    const gone = newSigner();
    serve(gone, "https://gone.sphinx.chat:3355", []);
    await assert.rejects(submit(gone, { prefix: "gone", base: "https://gone.sphinx.chat:3355", live: true }), /^Error: listing_no_catalog: https:\/\/gone\.sphinx\.chat:3355\/public: it answered 404/);

    // A stranger cannot list someone else's server: its catalog is sealed by another key, and the view is never read.
    const stranger = newSigner();
    const victim = "https://victim.sphinx.chat:3355/lab";
    serve(newSigner(), victim, []);
    showView(victim, { runnable: ["paid"] });
    await assert.rejects(submit(stranger, { prefix: "victim", base: victim, live: true }), /^Error: listing_no_catalog: .*catalog_key/);
    assert.ok(!fetched.includes(`${victim}/public`), "the view is read only once the key is proven");
    assert.deepEqual(Object.keys(await rows()).sort(), ["echo", "seed"]);
  });

  it("keeps what a view-only request showed for the operator, and reads it again on approval", async () => {
    await mint();
    boot({ autoHosts: [] });
    const box = newSigner();
    const base = "https://strut.box.example";
    serve(box, base, []);
    showView(base, { workflows: ["hello", "world"], runnable: ["hello"] });
    const waiting = (await submit(box, { prefix: "box", base, live: true })) as ListingAnswer & { status: "pending" };
    assert.equal(waiting.reason, "host");
    const pending = (await desk.list()).pending[0]!;
    assert.deepEqual(pending.catalog.packages, []);
    assert.deepEqual(pending.view, { apps: 0, workflows: 2, steps: 0, concepts: 0, runnable: 1 });
    // The view emptied meanwhile: the approval reads it again, and refuses.
    showView(base);
    await assert.rejects(desk.approve(pending.id), /listing_no_catalog: .*shows nothing/);
    showView(base, { workflows: ["hello"] });
    assert.equal((await desk.approve(pending.id, "operator")).status, "listed");
    assert.equal((await index.info())!.live["box"]!.url, base);
  });

  it("lets the server an operator listed as a live row claim it at that very URL; another URL still waits", async () => {
    await mint();
    const base = "https://docs1.sphinx.chat:3355/lab";
    await index.setLive("docs", { url: `${base}/` }, { crawl: false });
    const docs = newSigner();
    serve(docs, base, []);
    showView(base, { workflows: ["guide"] });
    const claimed = await submit(docs, { prefix: "docs", base, live: true });
    assert.equal(claimed.status, "listed");
    assert.equal((await rows())["docs"]!.key, docs.key);
    assert.equal((await index.info())!.live["docs"]!.url, base);
    const log = (await readFile(join(root, "index", "requests", "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { prefix: string; outcome: string });
    assert.deepEqual(log.map((l) => `${l.prefix} ${l.outcome}`), ["docs claimed"]);

    // A key that already holds a name does not take a second one this way.
    await index.setLive("more", { url: "https://docs1.sphinx.chat:3355/more" }, { crawl: false });
    serve(docs, "https://docs1.sphinx.chat:3355/more", []);
    showView("https://docs1.sphinx.chat:3355/more", { workflows: ["guide"] });
    assert.equal(((await submit(docs, { prefix: "more", base: "https://docs1.sphinx.chat:3355/more", live: true })) as { reason: string }).reason, "live row");
  });

  it("answers a refusal for what waited, never for a removal or the row's own key changing its row where it is", async () => {
    await mint();
    const acme = newSigner();
    const base = "https://acme1.sphinx.chat:3355/lab";
    serve(acme, base, ["acme/linear"]);
    await submit(acme, { prefix: "acme", base });
    const moved = "https://acme2.sphinx.chat:3355/lab";
    serve(acme, moved, ["acme/linear"]);
    const move = (await submit(acme, { prefix: "acme", base: moved })) as ListingAnswer & { status: "pending" };
    await desk.refuse(move.id, "stay where you are", "operator");

    // The move again: the refusal, with no fetch.
    const before = fetched.length;
    await assert.rejects(submit(acme, { prefix: "acme", base: moved }), /^Error: listing_refused: stay where you are/);
    assert.equal(fetched.length, before);
    // An edit on the row's own host (which serves the publisher's catalog as it is now): applied.
    serve(acme, base, ["acme/linear"]);
    assert.equal((await submit(acme, { prefix: "acme", base, description: "new words" })).status, "listed");
    assert.equal((await rows())["acme"]!.description, "new words");
    // And the row's key takes its row away.
    assert.deepEqual(await submit(acme, { prefix: "acme", remove: true }), { status: "removed", prefix: "acme" });
    assert.ok(!(await rows())["acme"]);
  });

  it("decides a new name beside a row whose URL does not parse", async () => {
    await mint();
    await index.setRow("odd", { key: newSigner().key, urls: ["https://host:port/packages/catalog?public=1"] }, { crawl: false });
    const acme = newSigner();
    serve(acme, "https://acme1.sphinx.chat:3355/lab", ["acme/linear"]);
    assert.equal((await submit(acme, { prefix: "acme", base: "https://acme1.sphinx.chat:3355/lab" })).status, "listed");
  });

  it("keeps the queue bounded, one request per name and key", async () => {
    await mint();
    boot({ autoHosts: [] });
    const host = "https://strut.busy.example";
    const keys = [newSigner(), newSigner(), newSigner(), newSigner()];
    for (const [i, k] of keys.entries()) serve(k, `${host}/m${i}`, [`p${i}/x`]);
    for (let i = 0; i < 3; i++) assert.equal((await submit(keys[i]!, { prefix: `p${i}`, base: `${host}/m${i}` })).status, "pending");
    await assert.rejects(submit(keys[3]!, { prefix: "p3", base: `${host}/m3` }), /^Error: listing_busy: 3 requests from strut\.busy\.example/);
    // A new ask from a waiting key replaces its own.
    assert.equal((await submit(keys[0]!, { prefix: "p0", base: `${host}/m0`, description: "again" })).status, "pending");
    const { pending } = await desk.list();
    assert.equal(pending.length, 3);
    assert.equal(pending.find((p) => p.prefix === "p0")!.description, "again");
    // A request waits at most 30 days.
    clock += 31 * 86_400_000;
    assert.deepEqual((await desk.list()).pending, []);
  });

  it("keeps a name with no base (plans/store-keeps-the-file.md): listed at once when free, reading nothing; a held name, a second name and a move wait; its key does not take it off", async () => {
    await mint();
    const ana = newSigner();
    const listed = await submit(ana, { prefix: "ana", keep: true, description: "Ana's tools" });
    assert.deepEqual(listed, { status: "listed", prefix: "ana", row: { key: ana.key, urls: [keptCatalogUrl("https://store.example", ana.key)], description: "Ana's tools" } });
    assert.deepEqual(fetched, [], "nothing of the publisher's is read: it has no address");
    // Its own key edits its kept row at once; another key asking for the name waits.
    assert.equal((await submit(ana, { prefix: "ana", keep: true, description: "Ana's" })).status, "listed");
    assert.equal((await rows())["ana"]!.description, "Ana's");
    const ben = newSigner();
    assert.deepEqual([((await submit(ben, { prefix: "ana", keep: true })) as { reason: string }).reason], ["takeover"]);
    // A second name for the key waits.
    assert.equal(((await submit(ana, { prefix: "ana2", keep: true })) as { reason: string }).reason, "second name");
    // A row served elsewhere moving onto the store is a move.
    const acme = newSigner();
    serve(acme, "https://acme1.sphinx.chat:3355/lab", ["acme/linear"]);
    assert.equal((await submit(acme, { prefix: "acme", base: "https://acme1.sphinx.chat:3355/lab" })).status, "listed");
    assert.equal(((await submit(acme, { prefix: "acme", keep: true })) as { reason: string }).reason, "move");
    const waiting = (await desk.list()).pending;
    assert.deepEqual(waiting.map((p) => [p.prefix, p.reason, p.keep, p.base, p.catalog]).sort(), [
      ["acme", "move", true, undefined, undefined],
      ["ana", "takeover", true, undefined, undefined],
      ["ana2", "second name", true, undefined, undefined],
    ]);
    // Approved, the takeover's row names the store's copy of the new key.
    const approved = await desk.approve(waiting.find((p) => p.prefix === "ana")!.id, "operator");
    assert.deepEqual((await rows())["ana"], { key: ben.key, urls: [keptCatalogUrl("https://store.example", ben.key)] });
    assert.equal(approved.status, "listed");
    // Put on the store is not undone by the key; a base beside keep is no request.
    await assert.rejects(submit(ben, { prefix: "ana", remove: true }), /^Error: listing_kept:/);
    await assert.rejects(submit(ben, { prefix: "ana", keep: true, base: "https://ana.example" }), /^Error: listing_invalid: keep and base never both/);
  });

  it("reads a pinged publisher at most once a minute", async () => {
    await mint();
    const acme = newSigner();
    serve(acme, "https://acme1.sphinx.chat:3355", ["acme/linear"]);
    await submit(acme, { prefix: "acme", base: "https://acme1.sphinx.chat:3355" });
    crawls.length = 0;
    assert.deepEqual(await desk.ping(acme.key), { rows: 1 });
    assert.deepEqual(await desk.ping(acme.key), { rows: 1 });
    assert.deepEqual(crawls, [{ prefix: "acme" }], "the second ping folds into one read at the minute's end");
    clock += 61_000;
    await desk.ping(acme.key);
    assert.equal(crawls.length, 2);
    assert.deepEqual(await desk.ping(newSigner().key), { rows: 0 }, "a key no row names reads nothing");
  });
});
