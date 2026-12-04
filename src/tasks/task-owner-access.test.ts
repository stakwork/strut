import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTasks, memoryTaskStores, openTaskStores, tasksPath, TaskError, type TaskErrorCode, type TasksService, type WorkerTask } from "./tasks.js";
import { MemoryLedgerStore } from "../payments/ledger-memory.js";
import { RunController } from "../run-control.js";
import ownerTypes from "../steps/lib/owner/types.js";

/**
 * Who may use an owner's task types (plans/task-owners.md, part 2): only its
 * members' runs, or an admin's, make its tasks; its members reach its types,
 * tasks, answers, files, reports, money and grants through the owner's door,
 * and nothing of another owner's or the house's; workers there are
 * pseudonyms. One suite over the SQLite store and the memory twin.
 */

const T0 = Date.parse("2026-12-05T12:00:00Z");
const MIN = 60_000;
const SAT = 1000;
const LABEL = { type: "object", properties: { label: { type: "string" } }, required: ["label"] };
const APP = "strut/tasks";

const refused = (code: TaskErrorCode, re?: RegExp) => (e: unknown) => e instanceof TaskError && e.code === code && (!re || re.test(e.message));

const IMPLS = ["SQLite", "memory"] as const;

for (const impl of IMPLS) {
  describe(`who may use an owner's task types: ${impl}`, () => {
    let dir: string;
    let svc: TasksService;
    let clock = T0;
    let adminRuns = new Set<RunController>();
    const ledger = () => new MemoryLedgerStore();
    let books: MemoryLedgerStore;
    const tasks = () => svc.capability;
    const door = () => svc.owner;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-owner-access-"));
      clock = T0;
      books = ledger();
      adminRuns = new Set();
      svc = createTasks({
        open: impl === "SQLite" ? () => openTaskStores({ dataDir: dir }) : async () => memoryTaskStores(),
        ...(impl === "SQLite" ? { exists: () => existsSync(tasksPath(dir)) } : {}),
        now: () => clock,
        random: () => 0.5,
        ledger: async () => books,
        ledgerIfAny: async () => books,
        adminRun: async (control) => !!control && adminRuns.has(control as RunController),
        workerApps: async () => [APP],
        // An admin may give an owner's type a workflow to start on a group's submission.
        onGroupSubmit: async () => undefined,
      });
      // Two owners, each with a member (and acme an admin of its own), and a house type.
      for (const [owner, sats] of [["acme", 1000], ["beta", 1000]] as const) {
        await svc.owners.open(owner, "admin");
        await svc.owners.credit({ owner, kind: "deposit", sats, key: "seed" }, "admin");
        await tasks().setType(`${owner}/label`, { app: APP, answer: LABEL, open: false, paySats: 10, owner }, "admin");
      }
      await svc.owners.setMember("acme", "ada", "admin", "admin");
      await svc.owners.setMember("acme", "abe", "member", "admin");
      await svc.owners.setMember("beta", "bea", "admin", "admin");
      await tasks().setType("house", { app: APP, answer: LABEL, open: false, paySats: 10 }, "admin");
      for (const t of ["acme/label", "beta/label", "house"]) await tasks().grant("w1", t, "admin");
    });
    afterEach(async () => {
      await svc.close();
      await rm(dir, { recursive: true, force: true });
    });

    let n = 0;
    const ask = (type: string, o: { principal?: string; control?: RunController; copies?: number } = {}) =>
      tasks().ensure(
        { type, workflow: "label", runId: `r${n}`, path: `label/ask#${n++}`, show: { n }, ...(o.copies ? { copies: o.copies } : {}) },
        { ...(o.principal ? { principal: o.principal } : {}), ...(o.control ? { control: o.control } : {}) },
      );

    it("only the owner's members' runs, or an admin's, make tasks of its types", async () => {
      assert.ok((await ask("acme/label", { principal: "abe" })).created, "a member's run");
      await assert.rejects(ask("acme/label", { principal: "bea" }), refused("refused", /acme's: only a run of one of its members, or an admin's/));
      await assert.rejects(ask("acme/label"), refused("refused"), "a run billed to nobody");
      const run = new RunController("r-admin", "label");
      adminRuns.add(run);
      assert.ok((await ask("acme/label", { control: run })).created, "an admin's run");
      assert.ok((await ask("house", { principal: "bea" })).created, "the house's types are as before");
      assert.equal((await books.account("beta"))!.heldMsat, 0, "the refused run set nothing aside");
    });

    it("a member reaches its own owner alone", async () => {
      assert.deepEqual((await door().mine("ada")).map((m) => [m.owner.owner, m.role]), [["acme", "admin"]]);
      assert.deepEqual(await door().mine("nobody"), []);
      for (const call of [
        () => door().types("ada", "beta"),
        () => door().account("ada", "beta"),
        () => door().tasks("ada", "beta"),
        () => door().report("ada", "beta"),
        () => door().workers("ada", "beta"),
        () => door().members("ada", "beta"),
        () => door().saveType("ada", "beta", "x", { app: APP, answer: LABEL }),
        () => door().deposit("ada", "beta", 100),
      ]) {
        await assert.rejects(call(), refused("refused", /you do not act for beta/));
      }
      assert.deepEqual((await door().types("ada", "acme")).map((t) => t.name), ["acme/label"]);
      assert.equal((await door().account("abe", "acme")).owner.freeMsat, 1000 * SAT);
    });

    it("a member's save keeps what an admin set on the type", async () => {
      await door().saveType("abe", "acme", "sort", { app: APP, answer: LABEL, open: false });
      await tasks().setType("acme/sort", { app: APP, answer: LABEL, open: false, owner: "acme", onGroupSubmit: { workflow: "after" } }, "admin");
      const saved = await door().saveType("abe", "acme", "sort", { app: APP, answer: LABEL, open: false, title: "Sort" });
      assert.equal(saved.title, "Sort");
      assert.deepEqual(saved.onGroupSubmit, { workflow: "after" }, "the admin's workflow is kept");
      await door().saveType("abe", "acme", "sort", { app: APP, answer: LABEL, open: false, onGroupSubmit: null } as never);
      assert.deepEqual((await tasks().types()).find((t) => t.name === "acme/sort")!.onGroupSubmit, { workflow: "after" }, "nor does a null turn it off");
    });

    it("a member's save never lets a task ask more workers than it set aside pay for", async () => {
      const copies = (o: { max: number; onDisagree: "more" | "fail" }) => ({ ...o, agree: 2, compare: "equal" as const });
      const save = (c: ReturnType<typeof copies>) => door().saveType("abe", "acme", "pair", { app: APP, answer: LABEL, open: false, paySats: 10, copies: c });
      await save(copies({ max: 2, onDisagree: "more" }));
      const made = await ask("acme/pair", { principal: "abe", copies: 2 });
      assert.equal((await books.accountHoldOf(made.task.id))!.msat, 20 * SAT, "set aside for two answers");
      await assert.rejects(save(copies({ max: 3, onDisagree: "more" })), refused("refused", /asking more workers of acme\/pair/), "a higher max");
      await save(copies({ max: 2, onDisagree: "more" }));
      await save(copies({ max: 3, onDisagree: "fail" }));
      await assert.rejects(save(copies({ max: 3, onDisagree: "more" })), refused("refused", /asking more workers/), "asking more where it asked none");
      // An admin may: it is the house's call.
      await tasks().setType("acme/pair", { app: APP, answer: LABEL, open: false, paySats: 10, owner: "acme", copies: copies({ max: 3, onDisagree: "more" }) }, "admin");
    });

    it("a member saves its owner's types only: named under it, owned by it, with what an admin keeps out", async () => {
      const t = await door().saveType("abe", "acme", "sort", { app: APP, answer: LABEL, open: false, paySats: 5 });
      assert.deepEqual([t.name, t.owner, t.changedBy], ["acme/sort", "acme", "abe"]);
      assert.equal((await door().saveType("abe", "acme", "acme/sort", { app: APP, answer: LABEL, open: false, paySats: 5, title: "Sort" })).title, "Sort", "a full name of its own");
      await assert.rejects(door().saveType("abe", "acme", "x", { app: APP, answer: LABEL, starter: true } as never), refused("refused", /starter is an admin's/));
      await assert.rejects(door().saveType("abe", "acme", "x", { app: APP, answer: LABEL, owner: "beta" } as never), refused("refused", /owner is an admin's/));
      await assert.rejects(door().saveType("abe", "acme", "x", { app: APP, answer: LABEL, standing: { workflow: "w" } } as never), refused("refused", /standing/));
      await assert.rejects(door().saveType("abe", "acme", "x", { app: "my-own-app", answer: LABEL }), refused("refused", /shared worker apps/));
      await assert.rejects(door().saveType("abe", "acme", "x", { app: APP, answer: LABEL, open: false, copies: { compare: { step: "grade/judge" } } }), refused("refused", /equal/));
      await assert.rejects(door().saveType("abe", "acme", "x", { app: APP, answer: LABEL, paySats: 5 }), refused("refused", /invite-only/), "a new paid open type");
      await assert.rejects(door().saveType("abe", "acme", "sort", { app: APP, answer: LABEL, open: false, paySats: 50 }), refused("refused", /pay of acme\/sort is an admin's/));
      await assert.rejects(door().saveType("abe", "acme", "sort", { app: APP, answer: LABEL, open: true, paySats: 5 }), refused("refused", /who takes acme\/sort/));
      // A type of that name the owner does not own: an admin's under acme's prefix.
      await tasks().setType("acme/house-made", { app: APP, answer: LABEL }, "admin");
      await assert.rejects(door().saveType("abe", "acme", "house-made", { app: APP, answer: LABEL }), refused("refused", /not acme's/));
      await assert.rejects(door().saveType("bea", "acme", "sort", { app: APP, answer: LABEL, open: false, paySats: 5 }), refused("refused"));
    });

    it("reads are the owner's alone, workers as pseudonyms", async () => {
      const mine = (await ask("acme/label", { principal: "abe" })).task;
      const theirs = (await ask("beta/label", { principal: "bea" })).task;
      await ask("house", { principal: "abe" });
      const got = (await tasks().next("w1", { type: "acme/label" })) as WorkerTask;
      clock += MIN;
      await tasks().submit("w1", { lease: got.lease, answer: { label: "cat" } });

      const list = await door().tasks("abe", "acme");
      assert.deepEqual(list.map((t) => t.id), [mine.id], "acme's task alone");
      const alias = list[0]!.leases[0]!.worker;
      assert.match(alias, /^w-[0-9a-f]{16}$/);
      assert.notEqual(alias, "w1");
      assert.equal(list[0]!.by, alias, "the answer's worker is the same pseudonym");
      assert.ok(!JSON.stringify(list).includes("w1"), "the worker's actor appears nowhere");
      await assert.rejects(door().task("abe", "acme", theirs.id), refused("unknown_task"));
      await assert.rejects(door().file("abe", "acme", theirs.id, "x.png"), refused("unknown_task"));
      await assert.rejects(door().tasks("abe", "acme", { type: "beta/label" }), refused("unknown_type"));

      const report = await door().report("abe", "acme");
      assert.deepEqual(report.map((r) => r.type), ["acme/label"]);
      assert.deepEqual(report[0]!.workers.map((w) => w.worker), [alias]);

      // The same worker is another pseudonym on beta's door.
      const workers = await door().workers("bea", "beta");
      assert.equal(workers.length, 1);
      assert.notEqual(workers[0]!.worker, alias);
      assert.deepEqual([workers[0]!.level, workers[0]!.grants], [1, ["beta/label"]]);
      assert.ok(!JSON.stringify(await door().workers("ada", "acme")).includes("w1"));
    });

    it("grants and revokes workers on its own types alone; suspending stays an admin's", async () => {
      await tasks().setType("acme/sort", { app: APP, answer: LABEL, open: false, owner: "acme" }, "admin");
      const [w] = await door().workers("abe", "acme");
      assert.deepEqual((await door().grant("abe", "acme", w!.worker, "acme/sort")).grants.sort(), ["acme/label", "acme/sort"]);
      assert.deepEqual((await tasks().worker("w1"))!.grants.find((g) => g.type === "acme/sort")?.by, "abe");
      await assert.rejects(door().grant("abe", "acme", w!.worker, "beta/label"), refused("unknown_type"));
      await assert.rejects(door().grant("abe", "acme", w!.worker, "house"), refused("unknown_type"));
      await assert.rejects(door().grant("abe", "acme", "w-0000000000000000", "acme/sort"), refused("unknown_worker"));
      assert.deepEqual((await door().revoke("abe", "acme", w!.worker, "acme/sort", "not needed")).grants, ["acme/label"]);
      assert.ok(!("setWorker" in door()), "no suspend or ban on an owner's door");
    });

    it("an owner step runs only as an app page's own call, for its viewer", async () => {
      await assert.rejects(ownerTypes.run({ owner: "acme" }, {} as never), /only as an app page's own call/);
      await assert.rejects(ownerTypes.run({ owner: "acme" }, { app: { name: "x" }, agentTool: true } as never), /only as an app page's own call/);
    });

    it("an owner's admins change who acts for it; members read it", async () => {
      assert.deepEqual((await door().members("abe", "acme")).map((m) => [m.actor, m.role]), [["abe", "member"], ["ada", "admin"]]);
      await assert.rejects(door().setMember("abe", "acme", "cal", "member"), refused("refused", /only acme's admins/));
      assert.equal((await door().setMember("ada", "acme", "cal", "member")).by, "ada");
      assert.ok((await ask("acme/label", { principal: "cal" })).created, "a new member's run makes its tasks");
      await assert.rejects(door().removeMember("ada", "acme", "ada"), refused("refused", /themself/));
      assert.deepEqual(await door().removeMember("ada", "acme", "cal"), { removed: true });
      await assert.rejects(ask("acme/label", { principal: "cal" }), refused("refused"), "removed: no longer");
      await assert.rejects(door().types("cal", "acme"), refused("refused"));
      await assert.rejects(svc.owners.setMember("ghost", "x", "member"), refused("unknown_owner"));
      await assert.rejects(svc.owners.setMember("acme", "x", "boss" as never), refused("bad_request"));
    });
  });
}
