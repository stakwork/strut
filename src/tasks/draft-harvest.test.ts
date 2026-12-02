import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createTasks, memoryTaskStores, openTaskStores, TaskError, type TasksService } from "./tasks.js";
import { dirTestFiles } from "./test-files.js";
import { openPayProblem } from "./task-tests.js";
import { testsText, typeCard, mergeType } from "./set-type.js";
import { createStrut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { createRegistry } from "../steps/registry.js";
import { defineStep } from "../core.js";
import { z } from "zod";
import { createHonoApp } from "../server.js";
import { inProcessDoor, STAFF_ROUTES } from "../steps/lib/_admin-door.js";
import approveTestStep from "../steps/lib/staff/approve-test.js";
import staffTestsStep from "../steps/lib/staff/tests.js";

const MATCH = {
  type: "object",
  properties: { same: { type: "boolean" }, note: { type: "string" } },
  required: ["same"],
};
const YES = { same: true };
const NO = { same: false };
const TYPE = "pet-match";

const refused = (code: string, msg?: RegExp) => (err: unknown) => {
  assert.ok(err instanceof TaskError, `expected TaskError, got ${err}`);
  assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
  if (msg) assert.match(err.message, msg);
  return true;
};

// ── SQLite & Memory store suites ────────────────────────────────────────────

for (const backend of ["SQLite", "memory"] as const) {
  describe(`draft tests, approval & auto-harvest: ${backend}`, () => {
    let dir: string;
    let svc: TasksService;
    let tNow: number;
    let runFiles: Map<string, Uint8Array>;
    let testFilesDir: string;

    const makeSvc = (opts: { withTestFiles?: boolean } = {}) => {
      const testFiles = opts.withTestFiles === false ? undefined : dirTestFiles(testFilesDir);
      return createTasks({
        open: async () => (backend === "SQLite" ? openTaskStores({ file: join(dir, "tasks", "tasks.db") }) : memoryTaskStores()),
        now: () => tNow,
        random: () => 0,
        ...(testFiles ? { testFiles } : {}),
        bytes: async (_task, path) => runFiles.get(path),
      });
    };

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), `strut-draft-harvest-${backend}-`));
      testFilesDir = join(dir, "test-files");
      tNow = 1_700_000_000_000;
      runFiles = new Map();
      svc = makeSvc();
    });

    afterEach(async () => {
      await svc.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it("draft isolation: drafts are never served by takeTest, never counted in readyTests, and never satisfy openPayProblem", async () => {
      await svc.capability.setType(TYPE, {
        app: "workers",
        answer: MATCH,
        open: true,
        paySats: 10,
        tests: { practice: 1, qualify: 2, minGraded: 2, window: 5, threshold: 0.5 },
      });

      const dCheck = await svc.tests.create({ type: TYPE, kind: "check", status: "draft", show: { q: "draft-check" }, expected: YES });
      const dPractice = await svc.tests.create({ type: TYPE, kind: "practice", status: "draft", show: { q: "draft-practice" }, expected: YES });
      const aCheck = await svc.tests.create({ type: TYPE, kind: "check", show: { q: "approved-check" }, expected: YES });
      assert.equal(dCheck.status, "draft");
      assert.equal(dPractice.status, "draft");
      assert.equal(aCheck.status, "approved", "manual create defaults to approved");

      // Filtering by status
      assert.deepEqual((await svc.tests.list({ type: TYPE, status: "draft" })).map((x) => x.id), [dCheck.id, dPractice.id]);
      assert.deepEqual((await svc.tests.list({ type: TYPE, status: "approved" })).map((x) => x.id), [aCheck.id]);

      // readyTests counts only approved tests (both check and practice)
      const [typeRow] = await svc.capability.types();
      const stats1 = await svc.capability.stats();
      assert.equal(stats1.types[0]!.readyTests, 1, "only the 1 approved check test counts");
      assert.ok(openPayProblem(typeRow!, stats1.types[0]!.readyTests), "1 approved check < qualify 2 still blocks newcomers");

      // Draft practice test is never served; worker in practicing phase gets none
      await svc.capability.grant("ann", TYPE);
      const nextPractice = await svc.capability.next("ann", { type: TYPE, app: "workers", practice: true });
      assert.deepEqual(nextPractice, { none: true }, "draft practice test is never served");

      // Approve the draft practice test -> now served!
      const approvedPractice = await svc.tests.approve(dPractice.id, { kind: "practice", explain: "Look at the ears" });
      assert.equal(approvedPractice.status, "approved");
      assert.equal(approvedPractice.kind, "practice");
      assert.equal(approvedPractice.explain, "Look at the ears");

      const gotPractice = await svc.capability.next("ann", { type: TYPE, app: "workers", practice: true });
      assert.ok(!("none" in gotPractice) && gotPractice.practice === true);
      assert.deepEqual(gotPractice.show, { q: "draft-practice" });
      await svc.capability.submit("ann", { lease: gotPractice.lease, answer: YES, app: "workers" });

      // Newcomer "bob" on an open paid type is blocked by openPayProblem while readyTests (1) < qualify (2)
      await assert.rejects(
        svc.capability.next("bob", { type: TYPE, app: "workers" }),
        refused("not_active", /has 1 now/),
        "draft check does not satisfy openPayProblem",
      );

      // Approve dCheck as check -> readyTests becomes 2, openPayProblem clears, bob can now enter and practice + qualify on both checks
      await svc.tests.approve(dCheck.id, { kind: "check" });
      const [typeRow2] = await svc.capability.types();
      const stats2 = await svc.capability.stats();
      assert.equal(stats2.types[0]!.readyTests, 2);
      assert.equal(openPayProblem(typeRow2!, stats2.types[0]!.readyTests), undefined);

      // bob practices 1, then qualifies on both approved checks
      const bp = await svc.capability.next("bob", { type: TYPE, app: "workers" });
      assert.ok(!("none" in bp) && bp.practice === true);
      await svc.capability.submit("bob", { lease: bp.lease, answer: YES, app: "workers" });

      const q1 = await svc.capability.next("bob", { type: TYPE, app: "workers" });
      assert.ok(!("none" in q1) && !q1.practice);
      await svc.capability.submit("bob", { lease: q1.lease, answer: YES, app: "workers" });
      await svc.grading();

      const q2 = await svc.capability.next("bob", { type: TYPE, app: "workers" });
      assert.ok(!("none" in q2) && !q2.practice);
      assert.notDeepEqual(q2.show, q1.show, "both approved checks are served");
    });

    it("approve is idempotent on already-approved tests and refuses retired tests", async () => {
      await svc.capability.setType(TYPE, { app: "workers", answer: MATCH, tests: { qualify: 1, minGraded: 1, window: 5, threshold: 0.5 } });
      const draft = await svc.tests.create({ type: TYPE, status: "draft", show: { q: 1 }, expected: YES });

      // Approve as practice with explain
      const a1 = await svc.tests.approve(draft.id, { kind: "practice", explain: "Hint 1" });
      assert.equal(a1.status, "approved");
      assert.equal(a1.kind, "practice");
      assert.equal(a1.explain, "Hint 1");

      // Idempotent while unserved (can also change kind/explain before served)
      const a2 = await svc.tests.approve(draft.id, { kind: "check", explain: "Hint 2" });
      assert.equal(a2.status, "approved");
      assert.equal(a2.kind, "check");
      assert.equal(a2.explain, "Hint 2");

      // Serve it once, then idempotent approve with same kind & no explain succeeds
      await svc.capability.grant("ann", TYPE);
      const leased = await svc.capability.next("ann", { type: TYPE, app: "workers" });
      assert.ok(!("none" in leased));
      const a3 = await svc.tests.approve(draft.id, { kind: "check" });
      assert.equal(a3.status, "approved");
      assert.equal(a3.kind, "check");
      assert.equal(a3.served, 1);

      // Trying to change kind after served is refused
      await assert.rejects(svc.tests.approve(draft.id, { kind: "practice" }), refused("in_use"));

      // Retired test is refused
      const draft2 = await svc.tests.create({ type: TYPE, status: "draft", show: { q: 2 }, expected: NO });
      await svc.tests.retire(draft2.id, "staff");
      await assert.rejects(svc.tests.approve(draft2.id, { kind: "check" }), refused("in_use", /retired/));

      // Missing test is refused
      await assert.rejects(svc.tests.approve("no-such-test", { kind: "check" }), refused("unknown_test"));
    });

    it("auto-harvest on staff ok review: creates draft with copied files, deduplicates by fromTask, and respects harvest=false", async () => {
      runFiles.set("dog.jpg", new Uint8Array([1, 2, 3, 4]));
      await svc.capability.setType(TYPE, {
        app: "workers",
        answer: MATCH,
        tests: { rate: 0, newRate: 0, qualify: 0, harvest: false },
      });
      await svc.capability.grant("ann", TYPE);

      // Task 1 with harvest: false -> no draft created on ok
      const { task: t1 } = await svc.capability.ensure({
        type: TYPE,
        workflow: "wf",
        runId: "r1",
        path: "p1",
        show: { q: "no-harvest" },
        files: ["dog.jpg"],
      });
      const l1 = await svc.capability.next("ann", { type: TYPE, app: "workers" });
      assert.ok(!("none" in l1));
      await svc.capability.submit("ann", { lease: l1.lease, answer: YES, app: "workers" });
      await svc.review({ task: t1.id, verdict: "ok", by: "admin" });
      assert.equal((await svc.tests.list({ type: TYPE })).length, 0, "harvest=false creates no draft");

      // Enable harvest: true
      await svc.capability.setType(TYPE, {
        app: "workers",
        answer: MATCH,
        holdHours: 24,
        tests: { rate: 0, newRate: 0, qualify: 0, harvest: true },
      });
      const { task: t2 } = await svc.capability.ensure({
        type: TYPE,
        workflow: "wf",
        runId: "r2",
        path: "p2",
        show: { q: "harvest-me" },
        files: ["dog.jpg"],
      });
      const l2 = await svc.capability.next("ann", { type: TYPE, app: "workers" });
      assert.ok(!("none" in l2));
      await svc.capability.submit("ann", { lease: l2.lease, answer: { same: true, note: "clearly" }, app: "workers" });

      // Rejection does NOT harvest
      await svc.review({ task: t2.id, verdict: "rejected", why: "check again", by: "admin" });
      assert.equal((await svc.tests.list({ type: TYPE, status: "draft" })).length, 0);

      // Marking ok DOES harvest
      await svc.review({ task: t2.id, verdict: "ok", by: "admin" });
      const drafts = await svc.tests.list({ type: TYPE, status: "draft" });
      assert.equal(drafts.length, 1);
      const d = drafts[0]!;
      assert.equal(d.status, "draft");
      assert.equal(d.fromTask, t2.id);
      assert.equal(d.fromWorker, "ann");
      assert.deepEqual(d.show, { q: "harvest-me" });
      assert.deepEqual(d.expected, { same: true, note: "clearly" });
      assert.deepEqual(d.files, ["dog.jpg"]);
      assert.equal(d.ready, true, "task file was copied into testFiles");

      // Deduplication: reviewing rejected then ok again does NOT create a second draft
      await svc.review({ task: t2.id, verdict: "rejected", why: "wait", by: "admin" });
      await svc.review({ task: t2.id, verdict: "ok", by: "admin" });
      assert.equal((await svc.tests.list({ type: TYPE, status: "draft" })).length, 1, "no duplicate draft for same fromTask");
    });

    it("auto-harvest on unanimous copies: harvests unanimous agreement, skips non-unanimous, and excludes ALL contributing workers", async () => {
      await svc.capability.setType(TYPE, {
        app: "workers",
        answer: MATCH,
        copies: { max: 3, agree: 2, compare: "equal", onDisagree: "more" },
        tests: { rate: 1, newRate: 1, qualify: 0, harvest: true },
      });
      await svc.capability.grant("ann", TYPE);
      await svc.capability.grant("bob", TYPE);
      await svc.capability.grant("cat", TYPE);
      await svc.capability.grant("dan", TYPE);

      // Task 1: 2 copies, unanimous agreement -> harvested!
      const { task: t1 } = await svc.capability.ensure({
        type: TYPE,
        workflow: "wf",
        runId: "r1",
        path: "p1",
        show: { q: "unanimous" },
        copies: 2,
      });
      const a1 = await svc.capability.next("ann", { type: TYPE, app: "workers" });
      const b1 = await svc.capability.next("bob", { type: TYPE, app: "workers" });
      assert.ok(!("none" in a1) && !("none" in b1));
      await svc.capability.submit("ann", { lease: a1.lease, answer: YES, app: "workers" });
      await svc.capability.submit("bob", { lease: b1.lease, answer: YES, app: "workers" });

      const drafts1 = await svc.tests.list({ type: TYPE, status: "draft" });
      assert.equal(drafts1.length, 1);
      const harvested = drafts1[0]!;
      assert.equal(harvested.fromTask, t1.id);
      assert.deepEqual(harvested.expected, YES);

      // Dedup: staff reviewing ann's answer ok afterwards creates no second draft
      await svc.review({ task: t1.id, worker: "ann", verdict: "ok", by: "admin" });
      assert.equal((await svc.tests.list({ type: TYPE, status: "draft" })).length, 1);

      // Task 2: 2 copies disagree -> 3rd copy agrees (2 of 3, NOT unanimous) -> NOT harvested!
      const { task: t2 } = await svc.capability.ensure({
        type: TYPE,
        workflow: "wf",
        runId: "r2",
        path: "p2",
        show: { q: "split" },
        copies: 2,
      });
      const a2 = await svc.capability.next("ann", { type: TYPE, app: "workers" });
      const b2 = await svc.capability.next("bob", { type: TYPE, app: "workers" });
      assert.ok(!("none" in a2) && !("none" in b2));
      await svc.capability.submit("ann", { lease: a2.lease, answer: YES, app: "workers" });
      await svc.capability.submit("bob", { lease: b2.lease, answer: NO, app: "workers" });
      const c2 = await svc.capability.next("cat", { type: TYPE, app: "workers" });
      assert.ok(!("none" in c2));
      await svc.capability.submit("cat", { lease: c2.lease, answer: YES, app: "workers" });
      assert.equal((await svc.tests.list({ type: TYPE, status: "draft" })).length, 1, "2-of-3 non-unanimous agreement is not harvested");
      assert.equal((await svc.capability.task(t2.id))?.status, "settled");

      // Approve harvested draft as PRACTICE first: neither ann nor bob (both answered t1) may be served it; cat IS served it!
      await svc.tests.approve(harvested.id, { kind: "practice" });
      assert.deepEqual(await svc.capability.next("ann", { type: TYPE, app: "workers", practice: true }), { none: true }, "ann answered fromTask, excluded from practice");
      assert.deepEqual(await svc.capability.next("bob", { type: TYPE, app: "workers", practice: true }), { none: true }, "bob answered fromTask, excluded from practice");

      // Now switch harvested test (still unserved!) to CHECK and ensure a real task so check can replace it
      await svc.tests.approve(harvested.id, { kind: "check" });
      await svc.capability.ensure({ type: TYPE, workflow: "wf", runId: "r3", path: "p3", show: { q: "real" }, copies: 1 });

      // Neither ann nor bob gets the harvested check (they get the real task or none); dan gets the harvested check!
      const danGot = await svc.capability.next("dan", { type: TYPE, app: "workers" });
      assert.ok(!("none" in danGot));
      assert.deepEqual(danGot.show, { q: "unanimous" }, "dan did not answer fromTask and gets the harvested check");
      await svc.capability.submit("dan", { lease: danGot.lease, answer: YES, app: "workers" });

      // Verify ann and bob still never get the harvested check (create another real task and make sure they get real, not harvested)
      const annGot = await svc.capability.next("ann", { type: TYPE, app: "workers" });
      assert.ok(!("none" in annGot));
      assert.deepEqual(annGot.show, { q: "real" }, "ann gets real task, never the harvested test");
      await svc.capability.skip("ann", { lease: annGot.lease, app: "workers" });

      const bobGot = await svc.capability.next("bob", { type: TYPE, app: "workers" });
      assert.ok(!("none" in bobGot));
      assert.deepEqual(bobGot.show, { q: "real" }, "bob gets real task, never the harvested test");
    });

    it("harvest errors never fail review or task settlement", async () => {
      await svc.close();
      // Construct service WITHOUT testFiles so harvesting a task with files fails inside fromTask
      svc = makeSvc({ withTestFiles: false });
      runFiles.set("pic.jpg", new Uint8Array([9, 8, 7]));
      await svc.capability.setType(TYPE, {
        app: "workers",
        answer: MATCH,
        tests: { rate: 0, newRate: 0, qualify: 0, harvest: true },
      });
      await svc.capability.grant("ann", TYPE);
      const { task } = await svc.capability.ensure({
        type: TYPE,
        workflow: "wf",
        runId: "r1",
        path: "p1",
        show: { q: "has-file" },
        files: ["pic.jpg"],
      });
      const l = await svc.capability.next("ann", { type: TYPE, app: "workers" });
      assert.ok(!("none" in l));
      await svc.capability.submit("ann", { lease: l.lease, answer: YES, app: "workers" });

      // Review succeeds even though harvest fails internally
      const res = await svc.review({ task: task.id, verdict: "ok", by: "admin" });
      assert.equal(res.review.verdict, "ok");
      assert.equal((await svc.tests.list({ type: TYPE })).length, 0);
    });
  });
}

