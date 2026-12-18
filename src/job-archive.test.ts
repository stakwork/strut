/**
 * A job's files in the archive bucket (plans/retention.md §7.3): the tar
 * transport (src/job-archive.ts), the sweep that sends an idle job's folder
 * there, and every door that brings it back (src/jobs.ts), the runner's
 * included. The tar is the system's, as in production.
 */
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { shellCapability } from "./capabilities.js";
import { defineStep, flow, step, type StepRegistry } from "./core.js";
import { downloadFolder, uploadFolder } from "./job-archive.js";
import { createJobIndex } from "./job-index.js";
import {
  archiveIdleJobs,
  deleteJob,
  jobFileExists,
  jobRoot,
  jobsCapability,
  listJobFiles,
  openJobFiles,
  readJobRecord,
  saveJobUpload,
  sweepJobs,
  touchJob,
  useJobArchive,
} from "./jobs.js";
import { MemoryObjectStore, type ObjectStore } from "./object-store.js";
import type { RunArchive } from "./run-archive.js";
import { runWorkflow } from "./runner.js";
import { resolveAppPath } from "./steps/lib/app/_shared.js";
import jobGet from "./steps/lib/job/get.js";
import { MemoryRunStore } from "./store.js";

const DAY = 86_400_000;
const WINDOW = 7 * DAY;

/** `fn` with console.log and console.warn caught. */
async function quiet<T>(fn: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const log = mock.method(console, "log", () => {});
  const warn = mock.method(console, "warn", () => {});
  try {
    const result = await fn();
    return { result, warnings: warn.mock.calls.map((c) => String(c.arguments[0])) };
  } finally {
    log.mock.restore();
    warn.mock.restore();
  }
}

let dataDir: string;
let objects: MemoryObjectStore;
let archive: RunArchive;
/** The bucket, with any of its calls replaced. */
const bucket = (faults: Partial<ObjectStore> = {}): RunArchive => ({
  objects: {
    put: (key, body) => (faults.put ?? objects.put.bind(objects))(key, body),
    get: (key) => (faults.get ?? objects.get.bind(objects))(key),
    head: (key) => (faults.head ?? objects.head.bind(objects))(key),
    delete: (key) => (faults.delete ?? objects.delete.bind(objects))(key),
  },
  prefix: "box-1",
  label: "s3://test/box-1",
});

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "strut-job-archive-"));
  objects = new MemoryObjectStore();
  archive = bucket();
  useJobArchive(dataDir, archive);
});

afterEach(async () => {
  useJobArchive(dataDir, undefined);
  await rm(dataDir, { recursive: true, force: true });
});

/** A job with files of its own, a working copy, and the bytes of one frame. */
async function aJob(name = "j1"): Promise<{ root: string; frame: Buffer }> {
  const root = jobRoot(dataDir, name);
  const frame = randomBytes(4096);
  await mkdir(join(root, "walkthroughs", "01"), { recursive: true });
  await writeFile(join(root, "plan.md"), "# the plan\n");
  await writeFile(join(root, "walkthroughs", "01", "01.png"), frame);
  await mkdir(join(root, "repo"), { recursive: true });
  await writeFile(join(root, "repo", "README.md"), "a checkout\n");
  await touchJob(root, name, { dir: join(root, "repo"), cache: join(dataDir, "no-cache"), ref: "main" });
  return { root, frame };
}

/** The job last used `ms` ago: its record says so. */
async function lastUsed(root: string, ms: number): Promise<void> {
  const rec = (await readJobRecord(root))!;
  await writeFile(`${root}.json`, JSON.stringify({ ...rec, usedAt: new Date(Date.now() - ms).toISOString() }));
}

const sweep = (later: number, o: { isLive?: (job: string) => boolean } = {}) =>
  quiet(() => archiveIdleJobs(dataDir, { windowMs: WINDOW, now: () => Date.now() + later, ...o }));

