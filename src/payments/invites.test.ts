/**
 * Invites (src/payments/invites.ts): the join link's shape, the service's
 * rules over a stand-in payer, and `/public/join` — the page without a key,
 * and its script run against a stand-in browser. A package's door onto the
 * service is package-invites.test.ts's; invites made before strut stopped
 * keeping a task store are old-invites.test.ts's.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createStrut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { inviteOf } from "../auth.js";

import { setEnv } from "../test-util/public-door.js";
import { LANGS, LANG_LABELS, langOf } from "@strut/kit/folds";
import { JOIN_EXPIRED_HEADERS, JOIN_HEADERS, JOIN_LANGS, JOIN_LANG_LABELS, JOIN_PAGE, JOIN_SCRIPT, joinClaimedPage, joinExpiredPage, joinLang, joinPage, PEEL_ANDROID_RELEASES, PEEL_IOS_TESTFLIGHT } from "../public-join.js";
import { LightningError } from "./lightning.js";
import { NO_INVITES, type Payer, type WalletInvite } from "./payer.js";
import { createInvites, fileInviteNotes, GRANT_LINK_PREFIX, INVITE_TOKEN_DAYS, InviteError, joinLink, memoryInviteNotes, SIGN_IN_KEYS_MAX } from "./invites.js";
import { publicAppLinks } from "../public-routes.js";
import { TASKS_APP } from "../apps/tasks-link.js";

/** A worker app's share link: what `a=` opens. */
const workerAppUrl = (base: string, app: string) => publicAppLinks(base, app).link;

/** What an invite's link opens (`a=`): Tasks' share link, and the page's
 *  input — the invite's token and the kind of work it is for. */
function opened(link: string, base: string): { invite?: { code: string; app: string; types?: string[] } | undefined; type: string | null } {
  const a = decodeURIComponent(link.slice(link.indexOf("&a=") + 3));
  const share = workerAppUrl(base, TASKS_APP);
  assert.ok(a.startsWith(`${share}&input=`), a);
  const input = new URLSearchParams(decodeURIComponent(a.slice(`${share}&input=`.length)));
  const token = input.get("invite");
  return { invite: token ? inviteOf(token) : undefined, type: input.get("type") };
}

const D = "AAAA_-zz"; // a `d=` section's URL-safe base64, as the core writes it
const INVITE = `sphinx.chat://?action=i&d=${D}&c=BBBB`;

describe("the join link (§5.8)", () => {
  it("is the invite after # with sphinx.chat:// taken off, then a= the worker app's share link encoded whole", () => {
    const app = workerAppUrl("https://stadeum.example/", "acme/workers");
    assert.equal(app, "https://stadeum.example/?app=acme%2Fworkers&solo=1&public=1");
    const link = joinLink("https://stadeum.example", INVITE, app)!;
    assert.equal(link, `https://stadeum.example/public/join#action=i&d=${D}&c=BBBB&a=${encodeURIComponent(app)}`);
    // `a=` is one section: its own & and = never split it.
    const sections = link.split("#")[1]!.split("&");
    assert.deepEqual(sections.map((s) => s.split("=")[0]), ["action", "d", "c", "a"]);
    assert.equal(decodeURIComponent(sections[3]!.slice(2)), app);
    // The bare query is taken as it is; no app, no a=.
    assert.equal(joinLink("https://s.example", `action=i&d=${D}`), `https://s.example/public/join#action=i&d=${D}`);
  });

  it("is none for anything but an invite: no d=, another action, a # or a space in it", () => {
    for (const bad of ["sphinx.chat://?action=t&d=x", "sphinx.chat://?action=i&c=x", "https://evil.example/#action=i&d=x", "action=i&d=x#y", "action=i&d=x y"]) {
      assert.equal(joinLink("https://s.example", bad), undefined, bad);
    }
  });
});

/** A payer with the daemon's three invite calls, kept in memory. */
function invitePayer(opts: { noRoute?: boolean } = {}) {
  const made: WalletInvite[] = [];
  const asked: number[] = [];
  const refuse = () => {
    throw new LightningError("wallet_refused", "the Sphinx daemon has no POST /invite", NO_INVITES);
  };
  const payer: Payer = {
    provider: "sphinx",
    id: "sphinx:test",
    capsFee: true,
    minFeeMsat: () => 0,
    pay: async () => assert.fail("no pay"),
    status: async () => assert.fail("no status"),
    invite: async ({ sats }) => {
      if (opts.noRoute) refuse();
      asked.push(sats);
      const inv: WalletInvite = { code: String(made.length).padStart(64, "0"), link: `${INVITE}${made.length}`, sats, status: "ready", createdAt: new Date(Date.UTC(2026, 10, 16, 0, made.length)).toISOString() };
      made.push(inv);
      return inv;
    },
    invites: async () => (opts.noRoute ? refuse() : made),
    cancelInvite: async ({ code }) => {
      const inv = made.find((i) => i.code === code);
      if (!inv) throw new LightningError("wallet_refused", `no invite ${code}`, "not_found");
      inv.status = "cancelled";
      return { code, status: inv.status };
    },
  };
  return { payer, made, asked };
}

const refused = (code: string, status?: number) => (err: unknown) => err instanceof InviteError && err.code === code && (status === undefined || err.status === status);

