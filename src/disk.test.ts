import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDisk, type Usage } from "./disk.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-11T00:00:00Z");
const exists = (p: string) => stat(p).then(() => true, () => false);

/** A fake disk: free space is a number the test controls; deleting a file frees what it weighs. */
async function setup(freeStart: number, extra: Parameters<typeof createDisk>[0] extends infer D ? Partial<D> : never = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "disk-"));
  let free = freeStart;
  const total = 1000;
  const usage = async (): Promise<Usage> => ({ totalBytes: total, freeBytes: free, freePct: (free / total) * 100, freeGB: free / 1e9 });
  const disk = createDisk({ dataDir, now: () => NOW, usage, ...extra });
  const age = async (p: string, days: number) => utimes(p, new Date(NOW - days * DAY), new Date(NOW - days * DAY));
  const put = async (rel: string, days: number) => {
    const p = join(dataDir, rel);
    await mkdir(p, { recursive: true });
    await writeFile(join(p, "f"), "x".repeat(2048));
    await age(p, days);
    return p;
  };
  return { dataDir, disk, put, setFree: (n: number) => (free = n) };
}

test("defaults: alert mode, sweeping off; settings merge and persist", async () => {
  const { disk, dataDir } = await setup(500);
  const s = await disk.settings();
  assert.equal(s.mode, "alert");
  assert.equal(s.minFreePct, 20);
  assert.equal(s.categories["git-cache"].enabled, false);
  const next = await disk.setSettings({ mode: "sweep+alert", minFreeGB: 5, minFreePct: "bad", categories: { sessions: { keepLastN: 3 } } });
  assert.equal(next.mode, "sweep+alert");
  assert.equal(next.minFreeGB, 5);
  assert.equal(next.minFreePct, 20);
  assert.equal(next.categories.sessions.keepLastN, 3);
  assert.equal(next.categories.sessions.olderThanDays, 30);
  assert.equal((await disk.settings()).minFreeGB, 5);
  await rm(dataDir, { recursive: true });
});

test("alert mode never deletes, even from a manual real sweep; dry run is allowed", async () => {
  const { disk, put, setFree, dataDir } = await setup(100);
  const p = await put("artifacts/old", 90);
  await assert.rejects(disk.sweep({ dryRun: false, trigger: "manual" }), /sweep_off/);
  const dry = await disk.sweep({ dryRun: true, trigger: "manual" });
  assert.equal(dry.items[0]?.path, "artifacts/old");
  assert.ok(await exists(p));
  const a = await disk.check();
  assert.equal(a?.kind, "disk-low");
  assert.ok(await exists(p));
  setFree(600);
  assert.equal(await disk.check(), null, "alert clears once a check sees recovery");
  assert.equal((await disk.state()).alert, null);
  assert.equal((await disk.audit()).length, 1);
  await rm(dataDir, { recursive: true });
});

test("sweep+alert deletes oldest first, one at a time, and stops above threshold + margin", async () => {
  const f = await setup(100);
  const { disk, put, dataDir } = f;
  // Each deletion frees 100: 100 → needs 250 (20% + 5%) so exactly 2 deletions... wire deletion to usage via a wrapper.
  const a = await put("artifacts/a", 100);
  const b = await put("artifacts/b", 60);
  const c = await put("artifacts/c", 40);
  const fresh = await put("artifacts/fresh", 2);
  await disk.setSettings({ mode: "sweep+alert", categories: { artifacts: { keepLastN: 0 } } });
  let free = 100;
  const real = createDisk({
    dataDir,
    now: () => NOW,
    usage: async () => {
      let n = 0;
      for (const p of [a, b, c, fresh]) if (!(await exists(p))) n++;
      free = 100 + n * 80;
      return { totalBytes: 1000, freeBytes: free, freePct: free / 10, freeGB: free / 1e9 };
    },
  });
  const r = await real.sweep({ dryRun: false, trigger: "manual" });
  assert.deepEqual(r.items.map((i) => i.path), ["artifacts/a", "artifacts/b"]); // 100→180→260 ≥ 250
  assert.ok(!(await exists(a)) && !(await exists(b)));
  assert.ok((await exists(c)) && (await exists(fresh)));
  assert.equal(r.freeBefore.freeBytes, 100);
  assert.equal(r.freeAfter.freeBytes, 260);
  assert.ok(r.skipped.some((s) => s.path === "artifacts/fresh"));
  const row = (await real.audit())[0]!;
  assert.equal(row.id, r.id);
  await rm(dataDir, { recursive: true });
});

