import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { createTasks, memoryTaskStores, openTaskStores, tasksPath, TaskError, type TaskErrorCode, type TasksService, type TaskTypeInput, type WorkerTask } from "./tasks.js";
import { MemoryLedgerStore } from "../payments/ledger-memory.js";
import { openLedger, type LedgerStore } from "../payments/ledger.js";
import { RunController } from "../run-control.js";

/**
 * Task types an OWNER pays for (plans/task-owners.md), through the service:
 * a task's pay is set aside from the owner's account when it is made, or
 * the task is refused; an accepted answer is charged with the booking that
 * pays its worker; what a task no longer needs goes back; a take-back
 * refunds. A type with no owner is the house's, as before. One suite over
 * the SQLite stores (task store and ledger on disk) and the memory twins.
 */

const T0 = Date.parse("2026-12-05T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const SAT = 1000;
const OWNER = "acme";
const TYPE = "acme/label";
const LABEL = { type: "object", properties: { label: { type: "string" } }, required: ["label"] };

const refused = (code: TaskErrorCode, re?: RegExp) => (e: unknown) => e instanceof TaskError && e.code === code && (!re || re.test(e.message));

const IMPLS = ["SQLite", "memory"] as const;

interface Rig {
  svc: TasksService;
  clock: number;
  ledger: LedgerStore;
}

async function rigFor(impl: (typeof IMPLS)[number], dir: string): Promise<Rig> {
  const ledger = impl === "SQLite" ? await openLedger({ dataDir: dir }) : new MemoryLedgerStore();
  const rig: Rig = { svc: undefined as never, clock: T0, ledger };
  rig.svc = createTasks({
    open: impl === "SQLite" ? () => openTaskStores({ dataDir: dir }) : async () => memoryTaskStores(),
    ...(impl === "SQLite" ? { exists: () => existsSync(tasksPath(dir)) } : {}),
    now: () => rig.clock,
    random: () => 0.5,
    ledger: async () => rig.ledger,
    ledgerIfAny: async () => rig.ledger,
    // These tasks are an admin's runs' (plans/task-owners.md): a customer's
    // own runs are src/tasks/customers.test.ts's.
    adminRun: async () => true,
  });
  return rig;
}

for (const impl of IMPLS) {
  describe(`task types an owner pays for: ${impl}`, () => {
    let dir: string;
    let rig: Rig;
    const tasks = () => rig.svc.capability;
    const account = async () => (await rig.ledger.account(OWNER))!;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-task-owners-"));
      rig = await rigFor(impl, dir);
    });
    afterEach(async () => {
      await rig.svc.close();
      await rig.ledger.close();
      await rm(dir, { recursive: true, force: true });
    });

    /** The owner's account with `sats` in it, and its type paying `paySats`. */
    const owned = async (sats: number, o: Partial<TaskTypeInput> = {}) => {
      await rig.svc.owners.open(OWNER, "admin");
      if (sats) await rig.svc.owners.credit({ owner: OWNER, kind: "deposit", sats, key: "seed" }, "admin");
      await tasks().setType(TYPE, { app: "workers", answer: LABEL, open: false, paySats: 100, owner: OWNER, ...o }, "admin");
      for (const w of ["ann", "bob", "cat"]) await tasks().grant(w, TYPE, "admin");
    };
    let n = 0;
    const ask = (o: { copies?: number; runId?: string; type?: string } = {}) =>
      tasks().ensure({ type: o.type ?? TYPE, workflow: "label", runId: o.runId ?? "r1", path: `label/ask#${n++}`, show: { photo: n }, ...(o.copies ? { copies: o.copies } : {}) });
    const answer = async (worker: string, label = "cat") => {
      const got = await tasks().next(worker);
      assert.ok(!("none" in got), `${worker} gets a task`);
      rig.clock += MIN;
      await tasks().submit(worker, { lease: (got as WorkerTask).lease, answer: { label } });
      return got as WorkerTask;
    };
    /** Until the owner's set-aside reads `msat` (what a task's end gives back is not waited for). */
    const heldReads = async (msat: number) => {
      for (let i = 0; i < 200 && (await account()).heldMsat !== msat; i++) await sleep(5);
      assert.equal((await account()).heldMsat, msat);
    };

    it("a type's owner is an open account, kept when a save leaves it out and cleared by null", async () => {
      await assert.rejects(tasks().setType(TYPE, { app: "workers", answer: LABEL, owner: OWNER }, "admin"), refused("unknown_owner"));
      await assert.rejects(tasks().setType(TYPE, { app: "workers", answer: LABEL, owner: "Not Ok" }, "admin"), refused("bad_request"));
      await rig.svc.owners.open(OWNER, "admin");
      assert.equal((await tasks().setType(TYPE, { app: "workers", answer: LABEL, owner: OWNER }, "admin")).owner, OWNER);
      assert.equal((await tasks().setType(TYPE, { app: "workers", answer: LABEL, paySats: 5 }, "admin")).owner, OWNER, "left out: kept");
      assert.equal((await tasks().types())[0]!.owner, OWNER, "read back");
      assert.deepEqual((await rig.svc.owners.list()).map((o) => [o.owner, o.types]), [[OWNER, [TYPE]]]);
      assert.equal((await tasks().setType(TYPE, { app: "workers", answer: LABEL, owner: null }, "admin")).owner, undefined, "null: the house's");
    });

    it("sets a task's pay aside when it is made, charges it with the booking, and the worker is paid", async () => {
      await owned(1000);
      const { task } = await ask();
      assert.equal(task.payer, OWNER);
      assert.deepEqual([(await account()).heldMsat, (await account()).freeMsat], [100 * SAT, 900 * SAT]);
      await answer("ann");
      const a = await account();
      assert.deepEqual([a.heldMsat, a.spentMsat, a.freeMsat], [0, 100 * SAT, 900 * SAT], "charged from what it set aside");
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 100 * SAT);
      const kinds = (await rig.ledger.accountEntries(OWNER)).map((e) => e.kind);
      assert.deepEqual(kinds, ["charge", "hold", "deposit"]);
      // The step's replay asks again: nothing is set aside twice.
      assert.equal((await tasks().ensure({ type: TYPE, workflow: "label", runId: "r1", path: "label/ask#0", show: {} })).created, false);
      assert.equal((await account()).spentMsat, 100 * SAT);
    });

    it("refuses a task the balance cannot cover, with insufficient_funds, and makes nothing", async () => {
      await owned(150);
      await ask();
      await assert.rejects(ask(), refused("insufficient_funds", /acme's account has 50 sats free, and this task sets aside 100/));
      assert.equal((await tasks().list({ type: TYPE })).length, 1, "the refused task was never made");
      assert.equal((await account()).heldMsat, 100 * SAT);
    });

    it("many tasks at once against one balance set aside no more than it holds", async () => {
      await owned(500);
      const out = await Promise.allSettled(Array.from({ length: 12 }, () => ask()));
      assert.equal(out.filter((r) => r.status === "fulfilled").length, 5);
      assert.ok(out.filter((r) => r.status === "rejected").every((r) => refused("insufficient_funds")((r as PromiseRejectedResult).reason)));
      assert.deepEqual([(await account()).heldMsat, (await account()).freeMsat], [500 * SAT, 0]);
      assert.equal((await tasks().list({ type: TYPE })).length, 5);
    });

    it("checks the type's budget in the same step that sets the pay aside", async () => {
      await owned(10_000, { limits: { budgetSats: 250 } });
      const out = await Promise.allSettled(Array.from({ length: 6 }, () => ask()));
      assert.equal(out.filter((r) => r.status === "fulfilled").length, 2);
      assert.ok(out.some((r) => r.status === "rejected" && refused("limit_reached", /used its budget/)(r.reason)));
      assert.equal((await account()).heldMsat, 200 * SAT);
    });

    it("gives back what an expired or cancelled task set aside", async () => {
      await owned(1000, { withinHours: 1 });
      await ask({ runId: "r1" });
      await ask({ runId: "r2" });
      assert.equal((await account()).heldMsat, 200 * SAT);
      await rig.svc.cancelRun("label", "r2");
      await heldReads(100 * SAT);
      rig.clock += 2 * HOUR;
      const swept = await rig.svc.sweep();
      assert.equal(swept.expired.length, 1);
      await heldReads(0);
      assert.deepEqual([(await account()).spentMsat, (await account()).freeMsat], [0, 1000 * SAT]);
    });

    it("sets aside for every answer a copies task may ask, and gives back the copies it did not need", async () => {
      await owned(1000, { copies: { max: 3, agree: 2, onDisagree: "more" } });
      await ask({ copies: 2 });
      assert.equal((await account()).heldMsat, 300 * SAT, "two copies, and one more on a disagreement");
      await answer("ann", "cat");
      await answer("bob", "cat");
      await heldReads(0);
      assert.deepEqual([(await account()).spentMsat, (await account()).freeMsat], [200 * SAT, 800 * SAT]);
    });

    it("a rejected answer of a type that pays on OK gives its pay back; an OK charges it", async () => {
      await owned(1000, { payOn: "ok" });
      const a = (await ask()).task;
      const b = (await ask()).task;
      await answer("ann");
      await answer("bob");
      assert.equal((await account()).heldMsat, 200 * SAT, "nothing charged before a verdict");
      await rig.svc.review({ task: a.id, verdict: "rejected", why: "blurry", by: "admin" });
      await heldReads(100 * SAT);
      await rig.svc.review({ task: b.id, verdict: "ok", by: "admin" });
      await heldReads(0);
      assert.deepEqual([(await account()).spentMsat, (await account()).freeMsat], [100 * SAT, 900 * SAT]);
    });

    it("a take-back refunds the owner", async () => {
      await owned(1000, { holdHours: 24 });
      const { task } = await ask();
      await answer("ann");
      assert.equal((await account()).freeMsat, 900 * SAT);
      const [out] = await rig.svc.takeBack({ task: task.id, why: "a duplicate", by: "admin" });
      assert.equal(out!.result, "taken");
      assert.deepEqual([(await account()).spentMsat, (await account()).freeMsat], [0, 1000 * SAT]);
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 0);
    });

    it("an adjustment on an owner's type is charged to it, or refused when it is short", async () => {
      await owned(100);
      await rig.svc.adjust({ worker: "ann", type: TYPE, sats: 60, why: "a good week", by: "admin" });
      assert.equal((await account()).freeMsat, 40 * SAT);
      await assert.rejects(rig.svc.adjust({ worker: "ann", type: TYPE, sats: 60, by: "admin" }), refused("insufficient_funds"));
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 60 * SAT);
    });

    it("a run's adjustment is charged where the task's pay is, even after the type moves to the house", async () => {
      await owned(150, { limits: { adjustSats: 100 } });
      const { task } = await ask();
      await answer("ann");
      await heldReads(0);
      const run = new RunController("r1", "label").forUnit();
      const pay = (sats: number, kind: string) => tasks().runAdjust!({ task: task.id, worker: "ann", sats, kind }, { control: run });
      assert.equal((await pay(30, "time")).adjustment.owner, OWNER);
      assert.equal((await account()).freeMsat, 20 * SAT);
      await tasks().setType(TYPE, { app: "workers", answer: LABEL, owner: null, limits: { adjustSats: 100 } }, "admin");
      await pay(15, "bonus");
      assert.equal((await account()).freeMsat, 5 * SAT, "the task's payer, not the type's owner now");
      await assert.rejects(pay(10, "start"), refused("insufficient_funds"));
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 145 * SAT);
    });

    it("a type with no owner is the house's: nothing is set aside or charged", async () => {
      await owned(1000);
      await tasks().setType("house", { app: "workers", answer: LABEL, open: false, paySats: 100 }, "admin");
      await tasks().grant("ann", "house", "admin");
      const { task } = await ask({ type: "house" });
      assert.equal(task.payer, undefined);
      const got = await tasks().next("ann", { type: "house" });
      assert.ok(!("none" in got));
      await tasks().submit("ann", { lease: (got as WorkerTask).lease, answer: { label: "dog" } });
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 100 * SAT, "the worker is paid");
      assert.deepEqual([(await account()).heldMsat, (await account()).spentMsat], [0, 0], "the owner paid nothing");
    });

    it("an unpaid owner's type sets nothing aside", async () => {
      await owned(0, { paySats: 0 });
      const { task } = await ask();
      assert.equal(task.payer, OWNER);
      assert.equal((await account()).heldMsat, 0);
    });

    it("credits an owner by hand: a deposit, and an adjustment that never overdraws", async () => {
      await rig.svc.owners.open(OWNER, "admin");
      const d = await rig.svc.owners.credit({ owner: OWNER, kind: "deposit", sats: 500, key: "wire-1" }, "admin");
      assert.equal(d.owner.freeMsat, 500 * SAT);
      assert.ok((await rig.svc.owners.credit({ owner: OWNER, kind: "deposit", sats: 500, key: "wire-1" }, "admin")).existing);
      await assert.rejects(rig.svc.owners.credit({ owner: OWNER, kind: "adjustment", sats: -501, why: "fee" }, "admin"), refused("insufficient_funds"));
      await assert.rejects(rig.svc.owners.credit({ owner: OWNER, kind: "adjustment", sats: -1 }, "admin"), refused("bad_request", /says why/));
      await assert.rejects(rig.svc.owners.credit({ owner: "ghost", kind: "deposit", sats: 1 }, "admin"), refused("unknown_owner"));
      const one = await rig.svc.owners.get(OWNER);
      assert.deepEqual(one.entries.map((e) => [e.kind, e.msat, e.actor]), [["deposit", 500 * SAT, "admin"]]);
    });
  });
}
