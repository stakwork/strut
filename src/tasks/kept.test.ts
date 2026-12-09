import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTasks, memoryTaskStores, openTaskStores, tasksPath, TaskError, type StandingTask, type TaskErrorCode, type TasksService, type TaskTypeInput, type WorkerTask } from "./tasks.js";
import { KEPT_UNTIL, keptFiles, type TaskRecord } from "./task-store.js";
import { KEPT_FILES_MAX, removeAnswerFiles, saveAnswerAttachments } from "./answer-files.js";
import { fileArtifactsCapability, type ArtifactsCapability } from "../capabilities.js";
import { fileResult } from "../runs.js";
import { MemoryLedgerStore } from "../payments/ledger-memory.js";
import { RunController } from "../run-control.js";

/**
 * Kept tasks (docs/tasks.md "Kept tasks"): a standing type saved `keep` is
 * work a person does over days — a document scanned a page at a time. Its
 * task has no timer and is not the one task in a worker's hand; the worker
 * saves an answer and files to it as they go, reads them back, and hands it
 * in once: one task, one run, every file in order. One that was sent back is
 * fixed in a new task started from it. One suite over the SQLite file and
 * the memory twin, the files on a real artifacts folder.
 */

const T0 = Date.parse("2026-12-04T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const TYPE = "scans/dissertation";
const APP = "scanner";
const FLOW = "dissertation-flow";
const SAT = 1000;
const ANSWER = { type: "object", properties: { title: { type: "string" }, author: { type: "string" } }, required: ["title"] };
const SHOW = { ask: "Scan a dissertation, a page at a time" };
const refused = (code: TaskErrorCode, re?: RegExp) => (e: unknown) => e instanceof TaskError && e.code === code && (!re || re.test(e.message));
/** One page's photo: a JPEG's first bytes, then `text`, so each is its own. */
const HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
const page = (text: string, name = "image.jpg") => ({ name, mediaType: "image/jpeg", data: Buffer.concat([HEAD, Buffer.from(text)]).toString("base64") });
/** What a page's photo says, read back. */
const said = (f: { base64?: string }) => Buffer.from(f.base64 ?? "", "base64").subarray(HEAD.length).toString();

for (const impl of ["SQLite", "memory"] as const) {
  describe(`kept tasks: ${impl}`, () => {
    let dir: string;
    let svc: TasksService;
    let clock = T0;
    let runs = 0;
    let artifacts: ArtifactsCapability;
    let ledger: MemoryLedgerStore;
    let launched: TaskRecord[];
    let workflows: Record<string, StandingTask | { problem: string }>;
    /** The removals the service started and does not wait on. */
    let removing: Promise<void>[];
    /** Run once at the next copy of a fix's files, or the next ledger read:
     *  what happens meanwhile, at the worst moment. */
    let duringCopy: (() => Promise<void>) | undefined;
    let duringLedger: (() => Promise<void>) | undefined;
    const once = async (hook: (() => Promise<void>) | undefined) => hook?.();
    const tasks = () => svc.capability;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-kept-"));
      clock = T0;
      runs = 0;
      launched = [];
      removing = [];
      duringCopy = undefined;
      duringLedger = undefined;
      ledger = new MemoryLedgerStore();
      artifacts = fileArtifactsCapability(join(dir, "artifacts"));
      workflows = { [FLOW]: { path: `${FLOW}/ask`, show: SHOW }, "label-flow": { path: "label-flow/photo", show: { ask: "A label" } } };
      svc = createTasks({
        open: impl === "SQLite" ? () => openTaskStores({ dataDir: dir }) : async () => memoryTaskStores(),
        ...(impl === "SQLite" ? { exists: () => existsSync(tasksPath(dir)) } : {}),
        now: () => clock,
        random: () => 0.999,
        ledger: async () => {
          const hook = duringLedger;
          duringLedger = undefined;
          await once(hook);
          return ledger;
        },
        ledgerIfAny: async () => ledger,
        standing: async (_type, workflow) => workflows[workflow] ?? { problem: `no workflow ${workflow} here` },
        launch: async (t) => void launched.push(t),
        runId: () => `run-${++runs}`,
        saveAttachments: (t, files) => saveAnswerAttachments(artifacts, t.runId, t.id, files),
        removeAttachments: (t, paths) => {
          const p = artifacts.dir(t.runId).then((root) => removeAnswerFiles(root, t.id, paths));
          removing.push(p);
          return p;
        },
        copyAttachments: async (from, to, files) => {
          const hook = duringCopy;
          duringCopy = undefined;
          await once(hook);
          const out = [];
          for (const f of files) out.push(...(await saveAnswerAttachments(artifacts, to.runId, to.id, [{ name: f.name, mediaType: f.mediaType, bytes: Buffer.from(await artifacts.read(from.runId, f.path)) }])));
          return out;
        },
        file: async (t, path) => {
          try {
            return fileResult(path, await artifacts.read(t.runId, path));
          } catch {
            return null;
          }
        },
      });
    });
    afterEach(async () => {
      await svc.close();
      await rm(dir, { recursive: true, force: true });
    });

    const kept = (more: Partial<TaskTypeInput> = {}) =>
      tasks().setType(TYPE, { app: APP, answer: ANSWER, standing: { workflow: FLOW }, keep: true, attachments: { max: 500, min: 1, types: ["image/*"] }, ...more }, "staff");
    const start = async (actor = "ann", o: { from?: string } = {}) => {
      const got = await tasks().next(actor, { app: APP, type: TYPE, ...o });
      assert.ok(!("none" in got), `${actor} got nothing`);
      return got as WorkerTask;
    };
    /** Removed files leave the disk off the answer's path: wait for them,
     *  not for a guess at how long a slow disk takes (CI, 2026-12-08). */
    const settled = async () => void (await Promise.allSettled(removing.splice(0)));
    const onDisk = async (t: WorkerTask | { lease: string }) => {
      const view = (await tasks().list({})).find((x) => x.leases.some((l) => l.id === t.lease))!;
      return (await artifacts.list(view.runId)).filter((p) => p.startsWith(`tasks/${view.id}/`));
    };

    it("is a standing type of one answer: the save says what stands in the way, and keeps what it leaves out", async () => {
      const saved = await kept({ paySats: 50, payPer: "file" });
      assert.equal(saved.keep, true);
      assert.equal(saved.payPer, "file");
      assert.equal(saved.attachments?.max, 500);
      // A page that does not know the fields (an older editor) keeps them.
      const again = await tasks().setType(TYPE, { app: APP, answer: ANSWER, standing: { workflow: FLOW }, attachments: { max: 500, min: 1, types: ["image/*"] }, paySats: 50 }, "staff");
      assert.equal(again.keep, true);
      assert.equal(again.payPer, "file");
      assert.equal((await tasks().setType(TYPE, { app: APP, answer: ANSWER, standing: { workflow: FLOW }, attachments: { max: 500 }, paySats: 50, payPer: "answer" }, "staff")).payPer, undefined);

      await assert.rejects(tasks().setType("plain", { app: APP, answer: ANSWER, keep: true }), refused("bad_request", /no standing workflow/));
      await assert.rejects(kept({ tests: {} }), refused("bad_request", /has tests/));
      await assert.rejects(kept({ copies: {} }), refused("bad_request", /has copies/));
      await assert.rejects(kept({ pick: true }), refused("bad_request", /pick their task/));
      await assert.rejects(tasks().setType("flat", { app: APP, answer: ANSWER, standing: { workflow: FLOW }, attachments: { max: 3 }, paySats: 5, payPer: "file" }), refused("bad_request", /keep true/));
      await assert.rejects(kept({ attachments: null, paySats: 5, payPer: "file" }), refused("bad_request", /attachments rule/));
      // A kept type's answer may hold a book's pages; any other, ten.
      assert.equal((await kept({ attachments: { max: KEPT_FILES_MAX } })).attachments?.max, KEPT_FILES_MAX);
      await assert.rejects(kept({ attachments: { max: KEPT_FILES_MAX + 1 } }), refused("bad_request", /1 to 5000/));
      await assert.rejects(tasks().setType("ten", { app: APP, answer: ANSWER, attachments: { max: 11 } }), refused("bad_request", /1 to 10/));
      await assert.rejects(kept({ attachments: { max: 5000 }, paySats: 500, payPer: "file" }), refused("bad_request", /more than an answer may earn/));
    });

    it("starts with no timer, and the one opened and left empty comes back in place of a second", async () => {
      await kept();
      const a = await start();
      assert.equal(a.kept, true);
      assert.equal(a.expires, KEPT_UNTIL);
      assert.ok(Number.isFinite(new Date(a.expires).getTime()), "a date a page can hold");
      assert.deepEqual(a.saved, { files: [] });
      assert.equal((await start()).lease, a.lease, "nothing in it yet: the same one");

      await tasks().save("ann", { lease: a.lease, add: [page("p1")] });
      const b = await start();
      assert.notEqual(b.lease, a.lease, "the first holds a page now: a second is made");
      await tasks().save("ann", { lease: b.lease, answer: { title: "Second" } });
      const c = await start();
      assert.notEqual(c.lease, b.lease, "an answer saved counts as something in it");
      assert.equal((await tasks().history("ann", { app: APP, kept: true })).items.length, 3);

      // A year on, after every sweep, all three are still theirs to save to.
      clock += 400 * DAY;
      await svc.sweep();
      assert.equal((await tasks().save("ann", { lease: a.lease, add: [page("p2")] })).files.length, 2);
      assert.equal((await tasks().history("ann", { app: APP, kept: true })).items.filter((i) => i.status === "open").length, 3);
    });

    it("is beside the task in a worker's hand, never in its place", async () => {
      await kept();
      await tasks().setType("labels", { app: APP, answer: ANSWER, standing: { workflow: "label-flow" } }, "staff");
      const draft = await start();
      await tasks().save("ann", { lease: draft.lease, add: [page("p1")] });
      // Holding a kept task, they take another task, and a second kept one.
      const label = (await tasks().next("ann", { app: APP, type: "labels" })) as WorkerTask;
      assert.equal(label.type, "labels");
      assert.equal(label.kept, undefined);
      const second = await start();
      assert.notEqual(second.lease, draft.lease);
      // The task in hand is the label: `me` says so, and an ask for the next
      // of anything hands it back, never a kept one.
      const me = await tasks().me("ann", { app: APP });
      assert.equal(me.holding?.lease, label.lease);
      assert.equal(me.types.find((t) => t.name === TYPE)?.keep, true);
      assert.equal(((await tasks().next("ann", { app: APP })) as WorkerTask).lease, label.lease);
      await tasks().submit("ann", { lease: label.lease, answer: { title: "A label" }, app: APP });
      // Nothing in hand now: the next of anything makes a label, never a kept task.
      assert.equal(((await tasks().next("ann", { app: APP })) as WorkerTask).type, "labels");
      // Other workers start theirs at the same time.
      for (const w of ["bob", "cat", "dan"]) assert.equal((await start(w)).kept, true);
      assert.equal((await tasks().stats({ type: TYPE })).types[0]!.holding, 5, "each one in progress is counted on its type");
    });

    it("saves as they go: files in order, placed, taken off, and an answer", async () => {
      await kept();
      const t = await start();
      let s = await tasks().save("ann", { lease: t.lease, add: [page("p1"), page("p2")] });
      assert.deepEqual(s.files.map((f) => f.name), ["image.jpg", "image.jpg"], "two photos of one name are two files");
      assert.equal(new Set(s.files.map((f) => f.path)).size, 2);
      s = await tasks().save("ann", { lease: t.lease, add: [{ ...page("p3", "c.jpg") }] });
      assert.equal(s.files.length, 3);
      // A missed page goes where it belongs.
      s = await tasks().save("ann", { lease: t.lease, add: [{ ...page("p1b", "between.jpg"), at: 1 }] });
      assert.deepEqual(s.files.map((f) => f.name), ["image.jpg", "between.jpg", "image.jpg", "c.jpg"]);
      // A retake: the old one off, the new one in its place, in one save.
      const old = s.files[2]!;
      s = await tasks().save("ann", { lease: t.lease, remove: [old.path], add: [{ ...page("p2 again", "retake.jpg"), at: 2 }] });
      assert.deepEqual(s.files.map((f) => f.name), ["image.jpg", "between.jpg", "retake.jpg", "c.jpg"]);
      await settled();
      assert.equal((await onDisk(t)).includes(old.path), false, "a removed file leaves the disk");
      assert.equal((await onDisk(t)).length, 4);
      // The answer so far: any object, the schema held to at hand-in.
      s = await tasks().save("ann", { lease: t.lease, answer: { author: "A. Student" } });
      assert.deepEqual(s.answer, { author: "A. Student" });
      assert.equal(s.files.length, 4);
      // With nothing to change, a save reads.
      assert.deepEqual(await tasks().save("ann", { lease: t.lease }), s);
      // And the page that asks for the task again gets it as it stands.
      const hist = await tasks().history("ann", { app: APP, lease: t.lease });
      assert.deepEqual(hist.items[0]!.kept, { count: 4, first: s.files[0], answer: { author: "A. Student" }, files: s.files });
    });

    it("a save sent again does nothing: the same file, by its name and bytes, is never added twice", async () => {
      await kept();
      const t = await start();
      const first = await tasks().save("ann", { lease: t.lease, add: [page("p1"), page("p2")] });
      // The answer was lost on the way: the page sends it again.
      const again = await tasks().save("ann", { lease: t.lease, add: [page("p1"), page("p2")] });
      assert.deepEqual(again, first);
      // One new among ones it holds; the same photo twice in one call.
      const more = await tasks().save("ann", { lease: t.lease, add: [page("p2"), page("p3"), page("p3")] });
      assert.equal(more.files.length, 3);
      await settled();
      assert.equal((await onDisk(t)).length, 3, "nothing written that is not listed");
      // A retake sent again: the old one is gone already, the new one there.
      const old = more.files[0]!;
      const retake = { remove: [old.path], add: [{ ...page("p1 again"), at: 0 }] };
      const once = await tasks().save("ann", { lease: t.lease, ...retake });
      assert.deepEqual(await tasks().save("ann", { lease: t.lease, ...retake }), once);
      assert.equal(once.files.length, 3);
    });

    it("the same bytes under another name are another file: a retake that matches another page loses nothing", async () => {
      await kept();
      const t = await start();
      const s = await tasks().save("ann", { lease: t.lease, add: [page("title", "a.jpg"), page("blank", "b.jpg"), page("three", "c.jpg")] });
      // Page 3 retaken with a photo whose bytes are page 2's (two blank pages, a test camera): it takes page 3's place.
      const retaken = await tasks().save("ann", { lease: t.lease, remove: [s.files[2]!.path], add: [{ ...page("blank", "c-again.jpg"), at: 2 }] });
      assert.deepEqual(retaken.files.map((f) => f.name), ["a.jpg", "b.jpg", "c-again.jpg"]);
      // And the same blank page photographed again goes on the end.
      assert.equal((await tasks().save("ann", { lease: t.lease, add: [page("blank", "d.jpg")] })).files.length, 4);
      await settled();
      assert.equal((await onDisk(t)).length, 4);
      // The same file sent again is still the same file.
      assert.equal((await tasks().save("ann", { lease: t.lease, add: [page("blank", "d.jpg")] })).files.length, 4);
    });

    it("holds a save to the type's files rule and to its own task", async () => {
      await kept({ attachments: { max: 3, min: 2, types: ["image/*"] } });
      const t = await start();
      await tasks().save("ann", { lease: t.lease, add: [page("p1"), page("p2"), page("p3")] });
      await assert.rejects(tasks().save("ann", { lease: t.lease, add: [page("p4")] }), refused("bad_answer", /at most 3 files/));
      await settled();
      assert.equal((await onDisk(t)).length, 3);
      // One off makes room for one.
      const s = await tasks().save("ann", { lease: t.lease, add: [page("p4")], remove: [(await tasks().save("ann", { lease: t.lease })).files[0]!.path] });
      assert.equal(s.files.length, 3);
      await assert.rejects(tasks().save("ann", { lease: t.lease, add: [{ name: "notes.pdf", mediaType: "application/pdf", data: Buffer.from("%PDF-1.4").toString("base64") }] }), refused("bad_answer", /takes image/));
      await assert.rejects(tasks().save("ann", { lease: t.lease, answer: "a title" }), refused("bad_answer", /JSON object/));
      await assert.rejects(tasks().save("ann", { lease: t.lease, add: [{ ...page("x"), at: -1 }] }), refused("bad_request", /at is where/));
      await assert.rejects(tasks().save("ann", { lease: t.lease, remove: "all" }), refused("bad_request", /remove is a list/));
      // Nobody else's, and never from another app.
      await start("bob");
      await assert.rejects(tasks().save("bob", { lease: t.lease, add: [page("b")] }), refused("no_lease"));
      await assert.rejects(tasks().save("ann", { lease: t.lease, app: "another" }), refused("wrong_app"));
      // A task answered in one go is not saved to.
      await tasks().setType("labels", { app: APP, answer: ANSWER, standing: { workflow: "label-flow" }, attachments: { max: 1 } }, "staff");
      const label = (await tasks().next("ann", { app: APP, type: "labels" })) as WorkerTask;
      await assert.rejects(tasks().save("ann", { lease: label.lease, add: [page("l")] }), refused("bad_request", /answered in one go/));
    });

    it("reads its own files back, in progress and after it is handed in, and nothing else", async () => {
      await kept();
      const t = await start();
      const s = await tasks().save("ann", { lease: t.lease, add: [page("p1"), page("p2")], answer: { title: "On Scanning" } });
      const read = await tasks().file("ann", { lease: t.lease, path: s.files[1]!.path, app: APP });
      assert.equal(said(read), "p2");
      await assert.rejects(tasks().file("ann", { lease: t.lease, path: "tasks/other/secret.jpg", app: APP }), refused("not_listed"));
      await start("bob");
      await assert.rejects(tasks().file("bob", { lease: t.lease, path: s.files[0]!.path, app: APP }), refused("no_lease"));
      await tasks().submit("ann", { lease: t.lease, answer: undefined, app: APP });
      const after = await tasks().file("ann", { lease: t.lease, path: s.files[0]!.path, app: APP });
      assert.equal(said(after), "p1");
      await assert.rejects(tasks().file("ann", { lease: t.lease, path: s.files[0]!.path, app: "another" }), refused("wrong_app"));
    });

    it("is handed in once: one task, one run, every file in order, the saved answer", async () => {
      await kept();
      const t = await start();
      // The schema is held to at hand-in, the files rule to everything saved.
      await assert.rejects(tasks().submit("ann", { lease: t.lease, answer: { title: "Early" }, app: APP }), refused("bad_answer", /needs a file/));
      await tasks().save("ann", { lease: t.lease, add: [page("p1"), page("p2")], answer: { author: "A. Student" } });
      await assert.rejects(tasks().submit("ann", { lease: t.lease, answer: undefined, app: APP }), refused("bad_answer"));
      await tasks().save("ann", { lease: t.lease, answer: { title: "On Scanning", author: "A. Student" } });
      // A last page may ride with the hand-in.
      assert.deepEqual(await tasks().submit("ann", { lease: t.lease, answer: undefined, attachments: [page("p3", "last.jpg")], app: APP }), { ok: true });
      assert.equal(launched.length, 1);
      const made = await tasks().ensure({ type: TYPE, workflow: FLOW, runId: launched[0]!.runId, path: `${FLOW}/ask`, show: SHOW });
      assert.equal(made.created, false);
      assert.equal(made.task.status, "settled");
      assert.deepEqual(made.task.answer, { title: "On Scanning", author: "A. Student" });
      assert.deepEqual(made.attachments?.map((f) => f.name), ["image.jpg", "image.jpg", "last.jpg"]);
      for (const f of made.attachments!) assert.ok((await artifacts.read(launched[0]!.runId, f.path)).length > HEAD.length, `${f.path} is in the run's files`);
      // Handed in is handed in.
      await assert.rejects(tasks().save("ann", { lease: t.lease, add: [page("p4")] }), refused("lease_closed"));
      await assert.rejects(tasks().submit("ann", { lease: t.lease, answer: { title: "Again" }, app: APP }), refused("lease_closed"));
      const [item] = (await tasks().history("ann", { app: APP, kept: true })).items;
      assert.equal(item!.status, "submitted");
      assert.equal(item!.kept?.count, 3);
      assert.deepEqual(item!.kept?.answer, { title: "On Scanning", author: "A. Student" });
      assert.equal(item!.kept?.files, undefined, "the list is light: every file comes with `lease`");
      assert.equal((await tasks().history("ann", { app: APP, lease: t.lease })).items[0]!.kept?.files?.length, 3);
    });

    it("pays for each file, when it is handed in or once it is marked ok", async () => {
      await kept({ paySats: 50, payPer: "file" });
      const t = await start();
      assert.equal(t.payMsat, 50 * SAT);
      assert.equal(t.payPer, "file");
      await tasks().save("ann", { lease: t.lease, add: [page("p1"), page("p2"), page("p3")], answer: { title: "Three pages" } });
      await tasks().submit("ann", { lease: t.lease, answer: undefined, app: APP });
      assert.equal((await tasks().me("ann", { app: APP })).balance.totalMsat, 150 * SAT);
      assert.equal((await tasks().history("ann", { app: APP, kept: true })).items[0]!.earned?.msat, 150 * SAT);

      // Paid on ok: nothing until the verdict, then for every page.
      await kept({ paySats: 50, payPer: "file", payOn: "ok" });
      const u = await start("bob");
      await tasks().save("bob", { lease: u.lease, add: [page("b1"), page("b2")], answer: { title: "Two pages" } });
      await tasks().submit("bob", { lease: u.lease, answer: undefined, app: APP });
      const me = await tasks().me("bob", { app: APP });
      assert.equal(me.balance.totalMsat, 0);
      assert.equal(me.pendingMsat, 100 * SAT);
      const task = (await tasks().list({ by: "bob" }))[0]!;
      await svc.review({ task: task.id, verdict: "ok", by: "staff" });
      assert.equal((await tasks().me("bob", { app: APP })).balance.totalMsat, 100 * SAT);
    });

    it("one that was sent back is fixed in a new task started from it, its files copied", async () => {
      await kept({ paySats: 10, payPer: "file", payOn: "ok" });
      const t = await start();
      const s = await tasks().save("ann", { lease: t.lease, add: [page("p1"), page("blurry"), page("p3")], answer: { title: "On Scanning" } });
      await tasks().submit("ann", { lease: t.lease, answer: undefined, app: APP });
      // Not sent back yet: nothing to fix.
      await assert.rejects(start("ann", { from: t.lease }), refused("bad_request", /sent back/));
      // The run that asked says what is wrong.
      const run = new RunController(launched[0]!.runId, FLOW).forUnit();
      const made = await tasks().ensure({ type: TYPE, workflow: FLOW, runId: launched[0]!.runId, path: `${FLOW}/ask`, show: SHOW });
      await tasks().reply({ task: made.task.id, show: { pages: [2] }, verdict: "rejected", why: "Page 2 is blurry" }, { control: run });
      const sent = (await tasks().history("ann", { app: APP, lease: t.lease })).items[0]!;
      assert.equal(sent.review?.verdict, "rejected");
      assert.equal(sent.review?.why, "Page 2 is blurry");

      const fix = await start("ann", { from: t.lease });
      assert.notEqual(fix.lease, t.lease);
      assert.equal(fix.from, t.lease);
      assert.deepEqual(fix.saved?.answer, { title: "On Scanning" });
      assert.deepEqual(fix.saved?.files.map((f) => f.name), s.files.map((f) => f.name));
      assert.equal((await start("ann", { from: t.lease })).lease, fix.lease, "one fix at a time: the same one");
      assert.notEqual(fix.saved!.files[0]!.path, s.files[0]!.path, "its own copies, in its own run");
      const copy = await tasks().file("ann", { lease: fix.lease, path: fix.saved!.files[2]!.path, app: APP });
      assert.equal(said(copy), "p3");
      // The handed-in one is as it was.
      assert.equal((await tasks().history("ann", { app: APP, lease: t.lease })).items[0]!.kept?.count, 3);
      // The bytes it was started with are known: sent again, they add nothing.
      assert.equal((await tasks().save("ann", { lease: fix.lease, add: [page("p1")] })).files.length, 3);
      // Retake the page, hand it in again: its own run, paid once it is ok.
      await tasks().save("ann", { lease: fix.lease, remove: [fix.saved!.files[1]!.path], add: [{ ...page("sharp"), at: 1 }] });
      await tasks().submit("ann", { lease: fix.lease, answer: undefined, app: APP });
      assert.equal(launched.length, 2);
      assert.notEqual(launched[1]!.runId, launched[0]!.runId);
      await assert.rejects(start("ann", { from: t.lease }), refused("lease_closed", /already handed in a fix/));
      const again = await tasks().ensure({ type: TYPE, workflow: FLOW, runId: launched[1]!.runId, path: `${FLOW}/ask`, show: SHOW });
      await tasks().reply({ task: again.task.id, verdict: "ok" }, { control: new RunController(launched[1]!.runId, FLOW).forUnit() });
      assert.equal((await tasks().me("ann", { app: APP })).balance.totalMsat, 30 * SAT, "the rejected one earned nothing, the fix all three pages");
      const list = (await tasks().history("ann", { app: APP, kept: true })).items;
      assert.deepEqual(list.map((i) => [i.lease, i.kept?.from]), [[fix.lease, t.lease], [t.lease, undefined]]);
      // Nobody starts from another's, or from a task still in progress.
      await start("bob");
      await assert.rejects(start("bob", { from: t.lease }), refused("no_lease"));
      const open = await start("ann");
      await assert.rejects(start("ann", { from: open.lease }), refused("no_lease"));
    });

    it("a fix holds every page of an answer whose pages were placed, retaken and deleted on the way", async () => {
      await kept();
      const t = await start();
      // Four pages, one at a time, as a camera hands them over; then page 2
      // retaken, a page added after page 1, the last deleted.
      for (const n of [1, 2, 3, 4]) await tasks().save("ann", { lease: t.lease, add: [page(`p${n}`, `page-${n}.jpg`)] });
      let s = await tasks().save("ann", { lease: t.lease });
      s = await tasks().save("ann", { lease: t.lease, remove: [s.files[1]!.path], add: [{ ...page("p2 again", "retake.jpg"), at: 1 }] });
      s = await tasks().save("ann", { lease: t.lease, add: [{ ...page("p1b", "between.jpg"), at: 1 }] });
      s = await tasks().save("ann", { lease: t.lease, remove: [s.files[4]!.path] });
      assert.deepEqual(s.files.map((f) => f.name), ["page-1.jpg", "between.jpg", "retake.jpg", "page-3.jpg"]);
      await settled();
      await tasks().submit("ann", { lease: t.lease, answer: { title: "Edited" }, app: APP });
      const task = (await tasks().list({ by: "ann" }))[0]!;
      await svc.review({ task: task.id, verdict: "rejected", why: "Page 2", by: "staff" });
      const fix = await start("ann", { from: t.lease });
      assert.deepEqual(fix.saved?.files.map((f) => f.name), ["page-1.jpg", "between.jpg", "retake.jpg", "page-3.jpg"]);
      for (const f of fix.saved!.files) assert.ok(said(await tasks().file("ann", { lease: fix.lease, path: f.path, app: APP })), `${f.name} was copied`);
      // And is edited as any: a page of it retaken, in its place.
      const retaken = await tasks().save("ann", { lease: fix.lease, remove: [fix.saved!.files[1]!.path], add: [{ ...page("between, sharp", "again.jpg"), at: 1 }] });
      assert.deepEqual(retaken.files.map((f) => f.name), ["page-1.jpg", "again.jpg", "retake.jpg", "page-3.jpg"]);
    });

    it("a rejection marks pages, and the fix starts with them on its pages until each is done", async () => {
      // Paid and held, so a verdict can still change at the end.
      await kept({ paySats: 10, holdHours: 24 });
      const t = await start();
      const s = await tasks().save("ann", { lease: t.lease, add: [1, 2, 3, 4].map((n) => page(`p${n}`, `page-${n}.jpg`)) });
      await tasks().submit("ann", { lease: t.lease, answer: { title: "Marked" }, app: APP });
      const task = (await tasks().list({ by: "ann" }))[0]!;
      const [p1, p2, p3, p4] = s.files.map((f) => f.path) as [string, string, string, string];
      const reject = (marks: unknown) => svc.review({ task: task.id, verdict: "rejected", why: "See the marked pages", marks: marks as never, by: "staff" });
      await assert.rejects(svc.review({ task: task.id, verdict: "ok", marks: [{ path: p2, do: "replace" }] }), refused("bad_request", /never with ok/));
      await assert.rejects(reject([{ path: "tasks/elsewhere.jpg", do: "replace" }]), refused("bad_request", /is not one/));
      await assert.rejects(reject([{ path: p2, do: "replace" }, { path: p2, do: "remove" }]), refused("bad_request", /marked twice/));
      await assert.rejects(reject([{ path: p2, do: "rotate" }]), refused("bad_request", /replace, remove, add/));
      await assert.rejects(reject({ path: p2 }), refused("bad_request", /a list/));

      // Given in any order, kept in the answer's.
      const out = await reject([
        { path: p4, do: "remove", why: "In twice" },
        { path: p2, do: "replace", why: "  Blurry  " },
        { path: p3, do: "add" },
      ]);
      const marks = [
        { path: p2, do: "replace", why: "Blurry" },
        { path: p3, do: "add" },
        { path: p4, do: "remove", why: "In twice" },
      ];
      assert.deepEqual(out.review.marks, marks);
      assert.deepEqual((await tasks().history("ann", { app: APP, lease: t.lease })).items[0]!.review?.marks, marks, "the worker reads them");
      assert.deepEqual((await tasks().list({ by: "ann" }))[0]!.leases[0]!.review?.marks, marks, "and staff");

      const fix = await start("ann", { from: t.lease });
      const marksOn = (files: Array<{ name: string; mark?: unknown }>) => files.map((f) => [f.name, f.mark]);
      assert.deepEqual(marksOn(fix.saved!.files), [
        ["page-1.jpg", undefined],
        ["page-2.jpg", { do: "replace", why: "Blurry" }],
        ["page-3.jpg", { do: "add" }],
        ["page-4.jpg", { do: "remove", why: "In twice" }],
      ]);
      assert.deepEqual(marksOn((await tasks().history("ann", { app: APP, lease: fix.lease })).items[0]!.kept!.files!), marksOn(fix.saved!.files), "read back on its lease");
      assert.ok((await tasks().history("ann", { app: APP, lease: t.lease })).items[0]!.kept!.files!.every((f) => !("mark" in f)), "the handed-in one's files are as they were");
      const [f1, f2, f3] = fix.saved!.files.map((f) => f.path) as [string, string, string];
      assert.notEqual(f2, p2);

      // Page 2 retaken in its place: the new photo carries no mark.
      let now = await tasks().save("ann", { lease: fix.lease, remove: [f2], add: [{ ...page("p2 sharp", "retake.jpg"), at: 1 }] });
      assert.deepEqual(marksOn(now.files), [
        ["page-1.jpg", undefined],
        ["retake.jpg", undefined],
        ["page-3.jpg", { do: "add" }],
        ["page-4.jpg", { do: "remove", why: "In twice" }],
      ]);
      // The missing page after page 3, with the mark it answers done.
      now = await tasks().save("ann", { lease: fix.lease, add: [{ ...page("p3b", "missing.jpg"), at: 3 }], done: [f3] });
      assert.deepEqual(marksOn(now.files), [
        ["page-1.jpg", undefined],
        ["retake.jpg", undefined],
        ["page-3.jpg", undefined],
        ["missing.jpg", undefined],
        ["page-4.jpg", { do: "remove", why: "In twice" }],
      ]);
      assert.deepEqual(marksOn((await tasks().save("ann", { lease: fix.lease, done: [f1] })).files), marksOn(now.files), "done on a file with no mark changes nothing");
      await assert.rejects(tasks().save("ann", { lease: fix.lease, done: "all" }), refused("bad_request", /done is a list/));

      // Page 4 left as it is: handed in, the mark is done with, and the run reads none.
      await tasks().submit("ann", { lease: fix.lease, answer: undefined, app: APP });
      const after = (await tasks().history("ann", { app: APP, lease: fix.lease })).items[0]!.kept!.files!;
      assert.deepEqual(after.map((f) => f.name), ["page-1.jpg", "retake.jpg", "page-3.jpg", "missing.jpg", "page-4.jpg"]);
      assert.ok(after.every((f) => !("mark" in f)));
      const answered = (await tasks().list({ by: "ann" })).find((x) => x.leases.some((l) => l.id === fix.lease))!;
      const made = await tasks().ensure({ type: TYPE, workflow: FLOW, runId: answered.runId, path: `${FLOW}/ask`, show: SHOW });
      assert.ok(made.attachments!.every((f) => !("mark" in f)));
      // A verdict changed to ok carries no marks.
      await svc.review({ task: answered.id, verdict: "rejected", why: "Still", marks: [{ path: after[4]!.path, do: "remove" }], by: "staff" });
      assert.equal((await svc.review({ task: answered.id, verdict: "ok", by: "staff" })).review.marks, undefined);
    });

    it("a fix and a verdict never both stand: whichever is written first holds", async () => {
      await kept({ paySats: 10, holdHours: 24 });
      const sent = async () => {
        const t = await start();
        const s = await tasks().save("ann", { lease: t.lease, add: [page(`${t.lease} p1`, "page-1.jpg"), page(`${t.lease} p2`, "page-2.jpg")] });
        await tasks().submit("ann", { lease: t.lease, answer: { title: "Raced" }, app: APP });
        const task = (await tasks().list({ by: "ann" })).find((x) => x.leases.some((l) => l.id === t.lease))!;
        return { t, task, paths: s.files.map((f) => f.path) };
      };
      const fixes = async (lease: string) => (await tasks().history("ann", { app: APP, kept: true })).items.filter((i) => i.kept?.from === lease);

      // A fix started: its answer's verdict holds, ok or rejected, marks or none.
      const a = await sent();
      await svc.review({ task: a.task.id, verdict: "rejected", why: "Page 2", marks: [{ path: a.paths[1]!, do: "replace" }], by: "staff" });
      const fixA = await start("ann", { from: a.t.lease });
      await assert.rejects(svc.review({ task: a.task.id, verdict: "ok", by: "staff" }), refused("final", /started a fix/));
      await assert.rejects(svc.review({ task: a.task.id, verdict: "rejected", why: "Page 1 too", by: "staff" }), refused("final", /started a fix/));
      await tasks().submit("ann", { lease: fixA.lease, answer: undefined, app: APP });
      await assert.rejects(svc.review({ task: a.task.id, verdict: "ok", by: "staff" }), refused("final"), "handed in, the fix still holds it");

      // Marked ok while its pages were copied: the fix does not start.
      const b = await sent();
      await svc.review({ task: b.task.id, verdict: "rejected", why: "Page 2", by: "staff" });
      duringCopy = async () => void (await svc.review({ task: b.task.id, verdict: "ok", by: "staff" }));
      await assert.rejects(start("ann", { from: b.t.lease }), refused("bad_request", /marked ok/));
      assert.deepEqual(await fixes(b.t.lease), []);
      assert.ok(removing.length > 0, "and the pages it copied are taken off");
      await settled();

      // A fix started while a verdict was on its way: the verdict is refused,
      // and the pay it would have given back stays taken back.
      const c = await sent();
      await svc.review({ task: c.task.id, verdict: "rejected", why: "Page 1", by: "staff" });
      let fixC: WorkerTask | undefined;
      duringLedger = async () => void (fixC = await start("ann", { from: c.t.lease }));
      await assert.rejects(svc.review({ task: c.task.id, verdict: "ok", by: "staff" }), refused("final", /started a fix/));
      assert.ok(fixC);
      assert.equal((await tasks().history("ann", { app: APP, lease: c.t.lease })).items[0]!.review?.verdict, "rejected");
      assert.ok((await tasks().history("ann", { app: APP, lease: c.t.lease })).items[0]!.earned?.takenBack, "nothing given back");

      // Started twice at once (two taps, two phones): one fix, both get it;
      // its marks are the verdict's as it stood when the fix was written.
      const d = await sent();
      await svc.review({ task: d.task.id, verdict: "rejected", why: "Page 1", marks: [{ path: d.paths[0]!, do: "replace" }], by: "staff" });
      let second: WorkerTask | undefined;
      duringCopy = async () => {
        await svc.review({ task: d.task.id, verdict: "rejected", why: "Page 2, not 1", marks: [{ path: d.paths[1]!, do: "replace", why: "Blurry" }], by: "staff" });
        second = await start("ann", { from: d.t.lease });
      };
      const first = await start("ann", { from: d.t.lease });
      assert.equal(first.lease, second!.lease);
      assert.equal((await fixes(d.t.lease)).length, 1);
      assert.deepEqual(first.saved?.files.map((f) => f.mark), [undefined, { do: "replace", why: "Blurry" }]);
    });

    it("let go of, it is gone with its files", async () => {
      await kept();
      const t = await start();
      await tasks().save("ann", { lease: t.lease, add: [page("p1"), page("p2")] });
      const before = await onDisk(t);
      assert.equal(before.length, 2);
      const runId = (await tasks().list({}))[0]!.runId;
      await tasks().skip("ann", { lease: t.lease, app: APP });
      await settled();
      assert.deepEqual((await artifacts.list(runId)).filter((p) => p.startsWith("tasks/")), []);
      assert.deepEqual((await tasks().history("ann", { app: APP, kept: true })).items, []);
      assert.equal(launched.length, 0, "no run was started for it");
      await assert.rejects(tasks().save("ann", { lease: t.lease, add: [page("p3")] }), refused("lease_closed"));
      assert.equal((await tasks().list({}))[0]!.status, "expired");
    });

    it("its type's limits hold, and a type turned off starts none", async () => {
      await kept({ limits: { perWorkerDay: 2 } });
      const a = await start();
      await tasks().save("ann", { lease: a.lease, add: [page("p1")] });
      const b = await start();
      await tasks().save("ann", { lease: b.lease, add: [page("p2")] });
      await assert.rejects(start(), refused("limit_reached"));
      clock += DAY;
      assert.equal((await start()).kept, true, "tomorrow there is more");
      await kept({ enabled: false });
      assert.deepEqual(await tasks().next("ann", { app: APP, type: TYPE }), { none: true });
    });
  });
}