test("job guards: busy, recent, deliverable and kept runs are skipped; checkouts go but files stay", async () => {
  const { disk, put, dataDir } = await setup(10, {
    jobInfo: async (root) => {
      const name = root.split("/").pop()!;
      if (name === "norecord") return null;
      return { usedAtMs: NOW - (name === "recent" ? 1 : 40) * DAY, busy: name === "busy", repos: name === "old" ? { [join(root, "repo")]: "/cache" } : {} };
    },
    deliverableRuns: async () => new Set(["run-keep"]),
  });
  const old = await put("jobs/old", 40);
  await put("jobs/old/repo", 40);
  await writeFile(join(old, "notes.md"), "hi");
  await put("jobs/busy", 40);
  await put("jobs/recent", 40);
  await put("jobs/norecord", 40);
  await put("artifacts/run-keep", 90);
  await put("workflows/wf/runs/r1", 90);
  await put("workflows/wf/runs/r2", 80);
  await put("artifacts/r2", 90);
  await put("steps/x", 99);
  await put("people.db.d", 99);
  await disk.setSettings({ mode: "sweep+alert", minFreePct: 100, categories: { "job-dirs": { enabled: false }, "run-logs": { keepLastN: 1 }, artifacts: { keepLastN: 0 } } });

  const plan = await disk.plan();
  const paths = plan.cands.map((c) => c.path);
  assert.ok(paths.includes("jobs/old/repo"));
  assert.ok(paths.includes("workflows/wf/runs/r1"));
  assert.ok(!paths.includes("workflows/wf/runs/r2"), "newest run of a workflow kept");
  assert.ok(!paths.includes("artifacts/run-keep"), "deliverable kept");
  assert.ok(!paths.includes("artifacts/r2"), "artifacts of a kept run stay");
  assert.ok(!paths.some((p) => p.startsWith("steps") || p.startsWith("people")));
  const why = (p: string) => plan.skipped.find((s) => s.path === p)?.reason;
  assert.match(why("jobs/busy") ?? "", /running|held/);
  assert.match(why("jobs/recent") ?? "", /recent/);
  assert.match(why("jobs/norecord") ?? "", /no job record/);

  await disk.sweep({ dryRun: false, trigger: "manual" });
  assert.ok(!(await exists(join(old, "repo"))));
  assert.equal(await readFile(join(old, "notes.md"), "utf8"), "hi");
  assert.ok(await exists(join(dataDir, "steps/x")));
  await rm(dataDir, { recursive: true });
});

test("job-dirs removes the whole directory of an idle job; git cache is off unless enabled and spares caches in use", async () => {
  const { disk, put, dataDir } = await setup(10, {
    jobInfo: async () => ({ usedAtMs: NOW - 40 * DAY, busy: false, repos: {} }),
    cachesInUse: async () => new Set<string>(),
  });
  const job = await put("jobs/j1", 40);
  const cache = await put("repos/github.com/o/r.git", 90);
  assert.ok(!(await disk.plan()).cands.some((c) => c.category === "git-cache"));
  await disk.setSettings({ mode: "sweep+alert", minFreePct: 100, categories: { "git-cache": { enabled: true } } });
  const r = await disk.sweep({ dryRun: false, trigger: "manual" });
  assert.deepEqual(r.items.map((i) => i.category), ["job-dirs", "git-cache"]);
  assert.ok(!(await exists(job)) && !(await exists(cache)));
  await rm(dataDir, { recursive: true });
});

test("neverDelete names are skipped", async () => {
  const { disk, put, dataDir } = await setup(10);
  await put("sessions/s1", 90);
  await disk.setSettings({ mode: "sweep+alert", minFreePct: 100, categories: { sessions: { keepLastN: 0, neverDelete: ["s1"] } } });
  const r = await disk.sweep({ dryRun: false, trigger: "manual" });
  assert.equal(r.items.length, 0);
  assert.ok(r.skipped.some((s) => s.reason === "neverDelete"));
  await rm(dataDir, { recursive: true });
});

test("scheduled check sweeps only in sweep+alert and records sweptBytes on the alert", async () => {
  const { disk, put, dataDir } = await setup(10);
  await put("sessions/old", 90);
  await disk.setSettings({ mode: "sweep+alert", categories: { sessions: { keepLastN: 0 } } });
  const alert = await disk.check();
  assert.equal(alert?.kind, "disk-low");
  assert.ok((alert?.sweptBytes ?? 0) > 0);
  assert.equal((await disk.audit())[0]?.trigger, "schedule");
  await rm(dataDir, { recursive: true });
});

test("a job skipped by both job categories is listed once", async () => {
  const { disk, put, dataDir } = await setup(100, { jobInfo: async () => ({ busy: true, repos: {} }) });
  await put("jobs/j1", 40);
  const r = await disk.sweep({ dryRun: true, trigger: "manual" });
  assert.equal(r.skipped.filter((k) => k.path === "jobs/j1").length, 1);
  await rm(dataDir, { recursive: true });
});

test("the timer does not start in a temp data dir, so a low disk writes nothing there", async () => {
  const { disk, dataDir } = await setup(10);
  assert.equal(disk.start(), false);
  await disk.stop();
  assert.equal(await exists(join(dataDir, "disk")), false);
  await rm(dataDir, { recursive: true });
});
