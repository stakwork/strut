import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { archivedArtifacts, FILES_LOCAL_MS, type ArchivedArtifactsOptions } from "./artifacts-archive.js";
import { defineStep, type StepRegistry } from "./core.js";
import { createStrut } from "./createStrut.js";
import { MemoryObjectStore, type ObjectStore } from "./object-store.js";
import { RunArchiveError, type RunArchive } from "./run-archive.js";
import { WorkspaceManager } from "./workspace.js";

/** `fn` with console.log and console.warn caught. */
async function quiet<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[]; warnings: string[] }> {
  const log = mock.method(console, "log", () => {});
  const warn = mock.method(console, "warn", () => {});
  try {
    const result = await fn();
    return { result, logs: log.mock.calls.map((c) => String(c.arguments[0])), warnings: warn.mock.calls.map((c) => String(c.arguments[0])) };
  } finally {
    log.mock.restore();
    warn.mock.restore();
  }
}

/** Run files over a temp folder and a bucket in memory, the clock `later` ms ahead. */
async function world(faults: Partial<ObjectStore> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "strut-run-files-"));
  const objects = new MemoryObjectStore();
  const calls: string[] = [];
  const archive: RunArchive = {
    objects: {
      put: (key, body) => (calls.push(`put ${key}`), (faults.put ?? objects.put.bind(objects))(key, body)),
      get: (key) => (calls.push(`get ${key}`), (faults.get ?? objects.get.bind(objects))(key)),
      head: (key) => (faults.head ?? objects.head.bind(objects))(key),
      delete: (key) => (calls.push(`delete ${key}`), (faults.delete ?? objects.delete.bind(objects))(key)),
    },
    prefix: "box-1",
    label: "s3://test/box-1",
  };
  const live = new Set<string>();
  const clock = { later: 0 };
  const make = (extra: Partial<ArchivedArtifactsOptions> = {}) =>
    archivedArtifacts({ root: join(dir, "artifacts"), index: join(dir, "artifacts-index"), archive, live: (id) => live.has(id), now: () => Date.now() + clock.later, ...extra });
  const files = make();
  const here = (runId: string, p: string) => stat(join(dir, "artifacts", runId, p)).then((s) => s.isFile(), () => false);
  const sweep = async (f = files) => (await quiet(() => f.sweep())).logs.concat();
  return { dir, objects, calls, live, clock, files, make, here, sweep, close: () => rm(dir, { recursive: true, force: true }) };
}

const HOUR_AND_A_BIT = FILES_LOCAL_MS + 60_000;