describe("job files: the tar transport", () => {
  it("sends a folder up and brings it back as it was: files, folders, links and executable bits", async () => {
    const dir = join(dataDir, "folder");
    const bytes = randomBytes(64 * 1024);
    await mkdir(join(dir, "sub"), { recursive: true });
    await writeFile(join(dir, "a.txt"), "hello\n");
    await writeFile(join(dir, "sub", "b.bin"), bytes);
    await writeFile(join(dir, "run.sh"), "#!/bin/sh\necho hi\n");
    await chmod(join(dir, "run.sh"), 0o755);
    await symlink("a.txt", join(dir, "link"));
    await writeFile(join(dir, "-dash"), "not an option\n");
    const up = await uploadFolder(objects, "k/files.tar.gz", dir, ["-dash", "a.txt", "link", "run.sh", "sub"]);
    assert.ok(up.bytes > 64 * 1024 && up.size === objects.objects.get("k/files.tar.gz")!.length);

    const back = join(dataDir, "back");
    await downloadFolder(objects, { key: "k/files.tar.gz", bytes: up.bytes, size: up.size, at: "" }, back);
    assert.equal(await readFile(join(back, "a.txt"), "utf8"), "hello\n");
    assert.ok((await readFile(join(back, "sub", "b.bin"))).equals(bytes));
    assert.equal(await readFile(join(back, "-dash"), "utf8"), "not an option\n");
    assert.equal(await readlink(join(back, "link")), "a.txt");
    assert.ok((await lstat(join(back, "link"))).isSymbolicLink());
    assert.equal((await stat(join(back, "run.sh"))).mode & 0o111, 0o111);
  });

  it("refuses an object that is not the tar the record describes, and a folder tar cannot read", async () => {
    const dir = join(dataDir, "folder");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "a.txt"), "hello\n");
    const up = await uploadFolder(objects, "k", dir, ["a.txt"]);
    await assert.rejects(downloadFolder(objects, { key: "k", bytes: up.bytes + 1, size: up.size, at: "" }, join(dataDir, "x")), /bytes of tar where/);
    await assert.rejects(downloadFolder(objects, { key: "missing", bytes: 1, size: 1, at: "" }, join(dataDir, "y")), /could not be read back/);
    await assert.rejects(uploadFolder(objects, "k2", dir, ["gone.txt"]), /tar exited/);
  });

  it("brings a folder back when tar stops reading at the archive's end, before the stream does", async () => {
    // tar exits at its end marker; what follows it (a record's padding,
    // here 4 MB, more than a pipe holds) is counted, never a failure.
    const dir = join(dataDir, "folder");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "a.txt"), "hello\n");
    await uploadFolder(objects, "k", dir, ["a.txt"]);
    const padded = Buffer.concat([gunzipSync(objects.objects.get("k")!), Buffer.alloc(4 * 1024 * 1024)]);
    await objects.put("padded", Readable.from([gzipSync(padded)]));
    const back = join(dataDir, "back");
    await downloadFolder(objects, { key: "padded", bytes: padded.length, size: 0, at: "" }, back);
    assert.equal(await readFile(join(back, "a.txt"), "utf8"), "hello\n");
  });
});

