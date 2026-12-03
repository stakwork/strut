import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createStrut } from "../index.js";
import { MemoryLedgerStore } from "../payments/ledger-memory.js";
import { TaskDb } from "./db.js";
import { MemoryTaskStore, type TaskRecord } from "./task-store.js";
import { SqliteTaskStore, taskSchema } from "./task-store-sqlite.js";
import { phaseOf, testRulesOf } from "./task-tests.js";
import { mergeType, typeCard } from "./set-type.js";
import { createTasks, openTaskStores, type GradeCall, type GradeVerdict, type TaskError, type TasksService, type WorkerTask } from "./tasks.js";
import { MemoryWorkerStore } from "./worker-store.js";
import { workerSchema } from "./worker-store-sqlite.js";

const MATCH = {
  type: "object",
  properties: { same: { type: "boolean" } },
  required: ["same"],
};
const YES = { same: true };
const NO = { same: false };
const TYPE = "pet-match";

const refused = (code: string, match?: RegExp) => (err: unknown) => {
  const e = err as TaskError;
  assert.equal(e?.name, "TaskError", `expected TaskError, got ${err}`);
  assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`);
  if (match) assert.match(e.message, match);
  return true;
};

for (const kind of ["SQLite", "memory"] as const) {
  describe(`practice, intro & explain: ${kind}`, () => {
    let dir: string;
    let svc: TasksService;
    let ledger: MemoryLedgerStore;
    let clock: number;
    let gradeCalls: GradeCall[];
    let gradeHandler: (call: GradeCall) => Promise<GradeVerdict>;
    let gradedEvents: Array<{ task: string; test: string; result: string }>;

    const open = (file?: string) => {
      const openStores =
        kind === "SQLite"
          ? () => openTaskStores({ file: file ?? join(dir, "tasks.db") })
          : () => {
              const s = { tasks: new MemoryTaskStore(), workers: new MemoryWorkerStore(), close() {} };
              return Promise.resolve(s);
            };
      svc = createTasks({
        open: openStores,
        exists: () => true,
        now: () => clock,
        random: () => 0.99, // never randomly draw hidden checks unless forced
        ledger: () => Promise.resolve(ledger),
        ledgerIfAny: () => Promise.resolve(ledger),
        graderProblem: (step) => (step.startsWith("grade/") ? undefined : `${step} is not sealed`),
        grade: (call) => {
          gradeCalls.push(call);
          return gradeHandler(call);
        },
      });
      svc.onGraded((g) => gradedEvents.push({ task: g.task, test: g.test, result: g.result }));
    };

    const tasks = () => svc.capability;
    const tests = () => svc.tests;
    const take = async (actor: string, o?: Parameters<typeof svc.capability.next>[1]): Promise<WorkerTask> => {
      const got = await tasks().next(actor, o);
      assert.ok(!("none" in got), `expected a task for ${actor}, got none`);
      return got;
    };
    const waitGraded = async (n: number) => {
      const deadline = Date.now() + 2000;
      while (gradedEvents.length < n && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.ok(gradedEvents.length >= n, `expected ${n} graded events, got ${gradedEvents.length}`);
    };

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-practice-"));
      ledger = new MemoryLedgerStore();
      clock = 1_700_000_000_000;
      gradeCalls = [];
      gradeHandler = async (c) => ({ supports: JSON.stringify(c.input.answer) === JSON.stringify(c.input.expected), content: "step graded" });
      gradedEvents = [];
      open();
    });

    afterEach(async () => {
      await svc.close();
      await rm(dir, { recursive: true, force: true });
    });

    it("stores intro, test kind, explain, and tests.practice (including validation and SQLite reopen)", async () => {
      const intro = { en: "Compare both photos carefully.\nLook at markings.", es: "Compara ambas fotos." };
      const saved = await tasks().setType(TYPE, {
        app: "workers",
        answer: MATCH,
        open: false,
        intro,
        paySats: 10,
        payOn: "ok",
        tests: { practice: 2, qualify: 1 },
      }, "staff");
      assert.deepEqual(saved.intro, intro);
      assert.equal(saved.tests?.practice, 2);
      assert.equal(saved.payOn, "ok");

      // Validation bounds for tests.practice
      await assert.rejects(tasks().setType(TYPE, { app: "workers", answer: MATCH, tests: { practice: -1 } }), refused("bad_request", /tests\.practice/));
      await assert.rejects(tasks().setType(TYPE, { app: "workers", answer: MATCH, tests: { practice: 21 } }), refused("bad_request", /tests\.practice/));
      await assert.rejects(tasks().setType(TYPE, { app: "workers", answer: MATCH, tests: { practice: 1.5 } }), refused("bad_request", /tests\.practice/));

      const p1 = await tests().create({
        type: TYPE,
        kind: "practice",
        show: { ask: "Same dog?" },
        expected: YES,
        explain: { en: "Same white spot on ear.", es: "Misma mancha blanca." },
      }, "staff");
      assert.equal(p1.kind, "practice");
      assert.deepEqual(p1.explain, { en: "Same white spot on ear.", es: "Misma mancha blanca." });

      const c1 = await tests().create({
        type: TYPE,
        show: { ask: "Check dog?" },
        expected: NO,
        explain: "Different collar and coat.",
      }, "staff");
      assert.equal(c1.kind, "check", "default kind is check");
      assert.equal(c1.explain, "Different collar and coat.");

      // Editable before served: change explain, clear with null, change kind
      const edited = await tests().update(p1.id, { explain: "Updated explanation" });
      assert.equal(edited.explain, "Updated explanation");
      const cleared = await tests().update(p1.id, { explain: null });
      assert.equal(cleared.explain, undefined);
      await tests().update(p1.id, { explain: "Restored explanation" });

      // Filter by kind
      assert.deepEqual((await tests().list({ type: TYPE, kind: "practice" })).map((x) => x.id), [p1.id]);
      assert.deepEqual((await tests().list({ type: TYPE, kind: "check" })).map((x) => x.id), [c1.id]);

      if (kind === "SQLite") {
        await svc.close();
        open();
        const reloadedType = (await tasks().types()).find((t) => t.name === TYPE)!;
        assert.deepEqual(reloadedType.intro, intro);
        assert.equal(reloadedType.tests?.practice, 2);
        const reloadedPractice = (await tests().get(p1.id))!.test;
        assert.equal(reloadedPractice.kind, "practice");
        assert.equal(reloadedPractice.explain, "Restored explanation");
      }
    });

    it("readyTests counts only check tests: practice tests never satisfy openPayProblem or qualifying", async () => {
      await tasks().setType(TYPE, {
        app: "workers",
        answer: MATCH,
        open: true,
        paySats: 10,
        tests: { qualify: 2, practice: 1 },
      }, "staff");
      // Create 3 practice tests and only 1 check test: still short of 2 checks!
      for (let i = 0; i < 3; i++) {
        await tests().create({ type: TYPE, kind: "practice", show: { i }, expected: YES });
      }
      await tests().create({ type: TYPE, kind: "check", show: { c: 0 }, expected: YES });

      const stats = await tasks().stats({ type: TYPE });
      assert.equal(stats.types[0]!.readyTests, 1, "only check tests count toward readyTests");
      // Newcomer cannot enter open paid type because ready check tests (1) < qualify (2)
      assert.deepEqual((await tasks().me("ann", { app: "workers" })).types, []);
      await assert.rejects(tasks().next("ann", { type: TYPE, app: "workers" }), refused("not_active"));

      // Adding a 2nd check test opens it
      await tests().create({ type: TYPE, kind: "check", show: { c: 1 }, expected: YES });
      const me = await tasks().me("ann", { app: "workers" });
      assert.equal(me.types.length, 1);
      assert.equal(me.types[0]!.phase, "practicing");
      assert.deepEqual(me.types[0]!.practice, { done: 0, need: 1, available: 3 });
    });

    it("a type asking for practice with none ready goes straight to qualifying, and serves a check", async () => {
      await tasks().setType(TYPE, { app: "workers", answer: MATCH, open: true, paySats: 10, tests: { qualify: 2, practice: 2 } }, "staff");
      for (let i = 0; i < 2; i++) await tests().create({ type: TYPE, kind: "check", show: { c: i }, expected: YES });
      const me = await tasks().me("ann", { app: "workers" });
      assert.equal(me.types[0]!.phase, "qualifying");
      const t = await tasks().next("ann", { type: TYPE, app: "workers" });
      assert.ok("lease" in t && !t.practice, "a check is served, not nothing");
    });

    it("practice isolation: unpaid, repeatable least-recently-served first, excluded from standing and limits", async () => {
      await tasks().setType(TYPE, {
        app: "workers",
        answer: MATCH,
        open: false,
        paySats: 50,
        limits: { perWorkerDay: 1, budgetSats: 50 },
        tests: { practice: 0, qualify: 0, window: 5, minGraded: 2, threshold: 0.8 },
      }, "staff");
      const p1 = await tests().create({ type: TYPE, kind: "practice", show: { p: 1 }, expected: YES, explain: "P1 explain" });
      const p2 = await tests().create({ type: TYPE, kind: "practice", show: { p: 2 }, expected: NO, explain: "P2 explain" });
      await tasks().grant("ann", TYPE, "staff");

      // Explicit practice: true works even when tests.practice === 0 and already qualified
      const seen: number[] = [];
      for (let i = 0; i < 4; i++) {
        clock += 1000;
        const t = await take("ann", { type: TYPE, practice: true });
        assert.equal(t.practice, true);
        assert.equal(t.payMsat, 0, "practice is unpaid");
        seen.push((t.show as { p: number }).p);
        // Intentionally fail every practice answer!
        const wrong = (t.show as { p: number }).p === 1 ? NO : YES;
        const res = await tasks().submit("ann", { lease: t.lease, answer: wrong });
        assert.deepEqual(res, {
          ok: true,
          practice: {
            passed: false,
            expected: (t.show as { p: number }).p === 1 ? YES : NO,
            explain: (t.show as { p: number }).p === 1 ? "P1 explain" : "P2 explain",
          },
        });
      }
      // Repeatable & least-recently-served first: strictly alternates between the 2 tests
      assert.notEqual(seen[0], seen[1]);
      assert.deepEqual(seen, [seen[0], seen[1], seen[0], seen[1]]);
      assert.equal((await tasks().tests ? 0 : 0), 0); // sanity
      assert.equal((await tests().get(p1.id))!.test.served, 2);
      assert.equal((await tests().get(p2.id))!.test.served, 2);

      // Standing is completely unaffected (0 graded, grant still active) and balance is 0
      const w = (await tasks().worker("ann"))!;
      assert.equal(w.grants.find((g) => g.type === TYPE)!.revokedAt, undefined, "failed practice never revokes grant");
      assert.equal(w.standing[TYPE]!.graded, 0);
      assert.equal(w.balance.totalMsat, 0);

      // Limits were NOT consumed by the 4 practice answers: ann can still take 1 real task today!
      await tasks().ensure({ type: TYPE, workflow: "wf", runId: "r1", path: "wf/h", show: { real: 1 } });
      await tasks().ensure({ type: TYPE, workflow: "wf", runId: "r2", path: "wf/h", show: { real: 2 } });
      const real1 = await take("ann", { type: TYPE });
      assert.equal(real1.practice, undefined);
      assert.equal(real1.payMsat, 50_000);
      assert.deepEqual(await tasks().submit("ann", { lease: real1.lease, answer: YES }), { ok: true });

      // Now perWorkerDay (1) and budgetSats (50) are reached for real tasks:
      await assert.rejects(tasks().next("ann", { type: TYPE }), refused("limit_reached"));
      // ...but explicit practice: true STILL works!
      const extraPractice = await take("ann", { type: TYPE, practice: true });
      assert.equal(extraPractice.practice, true);
      assert.equal(extraPractice.payMsat, 0);
    });

    it("practicing -> qualifying -> qualified transition counts any submitted practice answer regardless of pass/fail", async () => {
      await tasks().setType(TYPE, {
        app: "workers",
        answer: MATCH,
        open: false,
        intro: "Look closely at the ears.",
        paySats: 10,
        payOn: "ok",
        tests: { practice: 2, qualify: 2, threshold: 0.5 },
      }, "staff");
      await tests().create({ type: TYPE, kind: "practice", show: { p: 1 }, expected: YES, explain: "Ears match." });
      await tests().create({ type: TYPE, kind: "check", show: { c: 1 }, expected: YES });
      await tests().create({ type: TYPE, kind: "check", show: { c: 2 }, expected: YES });
      await tasks().ensure({ type: TYPE, workflow: "wf", runId: "r1", path: "wf/h", show: { real: 1 } });
      await tasks().grant("ann", TYPE, "staff");

      // Phase 1: practicing (0/2), completedTasks = 0
      let me = await tasks().me("ann");
      assert.equal(me.completedTasks, 0);
      assert.deepEqual(me.types[0], {
        name: TYPE,
        app: "workers",
        payMsat: 10_000,
        qualifying: true,
        phase: "practicing",
        practice: { done: 0, need: 2, available: 1 },
        intro: "Look closely at the ears.",
        payOn: "ok",
        standing: false,
        waiting: 1,
      });

      // Automatic next() serves practice test; submit WRONG answer -> done = 1, still practicing
      const t1 = await take("ann", { type: TYPE });
      assert.equal(t1.practice, true);
      assert.equal(t1.payMsat, 0);
      const r1 = await tasks().submit("ann", { lease: t1.lease, answer: NO });
      assert.deepEqual(r1, { ok: true, practice: { passed: false, expected: YES, explain: "Ears match." } });

      me = await tasks().me("ann");
      assert.equal(me.completedTasks, 1);
      assert.equal(me.types[0]!.phase, "practicing");
      assert.deepEqual(me.types[0]!.practice, { done: 1, need: 2, available: 1 });
      assert.equal(me.types[0]!.qualify, undefined);

      // 2nd practice answer (also wrong!) -> transitions to qualifying!
      const t2 = await take("ann", { type: TYPE });
      assert.equal(t2.practice, true);
      await tasks().submit("ann", { lease: t2.lease, answer: NO });

      me = await tasks().me("ann");
      assert.equal(me.completedTasks, 2);
      assert.equal(me.types[0]!.phase, "qualifying");
      assert.equal(me.types[0]!.qualifying, true);
      assert.deepEqual(me.types[0]!.practice, { done: 2, need: 2, available: 1 });
      assert.deepEqual(me.types[0]!.qualify, { done: 0, need: 2 });

      // Next 2 calls serve check tests (not practice, paid)
      const q1 = await take("ann", { type: TYPE });
      assert.equal(q1.practice, undefined);
      assert.equal(q1.payMsat, 10_000);
      assert.deepEqual(await tasks().submit("ann", { lease: q1.lease, answer: YES }), { ok: true });

      const q2 = await take("ann", { type: TYPE });
      assert.equal(q2.practice, undefined);
      assert.deepEqual(await tasks().submit("ann", { lease: q2.lease, answer: YES }), { ok: true });
      await waitGraded(4); // 2 sync practice + 2 async check

      me = await tasks().me("ann");
      assert.equal(me.completedTasks, 4);
      assert.equal(me.types[0]!.phase, "qualified");
      assert.equal(me.types[0]!.qualifying, false);
      assert.equal(me.types[0]!.qualify, undefined);

      // Now serves real task
      const real = await take("ann", { type: TYPE });
      assert.deepEqual(real.show, { real: 1 });
    });

    it("step-graded practice submit returns pending + explain and lands in task/history; missed check shows explain only (never expected); passed check unmarked", async () => {
      await tasks().setType(TYPE, {
        app: "workers",
        answer: MATCH,
        open: false,
        paySats: 10,
        tests: { practice: 1, qualify: 2, threshold: 0.5, grade: { step: "grade/judge", config: { rubric: "Check carefully" } } },
      }, "staff");
      await tests().create({
        type: TYPE,
        kind: "practice",
        show: { ask: "Practice question" },
        expected: YES,
        explain: "Practice rubric explanation.",
      });
      await tests().create({
        type: TYPE,
        kind: "check",
        show: { ask: "Check question 1" },
        expected: YES,
        explain: "Check 1 explanation.",
      });
      await tests().create({
        type: TYPE,
        kind: "check",
        show: { ask: "Check question 2" },
        expected: YES,
        explain: "Check 2 explanation.",
      });
      await tasks().grant("ann", TYPE, "staff");

      // 1. Practice with step grader -> returns { ok: true, practice: { pending: true, explain } }
      gradeHandler = async () => ({ supports: false, content: "missed the spot" });
      const pLease = await take("ann", { type: TYPE });
      assert.equal(pLease.practice, true);
      const pRes = await tasks().submit("ann", { lease: pLease.lease, answer: NO });
      assert.deepEqual(pRes, { ok: true, practice: { pending: true, explain: "Practice rubric explanation." } });
      await waitGraded(1);

      // 2. Check 1: FAIL (missed check) -> history feedback has kind:"check", passed:false, explain — NO expected, NO note!
      gradeHandler = async () => ({ supports: false, content: "wrong answer on check" });
      const c1 = await take("ann", { type: TYPE });
      assert.equal(c1.practice, undefined);
      assert.deepEqual(await tasks().submit("ann", { lease: c1.lease, answer: NO }), { ok: true });
      await waitGraded(2);

      // 3. Check 2: PASS -> history has NO feedback (unmarked)
      gradeHandler = async () => ({ supports: true, content: "looks good" });
      const c2 = await take("ann", { type: TYPE });
      assert.deepEqual(await tasks().submit("ann", { lease: c2.lease, answer: YES }), { ok: true });
      await waitGraded(3);

      const hist = await tasks().history("ann");
      const byLease = new Map(hist.items.map((i) => [i.lease, i]));

      const pItem = byLease.get(pLease.lease)!;
      assert.deepEqual(pItem.feedback, {
        kind: "practice",
        passed: false,
        expected: YES,
        explain: "Practice rubric explanation.",
        note: "missed the spot",
      });

      const c1Item = byLease.get(c1.lease)!;
      const expectedExplain = (c1.show as { ask: string }).ask === "Check question 1" ? "Check 1 explanation." : "Check 2 explanation.";
      assert.deepEqual(c1Item.feedback, {
        kind: "check",
        passed: false,
        explain: expectedExplain,
      });
      assert.equal("expected" in c1Item.feedback!, false, "missed check must NEVER leak expected");
      assert.equal("note" in c1Item.feedback!, false, "nor the grader's note, which may say the expected answer");

      const c2Item = byLease.get(c2.lease)!;
      assert.equal(c2Item.feedback, undefined, "passed check must remain unmarked");
    });
  });
}

describe("SQLite v2 migration removes unique (test, served_to) and adds intro/kind/explain", () => {
  it("migrates an older v2 tasks.db cleanly and allows repeatable practice tests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-practice-mig-"));
    try {
      const file = join(dir, "tasks.db");
      // Build an older v2 database with unique (test, served_to) and without intro/kind/explain
      const raw = new DatabaseSync(file);
      raw.exec(`
        pragma user_version = 2;
        create table task_types (
          name text primary key, app text not null, answer text not null,
          lease_seconds integer not null, within_hours real not null, enabled integer not null,
          changed_at integer not null, changed_by text, pay_msat integer, hold_hours real,
          tests text, copies text
        ) strict;
        create table tasks (
          seq integer primary key autoincrement, id text not null unique, type text not null,
          workflow text not null, run_id text not null, path text not null, show text not null,
          files text not null, root text not null check (root in ('run', 'job', 'test')), job text,
          status text not null check (status in ('open', 'settled', 'expired', 'cancelled', 'disputed')),
          created integer not null, due integer not null, settled_at integer, answer text, by text,
          test text, served_to text, copies integer not null default 1,
          grade text check (grade in ('pass', 'fail', 'error')), graded_at integer, grade_note text,
          unique (workflow, run_id, path), unique (test, served_to)
        ) strict;
        create table leases (
          id text primary key, task text not null, worker text not null, type text not null,
          taken integer not null, expires integer not null,
          status text not null check (status in ('open', 'submitted', 'expired', 'skipped')),
          closed integer, reason text, pay_msat integer, booked_at integer, answer text,
          unique (task, worker)
        ) strict;
        create table tests (
          id text primary key, type text not null, show text not null, files text not null,
          expected text not null, grade text, from_task text, from_worker text,
          ready integer not null, created integer not null, created_by text,
          retired integer, retired_by text, served integer not null default 0
        ) strict;
      `);
      raw.prepare("insert into task_types (name, app, answer, lease_seconds, within_hours, enabled, changed_at, tests) values (?, ?, ?, 600, 72, 1, 1000, ?)").run(
        TYPE,
        "workers",
        JSON.stringify(MATCH),
        JSON.stringify({ rate: 0.05, newRate: 0.25, newTasks: 50, qualify: 2, window: 20, minGraded: 10, threshold: 0.8, grade: "equal", gradeCapUsd: 0.05 }),
      );
      raw.prepare("insert into tests (id, type, show, files, expected, ready, created) values ('old-check', ?, '{}', '[]', ?, 1, 1000)").run(TYPE, JSON.stringify(YES));
      raw.close();

      // Open with current schema: migrates cleanly
      const db = TaskDb.open(file);
      db.migrate(() => {
        taskSchema(db);
        workerSchema(db);
      });
      const store = new SqliteTaskStore(db);
      const ty = (await store.type(TYPE))!;
      assert.equal(ty.tests?.practice, 0, "legacy tests JSON gets default practice: 0");
      const oldTest = (await store.test("old-check"))!;
      assert.equal(oldTest.kind, "check", "legacy test defaults to check");

      // Add a practice test and serve it twice to the same worker (would have failed unique (test, served_to))
      await store.putTest({ id: "p1", type: TYPE, kind: "practice", show: { p: 1 }, files: [], expected: YES, ready: true, created: 2000 });
      const l1 = await store.takeTest({ worker: "ann", type: TYPE, kind: "practice", lease: "l1", task: "t1", now: 3000, pick: () => 0 });
      assert.ok(l1);
      await store.settle({ lease: "l1", worker: "ann", answer: YES, now: 3001 });
      const l2 = await store.takeTest({ worker: "ann", type: TYPE, kind: "practice", lease: "l2", task: "t2", now: 3002, pick: () => 0 });
      assert.ok(l2, "same practice test served twice to same worker after migration");
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("routes & task/set-type defaults for practice, intro & explain", () => {
  it("routes accept intro, tests.practice, kind, and explain; raw PUT leaves open paid defaults unchanged", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-practice-routes-"));
    const strut = await createStrut({ dataDir: dir, apiKey: "k", apps: false, seeds: false });
    try {
      const auth = { "x-api-key": "k", "content-type": "application/json" };
      const put = await strut.app.request(`/tasks/types/${TYPE}`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ app: "workers", answer: MATCH, open: true, paySats: 10, intro: "Read carefully." }),
      });
      assert.equal(put.status, 200);
      const saved = (await put.json()) as { type: { intro?: string; payOn?: string; tests?: unknown } };
      assert.equal(saved.type.intro, "Read carefully.");
      assert.equal(saved.type.payOn, undefined, "raw PUT does not force payOn: ok");
      assert.equal(saved.type.tests, undefined, "raw PUT does not force tests on");

      // POST & PUT /tasks/tests with kind & explain
      const post = await strut.app.request("/tasks/tests", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ type: TYPE, kind: "practice", show: { q: 1 }, expected: YES, explain: "Because yes." }),
      });
      assert.equal(post.status, 200);
      const created = ((await post.json()) as { test: { id: string; kind: string; explain?: string } }).test;
      assert.equal(created.kind, "practice");
      assert.equal(created.explain, "Because yes.");

      const upd = await strut.app.request(`/tasks/tests/${created.id}`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ explain: { en: "Updated", es: "Actualizado" } }),
      });
      assert.equal(upd.status, 200);
      const updated = ((await upd.json()) as { test: { explain?: unknown } }).test;
      assert.deepEqual(updated.explain, { en: "Updated", es: "Actualizado" });

      const listPractice = await strut.app.request(`/tasks/tests?type=${TYPE}&kind=practice`, { headers: { "x-api-key": "k" } });
      assert.equal(listPractice.status, 200);
      assert.equal(((await listPractice.json()) as { tests: unknown[] }).tests.length, 1);

      const listCheck = await strut.app.request(`/tasks/tests?type=${TYPE}&kind=check`, { headers: { "x-api-key": "k" } });
      assert.equal(listCheck.status, 200);
      assert.equal(((await listCheck.json()) as { tests: unknown[] }).tests.length, 0);
    } finally {
      await strut.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("task/set-type defaults new open paid types to payOn: ok + qualifying tests on, while respecting explicit overrides", () => {
    const defaulted = mergeType(TYPE, undefined, { app: "workers", answer: MATCH, paySats: 10 });
    assert.equal(defaulted.payOn, "ok");
    assert.deepEqual(defaulted.tests, {});

    const explicit = mergeType(TYPE, undefined, { app: "workers", answer: MATCH, paySats: 10, payOn: "answer", tests: null });
    assert.equal(explicit.payOn, "answer");
    assert.equal(explicit.tests, null);

    const inviteOnly = mergeType(TYPE, undefined, { app: "workers", answer: MATCH, open: false, paySats: 10 });
    assert.equal(inviteOnly.payOn, undefined);
    assert.equal(inviteOnly.tests, undefined);

    const unpaid = mergeType(TYPE, undefined, { app: "workers", answer: MATCH });
    assert.equal(unpaid.payOn, undefined);
    assert.equal(unpaid.tests, undefined);

    const card = typeCard({ name: TYPE, app: "workers", answer: MATCH, paySats: 10, tests: { practice: 2, qualify: 3 }, intro: "How to do it." });
    assert.match(card.fields!.find((f) => f.label === "Tests")!.value, /2 practice tests before qualifying/);
  });

  it("phaseOf transitions cleanly through practicing -> qualifying -> waiting -> qualified", () => {
    assert.equal(phaseOf({ gradedAll: 0, pending: 0, practiced: 0 }, { qualify: 2 }, 2), "practicing");
    assert.equal(phaseOf({ gradedAll: 0, pending: 0, practiced: 1 }, { qualify: 2 }, 2), "practicing");
    assert.equal(phaseOf({ gradedAll: 0, pending: 0, practiced: 2 }, { qualify: 2 }, 2), "qualifying");
    assert.equal(phaseOf({ gradedAll: 1, pending: 1, practiced: 2 }, { qualify: 2 }, 2), "waiting");
    assert.equal(phaseOf({ gradedAll: 2, pending: 0, practiced: 2 }, { qualify: 2 }, 2), "qualified");
    assert.deepEqual(testRulesOf({ practice: 3 }, () => undefined)?.practice, 3);
  });

  it("phaseOf never sends a worker who has started back to practice", () => {
    // Raised from 0 to 3 after they qualified, or after real work with no qualifying.
    assert.equal(phaseOf({ gradedAll: 2, pending: 0, practiced: 0 }, { qualify: 2 }, 3), "qualified");
    assert.equal(phaseOf({ gradedAll: 0, pending: 0, practiced: 0, real: 5 }, { qualify: 0 }, 3), "qualified");
    // Mid-qualifying when practice was turned on: keeps qualifying.
    assert.equal(phaseOf({ gradedAll: 1, pending: 0, practiced: 0 }, { qualify: 3 }, 2), "qualifying");
    // No practice ready (the caller passes 0): straight to qualifying.
    assert.equal(phaseOf({ gradedAll: 0, pending: 0, practiced: 0 }, { qualify: 3 }, 0), "qualifying");
  });
});
