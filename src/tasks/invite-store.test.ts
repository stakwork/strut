/**
 * Strut-native invite store (`task_invites` + `task_invite_uses`):
 * verifies identical behavior across SQLite and memory stores, atomic
 * single-use and capped multi-use enforcement, expiry, revocation, and
 * SQLite persistence across reopen.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { memoryTaskStores, openTaskStores, type InviteStore, type TaskStores } from "./tasks.js";

const T0 = Date.parse("2026-12-01T12:00:00Z");

for (const impl of ["SQLite", "memory"] as const) {
  describe(`InviteStore (${impl})`, () => {
    let dir: string;
    let stores: TaskStores;
    const invites = (): InviteStore => stores.invites;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-invite-store-"));
      stores = impl === "SQLite" ? await openTaskStores({ dataDir: dir }) : memoryTaskStores();
    });

    afterEach(async () => {
      await stores.close();
      await rm(dir, { recursive: true, force: true });
    });

    it("creates, looks up by code and short, and lists newest first", async () => {
      const a = await invites().create({
        code: "pwa_aaa",
        short: "shortAAA1",
        channel: "pwa",
        maxUses: 1,
        types: ["book-scan"],
        createdBy: "admin-1",
        createdAt: T0,
        expiresAt: T0 + 86_400_000,
        label: "Batch 1",
        lang: "es",
        domain: "tasks.stakwork.com",
      });
      const b = await invites().create({
        code: "pwa_bbb",
        short: "shortBBB2",
        channel: "pwa",
        maxUses: 5,
        types: ["book-scan", "receipt-check"],
        createdBy: "admin-2",
        createdAt: T0 + 1000,
      });

      assert.equal(a.status, "unused");
      assert.equal(a.useCount, 0);
      assert.equal(a.maxUses, 1);
      assert.deepEqual(a.types, ["book-scan"]);
      assert.equal(a.createdBy, "admin-1");
      assert.equal(a.label, "Batch 1");
      assert.equal(a.lang, "es");
      assert.equal(a.domain, "tasks.stakwork.com");
      assert.deepEqual(a.redeemers, []);

      assert.deepEqual(await invites().get("pwa_aaa", T0), a);
      assert.deepEqual(await invites().getByShort("shortAAA1", T0), a);
      assert.equal(await invites().get("pwa_missing", T0), undefined);
      assert.equal(await invites().getByShort("missing00", T0), undefined);

      const list = await invites().list(T0 + 2000);
      assert.deepEqual(list.map((i) => i.code), [b.code, a.code]);
    });

    it("enforces single-use atomically: idempotent for same worker, rejects others, concurrent race has one winner", async () => {
      await invites().create({
        code: "pwa_single",
        short: "shortSng1",
        channel: "pwa",
        maxUses: 1,
        types: ["book-scan"],
        createdAt: T0,
        expiresAt: T0 + 86_400_000,
      });

      const first = await invites().redeem("pwa_single", "worker-1", T0 + 10);
      assert.equal(first.ok, true);
      if (!first.ok) throw new Error("unreachable");
      assert.equal(first.alreadyRedeemed, false);
      assert.equal(first.invite.status, "used");
      assert.equal(first.invite.useCount, 1);
      assert.equal(first.invite.usedBy, "worker-1");
      assert.equal(first.invite.usedAt, T0 + 10);
      assert.deepEqual(first.invite.redeemers, [{ actor: "worker-1", usedAt: T0 + 10 }]);

      // Same worker redeeming again is idempotent.
      const repeat = await invites().redeem("pwa_single", "worker-1", T0 + 20);
      assert.equal(repeat.ok, true);
      if (!repeat.ok) throw new Error("unreachable");
      assert.equal(repeat.alreadyRedeemed, true);
      assert.equal(repeat.invite.useCount, 1);

      // Different worker is rejected.
      const leaked = await invites().redeem("pwa_single", "worker-2", T0 + 30);
      assert.deepEqual(leaked, { ok: false, reason: "used" });

      // Concurrent race on a fresh single-use invite: exactly one winner.
      await invites().create({
        code: "pwa_race",
        short: "shortRce1",
        channel: "pwa",
        maxUses: 1,
        createdAt: T0,
      });
      const results = await Promise.all([
        invites().redeem("pwa_race", "w1", T0 + 5),
        invites().redeem("pwa_race", "w2", T0 + 5),
        invites().redeem("pwa_race", "w3", T0 + 5),
      ]);
      const winners = results.filter((r) => r.ok);
      const losers = results.filter((r) => !r.ok);
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 2);
      assert.ok(losers.every((r) => !r.ok && r.reason === "used"));
    });

    it("supports capped multi-use invites and tracks every redeemer", async () => {
      await invites().create({
        code: "pwa_multi",
        short: "shortMlt1",
        channel: "pwa",
        maxUses: 3,
        types: ["book-scan"],
        createdAt: T0,
      });

      const r1 = await invites().redeem("pwa_multi", "w1", T0 + 1);
      assert.equal(r1.ok, true);
      if (r1.ok) assert.equal(r1.invite.status, "unused");

      // w1 again does not consume another slot.
      const r1b = await invites().redeem("pwa_multi", "w1", T0 + 2);
      assert.equal(r1b.ok, true);
      if (r1b.ok) {
        assert.equal(r1b.alreadyRedeemed, true);
        assert.equal(r1b.invite.useCount, 1);
      }

      const r2 = await invites().redeem("pwa_multi", "w2", T0 + 3);
      assert.equal(r2.ok, true);
      if (r2.ok) assert.equal(r2.invite.status, "unused");

      const r3 = await invites().redeem("pwa_multi", "w3", T0 + 4);
      assert.equal(r3.ok, true);
      if (r3.ok) {
        assert.equal(r3.invite.status, "used");
        assert.equal(r3.invite.useCount, 3);
        assert.equal(r3.invite.usedBy, "w1");
        assert.deepEqual(
          r3.invite.redeemers.map((u) => u.actor),
          ["w1", "w2", "w3"],
        );
      }

      const r4 = await invites().redeem("pwa_multi", "w4", T0 + 5);
      assert.deepEqual(r4, { ok: false, reason: "used" });
    });

    it("computes expired status and rejects expired redemptions", async () => {
      await invites().create({
        code: "pwa_exp",
        short: "shortExp1",
        channel: "pwa",
        maxUses: 1,
        createdAt: T0,
        expiresAt: T0 + 1000,
      });

      assert.equal((await invites().get("pwa_exp", T0 + 999))?.status, "unused");
      assert.equal((await invites().get("pwa_exp", T0 + 1000))?.status, "expired");
      assert.deepEqual(await invites().redeem("pwa_exp", "w1", T0 + 1000), { ok: false, reason: "expired" });
    });

    it("supports staff revocation for unused and partially used invites, refuses revoking fully used ones", async () => {
      await invites().create({
        code: "pwa_rev",
        short: "shortRev1",
        channel: "pwa",
        maxUses: 2,
        createdAt: T0,
      });

      // Partial use, then revoke.
      await invites().redeem("pwa_rev", "w1", T0 + 10);
      const rev = await invites().revoke("pwa_rev", "admin-1", T0 + 20);
      assert.equal(rev.ok, true);
      if (!rev.ok) throw new Error("unreachable");
      assert.equal(rev.invite.status, "revoked");
      assert.equal(rev.invite.revokedAt, T0 + 20);
      assert.equal(rev.invite.revokedBy, "admin-1");

      // Idempotent second revoke.
      const rev2 = await invites().revoke("pwa_rev", "admin-2", T0 + 30);
      assert.equal(rev2.ok, true);
      if (rev2.ok) assert.equal(rev2.invite.revokedAt, T0 + 20);

      // New worker is rejected; existing redeemer still idempotent.
      assert.deepEqual(await invites().redeem("pwa_rev", "w2", T0 + 40), { ok: false, reason: "revoked" });
      const again = await invites().redeem("pwa_rev", "w1", T0 + 40);
      assert.equal(again.ok, true);

      // Fully used invite cannot be revoked.
      await invites().create({
        code: "pwa_done",
        short: "shortDon1",
        channel: "pwa",
        maxUses: 1,
        createdAt: T0,
      });
      await invites().redeem("pwa_done", "w1", T0 + 10);
      assert.deepEqual(await invites().revoke("pwa_done", "admin-1", T0 + 20), { ok: false, reason: "already_used" });
      assert.deepEqual(await invites().revoke("pwa_none", "admin-1", T0 + 20), { ok: false, reason: "not_found" });
    });

    if (impl === "SQLite") {
      it("persists invites and redemptions across reopen", async () => {
        await invites().create({
          code: "pwa_persist",
          short: "shortPrs1",
          channel: "pwa",
          maxUses: 2,
          types: ["book-scan"],
          createdBy: "admin-1",
          createdAt: T0,
          expiresAt: T0 + 86_400_000,
          label: "Persist",
          lang: "en",
          domain: "tasks.stakwork.com",
        });
        await invites().redeem("pwa_persist", "w1", T0 + 50);
        await stores.close();

        stores = await openTaskStores({ dataDir: dir });
        const loaded = await invites().get("pwa_persist", T0 + 100);
        assert.ok(loaded);
        assert.equal(loaded.status, "unused");
        assert.equal(loaded.useCount, 1);
        assert.equal(loaded.usedBy, "w1");
        assert.equal(loaded.domain, "tasks.stakwork.com");
        assert.deepEqual(loaded.redeemers, [{ actor: "w1", usedAt: T0 + 50 }]);
      });
    }
  });
}
