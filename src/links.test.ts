/**
 * The link rule (src/links.ts): a real folder with real links in it.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathInside } from "./links.js";

describe("pathInside", () => {
  let top: string;
  let root: string;
  let out: string;
  before(async () => {
    // Real paths: macOS's tmpdir is itself behind a link (/var → /private/var).
    top = await realpath(await mkdtemp(join(tmpdir(), "strut-links-")));
    root = join(top, "job");
    out = join(top, "data");
    await mkdir(join(root, "node_modules", "tool", "bin"), { recursive: true });
    await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(out, { recursive: true });
    await writeFile(join(root, "src", "a.ts"), "a");
    await writeFile(join(root, "node_modules", "tool", "bin", "tool.js"), "tool");
    await writeFile(join(out, "secrets.json"), "{}");
    await symlink("../tool/bin/tool.js", join(root, "node_modules", ".bin", "tool"));
    await symlink(join(out, "secrets.json"), join(root, "file-out"));
    await symlink("../data", join(root, "dir-out"));
    await symlink("src", join(root, "dir-in"));
    await symlink(join(out, "new.json"), join(root, "dangling-out"));
    await symlink("src/later.ts", join(root, "dangling-in"));
    await symlink("loop-b", join(root, "loop-a"));
    await symlink("loop-a", join(root, "loop-b"));
    await symlink(root, join(top, "job-link"));
  });
  after(() => rm(top, { recursive: true, force: true }));

  it("a file inside is its own real path, relative or absolute", () => {
    assert.equal(pathInside(root, "src/a.ts"), join(root, "src", "a.ts"));
    assert.equal(pathInside(root, join(root, "src", "a.ts")), join(root, "src", "a.ts"));
    assert.equal(pathInside(root, ""), root);
  });

  it("a link that stays inside works, and gives the file it names", () => {
    assert.equal(pathInside(root, "node_modules/.bin/tool"), join(root, "node_modules", "tool", "bin", "tool.js"));
    assert.equal(pathInside(root, "dir-in/a.ts"), join(root, "src", "a.ts"));
  });

  it("refuses a path that climbs out, and an absolute one elsewhere", () => {
    assert.throws(() => pathInside(root, "../data/secrets.json"), /"..\/data\/secrets.json" is outside the folder/);
    assert.throws(() => pathInside(root, join(out, "secrets.json")), /is outside the folder/);
  });

  it("refuses a link out: to a file, through a folder, and a new file under one", () => {
    assert.throws(() => pathInside(root, "file-out"), /"file-out" leads outside the folder through a link/);
    assert.throws(() => pathInside(root, "dir-out/secrets.json"), /leads outside the folder through a link/);
    assert.throws(() => pathInside(root, "dir-out/new/deep.txt"), /leads outside the folder through a link/);
  });

  it("follows a link to nothing to where a write through it would land", () => {
    assert.throws(() => pathInside(root, "dangling-out"), /leads outside the folder through a link/);
    assert.equal(pathInside(root, "dangling-in"), join(root, "src", "later.ts"));
  });

  it("a new file is checked at its nearest existing parent", () => {
    assert.equal(pathInside(root, "src/new/deeper/file.ts"), join(root, "src", "new", "deeper", "file.ts"));
    assert.equal(pathInside(root, "dir-in/new.ts"), join(root, "src", "new.ts"));
  });

  it("takes `..` as written, before any link", () => {
    // dir-out/.. would be the parent of the data folder on disk; as written it is the job folder.
    assert.equal(pathInside(root, "dir-out/../src/a.ts"), join(root, "src", "a.ts"));
  });

  it("a folder behind a link is compared at its real path", () => {
    assert.equal(pathInside(join(top, "job-link"), "src/a.ts"), join(root, "src", "a.ts"));
    assert.throws(() => pathInside(join(top, "job-link"), "file-out"), /leads outside/);
  });

  it("a loop of links is an error, not a hang", () => {
    assert.throws(() => pathInside(root, "loop-a"), (err: NodeJS.ErrnoException) => err.code === "ELOOP");
  });
});