describe("createInvites (§5.8)", () => {
  const BASE = "https://s.example";
  let restoreEnv: () => void;
  before(() => {
    restoreEnv = setEnv({ STRUT_API_KEY: "invites-unit" });
  });
  after(() => restoreEnv?.());
  /** Tasks and the court app online; pets drawn by Tasks, court-work by court, drafts by an app nobody put online. */
  const deps = (o: { online?: string[]; payer?: Payer | null } = {}) => {
    const online = o.online ?? [TASKS_APP, "court"];
    const apps: Record<string, string> = { pets: TASKS_APP, "court-work": "court", drafts: "drafts" };
    return { inviteSats: async () => 100, publicApps: async () => online, ...(o.payer !== undefined ? { payer: async () => o.payer! } : {}) };
  };

  it("an invite: the settings' sats when it names none; its link opens Tasks, its token naming no work (open work alone)", async () => {
    const { payer, asked } = invitePayer();
    const invites = createInvites({ ...deps(), payer: async () => payer });
    const a = await invites.create({ base: BASE });
    assert.deepEqual(asked, [100]);
    assert.ok(a.link?.startsWith(`${BASE}/public/join#action=i&d=${D}&c=BBBB0&a=`), a.link);
    assert.deepEqual(opened(a.link!, BASE), { invite: { code: a.code, app: TASKS_APP, types: [] }, type: null });
    assert.equal(a.type, undefined);
    assert.equal((await invites.create({ base: BASE, sats: 2_500 })).sats, 2_500);
    for (const sats of [0, -1, 1.5, 100_001]) await assert.rejects(invites.create({ base: BASE, sats }), refused("bad_request", 400), String(sats));
    assert.deepEqual(asked, [100, 2_500], "nothing refused reached the wallet");
  });

  it("Tasks offline: refused before the wallet is asked", async () => {
    const { payer, asked } = invitePayer();
    await assert.rejects(createInvites({ ...deps({ online: ["court"] }), payer: async () => payer }).create({ base: BASE }), refused("no_worker_app", 409));
    assert.deepEqual(asked, []);
  });

  it("a wallet that cannot invite: no pay credential, NWC, a daemon without the routes — the list says why and invites nothing", async () => {
    const nwc: Payer = { provider: "nwc", id: "nwc:x", capsFee: false, minFeeMsat: () => 0, pay: async () => assert.fail(), status: async () => assert.fail() };
    const old = invitePayer({ noRoute: true }).payer;
    for (const [payer, why, status] of [[null, "no_pay_credential", 409], [nwc, "no_invites", 501], [old, "no_invites", 501]] as const) {
      const invites = createInvites({ ...deps(), payer: async () => payer });
      assert.deepEqual(await invites.list({ base: BASE }), { invites: [], sats: 100, why });
      await assert.rejects(invites.create({ base: BASE }), refused(why, status));
    }
  });

  it("the list: newest first, each with the link it was sent with; an old one keeps the work its note names; Tasks offline, no links; a cancel; an unknown code", async () => {
    const { payer, made } = invitePayer();
    let online = [TASKS_APP, "court"];
    const notes = memoryInviteNotes();
    const invites = createInvites({ ...deps(), publicApps: async () => online, payer: async () => payer, notes });
    const first = await invites.create({ base: BASE });
    const made2 = await invites.create({ base: BASE });
    // One made while strut kept a task store: its note names the work it was for.
    await notes.set(made2.code, { ...(await notes.all())[made2.code], type: "court-work", types: ["court-work"] });
    const second = (await invites.list({ base: BASE })).invites.find((i) => i.code === made2.code)!;
    // An invite the daemon keeps that strut noted nothing of: made before.
    made.push({ code: "f".repeat(64), link: `${INVITE}9`, sats: 100, status: "ready", createdAt: "2026-11-01T00:00:00.000Z" });
    const all = await invites.list({ base: BASE });
    assert.deepEqual(all.invites.map((i) => [i.code, i.type]), [[second.code, "court-work"], [first.code, undefined], ["f".repeat(64), undefined]]);
    assert.equal(all.invites[0]!.link, second.link, "the link it was sent with");
    assert.equal(all.invites[1]!.link, first.link);
    assert.deepEqual(opened(all.invites[2]!.link!, BASE).invite, { code: "f".repeat(64), app: TASKS_APP }, "no types: every invite-only type Tasks draws, as before");
    online = ["court"];
    assert.ok((await invites.list({ base: BASE })).invites.every((i) => i.link === undefined), "a link that opened nothing would mislead");
    assert.deepEqual(await invites.cancel(first.code), { code: first.code, status: "cancelled" });
    await assert.rejects(invites.cancel("e".repeat(64)), refused("unknown_invite", 404));
    await assert.rejects(invites.cancel("../balance"), refused("bad_request", 400));
  });

  it("resolveShort: distinguishes active, claimed (daemon used, or taken), and expired/cancelled/failed/unknown", async () => {
    const { payer, made } = invitePayer();
    const notes = memoryInviteNotes();
    const invites = createInvites({ ...deps(), payer: async () => payer, notes });
    const peelLink = publicAppLinks(BASE, TASKS_APP).peelLink;

    const active = await invites.create({ base: BASE });
    const usedByDaemon = await invites.create({ base: BASE });
    const takenExisting = await invites.create({ base: BASE });
    const cancelled = await invites.create({ base: BASE });
    const failed = await invites.create({ base: BASE });
    const old = await invites.create({ base: BASE });

    const shortOf = (v: { shortLink?: string }) => v.shortLink!.split("/").pop()!;
    // Active while open and unexpired.
    made.find((i) => i.code === active.code)!.createdAt = new Date().toISOString();
    const activeExpected = (await invites.list({ base: BASE })).invites.find((i) => i.code === active.code)!.link!;
    assert.deepEqual(await invites.resolveShort(shortOf(active), BASE), { status: "active", link: activeExpected });

    // Daemon-used invite → claimed.
    made.find((i) => i.code === usedByDaemon.code)!.status = "used";
    assert.deepEqual(await invites.resolveShort(shortOf(usedByDaemon), BASE), { status: "claimed", peelLink });

    // Taken by an existing Peel account (its note says who) → claimed, even if daemon still says ready or cancelled.
    await notes.set(takenExisting.code, { ...(await notes.all())[takenExisting.code], takenBy: "secp:existing" });
    assert.deepEqual(await invites.resolveShort(shortOf(takenExisting), BASE), { status: "claimed", peelLink });

    // Cancelled (untaken), failed, expired, unknown, and malformed → expired.
    await invites.cancel(cancelled.code);
    assert.deepEqual(await invites.resolveShort(shortOf(cancelled), BASE), { status: "expired" });
    made.find((i) => i.code === failed.code)!.status = "failed";
    assert.deepEqual(await invites.resolveShort(shortOf(failed), BASE), { status: "expired" });
    made.find((i) => i.code === old.code)!.createdAt = new Date(Date.now() - (INVITE_TOKEN_DAYS + 1) * 86_400_000).toISOString();
    assert.deepEqual(await invites.resolveShort(shortOf(old), BASE), { status: "expired" });
    assert.deepEqual(await invites.resolveShort("AAAAAAAAAAA", BASE), { status: "expired" });
    assert.deepEqual(await invites.resolveShort("bad", BASE), { status: "expired" });
  });

  it("who made an invite and when its link stops: noted at create, listed; older invites show nothing", async () => {
    const { payer } = invitePayer();
    const invites = createInvites({ ...deps(), publicApps: async () => [TASKS_APP], payer: async () => payer, notes: memoryInviteNotes() });
    const made = await invites.create({ base: BASE, by: "secp:abc" });
    assert.equal(made.by, "secp:abc");
    const [one] = (await invites.list({ base: BASE })).invites;
    assert.equal(one!.by, "secp:abc");
    assert.equal(one!.expiresAt, new Date(Date.parse(one!.createdAt!) + INVITE_TOKEN_DAYS * 86_400_000).toISOString());
    assert.equal((await invites.create({ base: BASE })).by, undefined);
  });

  it("a batch label: noted at create and listed with the invite; none when not given", async () => {
    const { payer } = invitePayer();
    const invites = createInvites({ ...deps(), publicApps: async () => [TASKS_APP], payer: async () => payer, notes: memoryInviteNotes() });
    const made = await invites.create({ base: BASE, label: "Class A" });
    assert.equal(made.label, "Class A");
    const plain = await invites.create({ base: BASE });
    assert.equal(plain.label, undefined);
    const listed = (await invites.list({ base: BASE })).invites;
    assert.equal(listed.filter((i) => i.label === "Class A").length, 1);
    assert.equal(listed.filter((i) => i.label === undefined).length, 1);
  });

  it("a no-Peel invite: no wallet, no sats, a note; its link signs every browser in as one person until revoked, and never expires", async () => {
    const named: Array<[string, string]> = [];
    const notesOf = memoryInviteNotes();
    const invites = createInvites({ ...deps(), payer: async () => null, notes: notesOf, setName: async (actor, name) => void named.push([actor, name]) });
    await assert.rejects(invites.create({ base: BASE, peel: false, name: "x".repeat(81) }), refused("bad_request", 400));
    await assert.rejects(invites.create({ base: BASE, peel: false, name: "Ana\nBo" }), refused("bad_request", 400));
    await assert.rejects(invites.create({ base: BASE, app: "court", name: "Ana" }), refused("bad_request", 400));
    await assert.rejects(invites.create({ base: BASE, peel: false, name: "Ana", app: "drafts" }), refused("no_worker_app", 409));
    await assert.rejects(invites.create({ base: BASE, peel: false, name: "Ana", note: "x".repeat(201) }), refused("bad_request", 400));
    await assert.rejects(invites.create({ base: BASE, note: "a Sphinx invite takes none" }), refused("bad_request", 400));
    // Unnamed no-Peel invite: name is optional and not stored; claimKey does not call setName.
    const unnamed = await invites.create({ base: BASE, peel: false, app: "court" });
    assert.equal(unnamed.peel, false);
    assert.equal(unnamed.name, undefined);
    assert.equal("name" in unnamed, false);
    assert.equal((await notesOf.all())[unnamed.code]!.signIn!.name, undefined);
    assert.equal("name" in (await notesOf.all())[unnamed.code]!.signIn!, false);
    const unnamedShort = unnamed.shortLink!.split("/").pop()!;
    const unnamedBrowser = `p256:02${"aa".repeat(32)}`;
    assert.deepEqual(await invites.claimKey(unnamedShort, unnamedBrowser), { ok: true, person: unnamedBrowser });
    assert.deepEqual(named, [], "claiming an unnamed invite does not call setName");
    const unnamedListed = (await invites.list({ base: BASE })).invites.find((i) => i.code === unnamed.code)!;
    assert.equal(unnamedListed.name, undefined);
    assert.equal("name" in unnamedListed, false);
    assert.equal(unnamedListed.status, "active");
    assert.equal(unnamedListed.takenBy, unnamedBrowser);
    // Named no-Peel invite (existing or explicitly named): still stores and applies name.
    const made = await invites.create({ base: BASE, peel: false, name: " Ana ", app: "court", by: "secp:abc", note: " Night shift " });
    assert.equal(made.types, undefined);
    assert.equal(made.type, undefined);
    assert.equal(made.note, "Night shift");
    assert.equal(made.expiresAt, undefined);
    assert.ok(made.code.startsWith(GRANT_LINK_PREFIX), made.code);
    assert.equal(made.peel, false);
    assert.equal(made.name, "Ana");
    assert.equal(made.app, "court");
    assert.equal(made.sats, 0);
    assert.equal(made.status, "unused");
    assert.match(made.shortLink!, /^https:\/\/s\.example\/public\/i\/[A-Za-z0-9_-]{11}$/);
    assert.equal(made.link, made.shortLink);
    assert.deepEqual(named, [], "name is bound to the first browser's key on claim");
    // Listed with no wallet behind it.
    const listed = await invites.list({ base: BASE });
    assert.equal(listed.why, "no_pay_credential");
    assert.deepEqual(listed.invites.map((i) => i.code).sort(), [made.code, unnamed.code].sort());
    // Its short link: the app's single-app link and the short code (no token, no ticket).
    const short = made.shortLink!.split("/").pop()!;
    const r = await invites.resolveShort(short, BASE);
    assert.equal(r.status, "signIn");
    const url = new URL((r as { link: string }).link);
    assert.equal(url.searchParams.get("app"), "court");
    assert.equal(url.searchParams.get("solo"), "1");
    assert.equal(url.searchParams.get("public"), "1");
    assert.equal(url.searchParams.get("invite_code"), short);
    assert.equal(url.searchParams.get("ticket"), null);
    assert.equal(url.searchParams.get("input"), null, "no token: the link is the person's key");
    // An old one whose note names one kind of work: the page opens it.
    const one = await invites.create({ base: BASE, peel: false, name: "Bo", app: "court" });
    await notesOf.set(one.code, { ...(await notesOf.all())[one.code], type: "court-work", types: ["court-work"] });
    const oneUrl = new URL(((await invites.resolveShort(one.shortLink!.split("/").pop()!, BASE)) as { link: string }).link);
    assert.equal(oneUrl.searchParams.get("input"), "type=court-work");
    // Resolving the short link is not a use (chat previews follow links): claiming with a browser key is.
    assert.equal((await invites.list({ base: BASE })).invites.find((i) => i.code === made.code)!.status, "unused");
    assert.equal((await invites.list({ base: BASE })).invites.find((i) => i.code === made.code)!.takenBy, undefined, "no person before a browser signs in");
    const browser1 = `p256:02${"11".repeat(32)}`;
    const browser2 = `p256:02${"22".repeat(32)}`;
    assert.deepEqual(await invites.claimKey(short, browser1), { ok: true, person: browser1 });
    assert.deepEqual(named, [[browser1, "Ana"]]);
    const active = (await invites.list({ base: BASE })).invites.find((i) => i.code === made.code)!;
    assert.equal(active.status, "active");
    assert.equal(active.takenBy, browser1, "the person it signs in");
    assert.ok(Date.parse(active.firstUsedAt!) > 0);
    // Same browser key can sign in again and keeps firstUsedAt.
    assert.deepEqual(await invites.claimKey(short, browser1), { ok: true, person: browser1 });
    assert.equal((await invites.list({ base: BASE })).invites.find((i) => i.code === made.code)!.firstUsedAt, active.firstUsedAt, "the first use is kept");
    // The link is the person's key: a second browser signs in as the same person, and its key signs for them.
    assert.equal(await invites.holdsKey(browser1, browser2), false);
    assert.deepEqual(await invites.claimKey(short, browser2), { ok: true, person: browser1 });
    assert.deepEqual(named.at(-1), [browser1, "Ana"], "the person is named, never the second key");
    assert.equal(await invites.holdsKey(browser1, browser2), true);
    assert.equal(await invites.holdsKey(browser2, browser1), false, "the second key is no person of its own");
    assert.deepEqual((await notesOf.all())[made.code]!.signIn!.keys, [browser2]);
    assert.deepEqual(await invites.claimKey(short, browser2), { ok: true, person: browser1 });
    assert.deepEqual((await notesOf.all())[made.code]!.signIn!.keys, [browser2], "a key is kept once");
    assert.equal((await invites.list({ base: BASE })).invites.find((i) => i.code === made.code)!.firstUsedAt, active.firstUsedAt);
    // At most SIGN_IN_KEYS_MAX other keys: the newest.
    const many = Array.from({ length: SIGN_IN_KEYS_MAX + 1 }, (_, i) => `p256:03${i.toString(16).padStart(64, "0")}`);
    for (const k of many) await invites.claimKey(short, k);
    assert.deepEqual((await notesOf.all())[made.code]!.signIn!.keys, many.slice(1));
    assert.equal(await invites.holdsKey(browser1, browser2), false, "the oldest key dropped: it signs in again to sign for them");
    assert.deepEqual(await invites.claimKey(short, browser2), { ok: true, person: browser1 });
    // No expiry: a year on, it still resolves and signs the person in.
    const note = (await notesOf.all())[made.code]!;
    await notesOf.set(made.code, { ...note, createdAt: new Date(Date.now() - 400 * 86_400_000).toISOString() });
    assert.equal((await invites.resolveShort(short, BASE)).status, "signIn");
    assert.deepEqual(await invites.claimKey(short, browser1), { ok: true, person: browser1 });
    // Revoked: the link, key claim, other browsers' keys and grant (`live`) all stop.
    assert.equal(await invites.linkLive(made.code), true);
    assert.deepEqual(await invites.cancel(made.code), { code: made.code, status: "revoked" });
    assert.equal(await invites.linkLive(made.code), false);
    assert.deepEqual(await invites.resolveShort(short, BASE), { status: "expired" });
    assert.equal((await invites.claimKey(short, browser1)).ok, false);
    assert.equal((await invites.claimKey(short, browser2)).ok, false);
    assert.equal(await invites.holdsKey(browser1, browser2), false);
    const revoked = (await invites.list({ base: BASE })).invites.find((i) => i.code === made.code)!;
    assert.equal(revoked.status, "revoked");
    assert.ok(Date.parse(revoked.revokedAt!) > 0);
    assert.equal(revoked.firstUsedAt, active.firstUsedAt);
    await assert.rejects(invites.cancel(`${GRANT_LINK_PREFIX}nope`), refused("unknown_invite", 404));
    // A grant link made before notes stays live.
    assert.equal(await invites.linkLive(`${GRANT_LINK_PREFIX}old`), true);
  });

  it("the notes on disk: written one after another, read back by the next process", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-invite-notes-"));
    try {
      const path = join(dir, "tasks", "invites.json");
      const notes = fileInviteNotes(path);
      assert.deepEqual(await notes.all(), {});
      await Promise.all([notes.set("a", { type: "pets" }), notes.set("b", {}), notes.set("c", { type: "court-work" })]);
      assert.deepEqual(await fileInviteNotes(path).all(), { a: { type: "pets" }, b: {}, c: { type: "court-work" } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the join page on a server", () => {
  const KEY = "invites-key";
  let dir: string;
  let restoreEnv: () => void;
  let strut: Awaited<ReturnType<typeof createStrut>>;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-invites-"));
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_PUBLIC_URL: undefined, LIGHTNING_DAEMON_URL: undefined, LIGHTNING_DAEMON_TOKEN: undefined, LIGHTNING_DAEMON_PAY_TOKEN: undefined, NWC_URL: undefined });
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      webDist: join(dir, "dist"),
      scheduler: false,
      autoResume: false,
      views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    restoreEnv?.();
    await rm(dir, { recursive: true, force: true });
  });

  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://strut.test${path}`, init);
  it("GET /public/join answers without the key: the static page, its script pinned by hash; the QR library beside it", async () => {
    const page = await req("/public/join");
    assert.equal(page.status, 200);
    assert.equal(await page.text(), JOIN_PAGE);
    const csp = page.headers.get("content-security-policy")!;
    assert.equal(csp, JOIN_HEADERS["content-security-policy"]);
    const script = /<script>([\s\S]*)<\/script>/.exec(JOIN_PAGE)![1]!;
    assert.equal(script, JOIN_SCRIPT);
    assert.ok(csp.includes(`'sha256-${createHash("sha256").update(script).digest("base64")}'`));
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    const qr = await req("/public/join/qrcode.js");
    assert.equal(qr.status, 200);
    assert.match(qr.headers.get("content-type")!, /^text\/javascript/);
    const lib = await qr.text();
    // A global `qrcode` that draws an SVG, as the page calls it.
    const g = { exports: undefined } as Record<string, unknown>;
    runInNewContext(`${lib}; this.svg = qrcode(0, "M"); this.svg.addData("x"); this.svg.make(); this.out = this.svg.createSvgTag({ cellSize: 4, margin: 4, scalable: true });`, g);
    assert.match(String(g["out"]), /^<svg /);
  });

  it("GET /public/join speaks the worker's language (plans/i18n.md): the link's lang=, else the browser's first; one script in each", async () => {
    const es = await req("/public/join", { headers: { "accept-language": "es-MX,es;q=0.9,en;q=0.8" } });
    const page = await es.text();
    assert.equal(page, joinPage(undefined, "es"));
    assert.match(page, /<html lang="es">/);
    assert.match(page, /<h1>Tienes una invitación<\/h1>/);
    assert.match(page, />Abrir en Peel</);
    assert.match(es.headers.get("vary")!, /cookie/);
    assert.equal(es.headers.get("content-security-policy"), JOIN_HEADERS["content-security-policy"], "the same script, the same hash");
    assert.equal(/<script>([\s\S]*)<\/script>/.exec(page)![1], JOIN_SCRIPT);
    // lang= on the link wins over the browser, both ways.
    assert.equal(await (await req("/public/join?lang=es", { headers: { "accept-language": "en-US" } })).text(), joinPage(undefined, "es"));
    assert.equal(await (await req("/public/join?lang=en", { headers: { "accept-language": "es-ES" } })).text(), JOIN_PAGE);
    // No language, or one the page does not speak: English.
    assert.equal(await (await req("/public/join", { headers: { "accept-language": "pt-BR,es;q=0.5" } })).text(), JOIN_PAGE);
    for (const [lang, accept, want] of [[undefined, undefined, "en"], ["", "es", "es"], ["es_MX", undefined, "es"], [" ES ", "en", "es"], ["zh-CN", undefined, "zh-Hans"], ["zh-TW", undefined, "zh-Hant"], [undefined, "zh-HK,en;q=0.5", "zh-Hant"], [undefined, "zh;q=0.9", "zh-Hans"], ["fr", "es", "en"], [undefined, "*", "en"], [undefined, "es;q=0.8", "es"], ["constructor", undefined, "en"]] as const) {
      assert.equal(joinLang(lang, accept), want, `${lang} / ${accept}`);
    }
    // A name, escaped, in Spanish's word order.
    assert.match(joinPage("Acme & <Co>", "es"), /<h1>Acme &amp; &lt;Co&gt; te invita<\/h1>/);
    assert.match(joinPage("Acme", "de"), /<h1>Acme lädt dich ein<\/h1>/);
    assert.match(joinPage("Acme", "zh-Hans"), /<h1>Acme 邀请你<\/h1>/);
    assert.match(joinPage("Acme", "zh-Hant"), /<h1>Acme 邀請你<\/h1>/);
  });

  it("joinLang's order: ?lang=, then the join_lang cookie, then Accept-Language, then English", () => {
    assert.deepEqual(JOIN_LANGS, LANGS);
    assert.deepEqual(JOIN_LANG_LABELS, LANG_LABELS);
    for (const tag of ["en", "es-MX", "de", "de-AT", "de-CH", "zh", "zh-CN", "zh-SG", "zh-Hans", "zh-TW", "zh-HK", "zh-MO", "zh-Hant", "fr"]) {
      assert.equal(joinLang(tag), langOf(tag), tag);
    }
    assert.equal(joinLang("en", "es", "join_lang=es"), "en", "query beats cookie");
    assert.equal(joinLang(undefined, "en-US", "a=b; join_lang=es"), "es", "cookie beats Accept-Language");
    assert.equal(joinLang(undefined, "en-US", "join_lang=de"), "de", "cookie supports de");
    assert.equal(joinLang(undefined, "en-US", "join_lang=zh-Hant"), "zh-Hant", "cookie supports zh-Hant");
    assert.equal(joinLang(undefined, "es-MX", "join_lang=xx"), "es", "a bad cookie is ignored");
    assert.equal(joinLang(undefined, undefined, "join_lang=constructor"), "en");
    assert.equal(joinLang(undefined, "es-MX,en;q=0.5", null), "es");
    assert.equal(joinLang(undefined, "de-DE,en;q=0.5", null), "de");
  });

  it("GET /public/join honours the join_lang cookie and varies on it", async () => {
    const r = await req("/public/join", { headers: { cookie: "join_lang=es", "accept-language": "en" } });
    assert.equal(await r.text(), joinPage(undefined, "es"));
    assert.match(r.headers.get("vary")!, /cookie/);
  });

  it("the CSP hash pins the script in every language; the script holds none of the words", () => {
    const hash = createHash("sha256").update(JOIN_SCRIPT).digest("base64");
    assert.ok(JOIN_HEADERS["content-security-policy"]!.includes(`'sha256-${hash}'`));
    for (const lang of JOIN_LANGS) {
      const page = joinPage("Acme", lang);
      assert.equal(/<script>([\s\S]*)<\/script>/.exec(page)![1], JOIN_SCRIPT);
      const [, , ...words] = [0, 0, ...JOIN_WORD_VALUES(lang)];
      for (const w of words) assert.ok(!JOIN_SCRIPT.includes(w), w);
    }
  });

  it("each language's page has the open and qr ids (no again) and the select switcher marking the current one", () => {
    for (const lang of JOIN_LANGS) {
      const page = joinPage("Acme", lang);
      for (const id of ["open", "qr", "card", "bad", "lang-select"]) assert.match(page, new RegExp(`id="${id}"`));
      assert.ok(!page.includes('id="again"'), "one button only");
      assert.match(page, new RegExp(`<option value="${lang}" selected>`));
    }
    assert.match(joinPage("Acme", "es"), />Español</);
    assert.match(joinPage("Acme", "de"), />Deutsch</);
    assert.match(joinPage("Acme", "zh-Hans"), />简体中文</);
    assert.match(joinPage("Acme", "zh-Hant"), />繁體中文</);
    assert.match(joinExpiredPage("Acme", "de"), /Einladungslink abgelaufen/);
    assert.match(joinExpiredPage("Acme", "zh-Hans"), /邀请链接已过期/);
    assert.match(joinExpiredPage("Acme", "zh-Hant"), /邀請連結已過期/);
  });

  it("the name is escaped in the heading and the avatar; no name: a neutral avatar", () => {
    const page = joinPage("<b>x & Co", "en");
    assert.match(page, /<h1>&lt;b&gt;x &amp; Co invites you<\/h1>/);
    assert.match(page, /class="avatar"[^>]*>&lt;<\/div>/);
    assert.ok(!page.includes("<b>x"));
    assert.match(joinPage("acme", "en"), /class="avatar"[^>]*>A<\/div>/);
    assert.match(joinPage(undefined, "en"), /class="avatar"[^>]*><svg /);
  });

  it("the card omits the redundant Invite eyebrow and Peel meta label, uses a phone-first desktop subtitle, and offers a quiet Copy link fallback", () => {
    for (const [lang, linkLabel, copiedLabel, deskHint] of [
      ["en", "Copy link", "Copied", "Open this invite on your phone to get started with Peel."],
      ["es", "Copiar enlace", "Copiado", "Abre esta invitación en tu teléfono para comenzar con Peel."],
    ] as const) {
      const page = joinPage(undefined, lang);
      assert.ok(!page.includes('class="eyebrow"'));
      assert.ok(!page.includes('class="meta"'));
      assert.ok(page.includes(deskHint));
      assert.ok(joinPage("Acme", lang).includes(deskHint));
      assert.match(page, new RegExp(`id="copy-link" class="copy-link" data-copied="${copiedLabel}"[^>]*>.*<span>${linkLabel}<\\/span><\\/button><\\/div>`));
      const expired = joinExpiredPage(undefined, lang);
      assert.ok(!expired.includes('class="eyebrow"'));
      assert.ok(!expired.includes('class="meta"'));
    }
    assert.match(joinExpiredPage("Acme", "en"), /class="meta">From <b>Acme<\/b><\/div>/);
  });
});

