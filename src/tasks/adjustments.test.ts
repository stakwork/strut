import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTasks, memoryTaskStores, openTaskStores, tasksPath, TaskError, type TasksService, type WorkerTask } from "./tasks.js";
import { ledgerPath, openLedger, type LedgerStore } from "../payments/ledger.js";
import { MemoryLedgerStore } from "../payments/ledger-memory.js";
import { RunController } from "../run-control.js";

/**
 * Adjustments: sats beside an answer's pay (kind "bonus" by default), on a
 * group's Mark all OK or on its own. Paid at once, in the balance, the
 * type's spend and budget, and `numbers()`'s adjustmentSats. One suite over the
 * SQLite files and the memory twins; the routes and steps are in
 * src/apps/workers.test.ts.
 */

const SAT = 1000;
const NONE = { type: "object", properties: {} };
const refused = (re: RegExp) => (e: unknown) => e instanceof TaskError && e.code === "bad_request" && re.test(e.message);

for (const impl of ["SQLite", "memory"] as const) {
  describe(`adjustments: ${impl}`, () => {
    let dir: string;
    let clock = Date.parse("2026-12-04T12:00:00Z");
    let svc: TasksService;
    let ledger: LedgerStore;
    const tasks = () => svc.capability;
    const here = new RunController("r1", "scan").forUnit();

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-adjustments-"));
      ledger = impl === "SQLite" ? await openLedger({ dataDir: dir }) : new MemoryLedgerStore();
      svc = createTasks({
        ...(impl === "SQLite" ? { open: () => openTaskStores({ dataDir: dir }), exists: () => existsSync(tasksPath(dir)) } : { open: async () => memoryTaskStores() }),
        now: () => clock,
        ledger: async () => ledger,
        ledgerIfAny: async () => ledger,
        principal: "client",
      });
      // A hold on pay: an adjustment is withdrawable at once all the same.
      await tasks().setType("page", { app: "scanner", answer: NONE, open: false, paySats: 4, holdHours: 72 }, "staff");
      await tasks().setType("label", { app: "scanner", answer: NONE, open: false, paySats: 2 }, "staff");
      for (const w of ["ann", "bob"]) for (const t of ["page", "label"]) await tasks().grant(w, t, "staff");
    });
    afterEach(async () => {
      await svc.close();
      await ledger.close();
      await rm(dir, { recursive: true, force: true });
    });

    let n = 0;
    /** One task of `type` answered by `worker`, in `group`. */
    const answer = async (worker: string, group: string, type = "page") => {
      const t = (await tasks().ensure({ type, workflow: "scan", runId: "r1", path: `scan/ask#${n++}` })).task;
      const l = (await tasks().next(worker, { app: "scanner", type })) as WorkerTask;
      clock += 60_000;
      await tasks().submit(worker, { lease: l.lease, answer: {} });
      await tasks().reply({ task: t.id, group }, { control: here });
      return t.id;
    };
    const balance = (w: string) => ledger.payeeBalance(w, { now: clock });

    it("a group approved with 10 % raises each balance at once by pay + 10 % of the answers it marks, and numbers() counts it as spent and as adjustment", async () => {
      const first = await answer("ann", "Book");
      await answer("ann", "Book");
      await answer("ann", "Book");
      await answer("bob", "Book");
      await svc.review({ task: first, verdict: "ok", by: "ada" }); // ok'd before: no part of her 10 %
      const done = await svc.reviewGroup({ group: "Book", verdict: "ok", adjustment: { percent: 10 }, adjustmentWhy: "sorry about the upload bug", key: "k1", by: "ada" });
      assert.deepEqual(done, { reviewed: 3, more: false, adjustments: [{ worker: "ann", msat: 800 }, { worker: "bob", msat: 400 }] });
      const bob = await balance("bob");
      assert.deepEqual([bob.totalMsat, bob.withdrawableMsat], [4400, 400], "the pay held, the adjustment not");
      assert.equal((await balance("ann")).totalMsat, 12 * SAT + 800);
      const [nums] = await tasks().numbers!({ type: "page" });
      assert.deepEqual([nums!.spentSats, nums!.adjustmentSats], [17.2, 1.2]);
      // The same key again pays nothing more.
      await answer("bob", "Book");
      await svc.reviewGroup({ group: "Book", verdict: "ok", adjustment: { percent: 10 }, key: "k1", by: "ada" });
      assert.equal((await balance("bob")).totalMsat, 8 * SAT + 400);
    });

    it("sats are paid once per worker; an adjustment comes with ok alone and under one task type", async () => {
      await answer("ann", "Box");
      await answer("ann", "Box");
      await assert.rejects(svc.reviewGroup({ group: "Box", verdict: "rejected", why: "x", adjustment: { sats: 5 } }), refused(/comes with ok/));
      await assert.rejects(svc.reviewGroup({ group: "Box", verdict: "ok", adjustment: { percent: 2.5 } }), refused(/percent/));
      const done = await svc.reviewGroup({ group: "Box", verdict: "ok", adjustment: { sats: 5 } });
      assert.deepEqual(done.adjustments, [{ worker: "ann", msat: 5 * SAT }]);
      await answer("bob", "Mixed");
      await answer("bob", "Mixed", "label");
      await assert.rejects(svc.reviewGroup({ group: "Mixed", verdict: "ok", adjustment: { sats: 5 } }), refused(/one task type/));
      assert.equal((await tasks().groups!({ type: "page" })).find((g) => g.group === "Mixed")!.unreviewed, 1, "refused before marking anything");
      assert.deepEqual((await svc.reviewGroup({ group: "Mixed", type: "label", verdict: "ok", adjustment: { sats: 1 } })).adjustments, [{ worker: "bob", msat: SAT }]);
    });

    it("adjust pays at once and counts against the type's budget", async () => {
      await tasks().setType("page", { app: "scanner", answer: NONE, open: false, paySats: 4, limits: { budgetSats: 10 } }, "staff");
      const { adjustment } = await svc.adjust({ worker: "ann", type: "page", sats: 7, why: "referral", key: "x1", by: "ada" });
      assert.deepEqual(adjustment, { key: "x1", worker: "ann", kind: "bonus", type: "page", msat: 7 * SAT, at: clock, why: "referral", by: "ada" });
      assert.equal((await balance("ann")).withdrawableMsat, 7 * SAT);
      await svc.adjust({ worker: "ann", type: "page", sats: 7, key: "x1" });
      assert.equal((await balance("ann")).totalMsat, 7 * SAT, "the same key pays once");
      await tasks().ensure({ type: "page", workflow: "scan", runId: "r1", path: `scan/ask#${n++}` });
      // 7 spent + 4 a task is over the 10 budget.
      await assert.rejects(tasks().next("bob", { app: "scanner", type: "page" }), (e: unknown) => e instanceof TaskError && e.code === "limit_reached");
      await assert.rejects(svc.adjust({ worker: "nobody", type: "page", sats: 1 }), (e: unknown) => e instanceof TaskError && e.code === "unknown_worker");
    });

    describe("a run's own (task/adjust)", () => {
      const code = (c: string, re?: RegExp) => (e: unknown) => e instanceof TaskError && e.code === c && (!re || re.test(e.message));
      /** A task of `page` that ann took and passed on, and bob answered. */
      const handedOver = async () => {
        await tasks().setType("page", { app: "scanner", answer: NONE, open: false, paySats: 4, limits: { adjustSats: 10 } }, "staff");
        const t = (await tasks().ensure({ type: "page", workflow: "scan", runId: "r1", path: `scan/ask#${n++}` })).task;
        const a = (await tasks().next("ann", { app: "scanner", type: "page" })) as WorkerTask;
        clock += 60_000;
        await tasks().skip("ann", { lease: a.lease, reason: "stuck on the curb, over to you" });
        const b = (await tasks().next("bob", { app: "scanner", type: "page" })) as WorkerTask;
        await tasks().submit("bob", { lease: b.lease, answer: {} });
        return t.id;
      };

      it("pays a worker who held the task, answered or not, at once, each kind once, under the type's adjustSats", async () => {
        const task = await handedOver();
        const pay = (worker: string, sats: number, kind?: string) => tasks().runAdjust!({ task, worker, sats, ...(kind ? { kind } : {}) }, { control: here });
        const { adjustment } = await pay("ann", 3, "time");
        assert.deepEqual(adjustment, { key: `task:${task}:ann:time`, worker: "ann", kind: "time", type: "page", msat: 3 * SAT, at: clock, by: "workflow:scan", ref: `task:${task}` });
        assert.equal((await balance("ann")).withdrawableMsat, 3 * SAT, "the one who passed it on is paid for her time, at once");
        await pay("bob", 2, "start");
        await pay("bob", 5, "time");
        await assert.rejects(pay("bob", 4), code("limit_reached", /bob was given 7 sats on task:.* already; 4 more passes the cap of 10/));
        await pay("bob", 3);
        assert.equal((await pay("bob", 1, "time")).adjustment.msat, 5 * SAT, "the same kind again answers the first");
        assert.equal((await balance("bob")).totalMsat, 4 * SAT + 10 * SAT);
        const [nums] = await tasks().numbers!({ type: "page" });
        assert.equal(nums!.adjustmentSats, 13);
      });

      it("refuses another run's task, a worker who never held it, a type without adjustSats and a bad kind", async () => {
        const task = await handedOver();
        await assert.rejects(tasks().runAdjust!({ task, worker: "ann", sats: 1 }, { control: new RunController("r2", "scan").forUnit() }), code("unknown_task"));
        await assert.rejects(tasks().runAdjust!({ task, worker: "ann", sats: 1 }, {}), code("unknown_task"), "no run at all: an app page's call");
        await assert.rejects(tasks().runAdjust!({ task, worker: "cy", sats: 1 }, { control: here }), code("unknown_worker"));
        await assert.rejects(tasks().runAdjust!({ task, worker: "ann", sats: 1, kind: "Time!" }, { control: here }), code("bad_request", /kind/));
        await assert.rejects(tasks().runAdjust!({ task, worker: "ann", sats: 0 }, { control: here }), code("bad_request"));
        // A page that does not know adjustSats keeps it; null clears it.
        await tasks().setType("page", { app: "scanner", answer: NONE, open: false, paySats: 4, limits: { budgetSats: 900 } }, "staff");
        assert.deepEqual((await tasks().types()).find((t) => t.name === "page")?.limits, { budgetSats: 900, adjustSats: 10 });
        await tasks().setType("page", { app: "scanner", answer: NONE, open: false, paySats: 4 }, "staff");
        assert.deepEqual((await tasks().types()).find((t) => t.name === "page")?.limits, { adjustSats: 10 });
        await tasks().setType("page", { app: "scanner", answer: NONE, open: false, paySats: 4, limits: { adjustSats: null } as never }, "staff");
        assert.equal((await tasks().types()).find((t) => t.name === "page")?.limits, undefined);
        await assert.rejects(tasks().runAdjust!({ task, worker: "ann", sats: 1 }, { control: here }), code("refused", /no limits.adjustSats/));
        await assert.rejects(tasks().setType("page", { app: "scanner", answer: NONE, limits: { adjustSats: 0 } }, "staff"), refused(/adjustSats/));
      });

      it("two kinds paid at once never pass the cap together", async () => {
        const task = await handedOver();
        const out = await Promise.allSettled(["start", "time", "bonus"].map((kind) => tasks().runAdjust!({ task, worker: "bob", sats: 6, kind }, { control: here })));
        assert.equal(out.filter((r) => r.status === "fulfilled").length, 1);
        assert.equal((await balance("bob")).totalMsat, 4 * SAT + 6 * SAT);
      });
    });
  });
}