describe("keptFiles: one save to a kept task's list", () => {
  const f = (name: string, sha?: string) => ({ name, mediaType: "image/jpeg", size: 1, path: `tasks/t/${name}`, ...(sha ? { sha } : {}) });
  it("removes, then adds in order, each at its place", () => {
    const had = [f("a", "1"), f("b", "2"), f("c", "3")];
    const r = keptFiles(had, { remove: ["tasks/t/b"], add: [{ ...f("d", "4"), at: 0 }, f("e", "5"), { ...f("g", "6"), at: 99 }], max: 10 });
    assert.deepEqual(r.files.map((x) => x.name), ["d", "a", "c", "e", "g"]);
    assert.deepEqual(r.unlisted, []);
    assert.equal(had.length, 3, "what it was handed is untouched");
  });
  it("never lists the same file twice, by its name and bytes, and past the most changes nothing", () => {
    const had = [f("a", "1")];
    const again = { ...f("a", "1"), path: "tasks/t/a-2" };
    const r = keptFiles(had, { add: [again, f("other-name", "1"), f("b", "2")], max: 10 });
    assert.deepEqual(r.files.map((x) => x.name), ["a", "other-name", "b"]);
    assert.deepEqual(r.unlisted, [again]);
    const full = keptFiles(had, { add: [f("b", "2"), f("c", "3")], max: 2 });
    assert.equal(full.full, true);
    assert.deepEqual(full.files, had);
  });
  it("a mark goes with its file, and done takes it off", () => {
    const had = [{ ...f("a", "1"), mark: { do: "replace" as const } }, { ...f("b", "2"), mark: { do: "add" as const, why: "one is missing" } }, f("c", "3")];
    const r = keptFiles(had, { remove: ["tasks/t/a"], add: [{ ...f("a2", "4"), at: 0 }], done: ["tasks/t/b", "tasks/t/c"], max: 10 });
    assert.deepEqual(r.files.map((x) => [x.name, x.mark]), [["a2", undefined], ["b", undefined], ["c", undefined]]);
    assert.ok(r.files.every((x) => !("mark" in x)));
    assert.deepEqual(keptFiles(had, { max: 10 }).files, had, "kept by a save that does not name it");
  });
});