// ── SQLite migration for status column ──────────────────────────────────────

describe("SQLite migration adds tests.status default 'approved'", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "strut-draft-mig-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("migrates a tasks.db whose tests table predates status column", async () => {
    const storeDir = join(dir, "tasks");
    // Open once to create schema, then drop the status column by rebuilding tests without it
    const s1 = await openTaskStores({ file: join(storeDir, "tasks.db") });
    await s1.tasks.putType({
      name: TYPE,
      app: "workers",
      answer: MATCH,
      leaseSeconds: 600,
      withinHours: 72,
      enabled: true,
      open: true,
      changedAt: 1,
    });
    await s1.tasks.putTest({
      id: "legacy-1",
      type: TYPE,
      show: { q: "old" },
      files: [],
      expected: YES,
      ready: true,
      created: 1,
    });
    await s1.close();

    // Simulate pre-Item-4 DB without status column
    const db = new DatabaseSync(join(storeDir, "tasks.db"));
    db.exec(`
      create table tests_old (
        id text primary key, type text not null, kind text not null default 'check',
        show text not null, files text not null, expected text not null, explain text,
        grade text, from_task text, from_worker text, ready integer not null,
        created integer not null, created_by text, retired integer, retired_by text,
        served integer not null default 0
      ) strict;
      insert into tests_old select id, type, kind, show, files, expected, explain, grade, from_task, from_worker, ready, created, created_by, retired, retired_by, served from tests;
      drop table tests;
      alter table tests_old rename to tests;
    `);
    db.close();

    // Reopen: ADDED adds status default 'approved', legacy test is approved and ready
    const s2 = await openTaskStores({ file: join(storeDir, "tasks.db") });
    try {
      const t = await s2.tasks.test("legacy-1");
      assert.ok(t);
      assert.equal(t.status, "approved");
      assert.equal(await s2.tasks.readyTests(TYPE, "check"), 1);
    } finally {
      await s2.close();
    }
  });
});