describe("adjustments: a ledger file from before", () => {
  it("keeps the rows it held as extra_pay, under adjustments, still never changed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-adjustments-old-"));
    try {
      const file = ledgerPath(dir);
      mkdirSync(join(dir, "payments"), { recursive: true });
      const old = new DatabaseSync(file);
      old.exec(`create table extra_pay (key text primary key, worker text not null, kind text not null, type text not null, msat integer not null check (msat > 0), at integer not null, why text, by_actor text, ref text) strict;
        create index extra_pay_by_type on extra_pay(type, at);
        create trigger extra_pay_kept_delete before delete on extra_pay begin select raise(abort, 'extra pay is kept'); end;
        insert into extra_pay values ('k1', 'ann', 'bonus', 'page', 3000, 1, null, 'ada', null);`);
      old.close();
      const ledger = await openLedger({ dataDir: dir });
      assert.deepEqual(await ledger.adjustmentTotals(), [{ type: "page", kind: "bonus", msat: 3000 }]);
      assert.equal((await ledger.adjust({ key: "k1", worker: "ann", kind: "bonus", type: "page", msat: 1000, at: 2 })).existing, true);
      await ledger.close();
      const db = new DatabaseSync(file);
      assert.throws(() => db.exec("delete from adjustments"), /an adjustment is kept/);
      assert.equal(db.prepare("select count(*) n from sqlite_master where name like 'extra_pay%'").get()!["n"], 0);
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