describe("job files: the archive sweep", () => {
  it("leaves an idle job's files in the bucket, keeps their listing, and brings them back when opened", async () => {
    const { root, frame } = await aJob();
    // Used just now: nothing leaves.
    assert.deepEqual((await sweep(0)).result, []);
    assert.equal(objects.objects.size, 0);

    // Last used a week and a day ago: its files go, its working copy stays.
    await lastUsed(root, WINDOW + DAY);
    assert.deepEqual((await sweep(0)).result, ["j1"]);
    assert.deepEqual(await readdir(root), ["ARCHIVED.md", "repo"]);
    const rec = (await readJobRecord(root))!;
    assert.equal(rec.parts?.files?.archive?.key, "box-1/jobs/j1/files.tar.gz");
    assert.ok(rec.parts?.files?.evictedAt);
    assert.ok(objects.objects.has("box-1/jobs/j1/files.tar.gz"));
    // A listing, and whether a deliverable's file is there, bring nothing back.
    assert.deepEqual(await listJobFiles(root, rec), ["plan.md", "walkthroughs/01/01.png"]);
    assert.equal(await jobFileExists(root, rec, "walkthroughs/01/01.png"), true);
    assert.equal(await jobFileExists(root, rec, "./plan.md"), true);
    assert.equal(await jobFileExists(root, rec, "nope.md"), false);
    // A folder that left is there while a file under it is: a recording handed over by its folder.
    assert.equal(await jobFileExists(root, rec, "walkthroughs/01"), true);
    assert.equal(await jobFileExists(root, rec, "walkthroughs/"), true);
    assert.equal(await jobFileExists(root, rec, "walk"), false);
    assert.deepEqual(await readdir(root), ["ARCHIVED.md", "repo"]);
    // Nothing more to do for it.
    assert.deepEqual((await sweep(0)).result, []);

    // While they are away, the folder says how to bring them back.
    assert.match(await readFile(join(root, "ARCHIVED.md"), "utf8"), /job\/read .*job\/get/);

    // Opened (a run, a file route): back, as they were, and the note gone.
    await quiet(() => openJobFiles(root));
    assert.equal(await readFile(join(root, "plan.md"), "utf8"), "# the plan\n");
    assert.deepEqual((await readdir(root)).sort(), ["plan.md", "repo", "walkthroughs"]);
    assert.ok((await readFile(join(root, "walkthroughs", "01", "01.png"))).equals(frame));
    const back = (await readJobRecord(root))!;
    assert.equal(back.parts?.files?.evictedAt, undefined);
    assert.ok(back.parts?.files?.restoredAt);
    assert.equal(back.parts?.files?.archive?.key, "box-1/jobs/j1/files.tar.gz");
    assert.equal(await jobFileExists(root, back, "plan.md"), true);

    // Brought back: it stays a day, whatever the window, then goes again, whole.
    assert.deepEqual((await sweep(0)).result, []);
    await writeFile(join(root, "notes.md"), "written after the restore\n");
    assert.deepEqual((await sweep(2 * DAY)).result, ["j1"]);
    assert.deepEqual(await listJobFiles(root, await readJobRecord(root)), ["notes.md", "plan.md", "walkthroughs/01/01.png"]);
    await quiet(() => jobsCapability(dataDir).open!("j1"));
    assert.equal(await readFile(join(root, "notes.md"), "utf8"), "written after the restore\n");
  });

  it("leaves a job this process opened a day, so what reads or writes after the open finds its files", async () => {
    const { root } = await aJob();
    await lastUsed(root, WINDOW + DAY);
    // Due, and opened (a read about to happen): it stays.
    await openJobFiles(root);
    assert.deepEqual((await sweep(0)).result, []);
    assert.equal(await readFile(join(root, "plan.md"), "utf8"), "# the plan\n");
    // A day later it goes.
    assert.deepEqual((await sweep(2 * DAY)).result, ["j1"]);
  });

  it("leaves alone a job a run holds, one with holds, and everything with no bucket", async () => {
    const { root } = await aJob();
    assert.deepEqual((await sweep(WINDOW + DAY, { isLive: (job) => job === "j1" })).result, []);
    await jobsCapability(dataDir).hold("j1", { id: "pod", kind: "pod", release: { type: "pod/stop", input: {} } });
    assert.deepEqual((await sweep(WINDOW + DAY)).result, []);
    await jobsCapability(dataDir).release("j1", "pod");
    useJobArchive(dataDir, undefined);
    assert.deepEqual((await sweep(WINDOW + DAY)).result, []);
    assert.ok((await readdir(root)).includes("plan.md"));
    assert.equal(objects.objects.size, 0);
  });

  it("keeps the files when the bucket fails, and moves nothing when it does not answer", async () => {
    const { root } = await aJob();
    useJobArchive(dataDir, bucket({ put: async () => Promise.reject(new Error("S3 PUT failed (500)")) }));
    const failed = await sweep(WINDOW + DAY);
    assert.deepEqual(failed.result, []);
    assert.match(failed.warnings.join("\n"), /did not leave this disk.*S3 PUT failed/);
    assert.ok((await readdir(root)).includes("plan.md"));
    assert.equal((await readJobRecord(root))!.parts, undefined);

    useJobArchive(dataDir, archive);
    const down = await quiet(() => archiveIdleJobs(dataDir, { windowMs: WINDOW, now: () => Date.now() + WINDOW + DAY, check: async () => Promise.reject(new Error("no bucket")) }));
    assert.deepEqual(down.result, []);
    assert.match(down.warnings.join("\n"), /does not answer/);
    assert.equal(objects.objects.size, 0);
  });

  it("a job's own ARCHIVED.md comes back as it was, and a restore that fails leaves the note", async () => {
    const { root } = await aJob();
    await writeFile(join(root, "ARCHIVED.md"), "the job's own notes\n");
    await lastUsed(root, WINDOW + DAY);
    assert.deepEqual((await sweep(0)).result, ["j1"]);
    assert.match(await readFile(join(root, "ARCHIVED.md"), "utf8"), /job\/read/);
    assert.deepEqual(await listJobFiles(root, await readJobRecord(root)), ["ARCHIVED.md", "plan.md", "walkthroughs/01/01.png"]);

    useJobArchive(dataDir, bucket({ get: async () => Promise.reject(new Error("S3 GET failed (403)")) }));
    await assert.rejects(openJobFiles(root), /could not be brought back/);
    assert.match(await readFile(join(root, "ARCHIVED.md"), "utf8"), /job\/read/);

    useJobArchive(dataDir, archive);
    await quiet(() => openJobFiles(root));
    assert.equal(await readFile(join(root, "ARCHIVED.md"), "utf8"), "the job's own notes\n");
  });

  it("refuses to open a job whose files are in a bucket this strut cannot reach", async () => {
    const { root } = await aJob();
    await sweep(WINDOW + DAY);
    useJobArchive(dataDir, undefined);
    await assert.rejects(openJobFiles(root), /^Error: job_files: job "j1"'s files are in the archive bucket/);
    useJobArchive(dataDir, bucket({ get: async () => Promise.reject(new Error("S3 GET failed (403)")) }));
    await assert.rejects(openJobFiles(root), /job_files: .*could not be brought back.*403/);
    assert.ok((await readJobRecord(root))!.parts?.files?.evictedAt, "still in the bucket");
  });

  it("an upload into a job whose files left brings them back first, so nothing is written over", async () => {
    const root = jobRoot(dataDir, "j1");
    assert.equal(await saveJobUpload(root, "j1", { name: "a.txt", bytes: Buffer.from("first") }), "uploads/a.txt");
    await sweep(WINDOW + DAY);
    assert.deepEqual(await readdir(root), ["ARCHIVED.md"]);
    const second = await quiet(() => saveJobUpload(root, "j1", { name: "a.txt", bytes: Buffer.from("second") }));
    assert.equal(second.result, "uploads/a-2.txt");
    assert.equal(await readFile(join(root, "uploads", "a.txt"), "utf8"), "first");
  });

  it("the idle sweep keeps the record of a job whose files are in the bucket, and a delete takes them out of it", async () => {
    const { root } = await aJob();
    await sweep(WINDOW + DAY);
    // The working copy goes, the folder is empty, the job has no runs: its record stays.
    const swept = await sweepJobs(shellCapability(), dataDir, WINDOW, { now: Date.now() + WINDOW + DAY });
    assert.deepEqual(swept, ["j1"]);
    assert.ok((await readJobRecord(root))?.parts?.files?.archive);
    assert.equal(await jobFileExists(root, await readJobRecord(root), "plan.md"), true);

    await deleteJob(shellCapability(), root, "j1", undefined);
    assert.equal(objects.objects.has("box-1/jobs/j1/files.tar.gz"), false);
    assert.equal(await readJobRecord(root), null);
  });
});

describe("job files: the doors that name a job", () => {
  it("an app or journey step pointed at another job's folder finds its files there", async () => {
    const root = jobRoot(dataDir, "code-job");
    await mkdir(join(root, "app"), { recursive: true });
    await writeFile(join(root, "app", "index.html"), "<h1>hi</h1>");
    await touchJob(root, "code-job");
    await lastUsed(root, WINDOW + DAY);
    assert.deepEqual((await sweep(0)).result, ["code-job"]);
    assert.deepEqual(await readdir(root), ["ARCHIVED.md"]);

    const ctx = { runId: "r1", job: "builder-job", services: { dataDir } } as never;
    const dir = (await quiet(() => resolveAppPath(ctx, "app", "code-job"))).result;
    assert.equal(await readFile(join(dir, "index.html"), "utf8"), "<h1>hi</h1>");
  });

  it("job/get brings back the folder it hands out, and says so when it cannot", async () => {
    const { root } = await aJob();
    await lastUsed(root, WINDOW + DAY);
    await sweep(0);
    const ctx = (): never => ({ runId: "r1", services: { dataDir, jobs: createJobIndex({ dataDir, store: new MemoryRunStore() }) } }) as never;
    const get = () => quiet(() => jobGet.run({ job: "j1", threads: false, concepts: false }, ctx()) as Promise<Record<string, unknown>>);

    useJobArchive(dataDir, bucket({ get: async () => Promise.reject(new Error("S3 GET failed (403)")) }));
    const failed = (await get()).result;
    assert.equal(failed["dir"], root);
    assert.deepEqual(failed["files"], ["plan.md", "walkthroughs/01/01.png"]);
    assert.match(String(failed["filesError"]), /job_files: .*403/);

    useJobArchive(dataDir, archive);
    const view = (await get()).result;
    assert.equal(view["filesError"], undefined);
    assert.equal(await readFile(join(String(view["dir"]), "plan.md"), "utf8"), "# the plan\n");
  });
});

describe("job files: the runner", () => {
  const readPlan = defineStep({
    type: "read-plan",
    input: z.object({}),
    output: z.any(),
    async run() {
      return { plan: await readFile(join(jobRoot(dataDir, "j1"), "plan.md"), "utf8") };
    },
  });
  const registry = { "read-plan": readPlan } as unknown as StepRegistry;
  const wf = flow("job", { input: z.object({}), steps: [step("read", "read-plan", {})] });

  it("brings a job's files back before a run under it runs a step, and fails the run when it cannot", async () => {
    await aJob();
    await sweep(WINDOW + DAY);
    const services = { jobs: jobsCapability(dataDir) };
    const ran = await quiet(() => runWorkflow(wf, {}, registry, { services, job: "j1" }));
    assert.equal(ran.result.status, "success", ran.result.error?.message);
    assert.deepEqual(ran.result.output, { plan: "# the plan\n" });

    await sweep(WINDOW + 3 * DAY);
    useJobArchive(dataDir, undefined);
    const refused = await runWorkflow(wf, {}, registry, { services, job: "j1" });
    assert.equal(refused.status, "error");
    assert.match(refused.error?.message ?? "", /^job_files: /);
  });
});