/** Every string value of a language's words, as the page puts them in (the
 *  name-taking one by calling it). */
const JOIN_WORD_VALUES = (lang: (typeof JOIN_LANGS)[number]): string[] => {
  const page = joinPage("Zq", lang);
  const heading = /<h1>(.*)<\/h1>/.exec(page)![1]!;
  return [heading.replace("Zq", "").trim(), ...[...page.matchAll(/>([^<>]{4,})</g)].map((m) => m[1]!).filter((t) => !t.includes("{") && !t.includes("var "))];
};

/** The join page's script in a stand-in browser: what it shows and links. */
async function runJoin(o: { hash: string; userAgent: string; release?: unknown; noClipboard?: boolean; platform?: string; touch?: number; search?: string; lang?: string; cookie?: string; execOk?: boolean; rejectClipboard?: boolean }) {
  const el = (id: string) => ({ id, hidden: true, href: "#", innerHTML: "" });
  const els = Object.fromEntries(["android", "ios", "elsewhere", "bad", "open", "testflight", "open-ios", "qr", "card"].map((id) => [id, el(id)]));
  const copyBtn = { id: "copy", textContent: "Copy invite", onclick: undefined as undefined | (() => void), getAttribute: (n: string) => (n === "data-copied" ? "Copied" : null) };
  const copyLinkSpan = { textContent: "Copy link" };
  const copyLinkBtn = { id: "copy-link", textContent: "Copy link", querySelector: (s: string) => (s === "span" ? copyLinkSpan : null), onclick: undefined as undefined | (() => void), getAttribute: (n: string) => (n === "data-copied" ? "Copied" : null) };
  (els as Record<string, unknown>)["copy"] = copyBtn;
  (els as Record<string, unknown>)["copy-link"] = copyLinkBtn;
  const langSelect = { id: "lang-select", value: o.lang ?? "en", onchange: undefined as undefined | (() => void) };
  (els as Record<string, unknown>)["lang-select"] = langSelect;
  const execed: string[] = [];
  const timers: Array<() => void> = [];
  const appended: Array<Record<string, unknown>> = [];
  const fetched: string[] = [];
  const drawn: string[] = [];
  const copied: string[] = [];
  const href = `https://s.example/public/join${o.hash}`;
  const doc: { cookie: string } = { cookie: o.cookie ?? "" };
  const replaced: string[] = [];
  runInNewContext(JOIN_SCRIPT, {
    // What /public/join/qrcode.js defines, once the page has loaded it.
    qrcode: () => ({ addData: (t: string) => drawn.push(t), make: () => {}, createSvgTag: () => "<svg>qr</svg>" }),
    location: { hash: o.hash, href, pathname: "/public/join", search: o.search ?? "", replace: (u: string) => replaced.push(u) },
    navigator: o.noClipboard ? { userAgent: o.userAgent, platform: o.platform, maxTouchPoints: o.touch } : { userAgent: o.userAgent, platform: o.platform, maxTouchPoints: o.touch, clipboard: { writeText: async (t: string) => { if (o.rejectClipboard) throw new Error("no"); copied.push(t); } } },
    setTimeout: (f: () => void) => void timers.push(f),
    URL,
    document: {
      documentElement: { lang: o.lang ?? "en" },
      body: { appendChild: () => {}, removeChild: () => {} },
      execCommand: (c: string) => { execed.push(c); return o.execOk ?? true; }, get cookie() { return doc.cookie; }, set cookie(v: string) { doc.cookie = v; }, getElementById: (id: string) => els[id], createElement: () => ({ style: {}, select() { execed.push("select"); } }), head: { appendChild: (s: Record<string, unknown>) => appended.push(s) } },
    fetch: async (url: string) => {
      fetched.push(url);
      return { ok: o.release !== undefined, json: async () => o.release };
    },
    encodeURIComponent,
  });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  return { els, appended, fetched, drawn, copied, href, doc, replaced, langSelect, copyBtn, copyLinkBtn, copyLinkSpan, execed, timers };
}