// ── Routes, staff/approve-test, task/set-type & task/propose-test in workflow ─

describe("routes, staff/approve-test, tests.harvest & task/propose-test workflow step", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "strut-draft-routes-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("routes support status filter, POST /tasks/tests/:id/approve, staff/approve-test, and tests.harvest validation", async () => {
    const strut = await createStrut({ dataDir: dir, apiKey: "secret", apps: false, seeds: false });
    try {
      const app = strut.app;
      const req = (method: string, path: string, body?: unknown) =>
        app.request(path, {
          method,
          headers: { "x-api-key": "secret", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });

      // Invalid tests.harvest is refused
      const badHarvest = await req("PUT", `/tasks/types/${TYPE}`, { app: "workers", answer: MATCH, tests: { harvest: "yes" } });
      assert.equal(badHarvest.status, 400);

      // Valid tests.harvest: true is saved
      const okType = await req("PUT", `/tasks/types/${TYPE}`, { app: "workers", answer: MATCH, tests: { harvest: true } });
      assert.equal(okType.status, 200);
      const savedType = (await okType.json() as { type: { tests?: { harvest?: boolean } } }).type;
      assert.equal(savedType.tests?.harvest, true);

      // Create draft and approved tests via POST /tasks/tests
      const rDraft = await req("POST", "/tasks/tests", { type: TYPE, status: "draft", show: { q: "d" }, expected: YES });
      assert.equal(rDraft.status, 200);
      const draft = (await rDraft.json() as { test: { id: string; status: string } }).test;
      assert.equal(draft.status, "draft");

      const rApproved = await req("POST", "/tasks/tests", { type: TYPE, show: { q: "a" }, expected: NO });
      assert.equal(rApproved.status, 200);
      const approved = (await rApproved.json() as { test: { id: string; status: string } }).test;
      assert.equal(approved.status, "approved");

      // GET /tasks/tests?status=draft|approved
      const listDrafts = await (await req("GET", `/tasks/tests?type=${TYPE}&status=draft`)).json() as { tests: Array<{ id: string }> };
      assert.deepEqual(listDrafts.tests.map((x) => x.id), [draft.id]);
      const listApproved = await (await req("GET", `/tasks/tests?type=${TYPE}&status=approved`)).json() as { tests: Array<{ id: string }> };
      assert.deepEqual(listApproved.tests.map((x) => x.id), [approved.id]);

      // POST /tasks/tests/:id/approve
      const rApprove = await req("POST", `/tasks/tests/${draft.id}/approve`, { kind: "practice", explain: "Good example" });
      assert.equal(rApprove.status, 200);
      const afterApprove = (await rApprove.json() as { test: { status: string; kind: string; explain?: string } }).test;
      assert.equal(afterApprove.status, "approved");
      assert.equal(afterApprove.kind, "practice");
      assert.equal(afterApprove.explain, "Good example");

      // Idempotent re-approve via route
      const rApproveAgain = await req("POST", `/tasks/tests/${draft.id}/approve`, { kind: "practice" });
      assert.equal(rApproveAgain.status, 200);

      // Retired test refused with 409
      const rDraft2 = await req("POST", "/tasks/tests", { type: TYPE, status: "draft", show: { q: "d2" }, expected: YES });
      const draft2 = (await rDraft2.json() as { test: { id: string } }).test;
      await req("DELETE", `/tasks/tests/${draft2.id}`);
      const rRetired = await req("POST", `/tasks/tests/${draft2.id}/approve`, { kind: "check" });
      assert.equal(rRetired.status, 409);

      // staff/approve-test and staff/tests { status } through the staff door
      const draft3 = (await (await req("POST", "/tasks/tests", { type: TYPE, status: "draft", show: { q: "d3" }, expected: YES })).json() as { test: { id: string } }).test;
      const staffDoor = inProcessDoor((r) => {
        const h = new Headers(r.headers);
        h.set("x-api-key", "secret");
        return app.request(new Request(r, { headers: h }));
      }, STAFF_ROUTES, "staff");
      const staffCtx = { app: { name: "stakwork/workers/workers", version: "v1", packageAdmin: true, admin: true }, services: { staffAdmin: staffDoor } } as never;

      const staffDrafts = (await staffTestsStep.run({ type: TYPE, status: "draft", retired: false }, staffCtx)) as { tests: Array<{ id: string }> };
      assert.deepEqual(staffDrafts.tests.map((x) => x.id), [draft3.id]);

      const staffApproved = (await approveTestStep.run({ id: draft3.id, kind: "check", explain: "Approved via step" }, staffCtx)) as {
        test: { status: string; kind: string; explain: string };
      };
      assert.equal(staffApproved.test.status, "approved");
      assert.equal(staffApproved.test.kind, "check");
      assert.equal(staffApproved.test.explain, "Approved via step");

      // set-type helpers: mergeType & testsText include harvest
      const merged = mergeType(TYPE, undefined, { app: "workers", answer: MATCH, tests: { harvest: true } });
      assert.equal((merged.tests as { harvest?: boolean })?.harvest, true);
      const card = typeCard({ name: TYPE, app: "workers", answer: MATCH, tests: { harvest: true } }, {});
      assert.ok(card.fields?.some((f) => f.label === "Tests" && /auto-harvests drafts/.test(f.value)));
    } finally {
      await strut.close();
    }
  });

  it("task/propose-test in a workflow run creates a draft test with copied artifact files, validates schema, and redacts expected from run logs", async () => {
    const ws = new WorkspaceManager(join(dir, "ws"));
    const writeFileStep = defineStep({
      type: "test/write-artifact",
      input: z.object({ name: z.string(), text: z.string() }),
      output: z.object({ path: z.string() }),
      async run(cfg, ctx) {
        await ctx!.services.artifacts!.write(ctx!.runId, cfg.name, new TextEncoder().encode(cfg.text));
        return { path: cfg.name };
      },
    });

    const SECRET_NOTE = "SUPER_SECRET_EXPECTED_ANSWER_991827";
    await ws.publishWorkflow("propose-wf", "v1", {
      steps: [
        { id: "mk", type: "test/write-artifact", config: { name: "sample.txt", text: "hello-test-file" } },
        {
          id: "draft",
          type: "task/propose-test",
          depends: ["mk"],
          config: {
            type: TYPE,
            kind: "practice",
            show: { prompt: "Is this the same pet?" },
            expected: { same: true, note: SECRET_NOTE },
            explain: "Compare the markings.",
            files: ["{{ mk.path }}"],
          },
        },
      ],
    });
    await ws.publishWorkflow("propose-bad", "v1", {
      steps: [
        {
          id: "draft",
          type: "task/propose-test",
          config: {
            type: TYPE,
            show: { prompt: "Bad expected" },
            expected: { same: "not-a-boolean" },
          },
        },
      ],
    });

    const store = new MemoryRunStore();
    const strut = await createStrut({
      workspace: ws,
      store,
      registry: await createRegistry([writeFileStep]),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      autoResume: false,
      stt: false,
    });
    try {
      await strut.tasks.capability.setType(TYPE, { app: "workers", answer: MATCH, tests: {} });

      // 1. Valid workflow run creates draft test with copied artifact file
      const res = await strut.run("propose-wf", {});
      assert.equal(res.status, "success", JSON.stringify(res.error));
      const out = res.output as { test: { id: string; status: string; kind: string; files: string[]; ready: boolean; expected?: unknown } };
      assert.equal(out.test.status, "draft");
      assert.equal(out.test.kind, "practice");
      assert.deepEqual(out.test.files, ["sample.txt"]);
      assert.equal(out.test.ready, true);
      assert.equal("expected" in out.test, false, "step output omits expected so it never enters step.end logs");

      // Check the persisted test in the store has the expected answer & copied file
      const stored = await strut.tasks.tests.get(out.test.id);
      assert.ok(stored);
      assert.equal(stored.test.status, "draft");
      assert.deepEqual(stored.test.expected, { same: true, note: SECRET_NOTE });
      assert.equal(stored.test.explain, "Compare the markings.");
      assert.equal(stored.test.createdBy, "workflow:propose-wf");

      // Check run event log NEVER contains SECRET_NOTE (redacted in step.start and omitted from step.end)
      const events = await store.getRunEvents("propose-wf", res.runId);
      const serialized = JSON.stringify(events);
      assert.equal(serialized.includes(SECRET_NOTE), false, "expected answer must never appear in run logs");
      const startEvt = events.find((e) => e.type === "step.start" && e.stepType === "task/propose-test");
      assert.ok(startEvt && "input" in startEvt);
      assert.equal((startEvt.input as { expected?: unknown }).expected, "[redacted]");

      // 2. Invalid expected fails schema validation
      const bad = await strut.run("propose-bad", {});
      assert.equal(bad.status, "error");
      assert.match(bad.error?.message ?? "", /expected:/);
    } finally {
      await strut.close();
    }
  });
});
