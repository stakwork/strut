import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { LedgerError, openLedger, type LedgerStore } from "./ledger.js";
import { MemoryLedgerStore } from "./ledger-memory.js";
import { chargeSplit, holdRefusal, ownerProblem } from "./accounts.js";

/**
 * Owner accounts (src/payments/accounts.ts): one suite over the SQLite file
 * and the memory twin. Money set aside when a task is made, charged with the
 * booking that pays its worker, released when it is no longer needed,
 * refunded with a take-back.
 */

const T0 = Date.parse("2026-12-05T12:00:00Z");
const HOUR = 3_600_000;
const sats = (n: number) => n * 1000;

const impls: Array<{ name: string; open: (dir: string) => Promise<LedgerStore> }> = [
  { name: "sqlite", open: (dir) => openLedger({ dataDir: dir }) },
  { name: "memory", open: async () => new MemoryLedgerStore() },
];

describe("account rules", () => {
  it("an owner id is a slug", () => {
    // A customer's is the member's own id: Stadeum's `<email name>-<cuid>`, up to 65.
    for (const ok of ["acme", "a", "acme-co", "a.b_c", "x1", `${"a".repeat(39)}-cm4x7k2q90000abcdefghijklm`, "a".repeat(128)]) assert.equal(ownerProblem(ok), undefined, ok);
    for (const bad of ["", "Acme", "acme/x", "-acme", "acme-", "a".repeat(129), "p256:abc", 7]) assert.ok(ownerProblem(bad), String(bad));
  });
  it("a charge takes the hold first, then what is free; the rest is short", () => {
    assert.deepEqual(chargeSplit({ msat: 100, leftMsat: 100, freeMsat: 0 }), { fromHold: 100, fromFree: 0, short: 0 });
    assert.deepEqual(chargeSplit({ msat: 150, leftMsat: 100, freeMsat: 30 }), { fromHold: 100, fromFree: 30, short: 20 });
    assert.deepEqual(chargeSplit({ msat: 50, leftMsat: 0, freeMsat: 80 }), { fromHold: 0, fromFree: 50, short: 0 });
  });
  it("a hold is refused over the type's budget, then over what is free", () => {
    assert.deepEqual(holdRefusal({ msat: 100, freeMsat: 50, budgetMsat: 1000, typeUsedMsat: 0 }), { reason: "short" });
    assert.deepEqual(holdRefusal({ msat: 100, freeMsat: 500, budgetMsat: 250, typeUsedMsat: 200 }), { reason: "over_budget", budgetLeftMsat: 50 });
    assert.equal(holdRefusal({ msat: 100, freeMsat: 100, typeUsedMsat: 9e9 }), undefined);
  });
});

