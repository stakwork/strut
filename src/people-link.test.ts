/**
 * Peel links to a box (plans/people-and-hosts.md §2.1): a link challenge
 * naming a person, signed by Peel's Sphinx key as a Lightning message and
 * posted to `POST /people/link`, links `sphinx:<key>` to them and answers a
 * person token that names the account. The token holds while the link does;
 * Peel renews it by signing again (`GET /people/challenge`,
 * `POST /people/token`). The three routes answer without the key. Tests sign
 * as Peel would, with a test secp256k1 key (as src/visitors.test.ts does).
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secp256k1 } from "@noble/curves/secp256k1";
import { createStrut } from "./createStrut.js";
import { MemoryRunStore } from "./store.js";
import { WorkspaceManager } from "./workspace.js";
import { LINK_CHALLENGE_MS, LINKED_TOKEN_DAYS, linkChallenge, personToken, readLinkChallenge, verifyPersonToken } from "./auth.js";
import { openGraphBackend, type GraphBackend } from "./graph/backend.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { PEEL_LINK, PHOTO_URL_MAX } from "./people.js";
import { lnSign, setEnv } from "./test-util/public-door.js";

const KEY = "people-link-key";
const BOX = "box.test";
const json = { "content-type": "application/json" };
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** Peel: a Sphinx key, and what it posts for a challenge. */
function peel() {
  const priv = secp256k1.utils.randomPrivateKey();
  const key = hex(secp256k1.getPublicKey(priv, true));
  return { key, signed: (challenge: string, extra: Record<string, unknown> = {}) => ({ challenge, key, sig: hex(lnSign(priv, challenge)), ...extra }) };
}

