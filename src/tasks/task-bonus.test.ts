import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTasks, memoryTaskStores, openTaskStores, tasksPath, TaskError, type TaskErrorCode, type TasksService, type WorkerTask } from "./tasks.js";
import { MemoryLedgerStore } from "../payments/ledger-memory.js";
import { RunController } from "../run-control.js";

/**
 * Bonuses: sats given to a worker beside their answers' pay — on a group's
 * "Mark all OK", on a type's (of one worker), or on their own. Each is its
 * own ledger entry, held as pay is, in the balance and the type's spend
 * (over its budget it is still given), in the numbers and in the worker's
 * history without its note. One suite over the SQLite file and the memory
 * twin, through the service; the routes and steps are in
 * src/apps/workers.test.ts.
 */

const T0 = Date.parse("2026-12-04T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const SAT = 1000;
const NONE = { type: "object", properties: {} };

const refused = (code: TaskErrorCode, re?: RegExp) => (e: unknown) => e instanceof TaskError && e.code === code && (!re || re.test(e.message));

for (const impl of ["SQLite", "memory"] as const) {
  describe(`bonuses: ${impl}`, () => {
    let dir: string;
    let clock: number;
    let svc: TasksService;
    let ledger: MemoryLedgerStore;
    const tasks = () => svc.capability;
    const here = new RunController("r1", "scan").forUnit();

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-task-bonus-"));
      clock = T0;
      ledger = new MemoryLedgerStore();
      svc = createTasks({
        ...(impl === "SQLite" ? { open: () => openTaskStores({ dataDir: dir }), exists: () => existsSync(tasksPath(dir)) } : { open: async () => memoryTaskStores() }),
        now: () => clock,
        ledger: async () => ledger,
        ledgerIfAny: async () => ledger,
        principal: "client",
      });
      await tasks().setType("page", { app: "scanner", answer: NONE, open: false, paySats: 4, holdHours: 72 }, "staff");
      await tasks().setType("label", { app: "scanner", answer: NONE, open: false, paySats: 2 }, "staff");
      for (const w of ["ann", "bob"]) for (const t of ["page", "label"]) await tasks().grant(w, t, "staff");
    });
    afterEach(async () => {
      await svc.close();
      await rm(dir, { recursive: true, force: true });
    });

    let n = 0;
    /** One task of `type` answered by `worker`, then put in `group`. */
    const page = async (worker: string, group: string | undefined, type = "page") => {
      const t = (await tasks().ensure({ type, workflow: "scan", runId: "r1", path: `scan/ask#${n++}` })).task;
      const l = (await tasks().next(worker, { app: "scanner", type })) as WorkerTask;
      clock += MIN;
      await tasks().submit(worker, { lease: l.lease, answer: {} });
      if (group !== undefined) await tasks().reply({ task: t.id, group }, { control: here });
      return { task: t.id, lease: l.lease };
    };
    const total = async (w: string) => (await ledger.payeeBalance(w, { now: clock })).totalMsat;

    it("a group's Mark all OK with a 10 % bonus: previewed first, then the balance is the pay plus 10 %, and the numbers count it as spent", async () => {
      const a1 = await page("ann", "Book");
      await page("ann", "Book");
      await page("ann", "Book");
      await page("bob", "Book");
      // One of ann's marked ok before: this approval does not mark it, so its pay is no part of her percentage.
      await svc.review({ task: a1.task, verdict: "ok", by: "ada" });

      const preview = await svc.reviewGroup({ group: "Book", verdict: "ok", bonus: { percent: 10 }, preview: true, by: "ada" });
      assert.deepEqual(preview, {
        reviewed: 0,
        more: false,
        preview: {
          answers: 3,
          workers: [
            { worker: "ann", answers: 2, payMsat: 8 * SAT, bonusMsat: 800 },
            { worker: "bob", answers: 1, payMsat: 4 * SAT, bonusMsat: 400 },
          ],
          totalPayMsat: 12 * SAT,
          totalBonusMsat: 1200,
        },
      });
      assert.equal((await svc.bonuses()).length, 0, "a preview writes nothing");
      assert.equal((await tasks().groups!({ type: "page" }))[0]!.unreviewed, 3, "and marks nothing");

      const done = await svc.reviewGroup({ group: "Book", verdict: "ok", bonus: { percent: 10 }, bonusWhy: "sorry about the upload bug", by: "ada" });
      assert.equal(done.reviewed, 3);
      assert.deepEqual(done.bonuses!.map((b) => [b.worker, b.msat]), [["ann", 800], ["bob", 400]]);
      assert.equal(await total("ann"), 12 * SAT + 800, "three pages' pay and 10 % of the two this marked");
      assert.equal(await total("bob"), 4 * SAT + 400);
      const given = await svc.bonuses({ group: "Book" });
      assert.deepEqual(given.map((b) => [b.worker, b.type, b.why, b.by, b.releases]), [
        ["bob", "page", "sorry about the upload bug", "ada", clock + 72 * HOUR],
        ["ann", "page", "sorry about the upload bug", "ada", clock + 72 * HOUR],
      ], "held for the type's hold, with the note for staff");

      const [nums] = await tasks().numbers!({ type: "page" });
      assert.equal(nums!.spentSats, 16 + 1.2, "spent: the pay and the bonuses");
      assert.equal(nums!.bonusSats, 1.2);
      assert.deepEqual(nums!.workers.map((w) => [w.worker, w.earnedSats, w.bonusSats]), [["ann", 12, 0.8], ["bob", 4, 0.4]]);

      // A later rejection takes the answer's pay back, never the bonus.
      await svc.review({ task: a1.task, verdict: "rejected", why: "blurry", by: "ada" });
      assert.equal(await total("ann"), 8 * SAT + 800);
    });

    it("a percentage counts only the answers this approval marks ok, never those ok'd before: a second bonus never pays twice", async () => {
      // A group approved with 10 %, then a new answer in it approved with 10 % again.
      await page("ann", "Book");
      await page("ann", "Book");
      const first = await svc.reviewGroup({ group: "Book", verdict: "ok", bonus: { percent: 10 }, by: "ada" });
      assert.deepEqual(first.bonuses!.map((b) => [b.worker, b.msat]), [["ann", 800]]);
      await page("ann", "Book");
      const preview = await svc.reviewGroup({ group: "Book", verdict: "ok", bonus: { percent: 10 }, preview: true });
      assert.deepEqual(preview.preview!.workers, [{ worker: "ann", answers: 1, payMsat: 4 * SAT, bonusMsat: 400 }]);
      const second = await svc.reviewGroup({ group: "Book", verdict: "ok", bonus: { percent: 10 }, by: "ada" });
      assert.deepEqual(second.bonuses!.map((b) => [b.worker, b.msat]), [["ann", 400]], "10 % of the one answer it marked");
      assert.equal(await total("ann"), 12 * SAT + 800 + 400);

      // A type's approval alike: an answer ok'd one by one before is not counted.
      const one = await page("bob", undefined);
      await page("bob", undefined);
      await svc.review({ task: one.task, verdict: "ok", by: "ada" });
      const all = await svc.reviewAll({ type: "page", worker: "bob", verdict: "ok", bonus: { percent: 10 }, by: "ada" });
      assert.equal(all.reviewed, 1);
      assert.deepEqual(all.bonuses!.map((b) => [b.worker, b.msat]), [["bob", 400]]);
    });

    it("fixed sats are given once per worker for each approval, however many tasks", async () => {
      for (let i = 0; i < 3; i++) await page("ann", "Book");
      await page("bob", "Book");
      const out = await svc.reviewGroup({ group: "Book", verdict: "ok", bonus: { sats: 50 }, by: "ada" });
      assert.deepEqual(out.bonuses!.map((b) => [b.worker, b.msat]).sort(), [["ann", 50 * SAT], ["bob", 50 * SAT]]);
      assert.equal(await total("ann"), 12 * SAT + 50 * SAT);
      // Nothing left to mark: no second bonus.
      assert.deepEqual(await svc.reviewGroup({ group: "Book", verdict: "ok", bonus: { sats: 50 }, by: "ada" }), { reviewed: 0, more: false });
      assert.equal((await svc.bonuses()).length, 2);
    });

    it("a bonus comes with ok alone, a whole percentage or sats, under one type, at most a bonus's cap", async () => {
      await page("ann", "Book");
      await page("ann", "Book", "label");
      await assert.rejects(svc.reviewGroup({ group: "Book", verdict: "rejected", why: "bad", bonus: { sats: 5 } }), refused("bad_request", /with ok/));
      await assert.rejects(svc.reviewGroup({ group: "Book", verdict: "ok", bonusWhy: "a note" }), refused("bad_request", /give a bonus/));
      for (const bad of [{ percent: 0 }, { percent: 1.5 }, { percent: 1001 }, { sats: 0 }, { sats: -1 }, { sats: 2_000_000 }, {}, { percent: 5, sats: 5 }]) {
        await assert.rejects(svc.reviewGroup({ group: "Book", verdict: "ok", bonus: bad as never }), refused("bad_request", /bonus/), JSON.stringify(bad));
      }
      await assert.rejects(svc.reviewGroup({ group: "Book", verdict: "ok", bonus: { sats: 5 } }), refused("bad_request", /one task type/));
      assert.equal((await tasks().groups!())[0]!.unreviewed, 1, "a refused approval marks nothing");
      const ok = await svc.reviewGroup({ group: "Book", type: "label", verdict: "ok", bonus: { sats: 5 } });
      assert.deepEqual([ok.reviewed, ok.bonuses!.length], [1, 1]);
    });

    it("a type's Mark all OK, narrowed to one worker, with a bonus of the answers it marks", async () => {
      await page("ann", undefined);
      await page("bob", undefined);
      await page("bob", "Book");
      await assert.rejects(svc.reviewAll({ type: "nope", verdict: "ok" }), refused("unknown_type"));
      const preview = await svc.reviewAll({ type: "page", worker: "bob", verdict: "ok", bonus: { percent: 50 }, preview: true });
      assert.deepEqual(preview.preview!.workers, [{ worker: "bob", answers: 2, payMsat: 8 * SAT, bonusMsat: 4 * SAT }]);
      const out = await svc.reviewAll({ type: "page", worker: "bob", verdict: "ok", bonus: { percent: 50 }, by: "ada" });
      assert.equal(out.reviewed, 2);
      assert.equal(await total("bob"), 8 * SAT + 4 * SAT);
      assert.equal((await svc.bonuses({ worker: "bob" }))[0]!.group, undefined, "a type's approval names no group");
      assert.equal((await tasks().list({ type: "page", review: "none" })).length, 1, "ann's answer waits");
      assert.deepEqual(await svc.reviewAll({ type: "page", verdict: "ok" }), { reviewed: 1, more: false });
    });

    it("a bonus with no approval: given once per key, over the budget all the same, which then hands out no more work; taken back inside its hold", async () => {
      await tasks().setType("page", { app: "scanner", answer: NONE, open: false, paySats: 4, holdHours: 72, limits: { budgetSats: 10 } }, "staff");
      await page("ann", undefined);
      await assert.rejects(svc.giveBonus({ worker: "zed", type: "page", sats: 5 }), refused("unknown_worker"));
      await assert.rejects(svc.giveBonus({ worker: "ann", type: "nope", sats: 5 }), refused("unknown_type"));
      await assert.rejects(svc.giveBonus({ worker: "ann", type: "page", sats: 0 }), refused("bad_request"));

      const preview = await svc.reviewAll({ type: "page", verdict: "ok", bonus: { sats: 20 }, preview: true });
      assert.equal(preview.preview!.budgetLeftMsat, 10 * SAT - 4 * SAT - 20 * SAT, "over the budget: a warning, never a refusal");

      const { bonus } = await svc.giveBonus({ worker: "ann", type: "page", sats: 20, why: "lost uploads", group: "Book", key: "k1", by: "ada" });
      assert.deepEqual([bonus.msat, bonus.why, bonus.group, bonus.by], [20 * SAT, "lost uploads", "Book", "ada"]);
      assert.equal((await svc.giveBonus({ worker: "ann", type: "page", sats: 20, key: "k1" })).bonus.id, bonus.id, "the same key gives it once");
      assert.equal(await total("ann"), 24 * SAT);
      const [nums] = await tasks().numbers!({ type: "page" });
      assert.deepEqual([nums!.spentSats, nums!.bonusSats], [24, 20]);

      // The budget is used: no more of this work is handed out.
      await tasks().ensure({ type: "page", workflow: "scan", runId: "r1", path: "scan/ask#more" });
      await assert.rejects(tasks().next("bob", { app: "scanner", type: "page" }), refused("limit_reached", /used its budget/), "no task once the bonus used the budget");

      clock += HOUR;
      assert.equal((await svc.takeBackBonus({ id: bonus.id, why: "a slip", by: "ada" })).result, "taken");
      assert.equal(await total("ann"), 4 * SAT);
      assert.equal((await tasks().numbers!({ type: "page" }))[0]!.bonusSats, 0);
      assert.equal((await svc.takeBackBonus({ id: "nope", why: "x" })).result, "none");
    });

    it("the worker's history shows each bonus's amount and hold, never its note nor who gave it", async () => {
      await page("ann", "Book");
      await svc.reviewGroup({ group: "Book", verdict: "ok", bonus: { sats: 7 }, bonusWhy: "for admins only", by: "ada" });
      const h = await tasks().history!("ann", { app: "scanner" });
      assert.equal(h.bonuses!.length, 1);
      const b = h.bonuses![0]!;
      assert.deepEqual({ ...b, id: "x" }, { id: "x", type: "page", group: "Book", msat: 7 * SAT, at: clock, releases: clock + 72 * HOUR });
      assert.ok(!JSON.stringify(h).includes("for admins only"), "the note stays with staff");
      assert.ok(!JSON.stringify(h.bonuses).includes("ada"));
      assert.deepEqual((await tasks().history!("ann", { app: "scanner", group: "Book" })).bonuses!.length, 1, "a group's read has its bonuses");
      assert.equal((await tasks().history!("bob", { app: "scanner" })).bonuses, undefined, "none: absent");
    });
  });
}
