/**
 * A task's files (src/tasks/files.ts) under the link rule (src/links.ts):
 * a real folder with real links in it.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTaskFiles } from "./files.js";

describe("resolveTaskFiles and links", () => {
  let top: string;
  let root: string;
  before(async () => {
    top = await mkdtemp(join(tmpdir(), "strut-task-files-"));
    root = join(top, "run");
    await mkdir(join(root, "photos"), { recursive: true });
    await mkdir(join(top, "outside"));
    await writeFile(join(top, "outside", "secret.jpg"), "s");
    await writeFile(join(root, "photos", "a.jpg"), "a");
    await symlink(join(top, "outside", "secret.jpg"), join(root, "photos", "leak.jpg"));
    await symlink(join(top, "outside"), join(root, "elsewhere"));
    await symlink("photos", join(root, "pics"));
  });
  after(() => rm(top, { recursive: true, force: true }));

  it("refuses a file or a folder reached through a link out of the run's files", async () => {
    await assert.rejects(() => resolveTaskFiles(root, ["photos/leak.jpg"]), /leads outside the folder through a link/);
    await assert.rejects(() => resolveTaskFiles(root, ["elsewhere/secret.jpg"]), /leads outside the folder through a link/);
    await assert.rejects(() => resolveTaskFiles(root, ["elsewhere/*"]), /leads outside the folder through a link/);
  });

  it("a pattern never matches a link; a folder linked inside works", async () => {
    assert.deepEqual(await resolveTaskFiles(root, ["photos/*"]), ["photos/a.jpg"]);
    assert.deepEqual(await resolveTaskFiles(root, ["pics/a.jpg"]), ["pics/a.jpg"]);
  });
});