describe("Peel links to a box (plans/people-and-hosts.md §2.1)", () => {
  let dir: string;
  let restoreEnv: () => void;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  const req = (path: string, init: RequestInit & { host?: string } = {}) => strut.app.request(`http://${init.host ?? BOX}${path}`, init);
  const post = (path: string, body: unknown, host?: string) => req(path, { method: "POST", headers: json, body: JSON.stringify(body), ...(host ? { host } : {}) });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  /** A challenge the person's page would show (`account/link`). */
  const offer = (actor: string, name?: string) => linkChallenge({ host: BOX, actor, ...(name ? { name } : {}) })!.challenge;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-people-link-"));
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_PUBLIC_URL: undefined, STRUT_HOST_KEYS: undefined });
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      serveUi: false,
      scheduler: false,
      autoResume: false,
      views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
    await strut.workspace.publishWorkflowByContent("hello", 'name: hello\npeer: true\nsteps:\n  - id: say\n    type: log\n    config:\n      message: "hi"\n');
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    restoreEnv?.();
    await rm(dir, { recursive: true, force: true });
  });

  it("the three routes answer without the key; every other route still needs it", async () => {
    const challenge = await req("/people/challenge");
    assert.equal(challenge.status, 200, await challenge.clone().text());
    const got = (await challenge.json()) as { challenge: string; exp: number };
    assert.match(got.challenge, /^strut-link\./);
    assert.ok(got.exp > Date.now() && got.exp <= Date.now() + 60_000, "a renewal's challenge lives a minute");
    assert.equal((await post("/people/link", {})).status, 401, "refused for what it carries, not for a missing key");
    assert.equal((await post("/people/token", {})).status, 401);
    assert.equal((await post("/people/link", "not an object")).status, 400);
    for (const [method, path] of [["GET", "/workflows"], ["GET", "/conversations"], ["GET", "/people"], ["POST", "/hosts/link"], ["POST", "/people/other"]] as const) {
      assert.equal((await req(path, { method, ...(method === "POST" ? { headers: json, body: "{}" } : {}) })).status, 401, `${method} ${path}`);
    }
    // A body Peel would never send is refused before it is read whole.
    const big = await req("/people/link", { method: "POST", headers: json, body: JSON.stringify({ challenge: "x".repeat(9_000) }) });
    assert.equal(big.status, 413);
  });

  it("a challenge naming a person links the key that signs it; the token is that person's, for seven days", async () => {
    const ada = peel();
    const address = `${ada.key}_03${"1".repeat(64)}_7`;
    const res = await post("/people/link", ada.signed(offer("ada", "Ada Lovelace"), { name: "Ada on Sphinx", address }));
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = (await res.json()) as { actor: string; name?: string; token: string; exp: number };
    assert.equal(body.actor, "ada");
    assert.equal(body.name, "Ada on Sphinx", "the name strut shows for her: the account's, she has none of her own");
    assert.ok(Math.abs(body.exp - (Date.now() + LINKED_TOKEN_DAYS * 86_400_000)) < 60_000);
    assert.deepEqual(verifyPersonToken(body.token), { actor: "ada", exp: body.exp, account: `sphinx:${ada.key}` }, "a person token naming the account");
    const link = await strut.people.linkOf({ kind: "sphinx", key: ada.key });
    assert.deepEqual([link?.actor, link?.name, link?.address, link?.host], ["ada", "Ada on Sphinx", address, undefined]);
    // As Ada: a person route reads her own, and a run launched with it is hers.
    const listed = await req("/conversations", { headers: bearer(body.token) });
    assert.equal(listed.status, 200, await listed.clone().text());
    const launched = await req("/workflows/hello/run", { method: "POST", headers: { ...json, ...bearer(body.token) }, body: JSON.stringify({}) });
    assert.equal(launched.status, 202, await launched.clone().text());
    const { runId } = (await launched.json()) as { runId: string };
    let start: { actor?: string } | undefined;
    for (let i = 0; i < 200 && !start; i++) {
      start = ((await (await req(`/workflows/hello/runs/${runId}/events`, { headers: bearer(KEY) })).json()) as Array<{ type: string }>).find((e) => e.type === "run.start") as typeof start;
      if (!start) await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(start?.actor, "ada");
    // Not an admin's: a person token's scope, as any.
    assert.equal((await req("/people?actor=ada", { headers: bearer(body.token) })).status, 403);
  });

  it("a challenge is refused reused, expired, for another host or naming nobody; a bad signature does not burn it", async () => {
    const bob = peel();
    const challenge = offer("bob");
    const wrong = await post("/people/link", { ...bob.signed(challenge), sig: hex(lnSign(secp256k1.utils.randomPrivateKey(), challenge)) });
    assert.equal(wrong.status, 401);
    assert.match(((await wrong.json()) as { error: string }).error, /signature does not hold/);
    assert.equal((await post("/people/link", bob.signed(`${challenge.slice(0, -2)}xx`))).status, 401, "not strut's");
    assert.equal((await post("/people/link", { ...bob.signed(challenge), key: "02nothex" })).status, 400);
    assert.equal((await post("/people/link", bob.signed(challenge), "other.test")).status, 401, "another host's");
    assert.equal((await post("/people/link", bob.signed(challenge))).status, 200, "still good after the refusals");
    const again = await post("/people/link", bob.signed(challenge));
    assert.equal(again.status, 401);
    assert.match(((await again.json()) as { error: string }).error, /already used/);
    const expired = linkChallenge({ host: BOX, actor: "bob" }, -1)!.challenge;
    assert.equal((await post("/people/link", bob.signed(expired))).status, 401);
    const renewal = ((await (await req("/people/challenge")).json()) as { challenge: string }).challenge;
    const nobody = await post("/people/link", bob.signed(renewal));
    assert.equal(nobody.status, 401);
    assert.match(((await nobody.json()) as { error: string }).error, /links nobody/);
    assert.equal(LINK_CHALLENGE_MS, 10 * 60_000);
    assert.equal((await post("/people/link", peel().signed(offer("bob"), { address: "not-an-address" }))).status, 400);
    assert.equal((await post("/people/link", peel().signed(offer("bob"), { name: 42 }))).status, 400);
  });

  it("a key linked to someone else is a 409; its own person links it again", async () => {
    const cat = peel();
    assert.equal((await post("/people/link", cat.signed(offer("cat")))).status, 200);
    const taken = await post("/people/link", cat.signed(offer("dan")));
    assert.equal(taken.status, 409);
    assert.match(((await taken.json()) as { error: string }).error, /^linked_elsewhere: /);
    assert.equal((await strut.people.linkOf({ kind: "sphinx", key: cat.key }))?.actor, "cat");
    assert.equal((await post("/people/link", cat.signed(offer("cat"), { name: "Cat" }))).status, 200);
    assert.equal((await strut.people.linkOf({ kind: "sphinx", key: cat.key }))?.name, "Cat");
  });

  it("removing the link ends the token at once, and linking the key to another does not bring it back", async () => {
    const eve = peel();
    const { token } = (await (await post("/people/link", eve.signed(offer("eve")))).json()) as { token: string };
    assert.equal((await req("/conversations", { headers: bearer(token) })).status, 200);
    assert.equal(await strut.people.unlink({ kind: "sphinx", key: eve.key }, "eve"), true);
    const gone = await req("/conversations", { headers: bearer(token) });
    assert.equal(gone.status, 401);
    assert.match(((await gone.json()) as { error: string }).error, /no longer linked/);
    assert.equal((await post("/people/link", eve.signed(offer("fay")))).status, 200);
    assert.equal((await req("/conversations", { headers: bearer(token) })).status, 401, "the key is Fay's now, not Eve's");
  });

  it("renewal: a linked key signs a fresh challenge for a new token; an unlinked one is 403 not_linked", async () => {
    const gus = peel();
    assert.equal((await post("/people/link", gus.signed(offer("gus"), { name: "Gus" }))).status, 200);
    const renew = async (who: ReturnType<typeof peel>) => {
      const { challenge } = (await (await req("/people/challenge")).json()) as { challenge: string };
      return post("/people/token", who.signed(challenge));
    };
    const res = await renew(gus);
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as { actor: string; name?: string; token: string };
    assert.deepEqual([body.actor, body.name], ["gus", "Gus"]);
    assert.equal(verifyPersonToken(body.token)?.account, `sphinx:${gus.key}`);
    assert.equal((await req("/conversations", { headers: bearer(body.token) })).status, 200);
    const stranger = await renew(peel());
    assert.equal(stranger.status, 403);
    assert.match(((await stranger.json()) as { error: string }).error, /^not_linked: /);
    // A challenge renews once, and only here.
    const { challenge } = (await (await req("/people/challenge")).json()) as { challenge: string };
    assert.equal((await post("/people/token", gus.signed(challenge), "other.test")).status, 401);
    assert.equal((await post("/people/token", gus.signed(challenge))).status, 200);
    assert.equal((await post("/people/token", gus.signed(challenge))).status, 401);
  });
});