for (const impl of impls) {
  describe(`owner accounts: ${impl.name}`, () => {
    let dir: string;
    let store: LedgerStore;
    beforeEach(async () => {
      dir = join(tmpdir(), `strut-accounts-${randomUUID()}`);
      await mkdir(dir, { recursive: true });
      store = await impl.open(dir);
    });
    afterEach(async () => {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    });

    const funded = async (owner: string, s: number) => {
      await store.openAccount({ owner, actor: "admin", at: T0 });
      const r = await store.accountCredit({ owner, kind: "deposit", msat: sats(s), key: `seed-${owner}`, actor: "admin", at: T0 });
      assert.ok(r.ok);
    };
    const book = (o: { lease: string; task: string; owner?: string; msat?: number; worker?: string; type?: string }) =>
      store.pay({
        lease: o.lease,
        task: o.task,
        worker: o.worker ?? "w1",
        type: o.type ?? "acme/label",
        msat: o.msat ?? sats(100),
        at: T0 + HOUR,
        releases: T0 + 25 * HOUR,
        ...(o.owner ? { owner: o.owner } : {}),
      });

    it("opens an account once, empty, and lists it", async () => {
      const a = await store.openAccount({ owner: "acme", actor: "admin", at: T0 });
      assert.deepEqual([a.paidMsat, a.spentMsat, a.heldMsat, a.freeMsat, a.createdBy], [0, 0, 0, 0, "admin"]);
      await store.openAccount({ owner: "acme", actor: "someone-else", at: T0 + 1 });
      assert.equal((await store.account("acme"))!.createdBy, "admin", "opening again changes nothing");
      assert.deepEqual((await store.accounts()).map((x) => x.owner), ["acme"]);
      assert.equal(await store.account("nobody"), undefined);
      await assert.rejects(store.openAccount({ owner: "Not An Owner" }), RangeError);
    });

    it("a deposit by hand and an adjustment, once per key; a − adjustment never overdraws", async () => {
      await funded("acme", 1000);
      const again = await store.accountCredit({ owner: "acme", kind: "deposit", msat: sats(1000), key: "seed-acme", at: T0 });
      assert.ok(again.ok && again.existing, "the same key writes nothing");
      assert.equal((await store.account("acme"))!.freeMsat, sats(1000));
      const debit = await store.accountCredit({ owner: "acme", kind: "adjustment", msat: -sats(300), key: "fix-1", why: "refunded by card", at: T0 });
      assert.ok(debit.ok);
      assert.equal(debit.account.freeMsat, sats(700));
      const over = await store.accountCredit({ owner: "acme", kind: "adjustment", msat: -sats(701), key: "fix-2", at: T0 });
      assert.deepEqual([over.ok, !over.ok && over.reason], [false, "short"]);
      await assert.rejects(store.accountCredit({ owner: "ghost", kind: "deposit", msat: 1, key: "k" }), (e: unknown) => e instanceof LedgerError && e.code === "unknown_account");
      const kinds = (await store.accountEntries("acme")).map((e) => [e.kind, e.msat]);
      assert.deepEqual(kinds, [["adjustment", -sats(300)], ["deposit", sats(1000)]], "newest first");
    });

    it("sets pay aside, charges it with the booking, releases what is not needed", async () => {
      await funded("acme", 1000);
      const h = await store.accountHold({ owner: "acme", task: "t1", type: "acme/label", msat: sats(300), at: T0 });
      assert.ok(h.ok && !h.existing);
      const again = await store.accountHold({ owner: "acme", task: "t1", type: "acme/label", msat: sats(300), at: T0 });
      assert.ok(again.ok && again.existing, "a task sets aside once");
      let a = (await store.account("acme"))!;
      assert.deepEqual([a.heldMsat, a.freeMsat], [sats(300), sats(700)]);

      const paid = await book({ lease: "l1", task: "t1", owner: "acme" });
      assert.deepEqual(paid.charge, { owner: "acme", msat: sats(100), shortMsat: 0 });
      assert.equal((await store.accountHoldOf("t1"))!.leftMsat, sats(200));
      a = (await store.account("acme"))!;
      assert.deepEqual([a.heldMsat, a.spentMsat, a.freeMsat], [sats(200), sats(100), sats(700)], "the charge came from the hold");
      const twice = await book({ lease: "l1", task: "t1", owner: "acme" });
      assert.ok(twice.existing && !twice.charge, "a booking is charged once");

      // Two copies were not needed: what is left goes back.
      assert.equal(await store.accountRelease({ task: "t1", at: T0 + 2 * HOUR }), sats(200));
      assert.equal(await store.accountRelease({ task: "t1", at: T0 + 2 * HOUR }), 0, "nothing is released twice");
      a = (await store.account("acme"))!;
      assert.deepEqual([a.heldMsat, a.spentMsat, a.freeMsat], [0, sats(100), sats(900)]);
      assert.deepEqual(await store.accountHolds(), [], "nothing left set aside");
      // The worker is owed what the owner was charged.
      assert.equal((await store.owedToWorkers({ now: T0 + 2 * HOUR })).owedMsat, sats(100));
      assert.deepEqual(await store.owedToOwners(), { owedMsat: sats(900), heldMsat: 0, accounts: 1 });
    });

    it("keeps what a task may still be charged when it releases", async () => {
      await funded("acme", 1000);
      await store.accountHold({ owner: "acme", task: "t1", type: "acme/label", msat: sats(300), at: T0 });
      assert.equal(await store.accountRelease({ task: "t1", keepMsat: sats(100), at: T0 }), sats(200));
      assert.equal((await store.accountHoldOf("t1"))!.leftMsat, sats(100));
      assert.deepEqual((await store.accountHolds()).map((h) => h.task), ["t1"]);
    });

    it("refuses a hold over what is free or over the type's budget, and writes nothing", async () => {
      await funded("acme", 250);
      const short = await store.accountHold({ owner: "acme", task: "t1", type: "acme/label", msat: sats(300), at: T0 });
      assert.deepEqual(short, { ok: false, reason: "short", freeMsat: sats(250) });
      assert.ok((await store.accountHold({ owner: "acme", task: "t2", type: "acme/label", msat: sats(100), budgetMsat: sats(150), at: T0 })).ok);
      const over = await store.accountHold({ owner: "acme", task: "t3", type: "acme/label", msat: sats(100), budgetMsat: sats(150), at: T0 });
      assert.deepEqual(over, { ok: false, reason: "over_budget", freeMsat: sats(150), budgetLeftMsat: sats(50) });
      assert.ok((await store.accountHold({ owner: "acme", task: "t4", type: "acme/other", msat: sats(100), budgetMsat: sats(150), at: T0 })).ok, "a budget is one type's");
      assert.equal(await store.accountHoldOf("t1"), undefined);
      assert.equal((await store.account("acme"))!.heldMsat, sats(200));
      await assert.rejects(store.accountHold({ owner: "ghost", task: "t9", type: "x", msat: 1, at: T0 }), (e: unknown) => e instanceof LedgerError && e.code === "unknown_account");
    });

    it("many tasks against one balance never set aside more than it holds", async () => {
      await funded("acme", 1000);
      const results = await Promise.all(Array.from({ length: 25 }, (_, i) => store.accountHold({ owner: "acme", task: `t${i}`, type: "acme/label", msat: sats(100), at: T0 })));
      assert.equal(results.filter((r) => r.ok).length, 10);
      const a = (await store.account("acme"))!;
      assert.deepEqual([a.heldMsat, a.freeMsat], [sats(1000), 0]);
    });

    it("charges what is free past the hold, and the rest is the house's", async () => {
      await funded("acme", 120);
      await store.accountHold({ owner: "acme", task: "t1", type: "acme/label", msat: sats(100), at: T0 });
      // The type's pay rose to 150 after the task was made.
      const paid = await book({ lease: "l1", task: "t1", owner: "acme", msat: sats(150) });
      assert.deepEqual(paid.charge, { owner: "acme", msat: sats(120), shortMsat: sats(30) });
      const a = (await store.account("acme"))!;
      assert.deepEqual([a.heldMsat, a.spentMsat, a.freeMsat], [0, sats(120), 0]);
      assert.equal((await store.accountEntries("acme"))[0]!.shortMsat, sats(30));
    });

    it("a take-back refunds the owner, and a restore charges it again", async () => {
      await funded("acme", 1000);
      await store.accountHold({ owner: "acme", task: "t1", type: "acme/label", msat: sats(100), at: T0 });
      await book({ lease: "l1", task: "t1", owner: "acme" });
      const taken = await store.takeBack({ lease: "l1", why: "a blurry photo", by: "staff", at: T0 + 2 * HOUR });
      assert.equal(taken.result, "taken");
      assert.deepEqual(taken.refund, { owner: "acme", msat: sats(100) });
      assert.equal((await store.account("acme"))!.freeMsat, sats(1000));
      const again = await store.takeBack({ lease: "l1", why: "again", at: T0 + 2 * HOUR });
      assert.equal(again.refund, undefined, "refunded once");
      const restored = await store.restore({ lease: "l1", by: "staff", at: T0 + 3 * HOUR });
      assert.equal(restored.result, "restored");
      assert.deepEqual(restored.charge, { owner: "acme", msat: sats(100), shortMsat: 0 });
      assert.equal((await store.account("acme"))!.freeMsat, sats(900));
      const kinds = (await store.accountEntries("acme")).map((e) => e.kind);
      assert.deepEqual(kinds, ["charge", "refund", "charge", "hold", "deposit"]);
    });

    it("a booking with no owner charges no account (the house pays)", async () => {
      await funded("acme", 100);
      const paid = await book({ lease: "l1", task: "t1" });
      assert.equal(paid.charge, undefined);
      assert.equal((await store.account("acme"))!.freeMsat, sats(100));
      assert.equal((await store.takeBack({ lease: "l1", why: "no", at: T0 + 2 * HOUR })).refund, undefined);
    });

    it("an adjustment on an owner's type is charged to it, or refused when it is short", async () => {
      await funded("acme", 100);
      const r = await store.adjust({ key: "adj-1", worker: "w1", kind: "bonus", type: "acme/label", msat: sats(60), at: T0, owner: "acme" });
      assert.equal(r.row.owner, "acme");
      assert.equal((await store.account("acme"))!.freeMsat, sats(40));
      await assert.rejects(
        store.adjust({ key: "adj-2", worker: "w1", kind: "bonus", type: "acme/label", msat: sats(60), at: T0, owner: "acme" }),
        (e: unknown) => e instanceof LedgerError && e.code === "insufficient_funds",
      );
      assert.equal((await store.payeeBalance("w1", { now: T0 })).totalMsat, sats(60), "the refused one paid the worker nothing");
      const repeat = await store.adjust({ key: "adj-1", worker: "w1", kind: "bonus", type: "acme/label", msat: sats(60), at: T0, owner: "acme" });
      assert.ok(repeat.existing);
      assert.equal((await store.account("acme"))!.freeMsat, sats(40), "charged once");
    });

    it("a Lightning deposit for an owner is one wallet row and one account entry", async () => {
      await store.openAccount({ owner: "acme", at: T0 });
      const d = await store.deposit({ msat: sats(5000), paymentHash: "ab".repeat(32), actor: "acme-admin", owner: "acme", at: T0 });
      assert.equal(d.owner, "acme");
      await store.deposit({ msat: sats(5000), paymentHash: "ab".repeat(32), actor: "acme-admin", owner: "acme", at: T0 });
      assert.equal((await store.account("acme"))!.paidMsat, sats(5000), "a payment hash credits once");
      assert.equal((await store.depositOf("ab".repeat(32)))!.owner, "acme");
      assert.deepEqual((await store.deposited()).map((r) => r.msat), [sats(5000)], "the books count it as sats in");
      const e = (await store.accountEntries("acme"))[0]!;
      assert.deepEqual([e.kind, e.msat, e.key], ["deposit", sats(5000), "ab".repeat(32)]);
      await assert.rejects(store.deposit({ msat: 1000, paymentHash: "cd".repeat(32), owner: "ghost", at: T0 }), (x: unknown) => x instanceof LedgerError && x.code === "unknown_account");
      assert.equal(await store.depositOf("cd".repeat(32)), undefined, "nothing written for an unknown account");
    });

    it("a booking for an unknown account writes nothing", async () => {
      await assert.rejects(book({ lease: "l1", task: "t1", owner: "ghost" }), (e: unknown) => e instanceof LedgerError && e.code === "unknown_account");
      assert.equal(await store.payOf("l1"), undefined);
    });
  });
}
