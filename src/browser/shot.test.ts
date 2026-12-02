/**
 * saveShot (shot.ts): where the PNG lands and what the step reports — under
 * the run's artifacts on a plain run, in the job's directory on a run
 * launched under a job — and the counter each takes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileArtifactsCapability } from "../capabilities.js";
import { jobRoot } from "../jobs.js";
import { saveShot, withSource } from "./shot.js";

async function frame(width = 40, height = 20): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  return sharp({ create: { width, height, channels: 3, background: "#336699" } }).png().toBuffer();
}

test("on a plain run the PNG goes under the run's artifacts, counted per run, named when asked", async () => {
  const root = await mkdtemp(join(tmpdir(), "strut-shot-"));
  try {
    const artifacts = fileArtifactsCapability(root);
    const sink = { artifacts, runId: "r1" };
    const png = await frame();
    const first = await saveShot(sink, png);
    assert.deepEqual(
      { ...first, small: undefined },
      { path: "shots/001.png", dir: join(root, "r1"), url: "/artifacts/r1/shots/001.png", width: 40, height: 20, bytes: png.length, small: undefined },
    );
    assert.equal((await readFile(join(root, "r1", "shots", "001.png"))).length, png.length);
    assert.ok(first.small.length > 0, "the model's copy comes back as bytes");
    assert.equal((await saveShot(sink, png)).path, "shots/002.png");
    assert.equal((await saveShot(sink, png, "Hero shot.png")).path, "shots/Hero_shot.png");
    assert.equal((await saveShot({ artifacts, runId: "r2" }, png)).path, "shots/001.png", "the counter is the run's");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("under a job no shot is written through a link out of its folder; a link inside works (the link rule)", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "strut-shot-link-"));
  try {
    const root = jobRoot(dataDir, "j");
    const outside = join(dataDir, "outside");
    await mkdir(root, { recursive: true });
    await mkdir(outside);
    const sink = { artifacts: fileArtifactsCapability(join(dataDir, "artifacts")), runId: "r", job: { name: "j", root } };
    const png = await frame();
    await symlink(outside, join(root, "shots"));
    await assert.rejects(() => saveShot(sink, png), /leads outside the folder through a link/);
    await rm(join(root, "shots"));
    await mkdir(join(root, "shots"));
    await symlink(join(outside, "planted.png"), join(root, "shots", "named.png"));
    await assert.rejects(() => saveShot(sink, png, "named"), /leads outside the folder through a link/);
    assert.deepEqual(await readdir(outside), [], "nothing written there");
    await mkdir(join(root, "keep"));
    await symlink("../keep/inside.png", join(root, "shots", "inside.png"));
    await saveShot(sink, png, "inside");
    assert.equal((await readFile(join(root, "keep", "inside.png"))).length, png.length);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("under a job the PNG goes to the job's directory and the link is the job file's", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "strut-shot-job-"));
  try {
    const artifacts = fileArtifactsCapability(join(dataDir, "artifacts"));
    const job = "abc/review";
    const root = jobRoot(dataDir, job);
    const sink = { artifacts, runId: "child-run", job: { name: job, root } };
    const png = await frame();
    const first = await saveShot(sink, png);
    assert.deepEqual(
      { ...first, small: undefined },
      { path: "shots/001.png", dir: root, url: "/jobs/abc%2Freview/files/shots/001.png", width: 40, height: 20, bytes: png.length, small: undefined },
    );
    assert.equal((await readFile(join(root, "shots", "001.png"))).length, png.length);
    assert.equal((await saveShot(sink, png)).path, "shots/002.png", "the counter is the job directory's");
    assert.equal((await saveShot(sink, png, "after")).url, "/jobs/abc%2Freview/files/shots/after.png");
    assert.deepEqual(await artifacts.list("child-run"), [], "nothing under the run's own artifacts");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("under a job the sink tells the job's host about the shot — one image update with the job file's link; never on a plain run", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "strut-shot-notify-"));
  try {
    const artifacts = fileArtifactsCapability(join(dataDir, "artifacts"));
    const told: unknown[] = [];
    const png = await frame();
    await saveShot({ artifacts, runId: "r1", job: { name: "j-1", root: jobRoot(dataDir, "j-1") }, notify: (u) => void told.push(u) }, png);
    assert.deepEqual(told, [{ kind: "image", url: "/jobs/j-1/files/shots/001.png", state: "done", title: "shots/001.png" }]);
    await saveShot({ artifacts, runId: "r1", notify: (u) => void told.push(u) }, png);
    assert.equal(told.length, 1, "a run's artifact is not a job's file: nobody to tell");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("the browser that took a shot is on the shot and on its update; a browser that does not say adds nothing", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "strut-shot-browser-"));
  try {
    const artifacts = fileArtifactsCapability(join(dataDir, "artifacts"));
    const told: unknown[] = [];
    const png = await frame();
    const sink = { artifacts, runId: "r1", job: { name: "j-1", root: jobRoot(dataDir, "j-1") }, notify: (u: unknown) => void told.push(u) };
    const shot = await saveShot(sink, png, undefined, "unblockable-browser · Chromium 142");
    assert.equal(shot.browser, "unblockable-browser · Chromium 142");
    assert.deepEqual(told, [
      { kind: "image", url: "/jobs/j-1/files/shots/001.png", state: "done", title: "shots/001.png", detail: { browser: "unblockable-browser · Chromium 142" } },
    ]);
    assert.equal((await saveShot({ artifacts, runId: "r2" }, png, undefined, "Playwright · Chromium 142")).browser, "Playwright · Chromium 142", "on a plain run too");
    assert.ok(!("browser" in (await saveShot(sink, png))), "a host's own browser that does not say");
    assert.ok(!("detail" in (told[1] as object)));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("the PNG itself carries the browser as its `Source` text, which a PNG decoder reads; the image is unchanged", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "strut-shot-source-"));
  try {
    const { default: sharp } = await import("sharp");
    const artifacts = fileArtifactsCapability(join(dataDir, "artifacts"));
    const png = await frame();
    const shot = await saveShot({ artifacts, runId: "r1" }, png, undefined, "unblockable-browser · Chromium 156");
    const file = await readFile(join(dataDir, "artifacts", "r1", shot.path));
    assert.equal(shot.bytes, file.length);
    const meta = await sharp(file).metadata();
    assert.deepEqual(meta.comments, [{ keyword: "Source", text: "unblockable-browser · Chromium 156" }]);
    assert.deepEqual([meta.width, meta.height], [40, 20]);
    assert.deepEqual(await sharp(file).raw().toBuffer(), await sharp(png).raw().toBuffer(), "the same pixels");
    assert.equal((await sharp(withSource(png, "local · Chromium 158")).metadata()).comments?.[0]?.text, "local · Chromium 158");
    const plain = await saveShot({ artifacts, runId: "r1" }, png);
    assert.deepEqual(await readFile(join(dataDir, "artifacts", "r1", plain.path)), png, "no browser named: the PNG as taken");
    const notPng = Buffer.from("not a png at all, just some bytes");
    assert.equal(withSource(notPng, "x"), notPng);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