/**
 * A host links Peel in its own settings (Stadeum's Your settings): the
 * `/people/accounts` routes list, link and unlink for the request's actor,
 * over the capability Jamie's Connect reaches. Strut here is the box's, set
 * with its public address and called by the host on the box network.
 */
describe("A host's /people/accounts routes (plans/people-and-hosts.md §2.1)", () => {
  const PUBLIC = "https://box.example";
  /** What strut's UI sends beside its session cookie (auth.ts `UI_HEADER`):
   *  a session spends on a write only with it. */
  const UI_HEADER = "x-strut-ui";
  /** Where the host reaches strut: the box network, not the public address. */
  const INTERNAL = "http://strut:3000";
  let dir: string;
  let restoreEnv: () => void;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  const req = (path: string, init: RequestInit = {}) => strut.app.request(`${INTERNAL}${path}`, init);
  /** The host's call for `actor`: the deployment key and x-strut-actor. */
  const as = (actor?: string): Record<string, string> => ({ authorization: `Bearer ${KEY}`, ...(actor ? { "x-strut-actor": actor } : {}) });
  const list = async (actor: string) => {
    const res = await req("/people/accounts", { headers: as(actor) });
    assert.equal(res.status, 200, await res.clone().text());
    return ((await res.json()) as { links: Array<Record<string, unknown>> }).links;
  };
  const challenge = async (actor: string) => {
    const res = await req("/people/accounts/challenge", { method: "POST", headers: as(actor) });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("cache-control"), "no-store");
    return (await res.json()) as { challenge: string; exp: number; link: string; qr: string };
  };
  const unlink = async (actor: string, account: string) => {
    const res = await req(`/people/accounts/${encodeURIComponent(account)}`, { method: "DELETE", headers: as(actor) });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as { removed: boolean };
  };
  /** Peel, from the challenge's link: signs it and posts it where it says. */
  const peelLinks = async (who: ReturnType<typeof peel>, link: string, extra: Record<string, unknown> = {}) => {
    const url = new URL(link);
    const res = await strut.app.request(`${url.searchParams.get("url")}/people/link`, { method: "POST", headers: json, body: JSON.stringify(who.signed(url.searchParams.get("challenge")!, extra)) });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as { actor: string; token: string };
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-people-accounts-"));
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_PUBLIC_URL: undefined, STRUT_HOST_KEYS: undefined });
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      serveUi: false,
      scheduler: false,
      autoResume: false,
      publicUrl: PUBLIC,
      jamieConnect: false,
      views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    restoreEnv?.();
    await rm(dir, { recursive: true, force: true });
  });

  it("a route-minted challenge names STRUT_PUBLIC_URL; Peel signing it links that actor, listed for them and no one else", async () => {
    const offer = await challenge("ada");
    // Bound to the public address, whatever address the host called.
    const link = new URL(offer.link);
    assert.equal(`${link.protocol}//${link.host}${link.pathname}`, PEEL_LINK);
    assert.deepEqual([link.searchParams.get("url"), link.searchParams.get("challenge")], [PUBLIC, offer.challenge]);
    assert.deepEqual([readLinkChallenge(offer.challenge)?.host, readLinkChallenge(offer.challenge)?.actor], ["box.example", "ada"]);
    assert.ok(offer.exp > Date.now() && offer.exp <= Date.now() + LINK_CHALLENGE_MS);
    assert.match(offer.qr, /^data:image\/svg\+xml;base64,/);

    const ada = peel();
    assert.equal((await peelLinks(ada, offer.link, { name: "Ada on Sphinx" })).actor, "ada");
    const listed = await list("ada");
    assert.deepEqual(listed.map((l) => [l["account"], l["kind"], l["key"], l["name"]]), [[`sphinx:${ada.key}`, "sphinx", ada.key, "Ada on Sphinx"]]);
    assert.equal(typeof listed[0]!["at"], "number");
    assert.equal("actor" in listed[0]!, false, "account/links' shape: whose it is goes without saying");
    assert.deepEqual(await list("bob"), [], "never another's");

    // A second link is listed first.
    const ada2 = peel();
    await peelLinks(ada2, (await challenge("ada")).link);
    assert.deepEqual((await list("ada")).map((l) => l["key"]), [ada2.key, ada.key]);
  });

  it("unlinks only the actor's own: another's account is { removed: false } and stays linked", async () => {
    const cat = peel();
    await peelLinks(cat, (await challenge("cat")).link);
    const account = `sphinx:${cat.key}`;
    assert.deepEqual(await unlink("dan", account), { removed: false });
    assert.equal((await strut.people.linkOf({ kind: "sphinx", key: cat.key }))?.actor, "cat");
    assert.deepEqual(await unlink("cat", account), { removed: true });
    assert.deepEqual(await list("cat"), []);
    assert.deepEqual(await unlink("cat", account), { removed: false }, "already gone");
    const bad = await req("/people/accounts/not-an-account", { method: "DELETE", headers: as("cat") });
    assert.equal(bad.status, 400);
  });

  it("full scope alone: Peel's token and a member's session are 403; the key with no actor is 400; an admin's session answers for them", async () => {
    const eve = peel();
    const { token } = await peelLinks(eve, (await challenge("eve")).link);
    const member = { cookie: await sessionCookie("fay", "member"), [UI_HEADER]: "1" };
    const admin = { cookie: await sessionCookie("gus", "admin"), [UI_HEADER]: "1" };
    const routes = [
      ["GET", "/people/accounts"],
      ["POST", "/people/accounts/challenge"],
      ["DELETE", `/people/accounts/${encodeURIComponent(`sphinx:${eve.key}`)}`],
    ] as const;
    for (const [method, path] of routes) {
      assert.equal((await req(path, { method })).status, 401, `${method} ${path} with nothing`);
      assert.equal((await req(path, { method, headers: { authorization: `Bearer ${token}`, "x-strut-actor": "eve" } })).status, 403, `${method} ${path} with Peel's token`);
      assert.equal((await req(path, { method, headers: member })).status, 403, `${method} ${path} as a member`);
      const none = await req(path, { method, headers: as() });
      assert.equal(none.status, 400, `${method} ${path} with no actor`);
      assert.match(((await none.json()) as { error: string }).error, /x-strut-actor/);
    }
    assert.equal((await strut.people.linkOf({ kind: "sphinx", key: eve.key }))?.actor, "eve", "nothing removed by a refusal");
    // An admin's own session: their own links, and a challenge naming them.
    const mine = await req("/people/accounts", { headers: admin });
    assert.equal(mine.status, 200, await mine.clone().text());
    assert.deepEqual(await mine.json(), { links: [] });
    const made = await req("/people/accounts/challenge", { method: "POST", headers: { ...admin, "x-strut-actor": "eve" } });
    assert.equal(made.status, 200);
    assert.equal(readLinkChallenge(((await made.json()) as { challenge: string }).challenge)?.actor, "gus", "a session names its actor; the header does not");
  });

  it("the host names the role, as on a sign-in ticket: an admin's challenge makes an admin's link, read live, kept through renewal, and made again as a member's it is one", async () => {
    const challengeAs = async (actor: string, body: unknown) => {
      const res = await req("/people/accounts/challenge", { method: "POST", headers: { ...as(actor), ...json }, body: JSON.stringify(body) });
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as { challenge: string; link: string };
    };
    const bad = await req("/people/accounts/challenge", { method: "POST", headers: { ...as("hal"), ...json }, body: JSON.stringify({ role: "visitor" }) });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /^role must be "admin" or "member"/);
    const offer = await challengeAs("hal", { role: "admin" });
    assert.equal(readLinkChallenge(offer.challenge)?.role, "admin");
    assert.equal(readLinkChallenge((await challengeAs("hal", { role: "member" })).challenge)?.role, undefined);
    assert.equal(readLinkChallenge((await challenge("hal")).challenge)?.role, undefined, "no body: a member's, as a ticket with no role");

    const hal = peel();
    const { token } = await peelLinks(hal, offer.link);
    const account = `sphinx:${hal.key}`;
    assert.deepEqual(verifyPersonToken(token), { actor: "hal", exp: verifyPersonToken(token)!.exp, account }, "the token names no role: the link holds it");
    assert.equal((await strut.people.linkOf({ kind: "sphinx", key: hal.key }))?.role, "admin");
    assert.equal((await list("hal"))[0]!["role"], "admin", "listed for the host");
    // What Peel reads, with the token it holds: whether it accepts what only an admin does.
    const viewer = async (t: string) => {
      const res = await req("/proposals", { headers: { authorization: `Bearer ${t}` } });
      assert.equal(res.status, 200, await res.clone().text());
      return ((await res.json()) as { viewer: { admin: boolean } }).viewer;
    };
    assert.deepEqual(await viewer(token), { admin: true });
    // Renewed, still an admin's: the role is the link's, not the token's.
    const { challenge: renewal } = (await (await strut.app.request(`${PUBLIC}/people/challenge`)).json()) as { challenge: string };
    const renewed = await strut.app.request(`${PUBLIC}/people/token`, { method: "POST", headers: json, body: JSON.stringify(hal.signed(renewal)) });
    assert.equal(renewed.status, 200, await renewed.clone().text());
    assert.deepEqual(await viewer(((await renewed.json()) as { token: string }).token), { admin: true });
    // Linked again from a member's challenge, it is a member's — the token
    // Peel already holds included, at its next request.
    await peelLinks(hal, (await challenge("hal")).link);
    assert.equal((await strut.people.linkOf({ kind: "sphinx", key: hal.key }))?.role, undefined);
    assert.deepEqual(await viewer(token), { admin: false });
    // And removed, the token ends.
    await unlink("hal", account);
    assert.equal((await req("/proposals", { headers: { authorization: `Bearer ${token}` } })).status, 401);
  });

  it("the bag's account/links answers the host's jamieConnect", () => {
    assert.equal((strut.services as { accounts: { jamieConnect: boolean } }).accounts.jamieConnect, false);
  });

  it("GET /people/accounts/lookup resolves a linked account to its actor and metadata, or { linked: false }", async () => {
    const unknown = peel();
    const miss = await req(`/people/accounts/lookup?account=${encodeURIComponent(`sphinx:${unknown.key}`)}`, { headers: as() });
    assert.equal(miss.status, 200, await miss.clone().text());
    assert.deepEqual(await miss.json(), { linked: false });

    const ivy = peel();
    const address = `${ivy.key}_03${"2".repeat(64)}_9`;
    const offer = await req("/people/accounts/challenge", { method: "POST", headers: { ...as("ivy"), ...json }, body: JSON.stringify({ role: "admin" }) });
    assert.equal(offer.status, 200);
    const { link: offerLink } = (await offer.json()) as { link: string };
    await peelLinks(ivy, offerLink, { name: "Ivy on Sphinx", address });

    // No x-strut-actor needed; uppercase hex is normalized by parseAccount.
    const hit = await req(`/people/accounts/lookup?account=${encodeURIComponent(`sphinx:${ivy.key.toUpperCase()}`)}`, { headers: as() });
    assert.equal(hit.status, 200, await hit.clone().text());
    const body = (await hit.json()) as { linked: boolean; actor: string; role?: string; name?: string; address?: string; at: number };
    assert.equal(body.linked, true);
    assert.equal(body.actor, "ivy");
    assert.equal(body.role, "admin");
    assert.equal(body.name, "Ivy on Sphinx");
    assert.equal(body.address, address);
    assert.equal(typeof body.at, "number");

    // Invalid or missing account is 400.
    assert.equal((await req("/people/accounts/lookup", { headers: as() })).status, 400);
    assert.equal((await req("/people/accounts/lookup?account=not-an-account", { headers: as() })).status, 400);
    assert.equal((await req("/people/accounts/lookup?account=sphinx:02badhex", { headers: as() })).status, 400);

    // Full scope alone: unauthenticated is 401; Peel's token and a member's session are 403; admin's session is 200.
    const { token } = await peelLinks(ivy, (await challenge("ivy")).link);
    const member = { cookie: await sessionCookie("ivy-member", "member"), [UI_HEADER]: "1" };
    const admin = { cookie: await sessionCookie("ivy-admin", "admin"), [UI_HEADER]: "1" };
    const lookupPath = `/people/accounts/lookup?account=${encodeURIComponent(`sphinx:${ivy.key}`)}`;
    assert.equal((await req(lookupPath)).status, 401);
    assert.equal((await req(lookupPath, { headers: { authorization: `Bearer ${token}` } })).status, 403);
    assert.equal((await req(lookupPath, { headers: member })).status, 403);
    const asAdmin = await req(lookupPath, { headers: admin });
    assert.equal(asAdmin.status, 200);
    assert.equal(((await asAdmin.json()) as { linked: boolean; actor: string }).actor, "ivy");
  });

  it("POST /people/accounts idempotently links and updates role in place, and refuses 409 linked_elsewhere", async () => {
    const jay = peel();
    const account = `sphinx:${jay.key}`;
    const address = `${jay.key}_03${"3".repeat(64)}_11`;
    const postLink = (actor: string | undefined, body: unknown) =>
      req("/people/accounts", { method: "POST", headers: { ...as(actor), ...json }, body: JSON.stringify(body) });

    // Initial auto-link as member.
    const created = await postLink("jay", { account, role: "member", name: "Jay", address });
    assert.equal(created.status, 200, await created.clone().text());
    const createdBody = (await created.json()) as { link: Record<string, unknown> };
    assert.deepEqual(
      [createdBody.link["account"], createdBody.link["kind"], createdBody.link["key"], createdBody.link["actor"], createdBody.link["role"], createdBody.link["name"], createdBody.link["address"]],
      [account, "sphinx", jay.key, "jay", undefined, "Jay", address],
    );
    assert.equal(typeof createdBody.link["at"], "number");

    // Lookup immediately finds the auto-linked account.
    const looked = await req(`/people/accounts/lookup?account=${encodeURIComponent(account)}`, { headers: as() });
    assert.equal(looked.status, 200);
    const lookedBody = (await looked.json()) as { linked: boolean; actor: string; role?: string; name?: string; address?: string };
    assert.deepEqual([lookedBody.linked, lookedBody.actor, lookedBody.role, lookedBody.name, lookedBody.address], [true, "jay", undefined, "Jay", address]);

    // Peel can renew a token directly for the auto-linked account, and role updates take effect live.
    const { challenge: renewal } = (await (await strut.app.request(`${PUBLIC}/people/challenge`)).json()) as { challenge: string };
    const renewed = await strut.app.request(`${PUBLIC}/people/token`, { method: "POST", headers: json, body: JSON.stringify(jay.signed(renewal)) });
    assert.equal(renewed.status, 200, await renewed.clone().text());
    const { token } = (await renewed.json()) as { token: string };
    const viewer = async () => {
      const res = await req("/proposals", { headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.status, 200, await res.clone().text());
      return ((await res.json()) as { viewer: { admin: boolean } }).viewer;
    };
    assert.deepEqual(await viewer(), { admin: false });

    // Promote member -> admin in place; omitted name/address are preserved.
    const promoted = await postLink("jay", { account, role: "admin" });
    assert.equal(promoted.status, 200, await promoted.clone().text());
    const promotedBody = (await promoted.json()) as { link: Record<string, unknown> };
    assert.deepEqual([promotedBody.link["actor"], promotedBody.link["role"], promotedBody.link["name"], promotedBody.link["address"]], ["jay", "admin", "Jay", address]);
    assert.deepEqual(await viewer(), { admin: true });

    // Demote admin -> member in place; existing metadata still preserved.
    const demoted = await postLink("jay", { account, role: "member" });
    assert.equal(demoted.status, 200, await demoted.clone().text());
    const demotedBody = (await demoted.json()) as { link: Record<string, unknown> };
    assert.deepEqual([demotedBody.link["actor"], demotedBody.link["role"], demotedBody.link["name"], demotedBody.link["address"]], ["jay", undefined, "Jay", address]);
    assert.deepEqual(await viewer(), { admin: false });

    // Linked to a different actor: 409 linked_elsewhere, original link untouched.
    const conflict = await postLink("kim", { account, role: "admin" });
    assert.equal(conflict.status, 409);
    assert.match(((await conflict.json()) as { error: string }).error, /^linked_elsewhere: /);
    assert.equal((await strut.people.linkOf({ kind: "sphinx", key: jay.key }))?.actor, "jay");

    // Validation: invalid body, account, role, name, address -> 400.
    assert.equal((await postLink("jay", "not-an-object")).status, 400);
    assert.equal((await postLink("jay", { account: "not-an-account" })).status, 400);
    assert.equal((await postLink("jay", { account: "sphinx:02short" })).status, 400);
    assert.equal((await postLink("jay", { account, role: "visitor" })).status, 400);
    assert.equal((await postLink("jay", { account, name: 42 })).status, 400);
    assert.equal((await postLink("jay", { account, address: "not-an-address" })).status, 400);

    // Auth & scope: 401 unauthenticated, 403 without full scope, 400 without actor.
    const member = { cookie: await sessionCookie("jay-member", "member"), [UI_HEADER]: "1" };
    assert.equal((await req("/people/accounts", { method: "POST", headers: json, body: JSON.stringify({ account }) })).status, 401);
    assert.equal((await req("/people/accounts", { method: "POST", headers: { authorization: `Bearer ${token}`, "x-strut-actor": "jay", ...json }, body: JSON.stringify({ account }) })).status, 403);
    assert.equal((await req("/people/accounts", { method: "POST", headers: { ...member, ...json }, body: JSON.stringify({ account }) })).status, 403);
    const noActor = await postLink(undefined, { account });
    assert.equal(noActor.status, 400);
    assert.match(((await noActor.json()) as { error: string }).error, /x-strut-actor/);
  });

  /** A browser's session cookie for `actor` as `role`, from a host's ticket. */
  async function sessionCookie(actor: string, role: "admin" | "member"): Promise<string> {
    const minted = await req("/auth/ticket", { method: "POST", headers: { ...json, ...as() }, body: JSON.stringify({ actor, role }) });
    assert.equal(minted.status, 200, await minted.clone().text());
    const { ticket } = (await minted.json()) as { ticket: string };
    const session = await req("/auth/session", { method: "POST", headers: json, body: JSON.stringify({ ticket }) });
    assert.equal(session.status, 200, await session.clone().text());
    return session.headers.get("set-cookie")!.split(";")[0]!;
  }
});

