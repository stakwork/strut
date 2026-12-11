import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDisk, isLow, type Usage } from "./disk.js";

/** A fake disk of 1000 bytes; free space is a number the test sets. */
async function setup(free: number) {
  const dataDir = await mkdtemp(join(tmpdir(), "disk-"));
  const usage = async (): Promise<Usage> => ({ totalBytes: 1000, freeBytes: free, freePct: free / 10, freeGB: free / 1e9 });
  return { dataDir, disk: createDisk({ dataDir, usage }) };
}

test("the threshold: defaults, a bad value ignored, saved", async () => {
  const { dataDir, disk } = await setup(500);
  assert.deepEqual(await disk.settings(), { minFreePct: 20, minFreeGB: null });
  const next = await disk.setSettings({ minFreePct: "bad", minFreeGB: 5 });
  assert.deepEqual(next, { minFreePct: 20, minFreeGB: 5 });
  assert.deepEqual(await disk.settings(), next);
  assert.equal((await disk.setSettings({ minFreeGB: null })).minFreeGB, null);
  await rm(dataDir, { recursive: true });
});

test("low below the percentage or below the GB", () => {
  const u = (freeBytes: number, totalBytes = 100e9): Usage => ({ totalBytes, freeBytes, freePct: (freeBytes / totalBytes) * 100, freeGB: freeBytes / 1e9 });
  assert.equal(isLow(u(19e9), { minFreePct: 20, minFreeGB: null }), true);
  assert.equal(isLow(u(30e9), { minFreePct: 20, minFreeGB: null }), false);
  assert.equal(isLow(u(30e9), { minFreePct: 20, minFreeGB: 50 }), true);
  assert.equal(isLow(u(30e9), { minFreePct: 0, minFreeGB: 10 }), false);
});

test("state: low with the free space as it is now; sizes by folder once measured; nothing deleted", async () => {
  const { dataDir, disk } = await setup(100);
  await mkdir(join(dataDir, "artifacts", "run-1"), { recursive: true });
  await writeFile(join(dataDir, "artifacts", "run-1", "f"), "x".repeat(64 * 1024));
  const first = await disk.state();
  assert.equal(first.low, true);
  assert.equal(first.usage.freePct, 10);
  assert.equal(first.sizes.measuredAt, null);
  await disk.measure();
  const second = await disk.state();
  assert.ok((second.sizes.bytes.artifacts ?? 0) >= 64 * 1024);
  assert.equal(second.sizes.bytes.jobs, 0);
  assert.ok(second.sizes.measuredAt);
  assert.deepEqual(await readdir(join(dataDir, "artifacts")), ["run-1"]);
  await disk.setSettings({ minFreePct: 5 });
  assert.equal((await disk.state()).low, false);
  await rm(dataDir, { recursive: true });
});
