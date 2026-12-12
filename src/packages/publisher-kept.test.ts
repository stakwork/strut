/**
 * A DESKTOP SENDS ITS PACKAGES TO THE STORE (plans/store-keeps-the-file.md,
 * item 3; src/packages/publisher-listings.ts) over real servers: a publisher
 * strut that never listens asks an index strut it follows to keep its name
 * (`POST /publisher/listings { index, keep: true }`), and from then on sends
 * the store its public catalog and every tar the store asks for — at once,
 * after every change to the public catalog, and again every minute and at
 * boot until it lands. Its line reads On the store (`sent`), Sending…
 * (`sending`) or Refused (`refused`, with the store's reason).
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";
import type { Catalog } from "./card.js";
import type { IndexInfo } from "./index.js";
import type { KeepLimits } from "./index-kept.js";
import type { ListingLine } from "./publisher-listings.js";

const KEY = "kept-send-api-key";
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
  for (const k of ["STRUT_API_KEY", "STRUT_SECRET_KEY", "STRUT_INDEX"]) saved[k] = process.env[k];
  process.env["STRUT_API_KEY"] = KEY;
  process.env["STRUT_SECRET_KEY"] = "kept-send-secret";
  delete process.env["STRUT_INDEX"];
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const until = async (what: string, ok: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`never: ${what}`);
};

describe("a desktop sends its packages to a store that keeps them", () => {
  let root: string;
  let index: Strut | undefined;
  let indexPort = 0;
  let indexUrl: string;
  let indexKey: string;
  let desktop: Strut | undefined;
  let desktopWs: WorkspaceManager;
  let third: Strut | undefined;

  /** The index strut, on the same folder and port each time: a store that goes down and comes back. */
  const startIndex = async (keep: Partial<KeepLimits> = {}) => {
    index = await boot(new WorkspaceManager(join(root, "index")), { index: { allowHttp: true, keep: { floorBytes: 0, ...keep } } });
    indexPort = await index.listen(indexPort, "127.0.0.1");
    indexUrl = `http://127.0.0.1:${indexPort}`;
    if (!indexKey) {
      // The operator's first row mints the index key.
      const seeded = await index.app.request("/index/seed", json({ key: "y".repeat(52), urls: ["http://127.0.0.1:1/packages/catalog?public=1"] }, "PUT"));
      assert.equal(seeded.status, 200, await seeded.clone().text());
      indexKey = ((await seeded.json()) as IndexInfo).key;
    }
  };
  const stopIndex = async () => {
    await index?.close();
    index = undefined;
  };
  const release = async (version: string, out: string, channel = "public") => {
    await desktopWs.publishStep("acme/linear/fetch", STEP(out));
    const res = await desktop!.app.request("/packages/publish", json({ package: "acme/linear", version, workflows: ["acme/linear/sync"], channel, ...(channel === "public" ? { public: true } : {}) }));
    const body = (await res.json()) as { digest: string; error?: string };
    assert.equal(res.status, 201, JSON.stringify(body));
    return body.digest;
  };
  const listings = async () => (await (await desktop!.app.request("/publisher/listings", { headers: auth })).json()) as { listings: ListingLine[]; reachable: boolean };
  const line = async () => (await listings()).listings.find((l) => l.index === "store")!;
  const desktopCatalog = async () => Buffer.from(await (await desktop!.app.request("/packages/catalog?public=1")).arrayBuffer());
  const publicSeq = async () => (JSON.parse((await desktopCatalog()).toString("utf8")) as Catalog).seq;
  /** The line reads On the store for the public catalog the desktop serves now. */
  const onTheStore = async () => {
    const seq = await publicSeq();
    await until(`the store has seq ${seq}`, async () => {
      const send = (await line()).asked?.send;
      return send?.state === "sent" && send.seq === seq;
    });
  };
  const keptBase = async () => `${indexUrl}/index/kept/${(await line()).row!.key}`;
  const keptCatalog = async () => {
    const res = await fetch(`${await keptBase()}/packages/catalog?public=1`);
    return res.ok ? (JSON.parse(await res.text()) as Catalog) : undefined;
  };
  const putOnTheStore = (body: Record<string, unknown> = {}) => desktop!.app.request("/publisher/listings", json({ index: "store", keep: true, ...body }));

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-kept-send-"));
    indexPort = 0;
    indexKey = "";
    desktopWs = new WorkspaceManager(join(root, "desktop"));
    // The desktop: it never listens, so no index could read a base of its.
    desktop = await boot(desktopWs);
    assert.equal((await desktop.app.request("/publisher", json({ name: "acme" }, "PUT"))).status, 200);
    await desktopWs.publishWorkflow("acme/linear/sync", "v1", FLOW);
  });
  afterEach(async () => {
    await desktop?.close();
    await third?.close();
    await stopIndex();
    desktop = third = undefined;
    // A kept catalog's crawl may still be writing as the index closes: retry, as rm does on ENOTEMPTY.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const follow = async () => {
    const res = await desktop!.app.request("/packages/indexes/store", json({ key: indexKey, urls: [`${indexUrl}/index/catalog`] }, "PUT"));
    assert.equal(res.status, 200, await res.clone().text());
  };

  it("puts a package on the store: the line reads On the store, nothing private leaves, and with the desktop stopped another strut installs it", async () => {
    await startIndex();
    await follow();
    assert.equal((await listings()).reachable, false, "no index can read this server at its address");
    // Nothing public yet: nothing to keep.
    const early = await putOnTheStore();
    assert.equal(early.status, 409);
    assert.match(((await early.json()) as { error: string }).error, /^listing_nothing_public:/);
    const v1 = await release("1.0.0", "issues one");
    // A kept listing names no address of this server's.
    assert.equal((await putOnTheStore({ base: "https://acme.example" })).status, 400);
    assert.equal((await desktop!.app.request("/publisher/listings", json({ index: "store", keep: "yes" }))).status, 400);

    const asked = await putOnTheStore({ description: "Acme's tools" });
    const answer = (await asked.json()) as { status: string; record: { keep?: boolean; send?: { state: string } } };
    assert.equal(asked.status, 200, JSON.stringify(answer));
    assert.equal(answer.status, "listed", "a free name is listed at once");
    assert.equal(answer.record.keep, true);
    assert.equal(answer.record.send?.state, "sending", "Sending… at once");
    await onTheStore();
    const l = await line();
    assert.equal(l.listed, true);
    assert.equal(l.kept, true, "the row names the store's own copy");
    assert.deepEqual(Buffer.from(await (await fetch(`${await keptBase()}/packages/catalog?public=1`)).arrayBuffer()), await desktopCatalog(), "the store serves the catalog as the desktop sealed it");
    assert.equal((await fetch(`${await keptBase()}/packages/acme/linear/archive?digest=${v1}&format=tar`)).status, 200);

    // A second release on the store, sent the moment it is made.
    const v2 = await release("1.1.0", "issues two");
    await onTheStore();
    assert.equal((await keptCatalog())!.channels?.["public"]?.["acme/linear"], v2);
    // A release on a private channel changes nothing public: nothing is sent, and its file never leaves.
    const sentAt = (await line()).asked!.send!;
    const hidden = await release("1.2.0", "issues secret", "canary");
    assert.deepEqual((await line()).asked!.send, sentAt);
    assert.equal((await keptCatalog())!.packages["acme/linear"]!.releases.some((r) => r.digest === hidden), false);
    assert.equal((await fetch(`${await keptBase()}/packages/acme/linear/archive?digest=${hidden}&format=tar`)).status, 404);

    // The desktop is switched off; a third strut installs by name from the store alone.
    await desktop!.close();
    desktop = undefined;
    third = await boot(new WorkspaceManager(join(root, "third")));
    assert.equal((await third.app.request("/packages/indexes/store", json({ key: indexKey, urls: [`${indexUrl}/index/catalog`] }, "PUT"))).status, 200);
    const installed = await third.app.request("/packages/install", json({ ref: "acme/linear" }));
    const out = (await installed.json()) as { digest: string };
    assert.equal(installed.status, 201, JSON.stringify(out));
    assert.equal(out.digest, v2);
    assert.equal((await third.run("acme/linear/sync", {})).output, "issues two");
  });

  it("puts each package on the store with one press: the first lists the desktop and sends, the next sends with no second listing; a server with a public address is unchanged", async () => {
    await startIndex();
    await follow();
    /** A release built and listed in the fleet catalog, on no channel. */
    const build = async (pkg: string, workflow: string) => {
      const res = await desktop!.app.request("/packages/publish", json({ package: pkg, version: "1.0.0", workflows: [workflow] }));
      const body = (await res.json()) as { digest: string };
      assert.equal(res.status, 201, JSON.stringify(body));
      return body.digest;
    };
    /** What the Package tab's Put on the store does on a desktop (web/src/kept-store.ts, fix 3a):
     *  the release onto the public channel, one-way, and on the first press the kept listing at the
     *  index this server follows. */
    const press = async (pkg: string, digest: string) => {
      const moved = await desktop!.app.request("/packages/channels/public", json({ package: pkg, digest, public: true }, "PUT"));
      assert.equal(moved.status, 200, await moved.clone().text());
      const l = await line();
      const asked = l.kept || (l.asked?.keep && (l.asked.status === "listed" || l.asked.status === "pending"));
      if (!asked) assert.equal((await putOnTheStore()).status, 200);
    };

    await desktopWs.publishStep("acme/linear/fetch", STEP("issues one"));
    const linear = await build("acme/linear", "acme/linear/sync");
    const before = await listings();
    assert.equal(before.reachable, false);
    assert.equal(before.listings.find((l) => l.index === "store")!.asked, undefined, "nothing asked before the first press");
    await press("acme/linear", linear);
    await onTheStore();
    const first = await line();
    assert.equal(first.listed, true);
    assert.equal(first.kept, true, "the first press listed the desktop on the store");
    assert.equal((await keptCatalog())!.channels?.["public"]?.["acme/linear"], linear);

    // A second package: one press, sent with no second listing.
    await desktopWs.publishWorkflow("acme/tools/run", "v1", "name: acme/tools/run\ndescription: Run them\nsteps:\n  - { id: s, type: log, config: { message: hi } }\n");
    const tools = await build("acme/tools", "acme/tools/run");
    await press("acme/tools", tools);
    await onTheStore();
    const second = await line();
    assert.equal(second.asked!.at, first.asked!.at, "the listing was asked once");
    assert.notEqual(second.asked!.send!.seq, first.asked!.send!.seq);
    const kept = (await keptCatalog())!;
    assert.deepEqual(kept.channels?.["public"], { "acme/linear": linear, "acme/tools": tools });
    assert.equal((await fetch(`${await keptBase()}/packages/acme/tools/archive?digest=${tools}&format=tar`)).status, 200);
    const pending = ((await index!.app.request("/index/requests", { headers: auth }).then((r) => r.json())) as { pending: unknown[] }).pending;
    assert.deepEqual(pending, [], "no second request at the store");

    // A server with a public address is offered Make public and List on, as before.
    third = await boot(new WorkspaceManager(join(root, "third")), { publicUrl: "https://acme.example" });
    assert.equal(((await (await third.app.request("/publisher/listings", { headers: auth })).json()) as { reachable: boolean }).reachable, true);
  });

  it("sends each Release, Roll back and withdrawal, and one made while the store is down lands once it is back", async () => {
    await startIndex();
    await follow();
    const v1 = await release("1.0.0", "issues one");
    assert.equal((await putOnTheStore()).status, 200);
    await onTheStore();

    // A Release: the store shows what is Released, so the public channel moves with it.
    const v2 = await release("1.1.0", "issues two", "stable");
    await onTheStore();
    assert.equal((await keptCatalog())!.channels?.["public"]?.["acme/linear"], v2);
    // A Roll back.
    assert.equal((await desktop!.app.request("/packages/channels/public", json({ package: "acme/linear", digest: v1 }, "PUT"))).status, 200);
    await onTheStore();
    assert.equal((await keptCatalog())!.channels?.["public"]?.["acme/linear"], v1);

    // The store goes down; a withdrawal made meanwhile waits, Sending…
    const served = (await keptCatalog())!.seq;
    await stopIndex();
    assert.equal((await desktop!.app.request("/packages/channels/public", json({ package: "acme/linear", digest: null }, "PUT"))).status, 200);
    const seq = await publicSeq();
    await until("the send fails and waits", async () => {
      const send = (await line()).asked?.send;
      return send?.seq === seq && send.state === "sending" && /^kept_unreachable:/.test(send.reason ?? "");
    });
    // …and lands once the store is back, at the next try.
    await startIndex();
    assert.equal((await keptCatalog())!.seq, served, "the store still serves what it had");
    await desktop!.listings.retry();
    await onTheStore();
    const now = (await keptCatalog())!;
    assert.equal(now.seq, seq);
    assert.equal(now.channels?.["public"]?.["acme/linear"], undefined, "withdrawn from the store");
    assert.equal((await line()).asked!.send!.reason, undefined);
  });

  it("shows a store's refusal over a limit with its reason, and waits for the next change to try again", async () => {
    // A release's plain tar is more than 1,000 bytes: the store refuses it.
    await startIndex({ releaseBytes: 1000 });
    await follow();
    await release("1.0.0", "issues one");
    assert.equal((await putOnTheStore()).status, 200);
    await until("the store refuses", async () => (await line()).asked?.send?.state === "refused");
    const refused = (await line()).asked!.send!;
    assert.match(refused.reason!, /^kept_over_limit: .*STRUT_INDEX_KEEP_PACKAGE_MB/, "the store's reason");
    assert.equal(await keptCatalog(), undefined, "nothing whole is served");

    // The store's owner raises the limit. A retry does not send again: the same catalog was refused.
    await stopIndex();
    await startIndex();
    await desktop!.listings.retry();
    assert.deepEqual((await line()).asked!.send, refused);
    // The next change sends, and lands.
    await release("1.1.0", "issues two");
    await onTheStore();
    assert.equal((await keptCatalog())!.packages["acme/linear"]!.releases.length, 2);
  });
});
