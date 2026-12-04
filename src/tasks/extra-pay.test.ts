import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTasks, memoryTaskStores, openTaskStores, tasksPath, TaskError, type TasksService, type WorkerTask } from "./tasks.js";
import { openLedger, type LedgerStore } from "../payments/ledger.js";
import { MemoryLedgerStore } from "../payments/ledger-memory.js";
import { RunController } from "../run-control.js";

/**
 * Extra pay: sats beside an answer's pay (kind "bonus" for now), on a
 * group's Mark all OK or on its own. Paid at once, in the balance, the
 * type's spend and budget, and `numbers()`'s bonusSats. One suite over the
 * SQLite files and the memory twins; the routes and steps are in
 * src/apps/workers.test.ts.
 */

const SAT = 1000;
const NONE = { type: "object", properties: {} };
const refused = (re: RegExp) => (e: unknown) => e instanceof TaskError && e.code === "bad_request" && re.test(e.message);

for (const impl of ["SQLite", "memory"] as const) {
  describe(`extra pay: ${impl}`, () => {
    let dir: string;
    let clock = Date.parse("2026-12-04T12:00:00Z");
    let svc: TasksService;
    let ledger: LedgerStore;
    const tasks = () => svc.capability;
    const here = new RunController("r1", "scan").forUnit();

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-extra-pay-"));
      ledger = impl === "SQLite" ? await openLedger({ dataDir: dir }) : new MemoryLedgerStore();
      svc = createTasks({
        ...(impl === "SQLite" ? { open: () => openTaskStores({ dataDir: dir }), exists: () => existsSync(tasksPath(dir)) } : { open: async () => memoryTaskStores() }),
        now: () => clock,
        ledger: async () => ledger,
        ledgerIfAny: async () => ledger,
        principal: "client",
      });
      // A hold on pay: extra pay is withdrawable at once all the same.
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

    it("a group approved with 10 % raises each balance at once by pay + 10 % of the answers it marks, and numbers() counts it as spent and as bonus", async () => {
      const first = await answer("ann", "Book");
      await answer("ann", "Book");
      await answer("ann", "Book");
      await answer("bob", "Book");
      await svc.review({ task: first, verdict: "ok", by: "ada" }); // ok'd before: no part of her 10 %
      const done = await svc.reviewGroup({ group: "Book", verdict: "ok", extra: { percent: 10 }, extraWhy: "sorry about the upload bug", key: "k1", by: "ada" });
      assert.deepEqual(done, { reviewed: 3, more: false, extra: [{ worker: "ann", msat: 800 }, { worker: "bob", msat: 400 }] });
      const bob = await balance("bob");
      assert.deepEqual([bob.totalMsat, bob.withdrawableMsat], [4400, 400], "the pay held, the bonus not");
      assert.equal((await balance("ann")).totalMsat, 12 * SAT + 800);
      const [nums] = await tasks().numbers!({ type: "page" });
      assert.deepEqual([nums!.spentSats, nums!.bonusSats], [17.2, 1.2]);
      // The same key again pays nothing more.
      await answer("bob", "Book");
      await svc.reviewGroup({ group: "Book", verdict: "ok", extra: { percent: 10 }, key: "k1", by: "ada" });
      assert.equal((await balance("bob")).totalMsat, 8 * SAT + 400);
    });

    it("sats are paid once per worker; extra comes with ok alone and under one task type", async () => {
      await answer("ann", "Box");
      await answer("ann", "Box");
      await assert.rejects(svc.reviewGroup({ group: "Box", verdict: "rejected", why: "x", extra: { sats: 5 } }), refused(/comes with ok/));
      await assert.rejects(svc.reviewGroup({ group: "Box", verdict: "ok", extra: { percent: 2.5 } }), refused(/percent/));
      const done = await svc.reviewGroup({ group: "Box", verdict: "ok", extra: { sats: 5 } });
      assert.deepEqual(done.extra, [{ worker: "ann", msat: 5 * SAT }]);
      await answer("bob", "Mixed");
      await answer("bob", "Mixed", "label");
      await assert.rejects(svc.reviewGroup({ group: "Mixed", verdict: "ok", extra: { sats: 5 } }), refused(/one task type/));
      assert.equal((await tasks().groups!({ type: "page" })).find((g) => g.group === "Mixed")!.unreviewed, 1, "refused before marking anything");
      assert.deepEqual((await svc.reviewGroup({ group: "Mixed", type: "label", verdict: "ok", extra: { sats: 1 } })).extra, [{ worker: "bob", msat: SAT }]);
    });

    it("pay-extra pays at once and counts against the type's budget", async () => {
      await tasks().setType("page", { app: "scanner", answer: NONE, open: false, paySats: 4, limits: { budgetSats: 10 } }, "staff");
      const { extra } = await svc.payExtra({ worker: "ann", type: "page", sats: 7, why: "referral", key: "x1", by: "ada" });
      assert.deepEqual(extra, { key: "x1", worker: "ann", kind: "bonus", type: "page", msat: 7 * SAT, at: clock, why: "referral", by: "ada" });
      assert.equal((await balance("ann")).withdrawableMsat, 7 * SAT);
      await svc.payExtra({ worker: "ann", type: "page", sats: 7, key: "x1" });
      assert.equal((await balance("ann")).totalMsat, 7 * SAT, "the same key pays once");
      await tasks().ensure({ type: "page", workflow: "scan", runId: "r1", path: `scan/ask#${n++}` });
      // 7 spent + 4 a task is over the 10 budget.
      await assert.rejects(tasks().next("bob", { app: "scanner", type: "page" }), (e: unknown) => e instanceof TaskError && e.code === "limit_reached");
      await assert.rejects(svc.payExtra({ worker: "nobody", type: "page", sats: 1 }), (e: unknown) => e instanceof TaskError && e.code === "unknown_worker");
    });
  });
}
