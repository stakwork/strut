/**
 * Worker invites (plans/human-steps.md §5.8): the join link's shape, the
 * service's rules over a stand-in payer, the `/tasks/invites` routes and the
 * `staff/*` steps on a server whose wallet is the stand-in Sphinx daemon
 * (scripts/fake-sphinx-daemon.ts) over HTTP, and `/public/join` — the page
 * without a key, and its script run against a stand-in browser.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createStrut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { inProcessRequest, inviteOf, inviteToken, signInTicket } from "../auth.js";
import { inProcessDoor, STAFF_ROUTES } from "../steps/lib/_admin-door.js";

import { setEnv } from "../test-util/public-door.js";
import { INVITE_PRICE_SATS, startFakeSphinxDaemon, type FakeSphinxDaemon } from "../../scripts/fake-sphinx-daemon.js";
import { INVITE_PREVIEW_WORDS } from "../invite-preview.js";
import inviteStep from "../steps/lib/staff/invite.js";
import invitesStep from "../steps/lib/staff/invites.js";
import cancelInviteStep from "../steps/lib/staff/cancel-invite.js";
import { LANGS, LANG_LABELS, langOf } from "@strut/kit/folds";
import { JOIN_EXPIRED_HEADERS, JOIN_HEADERS, JOIN_LANGS, JOIN_LANG_LABELS, JOIN_PAGE, JOIN_SCRIPT, joinClaimedPage, joinExpiredPage, joinLang, joinPage, PEEL_ANDROID_RELEASES, PEEL_IOS_TESTFLIGHT } from "../public-join.js";
import { LightningError } from "./lightning.js";
import { payoutMessage } from "./payouts.js";
import { NO_INVITES, SphinxDaemonPayer, type Payer, type WalletInvite } from "./payer.js";
import { createInvites, fileInviteNotes, GRANT_LINK_PREFIX, INVITE_TOKEN_DAYS, InviteError, joinLink, memoryInviteNotes, SIGN_IN_KEYS_MAX } from "./invites.js";
import { publicAppLinks } from "../public-routes.js";
import { TASKS_APP } from "../apps/tasks-seed.js";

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
    return { inviteSats: async () => 100, publicApps: async () => online, typeApp: async (name: string) => apps[name], ...(o.payer !== undefined ? { payer: async () => o.payer! } : {}) };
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

  it("an invite for a kind of work: Tasks opens it, and the token gives it — whichever app draws it", async () => {
    const { payer } = invitePayer();
    const invites = createInvites({ ...deps(), payer: async () => payer });
    for (const type of ["pets", "court-work"]) {
      const made = await invites.create({ base: BASE, type });
      assert.equal(made.type, type);
      assert.deepEqual(made.types, [type]);
      assert.deepEqual(opened(made.link!, BASE), { invite: { code: made.code, app: TASKS_APP, types: [type] }, type });
    }
  });

  it("an invite for multiple kinds of work: token gives all of them, Tasks opens the dashboard (no single type=), deduplicates, and stays backwards compatible with single/empty types", async () => {
    const { payer, asked } = invitePayer();
    const notes = memoryInviteNotes();
    const invites = createInvites({ ...deps(), payer: async () => payer, notes });

    const multi = await invites.create({ base: BASE, types: ["pets", "court-work", "pets"] });
    assert.equal(multi.type, undefined, "no single type when several are selected");
    assert.deepEqual(multi.types, ["pets", "court-work"]);
    assert.deepEqual(opened(multi.link!, BASE), { invite: { code: multi.code, app: TASKS_APP, types: ["pets", "court-work"] }, type: null });

    const one = await invites.create({ base: BASE, types: ["court-work"] });
    assert.equal(one.type, "court-work");
    assert.deepEqual(one.types, ["court-work"]);
    assert.deepEqual(opened(one.link!, BASE), { invite: { code: one.code, app: TASKS_APP, types: ["court-work"] }, type: "court-work" });

    const empty = await invites.create({ base: BASE, types: [] });
    assert.equal(empty.type, undefined);
    assert.equal(empty.types, undefined);
    assert.deepEqual(opened(empty.link!, BASE), { invite: { code: empty.code, app: TASKS_APP, types: [] }, type: null });

    const listed = (await invites.list({ base: BASE })).invites;
    assert.deepEqual(listed.find((i) => i.code === multi.code)?.types, ["pets", "court-work"]);
    assert.equal(listed.find((i) => i.code === multi.code)?.type, undefined);
    assert.equal(listed.find((i) => i.code === multi.code)?.link, multi.link);

    const beforeBad = asked.length;
    await assert.rejects(invites.create({ base: BASE, type: "pets", types: ["court-work"] }), refused("bad_request", 400));
    await assert.rejects(invites.create({ base: BASE, types: [""] }), refused("bad_request", 400));
    await assert.rejects(invites.create({ base: BASE, types: ["pets", "nope"] }), (err) => refused("bad_request", 400)(err) && /no task type nope/.test(String(err)));
    await assert.rejects(invites.create({ base: BASE, types: ["pets", "drafts"] }), (err) => refused("not_online", 409)(err) && /drafts is answered in drafts/.test(String(err)));
    assert.equal(asked.length, beforeBad, "nothing refused reached the wallet");
  });

  it("Tasks offline, no such type, the type's app offline — each refused before the wallet is asked", async () => {
    const { payer, asked } = invitePayer();
    await assert.rejects(createInvites({ ...deps({ online: ["court"] }), payer: async () => payer }).create({ base: BASE }), refused("no_worker_app", 409));
    const invites = createInvites({ ...deps(), payer: async () => payer });
    await assert.rejects(invites.create({ base: BASE, type: "nope" }), (err) => refused("bad_request", 400)(err) && /no task type nope/.test(String(err)));
    await assert.rejects(invites.create({ base: BASE, type: "drafts" }), (err) => refused("not_online", 409)(err) && /drafts is answered in drafts/.test(String(err)));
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

  it("the list: newest first, each with the link it was sent with and its work; one made before invites named their work gives what it gave; Tasks offline, no links; a cancel; an unknown code", async () => {
    const { payer, made } = invitePayer();
    let online = [TASKS_APP, "court"];
    const notes = memoryInviteNotes();
    const invites = createInvites({ ...deps(), publicApps: async () => online, payer: async () => payer, notes });
    const first = await invites.create({ base: BASE });
    const second = await invites.create({ base: BASE, type: "court-work" });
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

  it("the list: an invite that made a grant is used, takenBy its worker, whatever the daemon says (ready, sending, cancelled); used, failed and the untaken keep theirs", async () => {
    const { payer, made } = invitePayer();
    const taken: Record<string, string> = {};
    const invites = createInvites({ ...deps(), payer: async () => payer, takenBy: async (code) => taken[code] });
    const a = await invites.create({ base: BASE });
    const b = await invites.create({ base: BASE });
    const c = await invites.create({ base: BASE });
    for (const [code, status] of [["u", "used"], ["f", "failed"], ["x", "cancelled"], ["s", "sending"]] as const) {
      made.push({ code: code.repeat(64), link: `${INVITE}${code}`, sats: 100, status, createdAt: "2026-11-01T00:00:00.000Z" });
    }
    await invites.cancel(c.code);
    Object.assign(taken, { [a.code]: "secp:ann", [c.code]: "secp:cy", ["x".repeat(64)]: "secp:xi", ["s".repeat(64)]: "secp:si", ["u".repeat(64)]: "secp:no", ["f".repeat(64)]: "secp:no" });
    const by = Object.fromEntries((await invites.list({ base: BASE })).invites.map((i) => [i.code, [i.status, i.takenBy]]));
    assert.deepEqual(by[a.code], ["used", "secp:ann"]);
    assert.deepEqual(by[b.code], ["ready", undefined], "no taker: as the daemon says");
    assert.deepEqual(by[c.code], ["used", "secp:cy"], "cancelled by strut after the grant");
    assert.deepEqual(by["x".repeat(64)], ["used", "secp:xi"]);
    assert.deepEqual(by["s".repeat(64)], ["used", "secp:si"]);
    assert.deepEqual(by["u".repeat(64)], ["used", undefined], "the daemon's used is left alone");
    assert.deepEqual(by["f".repeat(64)], ["failed", undefined]);
  });

  it("resolveShort: distinguishes active, claimed (daemon used or takenBy), and expired/cancelled/failed/unknown", async () => {
    const { payer, made } = invitePayer();
    const taken: Record<string, string> = {};
    const invites = createInvites({ ...deps(), payer: async () => payer, takenBy: async (code) => taken[code] });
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

    // Taken by an existing Peel account (via takenBy) → claimed, even if daemon still says ready or cancelled.
    taken[takenExisting.code] = "secp:existing";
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

  it("a no-Peel invite: no wallet, no sats, several kinds of work, a note; its link signs every browser in as one person until revoked, and never expires", async () => {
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
    const unnamed = await invites.create({ base: BASE, peel: false, app: "court", types: ["court-work"] });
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
    const made = await invites.create({ base: BASE, peel: false, name: " Ana ", app: "court", types: ["court-work", "pets"], by: "secp:abc", note: " Night shift " });
    assert.deepEqual(made.types, ["court-work", "pets"]);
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
    assert.equal(url.searchParams.get("input"), null, "no token (its person's sign-in gives the work), and several kinds of work: Tasks opens none of them");
    // One kind of work: the page opens it.
    const one = await invites.create({ base: BASE, peel: false, name: "Bo", app: "court", type: "court-work" });
    const oneUrl = new URL(((await invites.resolveShort(one.shortLink!.split("/").pop()!, BASE)) as { link: string }).link);
    assert.equal(oneUrl.searchParams.get("input"), "type=court-work");
    // Resolving the short link is not a use (chat previews follow links): claiming with a browser key is.
    assert.equal((await invites.list({ base: BASE })).invites.find((i) => i.code === made.code)!.status, "unused");
    assert.equal((await invites.list({ base: BASE })).invites.find((i) => i.code === made.code)!.takenBy, undefined, "no person before a browser signs in");
    const browser1 = `p256:02${"11".repeat(32)}`;
    const browser2 = `p256:02${"22".repeat(32)}`;
    assert.equal(await invites.ofPerson(browser1), undefined, "nobody's invite before a browser signs in");
    assert.deepEqual(await invites.claimKey(short, browser1), { ok: true, person: browser1 });
    assert.deepEqual(named, [[browser1, "Ana"]]);
    assert.deepEqual(await invites.ofPerson(browser1), { code: made.code, app: "court", types: ["court-work", "pets"] }, "what its token named, for the work its person gets");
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
    assert.equal(await invites.ofPerson(browser1), undefined, "a revoked invite gives no more work");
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

describe("worker invites on a server (§5.8)", () => {
  const KEY = "invites-key";
  const PAY = "invites-pay";
  let dir: string;
  let restoreEnv: () => void;
  let daemon: FakeSphinxDaemon;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  const json = { "content-type": "application/json" };
  const keyed = { authorization: `Bearer ${KEY}`, ...json };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-invites-"));
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_PUBLIC_URL: undefined, LIGHTNING_DAEMON_URL: undefined, LIGHTNING_DAEMON_TOKEN: undefined, LIGHTNING_DAEMON_PAY_TOKEN: undefined, NWC_URL: undefined });
    daemon = await startFakeSphinxDaemon({ port: 0, token: "invites-receive", payToken: PAY, settleAfterMs: 0, startSats: 10_000 });
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      webDist: join(dir, "dist"),
      scheduler: false,
      autoResume: false,
      payments: { rate: async () => ({ usdPerBtc: 100_000, at: new Date().toISOString(), source: "test" }), payer: new SphinxDaemonPayer({ url: daemon.url, payToken: PAY }) },
      views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await daemon?.close();
    restoreEnv?.();
    await rm(dir, { recursive: true, force: true });
  });

  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://strut.test${path}`, init);
  const daemonBalance = async () => ((await (await fetch(`${daemon.url}/balance`, { headers: { authorization: `Bearer ${PAY}` } })).json()) as { msat: number }).msat;
  const session = async (role: "admin" | "member") => {
    const { ticket } = signInTicket(`${role}-1`, role)!;
    const traded = await req("/auth/session", { method: "POST", headers: { ...json, "x-strut-ui": "1" }, body: JSON.stringify({ ticket }) });
    return { cookie: traded.headers.get("set-cookie")!.split(";")[0]!, "x-strut-ui": "1", ...json };
  };
  /** The staff's door as the app door hands it to the Workers app (a package's). */
  const staffCtx = () => ({
    app: { name: "acme/staff/workers", version: "v1", packageAdmin: true, admin: true },
    actor: "admin-1",
    services: { staffAdmin: inProcessDoor((r, a) => Promise.resolve(strut.app.fetch(inProcessRequest(r, a))), STAFF_ROUTES, "staff") },
  });
  it("the routes are full scope only; with Tasks not public an invite is refused before the wallet pays", async () => {
    const member = await session("member");
    for (const [method, path, body] of [["POST", "/tasks/invites", {}], ["GET", "/tasks/invites"], ["POST", `/tasks/invites/${"a".repeat(64)}/cancel`], ["POST", "/tasks/online", {}]] as const) {
      for (const headers of [json, member]) {
        const res = await req(path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
        assert.ok(res.status === 401 || res.status === 403, `${method} ${path}: ${res.status}`);
      }
    }
    const before = await daemonBalance();
    const none = await req("/tasks/invites", { method: "POST", headers: keyed, body: "{}" });
    assert.equal(none.status, 409);
    assert.equal(((await none.json()) as { code: string }).code, "no_worker_app");
    assert.equal(await daemonBalance(), before);
    const extra = await req("/tasks/invites", { method: "POST", headers: keyed, body: JSON.stringify({ sats: 10, app: "workers" }) });
    assert.equal(extra.status, 400, "an invite names its work, never an app");
    // The grant link's maker is gone: an invite works for someone who has Peel too.
    assert.equal((await req("/tasks/invites/link", { method: "POST", headers: keyed, body: "{}" })).status, 404);
  });

  it("an invite through the routes: its link on the request's base (a proxy's headers honored), opening Tasks on its work; the settings' sats; listed with its work; cancelled", async () => {
    assert.equal((await req("/tasks/types/pets", { method: "PUT", headers: keyed, body: JSON.stringify({ app: TASKS_APP, answer: { type: "boolean" } }) })).status, 200);
    // A type whose app is not in the public view.
    assert.equal((await req("/tasks/types/drafts", { method: "PUT", headers: keyed, body: JSON.stringify({ app: "drafts", answer: { type: "boolean" } }) })).status, 200);
    const view = await req("/public-view", { method: "PUT", headers: keyed, body: JSON.stringify({ apps: [{ name: TASKS_APP }] }) });
    assert.equal(view.status, 200, await view.clone().text());

    const before = await daemonBalance();
    const res = await req("/tasks/invites", { method: "POST", headers: keyed, body: "{}" });
    assert.equal(res.status, 200, await res.clone().text());
    const made = (await res.json()) as { code: string; link: string; sats: number; status: string; type?: string };
    assert.deepEqual([made.sats, made.status, made.type], [100, "ready", undefined]);
    assert.match(made.link, /^http:\/\/strut\.test\/public\/join#action=i&d=[A-Za-z0-9_-]+=*&a=/);
    assert.deepEqual(opened(made.link, "http://strut.test"), { invite: { code: made.code, app: TASKS_APP, types: [] }, type: null });
    assert.equal(await daemonBalance(), before - (100 + INVITE_PRICE_SATS) * 1000);

    // Behind a proxy, for one kind of work: the public host it names, and type=.
    const proxied = await req("/tasks/invites", { method: "POST", headers: { ...keyed, "x-forwarded-proto": "https", "x-forwarded-host": "stadeum.example" }, body: JSON.stringify({ sats: 42, type: "pets" }) });
    const p = (await proxied.json()) as { code: string; link: string; sats: number; type: string };
    assert.deepEqual([p.sats, p.type], [42, "pets"]);
    assert.ok(p.link.startsWith("https://stadeum.example/public/join#action=i&"), p.link);
    assert.deepEqual(opened(p.link, "https://stadeum.example"), { invite: { code: p.code, app: TASKS_APP, types: ["pets"] }, type: "pets" });
    // Refused before anything is paid: work answered in an app nobody put online; no such work.
    const paid = await daemonBalance();
    const drafts = await req("/tasks/invites", { method: "POST", headers: keyed, body: JSON.stringify({ type: "drafts" }) });
    assert.deepEqual([drafts.status, ((await drafts.json()) as { code: string }).code], [409, "not_online"]);
    assert.equal((await req("/tasks/invites", { method: "POST", headers: keyed, body: JSON.stringify({ type: "nope" }) })).status, 400);
    assert.equal(await daemonBalance(), paid);

    // The money settings' default.
    const settings = await req("/tasks/payouts/settings", { method: "PUT", headers: keyed, body: JSON.stringify({ on: false, minSats: 1_000, workerDaySats: 1_000_000, serverDaySats: 10_000_000, inviteSats: 250 }) });
    assert.equal(settings.status, 200, await settings.clone().text());
    assert.equal(((await settings.json()) as { settings: { inviteSats: number } }).settings.inviteSats, 250);
    const third = (await (await req("/tasks/invites", { method: "POST", headers: keyed, body: "{}" })).json()) as { code: string; sats: number };
    assert.equal(third.sats, 250);

    const list = (await (await req("/tasks/invites", { headers: keyed })).json()) as { invites: Array<{ code: string; status: string; link?: string; type?: string }>; sats: number };
    assert.equal(list.sats, 250);
    assert.equal(list.invites.length, 3);
    assert.deepEqual(list.invites.find((i) => i.code === p.code)?.type, "pets");
    assert.ok([made.code, third.code].every((code) => list.invites.some((i) => i.code === code && i.type === undefined)));
    assert.ok(list.invites.every((i) => i.link?.startsWith("http://strut.test/public/join#action=i&")));

    const beforeCancel = await daemonBalance();
    const cancel = await req(`/tasks/invites/${made.code}/cancel`, { method: "POST", headers: keyed });
    assert.deepEqual(await cancel.json(), { code: made.code, status: "cancelled" });
    assert.equal(await daemonBalance(), beforeCancel + (100 + INVITE_PRICE_SATS) * 1000);
    const unknown = await req(`/tasks/invites/${"e".repeat(64)}/cancel`, { method: "POST", headers: keyed });
    assert.equal(unknown.status, 404);
  });

  it("the staff/* steps through the staff door: the link on the base the share links use (where the page came, a mount path kept), with its QR code; an invite for work", async () => {
    const ctx = staffCtx();
    // The page's own request, from outside behind mcp's /lab: the base the
    // door's in-process requests (http://strut.invalid) take.
    const page = await req("/health", { headers: { "x-forwarded-proto": "https", "x-forwarded-host": "stadeum.example", "x-forwarded-prefix": "/lab" } });
    assert.equal(page.status, 200);
    const made = (await inviteStep.run({ sats: 21 }, ctx as never)) as { code: string; link: string; qrSvg: string; sats: number };
    assert.equal(made.sats, 21);
    assert.ok(made.link.startsWith("https://stadeum.example/lab/public/join#action=i&d="), made.link);
    assert.equal(opened(made.link, "https://stadeum.example/lab").invite?.code, made.code);
    assert.match(made.qrSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" /);
    const listed = (await invitesStep.run({}, ctx as never)) as { invites: Array<{ code: string; link: string }> };
    assert.equal(listed.invites.find((i) => i.code === made.code)?.link, made.link);
    assert.deepEqual(await cancelInviteStep.run({ code: made.code }, ctx as never), { code: made.code, status: "cancelled" });
    const pets = (await inviteStep.run({ type: "pets" }, ctx as never)) as { code: string; link: string; type: string };
    assert.equal(pets.type, "pets");
    assert.equal(opened(pets.link, "https://stadeum.example/lab").type, "pets");
    // The step refuses a page that is not strut's Workers app shown to an admin.
    await assert.rejects(inviteStep.run({}, { ...ctx, app: { name: "mine", version: "v1" } } as never), /is an admin's/);
  });

  it("what an invite gives: its invite-only work to its first worker and nobody after, whichever app draws it; open work, no grant; a link sent before invites named their work, what it gave then", async () => {
    assert.equal((await req("/tasks/types/court-work", { method: "PUT", headers: keyed, body: JSON.stringify({ app: "court", answer: { type: "boolean" }, open: false }) })).status, 200);
    assert.equal((await req("/tasks/types/court-other", { method: "PUT", headers: keyed, body: JSON.stringify({ app: "court", answer: { type: "boolean" }, open: false }) })).status, 200);
    assert.equal((await req("/public-view", { method: "PUT", headers: keyed, body: JSON.stringify({ apps: [{ name: TASKS_APP }, { name: "court" }] }) })).status, 200);
    const worker = strut.tasks.worker;
    // Tasks' dashboard: every app of the public view, the invite read for Tasks.
    const tasksMe = (actor: string, invite: string) => worker.me(actor, { apps: [TASKS_APP, "court"], inviteApp: TASKS_APP, invite });
    const tokenOf = (link: string) => new URLSearchParams(decodeURIComponent(decodeURIComponent(link.slice(link.indexOf("&a=") + 3)).split("&input=")[1]!)).get("invite")!;

    const made = (await (await req("/tasks/invites", { method: "POST", headers: keyed, body: JSON.stringify({ type: "court-work" }) })).json()) as { link: string };
    const first = await tasksMe("pip", tokenOf(made.link));
    assert.deepEqual(first.types.filter((t) => t.app === "court").map((t) => t.name), ["court-work"], "the work it names, and no other invite-only work");
    const second = await tasksMe("quin", tokenOf(made.link));
    assert.ok(!second.types.some((t) => t.name === "court-work"), "one person per invite");

    const open = (await (await req("/tasks/invites", { method: "POST", headers: keyed, body: "{}" })).json()) as { link: string };
    const rae = await tasksMe("rae", tokenOf(open.link));
    assert.ok(!rae.types.some((t) => t.app === "court"), "an invite for open work grants nothing");

    // A grant link sent before (its code strut's own, its token naming an app and no work).
    const old = inviteToken(`${GRANT_LINK_PREFIX}0123456789abcdef01`, "court", Date.now() + 86_400_000)!;
    const sam = await worker.me("sam", { app: "court", invite: old });
    assert.deepEqual(sam.types.map((t) => t.name).sort(), ["court-other", "court-work"], "every invite-only type of its app, as then");

    // Multi-type invite via POST /tasks/invites and staff/invite: grants all named invite-only types to the first worker and nobody after.
    const multiRes = await req("/tasks/invites", { method: "POST", headers: keyed, body: JSON.stringify({ types: ["court-work", "court-other"] }) });
    assert.equal(multiRes.status, 200);
    const multi = (await multiRes.json()) as { code: string; link: string; type?: string; types?: string[] };
    assert.equal(multi.type, undefined);
    assert.deepEqual(multi.types, ["court-work", "court-other"]);
    const listedMulti = ((await (await req("/tasks/invites", { headers: keyed })).json()) as { invites: Array<{ code: string; type?: string; types?: string[] }> }).invites.find((i) => i.code === multi.code);
    assert.equal(listedMulti?.type, undefined);
    assert.deepEqual(listedMulti?.types, ["court-work", "court-other"]);
    const tina = await tasksMe("tina", tokenOf(multi.link));
    assert.deepEqual(tina.types.filter((t) => t.app === "court").map((t) => t.name).sort(), ["court-other", "court-work"]);
    const uma = await tasksMe("uma", tokenOf(multi.link));
    assert.deepEqual(uma.types.filter((t) => t.app === "court"), [], "one person per multi-type invite");

    // staff/invite step with types
    const ctx = staffCtx();
    const stepMulti = (await inviteStep.run({ types: ["court-work", "court-other"] }, ctx as never)) as { code: string; link: string; type?: string; types?: string[]; qrSvg: string };
    assert.equal(stepMulti.type, undefined);
    assert.deepEqual(stepMulti.types, ["court-work", "court-other"]);
    assert.match(stepMulti.qrSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" /);
    assert.deepEqual(opened(stepMulti.link, "http://strut.test"), { invite: { code: stepMulti.code, app: TASKS_APP, types: ["court-work", "court-other"] }, type: null });

    // Route rejects passing both type and types, or malformed types.
    assert.equal((await req("/tasks/invites", { method: "POST", headers: keyed, body: JSON.stringify({ type: "court-work", types: ["court-other"] }) })).status, 400);
    assert.equal((await req("/tasks/invites", { method: "POST", headers: keyed, body: JSON.stringify({ types: [""] }) })).status, 400);
    assert.equal((await req("/tasks/invites", { method: "POST", headers: keyed, body: JSON.stringify({ types: "court-work" }) })).status, 400);
  });

  it("a no-Peel invite through the staff steps: every browser signs in by the link as one person, named and granted every task type; each signs that person's withdrawals; revoking stops it", async () => {
    const ctx = staffCtx();
    const worker = strut.tasks.worker;
    const hex = (b: ArrayBuffer) => Buffer.from(b).toString("hex");
    const makeBrowserKey = async () => {
      const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
      const pub = hex(await webcrypto.subtle.exportKey("raw", pair.publicKey));
      const sign = async (msg: string) => hex(await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(msg)));
      return { pub, sign };
    };
    const getChallenge = async () => ((await (await req("/visitors/challenge")).json()) as { challenge: string }).challenge;
    const signInBrowser = async (bk: { pub: string; sign: (m: string) => Promise<string> }, inviteCode: string) => {
      const c = await getChallenge();
      return req("/visitors/session", {
        method: "POST",
        headers: { ...json, "x-strut-ui": "1" },
        body: JSON.stringify({ challenge: c, method: "key", key: bk.pub, sig: await bk.sign(c), inviteCode }),
      });
    };

    await assert.rejects(inviteStep.run({ peel: false, name: "Ana", note: "x".repeat(201) }, ctx as never));
    assert.equal((await req("/tasks/invites", { method: "POST", headers: keyed, body: JSON.stringify({ peel: false, name: "Ana", note: "x".repeat(201) }) })).status, 400);
    // An unnamed no-Peel invite works without name and leaves /people unnamed.
    const anon = (await inviteStep.run({ peel: false, types: ["court-work"] }, ctx as never)) as Record<string, unknown> & { code: string; shortLink: string };
    assert.deepEqual([anon.status, anon.peel, anon.name, anon.app, anon.sats], ["unused", false, undefined, TASKS_APP, 0]);
    assert.equal("name" in anon, false);
    const anonBrowser = await makeBrowserKey();
    const anonRes = await signInBrowser(anonBrowser, anon.shortLink.split("/").pop()!);
    assert.equal(anonRes.status, 200, await anonRes.clone().text());
    const anonSession = (await anonRes.json()) as { actor: string };
    const anonPeople = (await (await req(`/people?actor=${encodeURIComponent(anonSession.actor)}`, { headers: keyed })).json()) as { people: Record<string, { name?: string }> };
    assert.equal(anonPeople.people[anonSession.actor]?.name, undefined);

    const made = (await inviteStep.run({ peel: false, name: "Ana", types: ["court-work", "court-other"], note: "Night shift" }, ctx as never)) as Record<string, unknown> & { code: string; shortLink: string };
    assert.deepEqual([made.status, made.peel, made.name, made.app, made.note, made.types, made.sats], ["unused", false, "Ana", TASKS_APP, "Night shift", ["court-work", "court-other"], 0]);
    assert.equal(made.expiresAt, undefined);
    assert.match(made.qrSvg as string, /^<svg /);

    // The short link: a 302 to Tasks with invite_code, and no token (no ticket either).
    const short = made.shortLink.split("/").pop()!;
    const res = await req(`/public/i/${short}`);
    assert.equal(res.status, 302);
    const to = new URL(res.headers.get("location")!, "http://strut.test");
    assert.equal(to.searchParams.get("invite_code"), short);
    assert.equal(to.searchParams.get("ticket"), null);
    assert.equal(to.searchParams.get("input"), null);

    // Browser 1 signs in with its P-256 key + inviteCode: bound to the invite, named "Ana", granted both types.
    const browser1 = await makeBrowserKey();
    const s1Res = await signInBrowser(browser1, short);
    assert.equal(s1Res.status, 200, await s1Res.clone().text());
    const s1 = (await s1Res.json()) as { actor: string; token: string; exp: number };
    assert.match(s1.actor, /^p256:0[23][0-9a-f]{64}$/);
    const named = (await (await req(`/people?actor=${encodeURIComponent(s1.actor)}`, { headers: keyed })).json()) as { people: Record<string, { name?: string }> };
    assert.equal(named.people[s1.actor]?.name, "Ana");
    // Her work comes with no token in hand: the invite that signs her in gives it.
    const me = await worker.me(s1.actor, { apps: [TASKS_APP, "court"], inviteApp: TASKS_APP });
    assert.deepEqual(me.types.filter((t) => t.app === "court").map((t) => t.name).sort(), ["court-other", "court-work"]);
    const nobody = await worker.me(`p256:02${"33".repeat(32)}`, { apps: [TASKS_APP, "court"], inviteApp: TASKS_APP });
    assert.deepEqual(nobody.types.filter((t) => t.app === "court").map((t) => t.name), [], "a browser no invite signs in gets none of it");

    // The link is Ana's key: browser 2, with a key of its own, signs in as Ana too.
    const browser2 = await makeBrowserKey();
    const s2Res = await signInBrowser(browser2, short);
    assert.equal(s2Res.status, 200, await s2Res.clone().text());
    const s2 = (await s2Res.json()) as { actor: string; token: string };
    assert.equal(s2.actor, s1.actor, "one person on every browser: the same balance and tasks");

    // Browser 1 can sign in again with the same key (e.g. after session expires).
    const s1Again = await signInBrowser(browser1, short);
    assert.equal(s1Again.status, 200);
    assert.equal(((await s1Again.json()) as { actor: string }).actor, s1.actor);

    // Withdrawal/payout auth: payouts.view recognizes Ana's p256 key (`to: "lightning"`), and
    // POST /visitors/withdraw takes a destination signed by browser 1's key or browser 2's
    // (passing auth + browserKeyOf, reaching the balance check), and refuses a key that never
    // signed in by the link with 401.
    assert.equal((await req("/tasks/payouts/settings", { method: "PUT", headers: keyed, body: JSON.stringify({ on: true, minSats: 1_000, workerDaySats: 1_000_000, serverDaySats: 10_000_000, inviteSats: 250 }) })).status, 200);
    const mePayout = await strut.payouts.of(s1.actor).view();
    assert.equal(mePayout.payout?.on, true);
    assert.equal(mePayout.payout?.to, "lightning");
    const withdraw = async (token: string, bk: { pub: string; sign: (m: string) => Promise<string> }) => {
      const wc = await getChallenge();
      return req("/visitors/withdraw", {
        method: "POST",
        headers: { ...json, authorization: `Bearer ${token}` },
        body: JSON.stringify({ challenge: wc, key: bk.pub, sig: await bk.sign(payoutMessage(wc, { address: "ana@wallet.example", msat: 1_000_000 })), address: "ana@wallet.example", msat: 1_000_000 }),
      });
    };
    const stranger = await makeBrowserKey();
    assert.equal((await withdraw(s1.token, stranger)).status, 401);
    for (const [token, bk] of [[s1.token, browser1], [s2.token, browser2]] as const) {
      const ok = await withdraw(token, bk);
      // Passed 401 and `no_address`; reaches over_balance (0 earned sats in this test).
      assert.equal(ok.status, 409);
      assert.equal(((await ok.json()) as { code: string }).code, "over_balance");
    }

    type Listed = Record<string, unknown> & { code: string };
    const listed = async () => ((await invitesStep.run({}, ctx as never)) as { invites: Listed[] }).invites.find((i) => i.code === made.code)!;
    const active = await listed();
    assert.deepEqual([active.status, active.name, active.app, active.note, active.types, active.shortLink], ["active", "Ana", TASKS_APP, "Night shift", ["court-work", "court-other"], made.shortLink]);
    assert.ok(Date.parse(active.firstUsedAt as string) > 0);
    assert.equal(active.revokedAt, undefined);
    assert.equal(active.takenBy, s1.actor, "the worker it signs in, for their page");
    assert.match(active.qrSvg as string, /^<svg /);

    // Revoking stops /public/i/<short> and future key sign-ins by inviteCode.
    assert.deepEqual(await cancelInviteStep.run({ code: made.code }, ctx as never), { code: made.code, status: "revoked" });
    const revoked = await listed();
    assert.equal(revoked.status, "revoked");
    assert.ok(Date.parse(revoked.revokedAt as string) > 0);
    assert.equal(revoked.firstUsedAt, active.firstUsedAt);
    assert.equal((await req(`/public/i/${short}`)).status, 404);
    assert.equal((await signInBrowser(browser1, short)).status, 401);
    assert.equal((await signInBrowser(browser2, short)).status, 401);
    // Revoked, the other browsers' keys sign no withdrawal; Ana's own key still does.
    assert.equal((await withdraw(s2.token, browser2)).status, 401);
    assert.equal((await withdraw(s1.token, browser1)).status, 409);
  });

  it("POST /tasks/online refuses where there is no Tasks to put online", async () => {
    // This server seeds no strut/tasks (no kit to build it): the route says so, and nothing is saved.
    const before = ((await (await req("/public-view", { headers: keyed })).json()) as { surface: { apps: unknown[] } }).surface;
    const res = await req("/tasks/online", { method: "POST", headers: keyed, body: "{}" });
    if (res.status === 200) return; // a machine that built it: tasks.test.ts covers the rest
    assert.equal(res.status, 400, await res.clone().text());
    assert.deepEqual(((await (await req("/public-view", { headers: keyed })).json()) as { surface: { apps: unknown[] } }).surface.apps, before.apps);
  });

  it("a short link: /public/i/<code> answers a preview page (Open Graph tags, a refresh to the full link with its #fragment) while the invite is open; unknown, malformed and cancelled are 404; the QR is of the short link", async () => {
    const ctx = staffCtx();
    const made = (await inviteStep.run({ sats: 21, label: "Class A" }, ctx as never)) as { code: string; link: string; shortLink: string; qrSvg: string };
    assert.match(made.shortLink, /^http:\/\/strut\.test\/public\/i\/[A-Za-z0-9_-]{11}$/);
    assert.ok(made.shortLink.length < made.link.length / 4, "far shorter than the join link");
    assert.notEqual(made.qrSvg, (await import("../move/link.js")).qrSvg(made.link), "the QR is of the short link");
    const code = made.shortLink.split("/").pop()!;
    const hit = await req(`/public/i/${code}`, { redirect: "manual" });
    assert.equal(hit.status, 200, "no key needed; a page for a chat app's preview, not a bare redirect");
    assert.equal(hit.headers.get("cache-control"), "no-store");
    // Among others: the compress middleware adds Accept-Encoding to a page it may compress.
    assert.match(hit.headers.get("vary") ?? "", /(^|,)\s*Accept-Language\s*(,|$)/);
    assert.equal(hit.headers.get("referrer-policy"), "no-referrer");
    const html = await hit.text();
    const tag = (p: string) => new RegExp(`<meta property="${p}" content="([^"]*)">`).exec(html)?.[1];
    assert.match(html, /<html lang="en">/);
    assert.equal(tag("og:title"), INVITE_PREVIEW_WORDS.en.title);
    assert.equal(tag("og:description"), INVITE_PREVIEW_WORDS.en.description);
    assert.equal(tag("og:url"), made.shortLink);
    assert.equal(tag("og:image"), "http://strut.test/public/join/peel.png");
    assert.ok(html.includes('<meta name="twitter:card" content="summary">'));
    // A browser goes on to the whole link, `#action=…` included (a refresh and a visible link, no script).
    const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const u = new URL(made.link);
    assert.equal(decode(/http-equiv="refresh" content="0;url=([^"]*)"/.exec(html)![1]!), `${u.pathname}${u.search}${u.hash}`, "origin-relative: it resolves on the origin the page came from");
    assert.equal(decode(/<a href="([^"]*)"/.exec(html)![1]!), `${u.pathname}${u.search}${u.hash}`);
    assert.ok(u.hash.startsWith("#action=i&"));
    assert.ok(!/<script/i.test(html));
    assert.ok(!html.includes(made.code), "the Sphinx invite's code is in no tag");
    const icon = await req("/public/join/peel.png");
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/png");
    assert.deepEqual([...new Uint8Array(await icon.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    // The list carries it too; an invite made with no short code (before) has none.
    const listed = (await invitesStep.run({}, ctx as never)) as { invites: Array<{ code: string; shortLink?: string; label?: string }> };
    assert.equal(listed.invites.find((i) => i.code === made.code)?.shortLink, made.shortLink);
    assert.equal(listed.invites.find((i) => i.code === made.code)?.label, "Class A");
    for (const bad of ["nope", "AAAAAAAAAAA", "a".repeat(40), "..%2Fbalance"]) assert.equal((await req(`/public/i/${bad}`, { redirect: "manual" })).status, 404, bad);
    await cancelInviteStep.run({ code: made.code }, ctx as never);
    const expired = await req(`/public/i/${code}`, { redirect: "manual" });
    assert.equal(expired.status, 404, "cancelled: the short link stops with the invite");
    assert.equal(expired.headers.get("content-type"), JOIN_EXPIRED_HEADERS["content-type"]);
    assert.equal(expired.headers.get("cache-control"), "no-store");
    assert.equal(expired.headers.get("content-security-policy"), JOIN_EXPIRED_HEADERS["content-security-policy"]);
    const expiredHtml = await expired.text();
    assert.equal(expiredHtml, joinExpiredPage());
    assert.ok(!/<script/i.test(expiredHtml));
    const expiredEs = await req(`/public/i/${code}?lang=es`, { redirect: "manual" });
    assert.equal(expiredEs.status, 404);
    assert.equal(await expiredEs.text(), joinExpiredPage(undefined, "es"));
  });

  it("a claimed short link: /public/i/<code> answers 410 with the localized 'Invite already claimed' page and an Open Peel button (both daemon-used and takenBy)", async () => {
    const ctx = staffCtx();
    const peelLink = publicAppLinks("http://strut.test", TASKS_APP).peelLink;

    // 1) Claimed by a new Peel account (daemon marks it used).
    const used = (await inviteStep.run({ sats: 21 }, ctx as never)) as { code: string; shortLink: string };
    const usedShort = used.shortLink.split("/").pop()!;
    const markUsed = await fetch(`${daemon.url}/use-invite/${used.code}`, { method: "POST" });
    assert.equal(markUsed.status, 200);

    const claimed = await req(`/public/i/${usedShort}`, { redirect: "manual" });
    assert.equal(claimed.status, 410);
    assert.equal(claimed.headers.get("content-type"), JOIN_EXPIRED_HEADERS["content-type"]);
    assert.equal(claimed.headers.get("cache-control"), "no-store");
    assert.equal(claimed.headers.get("content-security-policy"), JOIN_EXPIRED_HEADERS["content-security-policy"]);
    const claimedHtml = await claimed.text();
    assert.equal(claimedHtml, joinClaimedPage(undefined, "en", peelLink));
    assert.ok(!/<script/i.test(claimedHtml));
    assert.match(claimedHtml, /<h1>Invite already claimed<\/h1>/);
    assert.match(claimedHtml, />Open Peel<\/a>/);
    assert.ok(claimedHtml.includes(`href="${peelLink.replace(/&/g, "&amp;")}"`));

    const claimedEs = await req(`/public/i/${usedShort}?lang=es`, { redirect: "manual" });
    assert.equal(claimedEs.status, 410);
    const claimedEsHtml = await claimedEs.text();
    assert.equal(claimedEsHtml, joinClaimedPage(undefined, "es", peelLink));
    assert.match(claimedEsHtml, /<h1>Invitación ya reclamada<\/h1>/);
    assert.match(claimedEsHtml, />Abrir Peel<\/a>/);

    // 2) Claimed by an existing Peel account (Tasks grants invite-only work via takenBy).
    const existing = (await inviteStep.run({ type: "court-work" }, ctx as never)) as { code: string; link: string; shortLink: string };
    const existingShort = existing.shortLink.split("/").pop()!;
    const token = new URLSearchParams(decodeURIComponent(decodeURIComponent(existing.link.slice(existing.link.indexOf("&a=") + 3)).split("&input=")[1]!)).get("invite")!;
    await strut.tasks.worker.me("zoe", { apps: [TASKS_APP, "court"], inviteApp: TASKS_APP, invite: token });

    const claimedExisting = await req(`/public/i/${existingShort}`, { redirect: "manual" });
    assert.equal(claimedExisting.status, 410);
    assert.equal(await claimedExisting.text(), joinClaimedPage(undefined, "en", peelLink));
  });

  it("short-link preview (/public/i/:code) localizes all 5 languages, emits Vary: Accept-Language, forwards explicit ?lang=, and supports optional lang on POST /tasks/invites & staff/invite", async () => {
    const ctx = staffCtx();
    const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const metaOf = (html: string, p: string) => new RegExp(`<meta property="${p}" content="([^"]*)">`).exec(html)?.[1];

    // 1. Optional lang on POST /tasks/invites & staff/invite: shortLink carries ?lang=<lang> and qrSvg encodes it.
    const madeDe = (await inviteStep.run({ sats: 21, label: "DE", lang: "de" }, ctx as never)) as { code: string; link: string; shortLink: string; lang?: string; qrSvg: string };
    assert.equal(madeDe.lang, "de");
    assert.match(madeDe.shortLink, /^http:\/\/strut\.test\/public\/i\/[A-Za-z0-9_-]{11}\?lang=de$/);
    assert.equal(madeDe.qrSvg, (await import("../move/link.js")).qrSvg(madeDe.shortLink), "qrSvg is generated from shortLink with ?lang=");
    const listed = (await invitesStep.run({}, ctx as never)) as { invites: Array<{ code: string; shortLink?: string; lang?: string }> };
    const found = listed.invites.find((i) => i.code === madeDe.code);
    assert.equal(found?.shortLink, madeDe.shortLink);
    assert.equal(found?.lang, "de");

    // Invalid lang rejected with 400 on POST /tasks/invites.
    assert.equal((await req("/tasks/invites", { method: "POST", headers: keyed, body: JSON.stringify({ lang: "fr" }) })).status, 400);
    assert.equal((await req("/tasks/invites", { method: "POST", headers: keyed, body: JSON.stringify({ lang: 123 }) })).status, 400);

    // 2. All 5 languages via ?lang=<lang>: localized title/description/continue, <html lang>, og:url, Vary, and ?lang= forwarded to /public/join?lang=<lang>#…
    const shortCode = new URL(madeDe.shortLink).pathname.split("/").pop()!;
    const fullU = new URL(madeDe.link);
    for (const lang of JOIN_LANGS) {
      const res = await req(`/public/i/${shortCode}?lang=${lang}`, { redirect: "manual" });
      assert.equal(res.status, 200, lang);
      assert.match(res.headers.get("vary") ?? "", /(^|,)\s*Accept-Language\s*(,|$)/, lang);
      const html = await res.text();
      const w = INVITE_PREVIEW_WORDS[lang];
      assert.match(html, new RegExp(`<html lang="${lang}">`), lang);
      assert.equal(metaOf(html, "og:title"), w.title, lang);
      assert.equal(metaOf(html, "og:description"), w.description, lang);
      assert.equal(metaOf(html, "og:url"), `http://strut.test/public/i/${shortCode}?lang=${lang}`, lang);
      assert.ok(html.includes(`<a href="`) && html.includes(`>${w.continue}</a>`), lang);
      const expectedTo = `${fullU.pathname}?lang=${lang}${fullU.hash}`;
      assert.equal(decode(/http-equiv="refresh" content="0;url=([^"]*)"/.exec(html)![1]!), expectedTo, `${lang} meta-refresh forwards ?lang=`);
      assert.equal(decode(/<a href="([^"]*)"/.exec(html)![1]!), expectedTo, `${lang} anchor forwards ?lang=`);
    }

    // 3. Accept-Language & cookie fallback when ?lang= is omitted: localized preview without forcing ?lang= on redirect.
    for (const [accept, want] of [
      ["es-MX,es;q=0.9", "es"],
      ["de-DE,de;q=0.9", "de"],
      ["zh-CN,zh;q=0.9", "zh-Hans"],
      ["zh-TW,zh;q=0.9", "zh-Hant"],
    ] as const) {
      const res = await req(`/public/i/${shortCode}`, { redirect: "manual", headers: { "accept-language": accept } });
      assert.equal(res.status, 200, accept);
      assert.match(res.headers.get("vary") ?? "", /(^|,)\s*Accept-Language\s*(,|$)/, accept);
      const html = await res.text();
      assert.match(html, new RegExp(`<html lang="${want}">`), accept);
      assert.equal(metaOf(html, "og:title"), INVITE_PREVIEW_WORDS[want].title, accept);
      assert.equal(metaOf(html, "og:description"), INVITE_PREVIEW_WORDS[want].description, accept);
      assert.equal(metaOf(html, "og:url"), `http://strut.test/public/i/${shortCode}`, accept);
      assert.equal(decode(/http-equiv="refresh" content="0;url=([^"]*)"/.exec(html)![1]!), `${fullU.pathname}${fullU.search}${fullU.hash}`, `${accept} no explicit ?lang=`);
    }
    const viaCookie = await req(`/public/i/${shortCode}`, { redirect: "manual", headers: { cookie: "join_lang=zh-Hant", "accept-language": "en-US" } });
    const cookieHtml = await viaCookie.text();
    assert.match(cookieHtml, /<html lang="zh-Hant">/);
    assert.equal(metaOf(cookieHtml, "og:title"), INVITE_PREVIEW_WORDS["zh-Hant"].title);

    await cancelInviteStep.run({ code: madeDe.code }, ctx as never);
  });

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
