import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileArtifactsCapability } from "./capabilities.js";

describe("fileArtifactsCapability (per-run artifact files)", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "strut-artifacts-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("dir() creates the run dir on demand and returns its absolute path", async () => {
    const a = fileArtifactsCapability(root);
    const d = await a.dir("run1");
    assert.equal(d, join(root, "run1"));
    // Idempotent.
    assert.equal(await a.dir("run1"), d);
  });

  it("write → read round-trips text (and creates subdirectories)", async () => {
    const a = fileArtifactsCapability(root);
    const abs = await a.write("run1", "reports/summary.md", "# hello");
    assert.equal(abs, join(root, "run1", "reports", "summary.md"));
    const bytes = await a.read("run1", "reports/summary.md");
    assert.equal(Buffer.from(bytes).toString(), "# hello");
  });

  it("write accepts binary content", async () => {
    const a = fileArtifactsCapability(root);
    const payload = new Uint8Array([0, 1, 2, 255]);
    await a.write("run1", "blob.bin", payload);
    assert.deepEqual(await a.read("run1", "blob.bin"), payload);
  });

  it("list() returns recursive relative paths, sorted; [] for an unknown run", async () => {
    const a = fileArtifactsCapability(root);
    await a.write("run1", "b.txt", "b");
    await a.write("run1", "sub/a.txt", "a");
    assert.deepEqual(await a.list("run1"), ["b.txt", join("sub", "a.txt")]);
    assert.deepEqual(await a.list("never-ran"), []);
  });

  it("runs are isolated from each other", async () => {
    const a = fileArtifactsCapability(root);
    await a.write("run1", "x.txt", "one");
    await a.write("run2", "x.txt", "two");
    assert.equal(Buffer.from(await a.read("run2", "x.txt")).toString(), "two");
    assert.deepEqual(await a.list("run1"), ["x.txt"]);
  });

  it("rejects runIds containing path separators or ..", async () => {
    const a = fileArtifactsCapability(root);
    for (const bad of ["", "a/b", "a\\b", "..", "x..y"]) {
      await assert.rejects(() => a.dir(bad), /invalid runId/);
    }
  });

  it("takes the run's own /artifacts/<runId>/ link as the path inside it", async () => {
    const a = fileArtifactsCapability(root);
    await a.write("run1", "output/brief.docx", "doc");
    const bytes = await a.read("run1", "/artifacts/run1/output/brief.docx");
    assert.equal(Buffer.from(bytes).toString(), "doc");
  });

  it("still refuses another run's link, or a link that climbs out", async () => {
    const a = fileArtifactsCapability(root);
    await a.write("run2", "x.txt", "two");
    await assert.rejects(() => a.read("run1", "/artifacts/run2/x.txt"), /escapes the artifact root/);
    await assert.rejects(() => a.read("run1", "/artifacts/run1/../run2/x.txt"), /escapes the artifact root/);
  });

  it("never reads, writes or lists through a link out of the run's folder; a link inside works (the link rule)", async () => {
    const a = fileArtifactsCapability(root);
    const run = await a.dir("run1");
    mkdirSync(join(root, "outside"));
    writeFileSync(join(root, "outside", "secrets.json"), "{}");
    await a.write("run1", "src/a.txt", "a");
    symlinkSync(join(root, "outside", "secrets.json"), join(run, "leak.json"));
    symlinkSync(join(root, "outside"), join(run, "out"));
    symlinkSync(join(root, "outside", "made.txt"), join(run, "to-nothing"));
    symlinkSync("src/a.txt", join(run, "alias.txt"));
    await assert.rejects(() => a.read("run1", "leak.json"), /leads outside the folder/);
    await assert.rejects(() => a.read("run1", "out/secrets.json"), /leads outside the folder/);
    await assert.rejects(() => a.write("run1", "out/secrets.json", "x"), /leads outside the folder/);
    await assert.rejects(() => a.write("run1", "to-nothing", "x"), /leads outside the folder/);
    assert.equal(readFileSync(join(root, "outside", "secrets.json"), "utf8"), "{}");
    assert.equal(Buffer.from(await a.read("run1", "alias.txt")).toString(), "a");
    await a.write("run1", "alias.txt", "b");
    assert.equal(readFileSync(join(run, "src", "a.txt"), "utf8"), "b");
    assert.deepEqual(await a.list("run1"), [join("src", "a.txt")], "a link is never listed, nor a folder it names");
  });

  it("rejects relPaths that escape the run dir", async () => {
    const a = fileArtifactsCapability(root);
    await assert.rejects(
      () => a.write("run1", "../elsewhere.txt", "nope"),
      /escapes the artifact root/,
    );
    await assert.rejects(
      () => a.read("run1", "../../etc/passwd"),
      /escapes the artifact root/,
    );
  });
});