describe("POST /people/accounts/challenge with nothing to sign it", () => {
  it("is a 503", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-people-accounts-nosecret-"));
    const restoreEnv = setEnv({ STRUT_API_KEY: undefined, STRUT_SECRET_KEY: undefined, STRUT_PUBLIC_URL: undefined });
    // A host that says who a request is from itself, as mcp's JWT does.
    const strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      serveUi: false,
      scheduler: false,
      autoResume: false,
      resolveActor: (c) => c.req.header("x-test-actor") || undefined,
      views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
    try {
      const res = await strut.app.request("http://box.test/people/accounts/challenge", { method: "POST", headers: { "x-test-actor": "ada" } });
      assert.equal(res.status, 503);
      assert.match(((await res.json()) as { error: string }).error, /^no_secret: /);
      assert.equal((strut.services as { accounts: { jamieConnect: boolean } }).accounts.jamieConnect, true, "absent: Jamie offers Connect");
    } finally {
      await strut.close?.().catch(() => {});
      restoreEnv();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Jamie's Connect with STRUT_JAMIE_CONNECT=0", () => {
  it("is off: account/links answers jamieConnect: false (the desktop's default)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-people-accounts-noconnect-"));
    const restoreEnv = setEnv({ STRUT_API_KEY: undefined, STRUT_SECRET_KEY: undefined, STRUT_PUBLIC_URL: undefined, STRUT_JAMIE_CONNECT: "0" });
    const strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      serveUi: false,
      scheduler: false,
      autoResume: false,
      views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
    try {
      assert.equal((strut.services as { accounts: { jamieConnect: boolean } }).accounts.jamieConnect, false);
    } finally {
      await strut.close?.().catch(() => {});
      restoreEnv();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Synced Peel profile pictures (POST /people/link photoUrl & PUT /people/photo)", () => {
  let dir: string;
  let restoreEnv: () => void;
  let graph: GraphBackend;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://${BOX}${path}`, init);
  const post = (path: string, body: unknown) => req(path, { method: "POST", headers: json, body: JSON.stringify(body) });
  const putPhoto = (body: unknown, headers: Record<string, string> = {}) =>
    req("/people/photo", { method: "PUT", headers: { ...json, ...headers }, body: JSON.stringify(body) });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const as = (actor?: string): Record<string, string> => ({ authorization: `Bearer ${KEY}`, ...(actor ? { "x-strut-actor": actor } : {}) });
  const offer = (actor: string, name?: string) => linkChallenge({ host: BOX, actor, ...(name ? { name } : {}) })!.challenge;

  async function personImageUrl(actor: string): Promise<string | null | undefined> {
    const [row] = await graph.query(
      `MATCH ${graph.dialect.node("p", "Person", { namespace: "$ns", actor: "$actor" })} WHERE ${graph.dialect.live("p")} RETURN p.image_url AS image_url LIMIT 1`,
      { ns: graph.namespace, actor },
    );
    return row ? ((row["image_url"] as string | null | undefined) ?? null) : undefined;
  }

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-people-photo-"));
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_PUBLIC_URL: undefined, STRUT_HOST_KEYS: undefined });
    graph = await openGraphBackend({ kind: "ladybug", path: join(dir, "graph.lbug") });
    await seedStrutDomain(graph);
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      graph,
      serveUi: false,
      scheduler: false,
      autoResume: false,
      views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
  });

  after(async () => {
    await strut?.close?.().catch(() => {});
    await graph?.close?.().catch(() => {});
    restoreEnv?.();
    await rm(dir, { recursive: true, force: true });
  });

  it("POST /people/link stores optional HTTPS photoUrl on people.db, Person.image_url, and account reads", async () => {
    const ada = peel();
    const photoUrl = "https://memes.sphinx.chat/public/ada-avatar.jpg";
    const res = await post("/people/link", ada.signed(offer("ada-photo", "Ada"), { name: "Ada", photoUrl }));
    assert.equal(res.status, 200, await res.clone().text());

    const link = await strut.people.linkOf({ kind: "sphinx", key: ada.key });
    assert.equal(link?.photoUrl, photoUrl);
    assert.equal(await personImageUrl("ada-photo"), photoUrl);

    const accountsRes = await req("/people/accounts", { headers: as("ada-photo") });
    assert.equal(accountsRes.status, 200);
    const { links } = (await accountsRes.json()) as { links: Array<{ account: string; photoUrl?: string }> };
    assert.equal(links.length, 1);
    assert.equal(links[0]!.photoUrl, photoUrl);

    const lookupRes = await req(`/people/accounts/lookup?account=${encodeURIComponent(`sphinx:${ada.key}`)}`, { headers: as() });
    assert.equal(lookupRes.status, 200);
    const looked = (await lookupRes.json()) as { linked: boolean; photoUrl?: string };
    assert.equal(looked.linked, true);
    assert.equal(looked.photoUrl, photoUrl);

    // Updating role via POST /people/accounts preserves photoUrl.
    const roleUpdate = await req("/people/accounts", {
      method: "POST",
      headers: { ...as("ada-photo"), ...json },
      body: JSON.stringify({ account: `sphinx:${ada.key}`, role: "admin" }),
    });
    assert.equal(roleUpdate.status, 200);
    assert.equal(((await roleUpdate.json()) as { link: { photoUrl?: string } }).link.photoUrl, photoUrl);
  });

  it("POST /people/link rejects invalid or non-allowlisted photoUrl with 400 without burning the challenge", async () => {
    const bob = peel();
    const challenge = offer("bob-photo");
    const tooLong = `https://memes.sphinx.chat/${"a".repeat(PHOTO_URL_MAX)}`;
    for (const bad of [
      "http://memes.sphinx.chat/a.jpg",
      "https://evil.example/a.jpg",
      "https://evilstadeum.ai/a.jpg",
      "https://stadeum.ai.evil.com/a.jpg",
      "https://evilmemes.sphinx.chat/a.jpg",
      "https://memes.sphinx.chat@evil.example/a.jpg",
      "javascript:alert(1)",
      "data:image/png;base64,AA==",
      "not-a-url",
      "",
      123,
      tooLong,
    ]) {
      const res = await post("/people/link", bob.signed(challenge, { photoUrl: bad }));
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
    }
    const ok = await post("/people/link", bob.signed(challenge));
    assert.equal(ok.status, 200, "challenge still usable after 400 rejections");
    const link = await strut.people.linkOf({ kind: "sphinx", key: bob.key });
    assert.equal(link?.photoUrl, undefined);
  });

  it("PUT /people/photo sets and clears photoUrl (null and empty string) on people.db and Person.image_url", async () => {
    const cat = peel();
    const linked = await post("/people/link", cat.signed(offer("cat-photo"), { name: "Cat" }));
    assert.equal(linked.status, 200);
    const { token } = (await linked.json()) as { token: string };

    const firstUrl = "https://memes.sphinx.chat/public/cat-1.jpg";
    const set1 = await putPhoto({ photoUrl: firstUrl }, bearer(token));
    assert.equal(set1.status, 200, await set1.clone().text());
    assert.deepEqual(await set1.json(), { ok: true, photoUrl: firstUrl });
    assert.equal((await strut.people.linkOf({ kind: "sphinx", key: cat.key }))?.photoUrl, firstUrl);
    assert.equal(await personImageUrl("cat-photo"), firstUrl);

    // Subdomains of stadeum.ai and apex stadeum.ai are allowed.
    for (const stadeumUrl of ["https://cdn.stadeum.ai/avatars/cat.jpg", "https://media.box.stadeum.ai/cat.jpg", "https://stadeum.ai/cat.jpg"]) {
      const res = await putPhoto({ photoUrl: stadeumUrl }, bearer(token));
      assert.equal(res.status, 200, `expected 200 for ${stadeumUrl}`);
      assert.deepEqual(await res.json(), { ok: true, photoUrl: stadeumUrl });
    }

    // Clear with null.
    const clearedNull = await putPhoto({ photoUrl: null }, bearer(token));
    assert.equal(clearedNull.status, 200, await clearedNull.clone().text());
    assert.deepEqual(await clearedNull.json(), { ok: true, photoUrl: null });
    assert.equal((await strut.people.linkOf({ kind: "sphinx", key: cat.key }))?.photoUrl, undefined);
    assert.equal(await personImageUrl("cat-photo"), null);

    // Omitted from GET /people/accounts and GET /people/accounts/lookup when cleared.
    const accountsRes = await req("/people/accounts", { headers: as("cat-photo") });
    const { links } = (await accountsRes.json()) as { links: Array<Record<string, unknown>> };
    assert.equal("photoUrl" in links[0]!, false);
    const lookupRes = await req(`/people/accounts/lookup?account=${encodeURIComponent(`sphinx:${cat.key}`)}`, { headers: as() });
    const looked = (await lookupRes.json()) as Record<string, unknown>;
    assert.equal("photoUrl" in looked, false);

    // Set again, then clear with "".
    const secondUrl = "https://memes.sphinx.chat/public/cat-2.jpg";
    assert.equal((await putPhoto({ photoUrl: secondUrl }, bearer(token))).status, 200);
    assert.equal(await personImageUrl("cat-photo"), secondUrl);

    const clearedEmpty = await putPhoto({ photoUrl: "" }, bearer(token));
    assert.equal(clearedEmpty.status, 200, await clearedEmpty.clone().text());
    assert.deepEqual(await clearedEmpty.json(), { ok: true, photoUrl: null });
    assert.equal((await strut.people.linkOf({ kind: "sphinx", key: cat.key }))?.photoUrl, undefined);
    assert.equal(await personImageUrl("cat-photo"), null);
  });

  it("PUT /people/photo rejects invalid/disallowed URLs with 400, invalid/expired tokens with 401, and unlinked with 403", async () => {
    const dan = peel();
    const linked = await post("/people/link", dan.signed(offer("dan-photo"), { name: "Dan" }));
    assert.equal(linked.status, 200);
    const { token } = (await linked.json()) as { token: string };

    // 400 on invalid URLs, disallowed HTTPS hosts, suffix spoofing, and bad bodies.
    const tooLong = `https://memes.sphinx.chat/${"a".repeat(PHOTO_URL_MAX)}`;
    for (const body of [
      { photoUrl: "http://memes.sphinx.chat/insecure.jpg" },
      { photoUrl: "https://evil.example/avatar.jpg" },
      { photoUrl: "https://evilstadeum.ai/avatar.jpg" },
      { photoUrl: "https://stadeum.ai.evil.com/avatar.jpg" },
      { photoUrl: "https://memes.sphinx.chat@evil.example/avatar.jpg" },
      { photoUrl: "javascript:alert(1)" },
      { photoUrl: "not-a-url" },
      { photoUrl: tooLong },
      { photoUrl: 42 },
      {},
      "not-an-object",
    ]) {
      const res = await putPhoto(body, bearer(token));
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    }

    // 401 on missing, invalid, or expired token.
    const valid = { photoUrl: "https://memes.sphinx.chat/public/dan.jpg" };
    assert.equal((await putPhoto(valid)).status, 401);
    assert.equal((await putPhoto(valid, bearer("strut-person.invalid"))).status, 401);
    const expired = personToken("dan-photo", -1, { account: `sphinx:${dan.key}` })!.token;
    assert.equal((await putPhoto(valid, bearer(expired))).status, 401);

    // 403 on plain person token without linked account, or deployment key.
    const plain = personToken("dan-photo", 60_000)!.token;
    assert.equal((await putPhoto(valid, bearer(plain))).status, 403);
    assert.equal((await putPhoto(valid, bearer(KEY))).status, 403);

    // 403 when the account has been unlinked.
    assert.equal(await strut.people.unlink({ kind: "sphinx", key: dan.key }, "dan-photo"), true);
    const unlinked = await putPhoto(valid, bearer(token));
    assert.equal(unlinked.status, 403);
    assert.match(((await unlinked.json()) as { error: string }).error, /^not_linked: /);
  });

  it("STRUT_PHOTO_HOSTS adds comma-separated exact hosts and *.domain patterns to the allowlist", async () => {
    const eve = peel();
    const linked = await post("/people/link", eve.signed(offer("eve-photo"), { name: "Eve" }));
    assert.equal(linked.status, 200);
    const { token } = (await linked.json()) as { token: string };

    // Rejected before STRUT_PHOTO_HOSTS is set.
    assert.equal((await putPhoto({ photoUrl: "https://photos.acme.test/eve.jpg" }, bearer(token))).status, 400);
    assert.equal((await putPhoto({ photoUrl: "https://a.cdn.acme.test/eve.jpg" }, bearer(token))).status, 400);

    const restoreHosts = setEnv({ STRUT_PHOTO_HOSTS: "photos.acme.test, *.cdn.acme.test" });
    try {
      const exact = await putPhoto({ photoUrl: "https://photos.acme.test/eve.jpg" }, bearer(token));
      assert.equal(exact.status, 200);
      assert.deepEqual(await exact.json(), { ok: true, photoUrl: "https://photos.acme.test/eve.jpg" });

      const sub = await putPhoto({ photoUrl: "https://a.cdn.acme.test/eve.jpg" }, bearer(token));
      assert.equal(sub.status, 200);
      assert.deepEqual(await sub.json(), { ok: true, photoUrl: "https://a.cdn.acme.test/eve.jpg" });

      // Suffix spoofing and unrelated hosts are still rejected.
      assert.equal((await putPhoto({ photoUrl: "https://evilcdn.acme.test/eve.jpg" }, bearer(token))).status, 400);
      assert.equal((await putPhoto({ photoUrl: "https://other.example/eve.jpg" }, bearer(token))).status, 400);
    } finally {
      restoreHosts();
    }
  });
});
