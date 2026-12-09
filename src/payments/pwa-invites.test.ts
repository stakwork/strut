/**
 * Strut-native PWA invites:
 * - No Sphinx daemon / pay credential required (0 sats).
 * - SQLite-backed `task_invites` table with status (unused, used, expired, revoked),
 *   createdBy, createdAt, expiresAt, types, usedBy, usedAt, revokedAt, label, lang.
 * - Custom-domain direct short links (`https://<domain>/i/<short>` -> `302 /?input=invite=<token>&type=...`)
 *   and shareable SVG QR codes via `staff/invite`.
 * - Atomic server-side single-use and capped multi-use redemption in `enterInvite`,
 *   plus staff revocation.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createStrut } from "../createStrut.js";
import { inProcessRequest, inviteOf } from "../auth.js";
import { inProcessDoor, STAFF_ROUTES } from "../steps/lib/_admin-door.js";
import { MemoryRunStore } from "../store.js";
import { TASKS_APP } from "../apps/tasks-seed.js";
import inviteStep from "../steps/lib/staff/invite.js";
import invitesStep from "../steps/lib/staff/invites.js";
import cancelInviteStep from "../steps/lib/staff/cancel-invite.js";
import { createInvites, InviteError, PWA_INVITE_PREFIX } from "./invites.js";
import { MemoryInviteStore } from "../tasks/invite-store.js";
import { setEnv } from "../test-util/public-door.js";

const refused = (code: string, status?: number) => (err: unknown) =>
  err instanceof InviteError && err.code === code && (status === undefined || err.status === status);

describe("createInvites (channel: pwa)", () => {
  const BASE = "https://box.example";
  let restoreEnv: () => void;
  before(() => {
    restoreEnv = setEnv({ STRUT_API_KEY: "pwa-invites-unit" });
  });
  after(() => restoreEnv?.());

  it("creates 0-sat PWA invites with no payer/Sphinx daemon and resolves custom-domain short links", async () => {
    const store = new MemoryInviteStore();
    let clock = Date.parse("2026-12-01T10:00:00Z");
    const invites = createInvites({
      payer: async () => null,
      inviteSats: async () => 100,
      publicApps: async () => [TASKS_APP, "book-scanner"],
      tasksDomain: async () => "tasks.stakwork.com",
      typeApp: async (t) => (t === "book-scan" ? "book-scanner" : t === "pets" ? TASKS_APP : undefined),
      store: async () => store,
      now: () => clock,
    });

    const made = await invites.create({
      channel: "pwa",
      type: "book-scan",
      label: "Pilot A",
      lang: "es",
      by: "admin-1",
      expiresInHours: 48,
      base: BASE,
    });

    assert.ok(made.code.startsWith(PWA_INVITE_PREFIX));
    assert.equal(made.channel, "pwa");
    assert.equal(made.sats, 0);
    assert.equal(made.status, "unused");
    assert.equal(made.type, "book-scan");
    assert.deepEqual(made.types, ["book-scan"]);
    assert.equal(made.by, "admin-1");
    assert.equal(made.label, "Pilot A");
    assert.equal(made.lang, "es");
    assert.equal(made.maxUses, 1);
    assert.equal(made.useCount, 0);
    assert.equal(made.createdAt, new Date(clock).toISOString());
    assert.equal(made.expiresAt, new Date(clock + 48 * 3_600_000).toISOString());
    assert.match(made.shortLink!, /^https:\/\/tasks\.stakwork\.com\/i\/[A-Za-z0-9_-]{8,32}\?lang=es$/);
    assert.ok(made.link!.startsWith("https://tasks.stakwork.com/?input="), made.link);

    // Token inside `link` carries the invite code, app, and types.
    const linkUrl = new URL(made.link!);
    assert.equal(linkUrl.searchParams.get("lang"), "es");
    const inner = new URLSearchParams(linkUrl.searchParams.get("input")!);
    assert.equal(inner.get("type"), "book-scan");
    assert.deepEqual(inviteOf(inner.get("invite")!, clock), {
      code: made.code,
      app: TASKS_APP,
      types: ["book-scan"],
    });

    // Short link resolves to relative `/?input=...` when hit on the custom domain host.
    const short = new URL(made.shortLink!).pathname.split("/").pop()!;
    const onDomain = await invites.resolveShort(short, "https://tasks.stakwork.com", { host: "tasks.stakwork.com" });
    assert.equal(onDomain.status, "active");
    if (onDomain.status === "active") {
      assert.equal(onDomain.channel, "pwa");
      assert.ok(onDomain.link.startsWith("/?input="), onDomain.link);
    }

    // Short link hit from another host redirects to the custom domain origin.
    const offDomain = await invites.resolveShort(short, BASE, { host: "box.example" });
    assert.equal(offDomain.status, "active");
    if (offDomain.status === "active") {
      assert.equal(offDomain.channel, "pwa");
      assert.ok(offDomain.link.startsWith("https://tasks.stakwork.com/?input="), offDomain.link);
    }

    // Listed even when no Sphinx payer is configured.
    const listed = await invites.list({ base: BASE, channel: "pwa" });
    assert.equal(listed.invites.length, 1);
    assert.equal(listed.invites[0]!.code, made.code);
    assert.equal(listed.why, undefined);

    // Advance clock past expiry -> status becomes expired, short link resolves expired.
    clock += 48 * 3_600_000 + 1;
    const afterExp = await invites.list({ base: BASE, channel: "pwa" });
    assert.equal(afterExp.invites[0]!.status, "expired");
    assert.deepEqual(await invites.resolveShort(short, "https://tasks.stakwork.com", { host: "tasks.stakwork.com" }), { status: "expired" });
  });

  it("validates PWA invite options (sats must be 0/omitted, maxUses bounds, expiry validation)", async () => {
    const invites = createInvites({
      payer: async () => null,
      inviteSats: async () => 100,
      publicApps: async () => [TASKS_APP],
      typeApp: async () => TASKS_APP,
    });

    await assert.rejects(invites.create({ channel: "pwa", sats: 50, base: BASE }), refused("bad_request", 400));
    await assert.rejects(invites.create({ channel: "pwa", maxUses: 0, base: BASE }), refused("bad_request", 400));
    await assert.rejects(invites.create({ channel: "pwa", maxUses: 1.5, base: BASE }), refused("bad_request", 400));
    await assert.rejects(invites.create({ channel: "sphinx", maxUses: 2, base: BASE }), refused("bad_request", 400));
    await assert.rejects(invites.create({ channel: "pwa", expiresInHours: -1, base: BASE }), refused("bad_request", 400));
    await assert.rejects(invites.create({ channel: "pwa", expiresAt: "2020-01-01T00:00:00Z", base: BASE }), refused("bad_request", 400));
    await assert.rejects(
      invites.create({ channel: "pwa", expiresInHours: 1, expiresAt: "2099-01-01T00:00:00Z", base: BASE }),
      refused("bad_request", 400),
    );
  });
});

describe("Strut-native PWA invites end-to-end on a server (no Sphinx daemon)", () => {
  const KEY = "pwa-server-key";
  let dir: string;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  let restoreEnv: () => void;

  const keyed = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
  const req = (path: string, init?: RequestInit) => strut.app.request(`http://strut.test${path}`, init);
  const staffCtx = () => ({
    app: { name: "acme/staff/workers", version: "v1", packageAdmin: true, admin: true },
    actor: "staff-admin",
    services: { staffAdmin: inProcessDoor((r, a) => Promise.resolve(strut.app.fetch(inProcessRequest(r, a))), STAFF_ROUTES, "staff") },
  });

  before(async () => {
    restoreEnv = setEnv({ STRUT_API_KEY: KEY });
    dir = await mkdtemp(join(tmpdir(), "strut-pwa-invites-"));
    strut = await createStrut({
      dataDir: dir,
      store: new MemoryRunStore(),
      // No wallet/payer configured at all!
    });

    // Seed invite-only task types + a starter type + an open type, and put Tasks online with a custom domain.
    assert.equal(
      (await req("/tasks/types/book-scan", { method: "PUT", headers: keyed, body: JSON.stringify({ app: TASKS_APP, answer: { type: "boolean" }, open: false }) })).status,
      200,
    );
    assert.equal(
      (await req("/tasks/types/receipt-check", { method: "PUT", headers: keyed, body: JSON.stringify({ app: TASKS_APP, answer: { type: "boolean" }, open: false }) })).status,
      200,
    );
    assert.equal(
      (await req("/tasks/types/onboarding", { method: "PUT", headers: keyed, body: JSON.stringify({ app: TASKS_APP, answer: { type: "boolean" }, open: false, starter: true }) })).status,
      200,
    );
    assert.equal(
      (
        await req("/public-view", {
          method: "PUT",
          headers: keyed,
          body: JSON.stringify({ apps: [{ name: TASKS_APP, domains: ["tasks.stakwork.com"] }] }),
        })
      ).status,
      200,
    );
  });

  after(async () => {
    await strut.close();
    restoreEnv?.();
    await rm(dir, { recursive: true, force: true });
  });

  it("generates single-use PWA invite + QR, 302 redirects /i/:short without auth, grants types to first worker, and blocks leaked reuse", async () => {
    const made = (await inviteStep.run(
      { channel: "pwa", type: "book-scan", label: "Field Team", lang: "es" },
      staffCtx() as never,
    )) as {
      code: string;
      channel: string;
      sats: number;
      status: string;
      shortLink: string;
      link: string;
      qrSvg: string;
      by: string;
      maxUses: number;
      useCount: number;
    };

    assert.equal(made.channel, "pwa");
    assert.equal(made.sats, 0);
    assert.equal(made.status, "unused");
    assert.equal(made.by, "staff-admin");
    assert.equal(made.maxUses, 1);
    assert.equal(made.useCount, 0);
    assert.match(made.shortLink, /^https:\/\/tasks\.stakwork\.com\/i\/[A-Za-z0-9_-]{8,32}\?lang=es$/);
    assert.match(made.qrSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" /);

    // Unauthenticated GET /i/:short on custom domain returns 302 -> /?input=invite=<token>&type=book-scan&lang=es
    const shortCode = new URL(made.shortLink).pathname.split("/").pop()!;
    const redir = await req(`/i/${shortCode}`, {
      redirect: "manual",
      headers: { host: "tasks.stakwork.com" },
    });
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.get("cache-control"), "no-store");
    const loc = redir.headers.get("location")!;
    assert.ok(loc.startsWith("/?input="), loc);

    const locUrl = new URL(loc, "https://tasks.stakwork.com");
    const input = new URLSearchParams(locUrl.searchParams.get("input")!);
    assert.equal(input.get("type"), "book-scan");
    const token = input.get("invite")!;
    assert.ok(token);

    // Worker 1 redeems the token via tasks.me -> gets book-scan + starter onboarding.
    const w1 = await strut.tasks.worker.me("worker-1", { app: TASKS_APP, invite: token });
    assert.equal(w1.status, "active");
    assert.deepEqual(
      w1.types.map((t) => t.name).sort(),
      ["book-scan", "onboarding"],
    );

    // Listing shows status: "used", usedBy: "worker-1", usedAt set, useCount: 1.
    const listed = (await invitesStep.run({ channel: "pwa" }, staffCtx() as never)) as {
      invites: Array<{ code: string; status: string; usedBy?: string; takenBy?: string; usedAt?: string; useCount?: number }>;
    };
    const row = listed.invites.find((i) => i.code === made.code)!;
    assert.equal(row.status, "used");
    assert.equal(row.usedBy, "worker-1");
    assert.equal(row.takenBy, "worker-1");
    assert.ok(row.usedAt);
    assert.equal(row.useCount, 1);

    // Short link now returns 410 Gone with localized PWA claimed page (linking to Tasks, not Peel).
    const claimed = await req(`/i/${shortCode}`, {
      redirect: "manual",
      headers: { host: "tasks.stakwork.com" },
    });
    assert.equal(claimed.status, 410);
    const claimedHtml = await claimed.text();
    assert.match(claimedHtml, /Open Tasks/);
    assert.ok(!claimedHtml.includes("peel://"));

    // Worker 2 attempts to reuse the leaked token directly -> server blocks it, grants nothing!
    const w2 = await strut.tasks.worker.me("worker-2", { app: TASKS_APP, invite: token });
    assert.deepEqual(w2.types, []);

    // Attempting to revoke an already fully-used invite returns 409 already_used.
    const revUsed = await req(`/tasks/invites/${made.code}/revoke`, { method: "POST", headers: keyed });
    assert.equal(revUsed.status, 409);
  });

  it("enforces capped multi-use PWA invites and supports staff revocation", async () => {
    const res = await req("/tasks/invites", {
      method: "POST",
      headers: keyed,
      body: JSON.stringify({ channel: "pwa", types: ["book-scan", "receipt-check"], maxUses: 2, label: "Pair" }),
    });
    assert.equal(res.status, 200);
    const made = (await res.json()) as { code: string; shortLink: string; link: string; maxUses: number };
    assert.equal(made.maxUses, 2);

    const shortCode = new URL(made.shortLink).pathname.split("/").pop()!;
    const token = new URLSearchParams(new URL(made.link).searchParams.get("input")!).get("invite")!;

    // Worker A redeems -> slot 1/2 used, short link still 302.
    const wa = await strut.tasks.worker.me("multi-a", { app: TASKS_APP, invite: token });
    assert.deepEqual(
      wa.types.map((t) => t.name).sort(),
      ["book-scan", "onboarding", "receipt-check"],
    );
    assert.equal((await req(`/i/${shortCode}`, { redirect: "manual", headers: { host: "tasks.stakwork.com" } })).status, 302);

    // Worker B redeems -> slot 2/2 used, short link now 410.
    const wb = await strut.tasks.worker.me("multi-b", { app: TASKS_APP, invite: token });
    assert.deepEqual(
      wb.types.map((t) => t.name).sort(),
      ["book-scan", "onboarding", "receipt-check"],
    );
    assert.equal((await req(`/i/${shortCode}`, { redirect: "manual", headers: { host: "tasks.stakwork.com" } })).status, 410);

    // Worker C tries leaked token -> gets nothing.
    const wc = await strut.tasks.worker.me("multi-c", { app: TASKS_APP, invite: token });
    assert.deepEqual(wc.types, []);

    // Create another invite and revoke it before use.
    const revRes = await req("/tasks/invites", {
      method: "POST",
      headers: keyed,
      body: JSON.stringify({ channel: "pwa", type: "book-scan" }),
    });
    const toRevoke = (await revRes.json()) as { code: string; shortLink: string; link: string };
    const revShort = new URL(toRevoke.shortLink).pathname.split("/").pop()!;
    const revToken = new URLSearchParams(new URL(toRevoke.link).searchParams.get("input")!).get("invite")!;

    const cancelled = (await cancelInviteStep.run({ code: toRevoke.code }, staffCtx() as never)) as {
      code: string;
      status: string;
      revokedAt?: string;
    };
    assert.equal(cancelled.code, toRevoke.code);
    assert.equal(cancelled.status, "revoked");
    assert.ok(cancelled.revokedAt);

    // Short link returns 404 after revocation.
    assert.equal((await req(`/i/${revShort}`, { redirect: "manual", headers: { host: "tasks.stakwork.com" } })).status, 404);

    // Direct token redemption after revocation grants nothing.
    const wd = await strut.tasks.worker.me("worker-revoked", { app: TASKS_APP, invite: revToken });
    assert.deepEqual(wd.types, []);
  });
});