describe("the join page's script (§5.8)", () => {
  const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36";
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";
  const app = encodeURIComponent("https://s.example/?app=workers&solo=1&public=1");
  const hash = `#action=i&d=${D}&c=BBBB&a=${app}`;
  const intent = (fallback: string) => `intent://?action=i&d=${D}&c=BBBB&a=${app}#Intent;scheme=sphinx.chat;package=com.sphinx.peel;S.browser_fallback_url=${encodeURIComponent(fallback)};end`;

  it("on Android: the button fires Peel's intent, the invite as it came and the fallback encoded — the releases page until the newest APK is known", async () => {
    const r = await runJoin({ hash, userAgent: ANDROID });
    assert.equal(r.els["android"]!.hidden, false);
    assert.equal(r.els["elsewhere"]!.hidden, true);
    assert.equal(r.els["open"]!.href, intent(PEEL_ANDROID_RELEASES));
    assert.deepEqual(r.fetched, ["https://api.github.com/repos/stakwork/peel-android/releases/latest"]);
    const apk = "https://github.com/stakwork/peel-android/releases/download/v0.1.4/peel-0.1.4.apk";
    const latest = await runJoin({ hash, userAgent: ANDROID, release: { assets: [{ browser_download_url: "https://github.com/stakwork/peel-android/releases/download/v0.1.4/notes.txt" }, { browser_download_url: apk }] } });
    assert.equal(latest.els["open"]!.href, intent(apk));
    // Another host's file is never the fallback.
    const evil = await runJoin({ hash, userAgent: ANDROID, release: { assets: [{ browser_download_url: "https://evil.example/peel.apk" }] } });
    assert.equal(evil.els["open"]!.href, intent(PEEL_ANDROID_RELEASES));
    // The daemon's whole link after # reads the same.
    const whole = await runJoin({ hash: `#sphinx.chat://?action=i&d=${D}&c=BBBB&a=${app}`, userAgent: ANDROID });
    assert.equal(whole.els["open"]!.href, intent(PEEL_ANDROID_RELEASES));
  });

  it("on Android: a tap on the button copies the invite link, for a Peel installed after it to read; nothing before a tap", async () => {
    const r = await runJoin({ hash, userAgent: ANDROID });
    assert.deepEqual(r.copied, [], "the clipboard is written only on a gesture");
    const tap = (id: string) => (r.els[id] as unknown as { onclick: () => void }).onclick();
    tap("open");
    assert.deepEqual(r.copied, [`sphinx.chat://?action=i&d=${D}&c=BBBB&a=${app}`]);
    // No clipboard (an old browser, a refusal): the tap still opens Peel.
    const none = await runJoin({ hash, userAgent: ANDROID, noClipboard: true });
    assert.doesNotThrow(() => (none.els["open"] as unknown as { onclick: () => void }).onclick());
    assert.equal(none.els["open"]!.href, intent(PEEL_ANDROID_RELEASES));
  });

  it("the Copy invite button: writes the invite, says Copied for a moment; no clipboard or a refusal: the hidden input and execCommand; a bad invite throws nothing", async () => {
    const r = await runJoin({ hash, userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0" });
    r.copyBtn.onclick!();
    await new Promise((x) => setImmediate(x));
    assert.deepEqual(r.copied, [`sphinx.chat://?action=i&d=${D}&c=BBBB&a=${app}`]);
    assert.equal(r.copyBtn.textContent, "Copied");
    r.timers[0]!();
    assert.equal(r.copyBtn.textContent, "Copy invite");
    const none = await runJoin({ hash, userAgent: ANDROID, noClipboard: true });
    none.copyBtn.onclick!();
    assert.deepEqual(none.execed, ["select", "copy"]);
    assert.equal(none.copyBtn.textContent, "Copied");
    const no = await runJoin({ hash, userAgent: ANDROID, rejectClipboard: true });
    no.copyBtn.onclick!();
    await new Promise((x) => setImmediate(x));
    assert.deepEqual(no.execed, ["select", "copy"]);
    await assert.doesNotReject(runJoin({ hash: "#nope", userAgent: ANDROID }));
    assert.match(joinPage("Acme", "es"), /id="copy" class="copy" data-copied="Copiada">Copiar invitación</);
  });

  it("the desktop Copy link button: writes location.href (the web URL), says Copied for a moment, and reverts", async () => {
    const r = await runJoin({ hash, userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0" });
    r.copyLinkBtn.onclick!();
    await new Promise((x) => setImmediate(x));
    assert.deepEqual(r.copied, [r.href]);
    assert.equal(r.copyLinkSpan.textContent, "Copied");
    r.timers[0]!();
    assert.equal(r.copyLinkSpan.textContent, "Copy link");
  });

  it("a Spanish page puts lang=es into the worker app's URL (Android, iPhone, copied text); English, a lang already there, no or two a= leave it alone", async () => {
    const withLang = encodeURIComponent("https://s.example/?app=workers&solo=1&public=1&lang=es");
    const q = `action=i&d=${D}&c=BBBB&a=${withLang}`;
    const es = await runJoin({ hash, userAgent: ANDROID, lang: "es" });
    assert.match(es.els["open"]!.href, new RegExp(`^intent://\\?${q.replace(/[?.]/g, "\\$&")}#Intent`));
    es.copyBtn.onclick!();
    await new Promise((x) => setImmediate(x));
    assert.deepEqual(es.copied, [`sphinx.chat://?${q}`]);
    const ios = await runJoin({ hash, userAgent: IPHONE, lang: "es" });
    assert.equal(ios.els["open-ios"]!.href, `peel://join?${q}`);
    const keep = await runJoin({ hash: `#${q}`, userAgent: IPHONE, lang: "es" });
    assert.equal(keep.els["open-ios"]!.href, `peel://join?${q}`);
    assert.equal((await runJoin({ hash, userAgent: IPHONE })).els["open-ios"]!.href, `peel://join?action=i&d=${D}&c=BBBB&a=${app}`);
    const two = `#action=i&d=${D}&a=${app}&a=${app}`;
    assert.equal((await runJoin({ hash: two, userAgent: IPHONE, lang: "es" })).els["open-ios"]!.href, `peel://join?${two.slice(1)}`);
    const none = `#action=i&d=${D}&c=BBBB`;
    assert.equal((await runJoin({ hash: none, userAgent: IPHONE, lang: "es" })).els["open-ios"]!.href, `peel://join?${none.slice(1)}`);
    const junk = `#action=i&d=${D}&a=%E0%A4%A`;
    assert.equal((await runJoin({ hash: junk, userAgent: IPHONE, lang: "es" })).els["open-ios"]!.href, `peel://join?${junk.slice(1)}`);
    const zhApp = encodeURIComponent("https://s.example/?app=workers&solo=1&public=1&lang=zh-Hant");
    const zhIos = await runJoin({ hash, userAgent: IPHONE, lang: "zh-Hant" });
    assert.equal(zhIos.els["open-ios"]!.href, `peel://join?action=i&d=${D}&c=BBBB&a=${zhApp}`);
    const deApp = encodeURIComponent("https://s.example/?app=workers&solo=1&public=1&lang=de");
    assert.equal((await runJoin({ hash, userAgent: IPHONE, lang: "de" })).els["open-ios"]!.href, `peel://join?action=i&d=${D}&c=BBBB&a=${deApp}`);
    // Explicit English (?lang=en or join_lang=en cookie) DOES append lang=en to a= so Peel on a non-English phone keeps English.
    const enApp = encodeURIComponent("https://s.example/?app=workers&solo=1&public=1&lang=en");
    const enQuery = `action=i&d=${D}&c=BBBB&a=${enApp}`;
    const enSearchAndroid = await runJoin({ hash, userAgent: ANDROID, lang: "en", search: "?lang=en" });
    assert.match(enSearchAndroid.els["open"]!.href, new RegExp(`^intent://\\?${enQuery.replace(/[?.]/g, "\\$&")}#Intent`));
    enSearchAndroid.copyBtn.onclick!();
    await new Promise((x) => setImmediate(x));
    assert.deepEqual(enSearchAndroid.copied, [`sphinx.chat://?${enQuery}`]);
    const enSearchIos = await runJoin({ hash, userAgent: IPHONE, lang: "en", search: "?lang=en" });
    assert.equal(enSearchIos.els["open-ios"]!.href, `peel://join?${enQuery}`);
    const enCookieIos = await runJoin({ hash, userAgent: IPHONE, lang: "en", cookie: "join_lang=en" });
    assert.equal(enCookieIos.els["open-ios"]!.href, `peel://join?${enQuery}`);
  });

  it("the switcher: sets the cookie, then replaces the page with ?lang= (others kept, an old lang replaced) and the same hash; only supported LANGS", async () => {
    const r = await runJoin({ hash, userAgent: IPHONE, search: "?x=1&lang=en&y=2" });
    r.langSelect.value = "zh-Hans";
    r.langSelect.onchange!();
    assert.equal(r.doc.cookie, "join_lang=zh-Hans; Path=/public/join; Max-Age=31536000; SameSite=Lax");
    assert.deepEqual(r.replaced, [`/public/join?x=1&y=2&lang=zh-Hans${hash}`]);
    const bad = await runJoin({ hash, userAgent: IPHONE });
    bad.langSelect.value = "fr";
    bad.langSelect.onchange!();
    assert.equal(bad.doc.cookie, "");
    assert.deepEqual(bad.replaced, []);
    // Wired even when the invite is bad.
    const b = await runJoin({ hash: "", userAgent: IPHONE });
    assert.equal(b.els["card"]!.hidden, true);
    b.langSelect.value = "en";
    b.langSelect.onchange!();
    assert.deepEqual(b.replaced, ["/public/join?lang=en"]);
  });

  it("on an iPhone: the iOS block, TestFlight and peel://join links, both taps copy the invite; an iPad as a Mac with touch too", async () => {
    const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";
    const q = `action=i&d=${D}&c=BBBB&a=${app}`;
    for (const o of [{ userAgent: IPHONE }, { userAgent: MAC, platform: "MacIntel", touch: 5 }]) {
      const r = await runJoin({ hash, ...o });
      assert.equal(r.els["ios"]!.hidden, false);
      assert.equal(r.els["android"]!.hidden, true);
      assert.equal(r.els["elsewhere"]!.hidden, true);
      assert.deepEqual(r.fetched, []);
      assert.equal(r.els["testflight"]!.href, PEEL_IOS_TESTFLIGHT);
      assert.equal(r.els["open-ios"]!.href, `peel://join?${q}`);
      assert.deepEqual(r.copied, []);
      for (const id of ["testflight", "open-ios"]) (r.els[id] as unknown as { onclick: () => void }).onclick();
      assert.deepEqual(r.copied, [`sphinx.chat://?${q}`, `sphinx.chat://?${q}`]);
      const none = await runJoin({ hash, ...o, noClipboard: true });
      assert.doesNotThrow(() => (none.els["open-ios"] as unknown as { onclick: () => void }).onclick());
    }
    // A desktop Mac (no touch) gets the QR code.
    const desk = await runJoin({ hash, userAgent: MAC, platform: "MacIntel", touch: 0 });
    assert.equal(desk.els["elsewhere"]!.hidden, false);
    assert.equal(desk.els["ios"]!.hidden, true);
    const badIos = await runJoin({ hash: "#x", userAgent: IPHONE });
    assert.equal(badIos.els["bad"]!.hidden, false);
    assert.equal(badIos.els["ios"]!.hidden, true);
  });

  it("anywhere else: open it on a phone, a QR code of the page's own URL; no invite: says so and fires nothing", async () => {
    const r = await runJoin({ hash, userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0" });
    assert.equal(r.els["elsewhere"]!.hidden, false);
    assert.equal(r.els["android"]!.hidden, true);
    assert.equal(r.els["ios"]!.hidden, true);
    assert.deepEqual(r.fetched, []);
    assert.equal(r.appended.length, 1);
    assert.equal(r.appended[0]!["src"], "join/qrcode.js");
    // Drawn once the library loads, from location.href — the invite in it.
    (r.appended[0]!["onload"] as () => void)();
    assert.deepEqual(r.drawn, [r.href]);
    assert.equal(r.els["qr"]!.innerHTML, "<svg>qr</svg>");
    for (const bad of ["", "#", "#action=i&c=x", "#action=t&d=x", `#action=i&d=${D}#more`]) {
      const b = await runJoin({ hash: bad, userAgent: ANDROID });
      assert.equal(b.els["bad"]!.hidden, false, bad);
      assert.equal(b.els["android"]!.hidden, true, bad);
      assert.equal(b.els["open"]!.href, "#", bad);
    }
  });
});