describe("a run's files and the archive bucket", () => {
  it("uploads what a step writes, keeps it here for the hour, then reads it from the bucket", async () => {
    const w = await world();
    try {
      await w.files.write("r1", "tasks/t1/page-1.jpg", Buffer.from("page one"));
      await w.files.write("r1", "./tasks/t1/page-2.jpg", Buffer.from("page two"));
      assert.deepEqual(await w.sweep(), ["[archive] run files: 2 uploaded (0.0 MB), 0 taken off this disk"]);
      assert.equal(w.objects.objects.get("box-1/artifacts/r1/tasks/t1/page-1.jpg")?.toString(), "page one");
      assert.equal(w.objects.objects.get("box-1/artifacts/r1/tasks/t1/page-2.jpg")?.toString(), "page two");
      assert.equal(await w.here("r1", "tasks/t1/page-1.jpg"), true, "an hour on this disk");
      assert.deepEqual(await w.sweep(), [], "nothing more to do within the hour");

      w.clock.later = HOUR_AND_A_BIT;
      assert.deepEqual(await w.sweep(), ["[archive] run files: 0 uploaded (0.0 MB), 2 taken off this disk"]);
      assert.equal(await w.here("r1", "tasks/t1/page-1.jpg"), false);
      // Every reader through the capability sees it as before.
      assert.deepEqual(await w.files.list("r1"), ["tasks/t1/page-1.jpg", "tasks/t1/page-2.jpg"]);
      assert.equal(Buffer.from(await w.files.read("r1", "tasks/t1/page-1.jpg")).toString(), "page one");
      assert.equal(Buffer.from(await w.files.read("r1", "/artifacts/r1/tasks/t1/page-2.jpg")).toString(), "page two", "the run's own link reads too");
      // A read never puts it back on this disk.
      assert.equal(await w.here("r1", "tasks/t1/page-1.jpg"), false);
      await assert.rejects(() => w.files.read("r1", "tasks/t1/page-3.jpg"), { code: "ENOENT" });
      // Nothing is uploaded twice.
      assert.equal(w.calls.filter((c) => c.startsWith("put")).length, 2);
    } finally {
      await w.close();
    }
  });

  it("keeps the files of a run that is running", async () => {
    const w = await world();
    try {
      await w.files.write("r1", "a.txt", "a");
      w.live.add("r1");
      w.clock.later = HOUR_AND_A_BIT;
      await w.sweep();
      await w.sweep();
      assert.ok(w.objects.objects.has("box-1/artifacts/r1/a.txt"));
      assert.equal(await w.here("r1", "a.txt"), true, "uploaded, and kept while the run runs");
      w.live.delete("r1");
      await w.sweep();
      assert.equal(await w.here("r1", "a.txt"), false);
    } finally {
      await w.close();
    }
  });

  it("dir brings every file that left back, and they leave again with no second upload", async () => {
    const w = await world();
    try {
      await w.files.write("r1", "pages/1.jpg", "one");
      await w.files.write("r1", "pages/2.jpg", "two");
      w.clock.later = HOUR_AND_A_BIT;
      await w.sweep();
      await w.sweep();
      assert.equal(await w.here("r1", "pages/1.jpg"), false);

      // A program is handed the folder: every file is in it.
      const folder = await w.files.dir("r1");
      assert.equal(await readFile(join(folder, "pages", "1.jpg"), "utf8"), "one");
      assert.equal(await readFile(join(folder, "pages", "2.jpg"), "utf8"), "two");
      assert.deepEqual(await w.files.list("r1"), ["pages/1.jpg", "pages/2.jpg"]);

      // The run stopped running: off the disk again, from the copy already uploaded.
      assert.deepEqual(await w.sweep(), ["[archive] run files: 0 uploaded (0.0 MB), 2 taken off this disk"]);
      assert.equal(await w.here("r1", "pages/1.jpg"), false);
      assert.equal(w.calls.filter((c) => c.startsWith("put")).length, 2);
      assert.equal(Buffer.from(await w.files.read("r1", "pages/2.jpg")).toString(), "two");
    } finally {
      await w.close();
    }
  });

  it("a file written again is uploaded again; the old copy never stands in for it", async () => {
    const w = await world();
    try {
      await w.files.write("r1", "a.txt", "first");
      w.clock.later = HOUR_AND_A_BIT;
      await w.sweep();
      await w.sweep();
      assert.equal(await w.here("r1", "a.txt"), false);
      await w.files.write("r1", "a.txt", "second");
      assert.equal(Buffer.from(await w.files.read("r1", "a.txt")).toString(), "second");
      w.clock.later = 0;
      assert.deepEqual(await w.sweep(), ["[archive] run files: 1 uploaded (0.0 MB), 0 taken off this disk"]);
      assert.equal(w.objects.objects.get("box-1/artifacts/r1/a.txt")?.toString(), "second");
    } finally {
      await w.close();
    }
  });

  it("remove takes a file off the disk and out of the bucket", async () => {
    const w = await world();
    try {
      await w.files.write("r1", "tasks/t1/a.jpg", "a");
      await w.files.write("r1", "tasks/t1/b.jpg", "b");
      w.clock.later = HOUR_AND_A_BIT;
      await w.sweep();
      await w.sweep();
      await w.files.remove!("r1", "tasks/t1/a.jpg");
      await w.files.remove!("r1", "tasks/t1/never.jpg");
      assert.deepEqual(await w.files.list("r1"), ["tasks/t1/b.jpg"]);
      assert.equal(w.objects.objects.has("box-1/artifacts/r1/tasks/t1/a.jpg"), false);
      await assert.rejects(() => w.files.read("r1", "tasks/t1/a.jpg"), { code: "ENOENT" });
      // A path out of the run's folder is refused, as everywhere.
      await assert.rejects(() => w.files.remove!("r1", "../r2/x"), /escapes the artifact root/);
    } finally {
      await w.close();
    }
  });

  it("leaves what a program made in the folder, and forgets a file a program took away", async () => {
    const w = await world();
    try {
      const folder = await w.files.dir("r1");
      await mkdir(join(folder, "repo"), { recursive: true });
      await writeFile(join(folder, "repo", "README.md"), "a checkout");
      await w.files.write("r1", "out.txt", "out");
      await w.files.write("r1", "scratch.txt", "scratch");
      await rm(join(folder, "scratch.txt"));
      w.clock.later = HOUR_AND_A_BIT;
      await w.sweep();
      await w.sweep();
      assert.equal(await w.here("r1", "repo/README.md"), true, "never uploaded");
      assert.equal(w.objects.objects.has("box-1/artifacts/r1/repo/README.md"), false);
      assert.deepEqual(await w.files.list("r1"), ["out.txt", "repo/README.md"]);
    } finally {
      await w.close();
    }
  });

  it("a bucket that fails moves nothing, says so, and the next sweep goes on", async () => {
    let down = true;
    let real: MemoryObjectStore | undefined;
    const w = await world({
      put: async (key, body) => {
        if (!down) return real!.put(key, body);
        body.destroy();
        throw new Error("S3 PUT failed (503)");
      },
    });
    real = w.objects;
    try {
      await w.files.write("r1", "a.txt", "a");
      w.clock.later = HOUR_AND_A_BIT;
      const failed = await quiet(() => w.files.sweep());
      assert.deepEqual(failed.warnings, ["[archive] the bucket failed, so this sweep moves no more run files: S3 PUT failed (503)"]);
      assert.equal(await w.here("r1", "a.txt"), true, "nothing leaves the disk that the bucket does not hold");
      // Up again: a capability over the same folders (a restart) finds the run from its index.
      down = false;
      const again = w.make();
      await w.sweep(again);
      assert.equal(w.objects.objects.get("box-1/artifacts/r1/a.txt")?.toString(), "a");
      await w.sweep(again);
      assert.equal(await w.here("r1", "a.txt"), false);
    } finally {
      await w.close();
    }
  });

  it("after a restart the index still finds what left, and the sweep what is due", async () => {
    const w = await world();
    try {
      await w.files.write("r1", "a.txt", "a");
      await w.files.write("r2", "b.txt", "b");
      await w.sweep();
      const restarted = w.make();
      w.clock.later = HOUR_AND_A_BIT;
      assert.deepEqual(await w.sweep(restarted), ["[archive] run files: 0 uploaded (0.0 MB), 2 taken off this disk"]);
      const again = w.make();
      assert.deepEqual(await again.list("r1"), ["a.txt"]);
      assert.equal(Buffer.from(await again.read("r2", "b.txt")).toString(), "b");
    } finally {
      await w.close();
    }
  });

  it("a copy the bucket gives back wrong, or not at all, is an archive error, never a wrong file", async () => {
    const w = await world();
    try {
      await w.files.write("r1", "a.txt", "abc");
      w.clock.later = HOUR_AND_A_BIT;
      await w.sweep();
      await w.sweep();
      w.objects.objects.set("box-1/artifacts/r1/a.txt", Buffer.from("ab"));
      await assert.rejects(() => w.files.read("r1", "a.txt"), (err: unknown) => err instanceof RunArchiveError && /holds 2 bytes where 3 were uploaded/.test(err.message));
      w.objects.objects.delete("box-1/artifacts/r1/a.txt");
      await assert.rejects(() => w.files.read("r1", "a.txt"), (err: unknown) => err instanceof RunArchiveError && /s3:\/\/test\/box-1/.test(err.message));
      await assert.rejects(() => w.files.dir("r1"), RunArchiveError);
    } finally {
      await w.close();
    }
  });

  it("createStrut keeps a run's files this way when the archive is on, and serves one that left", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-run-files-http-"));
    const objects = new MemoryObjectStore();
    const archive: RunArchive = { objects, prefix: "box-1", label: "s3://test/box-1" };
    const save = defineStep({
      type: "save",
      input: z.object({}),
      output: z.any(),
      async run(_cfg, ctx: any) {
        await ctx.services.artifacts.write(ctx.runId, "pages/1.txt", "page one");
        return { path: "pages/1.txt" };
      },
    });
    const workspace = new WorkspaceManager(dir);
    const { result: strut } = await quiet(() =>
      createStrut({ workspace, registry: { save } as StepRegistry, archive, serveUi: false, enableChat: false, autoResume: false, scheduler: false }),
    );
    try {
      await workspace.publishWorkflowByContent("scan", "name: scan\nsteps:\n  - id: a\n    type: save\n");
      const run = await strut.run("scan", {});
      assert.equal(run.status, "success");
      const index = await readFile(join(dir, "artifacts-index", `${run.runId}.jsonl`), "utf8");
      assert.match(index, /"p":"pages\/1.txt","w":/);

      // The sweep over the same folders, an hour on: the file is only in the bucket.
      const later = archivedArtifacts({ root: join(dir, "artifacts"), index: join(dir, "artifacts-index"), archive, now: () => Date.now() + HOUR_AND_A_BIT });
      await quiet(() => later.sweep());
      await quiet(() => later.sweep());
      assert.equal(await stat(join(dir, "artifacts", run.runId, "pages", "1.txt")).then(() => true, () => false), false);
      const listed = (await (await strut.app.request(`/artifacts/${run.runId}`)).json()) as { files: string[] };
      assert.deepEqual(listed.files, ["pages/1.txt"]);
      const file = await strut.app.request(`/artifacts/${run.runId}/pages/1.txt`);
      assert.equal(await file.text(), "page one");

      // The bucket loses it: a 503 naming why, not a 404 or a wrong file.
      objects.objects.clear();
      const gone = await strut.app.request(`/artifacts/${run.runId}/pages/1.txt`);
      assert.equal(gone.status, 503);
    } finally {
      await strut.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
