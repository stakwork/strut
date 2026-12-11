/**
 * The server's disk guard (plans: disk sweep, item 1). Watches the free
 * space of `dataDir`, raises an alert when it runs low and — only when an
 * admin turned sweeping on (`mode: "sweep+alert"`) — deletes old, rebuildable
 * data a category at a time. Nothing is deleted in `alert` mode, ever.
 *
 * Files, all under `<dataDir>/disk/`: `settings.json` (the admin's settings),
 * `audit.jsonl` (append-only: one row per sweep, dry runs too), `alert.json`
 * (the live alert, cleared only when a check sees the space recovered).
 *
 * What may go is fixed here, not in settings: only the six categories'
 * directories are ever walked (`ROOTS`), a job with a running run, a hold or
 * use in the last day is skipped, a job's current deliverables stay, and
 * anything outside the categories (steps, apps, packages, history.git,
 * people.db, secrets, grants, conversations, payments, tasks…) is out of reach.
 */
import { tmpdir } from "node:os";
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { runCmd } from "./shell.js";

export const CATEGORIES = ["job-checkouts", "run-logs", "artifacts", "sessions", "job-dirs", "git-cache"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface CategorySettings {
  enabled: boolean;
  olderThanDays: number;
  /** Runs kept per workflow (run-logs, artifacts) / newest sessions kept (sessions). */
  keepLastN: number;
  /** Entry names (a job id, a run id, a cache name) the sweep never deletes. */
  neverDelete: string[];
}
export interface DiskSettings {
  enabled: boolean;
  mode: "alert" | "sweep+alert";
  minFreePct: number;
  minFreeGB: number | null;
  checkEveryMin: number;
  categories: Record<Category, CategorySettings>;
}
export const DEFAULT_SETTINGS: DiskSettings = {
  enabled: true,
  mode: "alert",
  minFreePct: 20,
  minFreeGB: null,
  checkEveryMin: 15,
  categories: {
    "job-checkouts": { enabled: true, olderThanDays: 14, keepLastN: 0, neverDelete: [] },
    "job-dirs": { enabled: true, olderThanDays: 14, keepLastN: 0, neverDelete: [] },
    "run-logs": { enabled: true, olderThanDays: 30, keepLastN: 20, neverDelete: [] },
    artifacts: { enabled: true, olderThanDays: 30, keepLastN: 20, neverDelete: [] },
    sessions: { enabled: true, olderThanDays: 30, keepLastN: 20, neverDelete: [] },
    "git-cache": { enabled: false, olderThanDays: 30, keepLastN: 0, neverDelete: [] },
  },
};

/** Directories each category may touch, relative to dataDir. Nothing else is ever deleted. */
const ROOTS: Record<Category, string> = {
  "job-checkouts": "jobs",
  "job-dirs": "jobs",
  "run-logs": "workflows",
  artifacts: "artifacts",
  sessions: "sessions",
  "git-cache": "repos",
};
const NEVER = new Set(["steps", "apps", "packages", "history.git", "people.db", "secrets.json", "app-grants.json", "conversations", "payments", "payments.json", "tasks"]);
const DAY = 86_400_000;
/** A thing used within this long is never swept. */
const MIN_IDLE_MS = DAY;
/** The sweep stops this many points of free space above the trigger. */
const MARGIN_PCT = 5;

export interface Usage {
  totalBytes: number;
  freeBytes: number;
  freePct: number;
  freeGB: number;
}
export interface SweepItem {
  category: Category;
  path: string;
  bytes: number;
  reason: string;
}
export interface SweepResult {
  id: string;
  at: string;
  trigger: "schedule" | "manual";
  dryRun: boolean;
  freeBefore: Usage;
  freeAfter: Usage;
  items: SweepItem[];
  skipped: Array<{ path: string; reason: string }>;
}
export interface DiskAlert {
  kind: "disk-low";
  freePct: number;
  freeGB: number;
  sweptBytes: number;
  since: string;
}

/** What the guard needs to know about jobs and git caches, from the job layer. */
export interface DiskDeps {
  dataDir: string;
  now?: () => number;
  usage?: () => Promise<Usage>;
  /** A job directory's facts: busy = a running run or a held pod. */
  jobInfo?: (root: string) => Promise<{ usedAtMs?: number; busy: boolean; repos: Record<string, string> } | null>;
  removeCheckout?: (dir: string, cache: string) => Promise<void>;
  /** Run ids whose artifacts are some job's current deliverable. */
  deliverableRuns?: () => Promise<Set<string>>;
  /** Git caches some job's checkout is a worktree of. */
  cachesInUse?: () => Promise<Set<string>>;
}

const mergeSettings = (base: DiskSettings, patch: unknown): DiskSettings => {
  const p = (patch ?? {}) as Record<string, any>;
  const num = (v: unknown, d: number, min: number, max: number) => (typeof v === "number" && v >= min && v <= max ? v : d);
  const categories = { ...base.categories };
  for (const c of CATEGORIES) {
    const q = p["categories"]?.[c];
    if (!q || typeof q !== "object") continue;
    const b = base.categories[c];
    categories[c] = {
      enabled: typeof q.enabled === "boolean" ? q.enabled : b.enabled,
      olderThanDays: num(q.olderThanDays, b.olderThanDays, 1, 3650),
      keepLastN: num(q.keepLastN, b.keepLastN, 0, 1_000_000),
      neverDelete: Array.isArray(q.neverDelete) ? q.neverDelete.filter((x: unknown): x is string => typeof x === "string") : b.neverDelete,
    };
  }
  return {
    enabled: typeof p["enabled"] === "boolean" ? p["enabled"] : base.enabled,
    mode: p["mode"] === "alert" || p["mode"] === "sweep+alert" ? p["mode"] : base.mode,
    minFreePct: num(p["minFreePct"], base.minFreePct, 0, 100),
    minFreeGB: p["minFreeGB"] === null ? null : typeof p["minFreeGB"] === "number" && p["minFreeGB"] >= 0 ? p["minFreeGB"] : base.minFreeGB,
    checkEveryMin: num(p["checkEveryMin"], base.checkEveryMin, 1, 1440),
    categories,
  };
};

const du = (path: string): Promise<number> =>
  runCmd("du", ["-sk", path], "/", 10 * 60_000, 1000).then((out) => (parseInt(out, 10) || 0) * 1024, () => 0);

export function createDisk(deps: DiskDeps) {
  const dataDir = resolve(deps.dataDir);
  const dir = join(dataDir, "disk");
  const now = deps.now ?? Date.now;
  const files = { settings: join(dir, "settings.json"), audit: join(dir, "audit.jsonl"), alert: join(dir, "alert.json") };
  const readJson = async <T>(file: string): Promise<T | null> => {
    try {
      return JSON.parse(await readFile(file, "utf8")) as T;
    } catch {
      return null;
    }
  };
  const writeJson = async (file: string, v: unknown) => {
    await mkdir(dir, { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(v, null, 2));
    await rename(`${file}.tmp`, file);
  };

  const usage = deps.usage ?? (async (): Promise<Usage> => {
    const s = await statfs(dataDir);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    return { totalBytes: total, freeBytes: free, freePct: total ? (free / total) * 100 : 0, freeGB: free / 1e9 };
  });

  const settings = async (): Promise<DiskSettings> => mergeSettings(DEFAULT_SETTINGS, await readJson(files.settings));
  const setSettings = async (patch: unknown): Promise<DiskSettings> => {
    const next = mergeSettings(await settings(), patch);
    await writeJson(files.settings, next);
    return next;
  };

  const low = (u: Usage, s: DiskSettings, marginPct = 0): boolean =>
    u.freePct < s.minFreePct + marginPct || (s.minFreeGB !== null && u.freeBytes < (s.minFreeGB * 1e9) + (marginPct / 100) * u.totalBytes);

  // ── per-category sizes, cached: du over 20G of small files takes minutes ──
  let sizes: { at: number; bytes: Partial<Record<Category, number>> } | undefined;
  let measuring: Promise<void> | undefined;
  const measure = (): Promise<void> =>
    (measuring ??= (async () => {
      const bytes: Partial<Record<Category, number>> = {};
      // jobs/ holds both job categories: checkouts are measured by their directories, the rest of jobs/ is job-dirs.
      let checkouts = 0;
      for (const name of await names(join(dataDir, "jobs"))) {
        const root = join(dataDir, "jobs", name);
        for (const d of Object.keys((await deps.jobInfo?.(root))?.repos ?? {})) if (inside(d, "job-checkouts")) checkouts += await du(d);
      }
      const jobsTotal = await du(join(dataDir, "jobs"));
      for (const c of CATEGORIES) {
        if (c === "job-checkouts") bytes[c] = checkouts;
        else if (c === "job-dirs") bytes[c] = Math.max(0, jobsTotal - checkouts);
        else bytes[c] = await du(join(dataDir, ROOTS[c]));
      }
      sizes = { at: now(), bytes };
    })().finally(() => (measuring = undefined)));
  const SIZES_TTL_MS = 60 * 60_000;
  /** Cached sizes (the stale value while a refresh runs in the background). */
  const categorySizes = () => {
    if (!sizes || now() - sizes.at > SIZES_TTL_MS) void measure();
    return sizes ? { measuredAt: new Date(sizes.at).toISOString(), bytes: sizes.bytes } : { measuredAt: null, bytes: {} };
  };

  // ── the planner ──
  type Cand = { category: Category; path: string; ageMs: number; reason: string; remove: () => Promise<void> };
  const inside = (path: string, category: Category): boolean => {
    const p = resolve(path);
    const root = join(dataDir, ROOTS[category]) + sep;
    return p.startsWith(root) && !p.slice(dataDir.length + 1).split(sep).some((seg) => NEVER.has(seg));
  };
  const names = async (d: string) => (await readdir(d).catch(() => [] as string[])).filter((n) => !n.startsWith("."));
  const mtime = async (p: string): Promise<number> => (await stat(p).catch(() => null))?.mtimeMs ?? now();
  const lastDirs = async (d: string): Promise<Array<{ name: string; at: number }>> => {
    const out = await Promise.all((await names(d)).map(async (name) => ({ name, at: await mtime(join(d, name)) })));
    return out.sort((a, b) => b.at - a.at);
  };

  async function plan(s: DiskSettings): Promise<{ cands: Cand[]; skipped: Array<{ path: string; reason: string }> }> {
    const cands: Cand[] = [];
    const skipped: Array<{ path: string; reason: string }> = [];
    const t = now();
    const skip = (path: string, reason: string) => { if (!skipped.some((k) => k.path === path && k.reason === reason)) skipped.push({ path, reason }); };
    const ageOk = (c: Category, at: number): boolean => t - at > Math.max(MIN_IDLE_MS, s.categories[c].olderThanDays * DAY);
    const never = (c: Category, name: string) => s.categories[c].neverDelete.includes(name);
    const rm1 = (p: string) => () => rm(p, { recursive: true, force: true });

    // jobs: checkouts first (the job's files stay), whole directories after
    for (const c of ["job-checkouts", "job-dirs"] as const) {
      if (!s.categories[c].enabled) continue;
      const base = join(dataDir, "jobs");
      for (const name of await names(base)) {
        const root = join(base, name);
        const info = await deps.jobInfo?.(root);
        const path = join("jobs", name);
        if (!(await stat(root).catch(() => null))?.isDirectory()) continue;
        if (!info) { skip(path, "no job record"); continue; }
        if (never(c, name)) { skip(path, "neverDelete"); continue; }
        if (info.busy) { skip(path, "job has a running run or a held pod"); continue; }
        const used = info.usedAtMs ?? (await mtime(root));
        if (!ageOk(c, used)) { skip(path, "used recently"); continue; }
        if (c === "job-dirs") {
          cands.push({ category: c, path, ageMs: t - used, reason: `job idle ${Math.floor((t - used) / DAY)}d`, remove: async () => {
            for (const [d, cache] of Object.entries(info.repos)) await deps.removeCheckout?.(d, cache).catch(() => {});
            await rm(root, { recursive: true, force: true });
          } });
        } else {
          for (const [d, cache] of Object.entries(info.repos)) {
            if (!inside(d, c) || !(await stat(d).catch(() => null))) continue;
            cands.push({ category: c, path: join("jobs", name, d.slice(root.length + 1)), ageMs: t - used, reason: `checkout of a job idle ${Math.floor((t - used) / DAY)}d`, remove: async () => {
              await (deps.removeCheckout ? deps.removeCheckout(d, cache) : rm(d, { recursive: true, force: true }));
            } });
          }
        }
      }
    }

    // run logs: workflows/<wf>/runs/<runId>; the newest N of each workflow stay
    const keptRuns = new Set<string>();
    {
      const base = join(dataDir, "workflows");
      for (const wf of await names(base)) {
        const runs = await lastDirs(join(base, wf, "runs"));
        runs.slice(0, s.categories["run-logs"].keepLastN).forEach((r) => keptRuns.add(r.name));
        if (!s.categories["run-logs"].enabled) continue;
        for (const r of runs.slice(s.categories["run-logs"].keepLastN)) {
          const path = join("workflows", wf, "runs", r.name);
          if (never("run-logs", r.name)) skip(path, "neverDelete");
          else if (!ageOk("run-logs", r.at)) skip(path, "recent");
          else cands.push({ category: "run-logs", path, ageMs: t - r.at, reason: `run log ${Math.floor((t - r.at) / DAY)}d old`, remove: rm1(join(base, wf, "runs", r.name)) });
        }
      }
    }
    // artifacts: artifacts/<runId>; not a kept run's, not a job's current deliverable
    if (s.categories.artifacts.enabled) {
      const keep = (await deps.deliverableRuns?.()) ?? new Set<string>();
      for (const r of await lastDirs(join(dataDir, "artifacts"))) {
        const path = join("artifacts", r.name);
        if (keep.has(r.name)) skip(path, "a job's current deliverable");
        else if (keptRuns.has(r.name)) skip(path, "among the workflow's last runs");
        else if (never("artifacts", r.name)) skip(path, "neverDelete");
        else if (!ageOk("artifacts", r.at)) skip(path, "recent");
        else cands.push({ category: "artifacts", path, ageMs: t - r.at, reason: `artifacts ${Math.floor((t - r.at) / DAY)}d old`, remove: rm1(join(dataDir, path)) });
      }
    }
    // sessions: the newest N stay
    if (s.categories.sessions.enabled) {
      for (const [i, r] of (await lastDirs(join(dataDir, "sessions"))).entries()) {
        const path = join("sessions", r.name);
        if (i < s.categories.sessions.keepLastN) skip(path, "among the newest sessions");
        else if (never("sessions", r.name)) skip(path, "neverDelete");
        else if (!ageOk("sessions", r.at)) skip(path, "recent");
        else cands.push({ category: "sessions", path, ageMs: t - r.at, reason: `session idle ${Math.floor((t - r.at) / DAY)}d`, remove: rm1(join(dataDir, path)) });
      }
    }
    // git cache: repos/<host>/<owner>/<name>.git unfetched; never one a checkout still uses
    if (s.categories["git-cache"].enabled) {
      const inUse = (await deps.cachesInUse?.()) ?? new Set<string>();
      const base = join(dataDir, "repos");
      for (const host of await names(base)) for (const owner of await names(join(base, host))) for (const repo of await names(join(base, host, owner))) {
        const p = join(base, host, owner, repo);
        const path = join("repos", host, owner, repo);
        if (!repo.endsWith(".git")) continue;
        const fetched = (await stat(join(p, "FETCH_HEAD")).catch(() => null))?.mtimeMs ?? (await mtime(p));
        if (inUse.has(p)) skip(path, "a job's checkout uses it");
        else if (never("git-cache", repo)) skip(path, "neverDelete");
        else if (!ageOk("git-cache", fetched)) skip(path, "fetched recently");
        else cands.push({ category: "git-cache", path, ageMs: t - fetched, reason: `cache unfetched ${Math.floor((t - fetched) / DAY)}d`, remove: rm1(p) });
      }
    }
    // Least destructive category first, oldest first within it.
    const rank = (c: Category) => CATEGORIES.indexOf(c);
    cands.sort((a, b) => rank(a.category) - rank(b.category) || b.ageMs - a.ageMs);
    return { cands: cands.filter((c) => inside(join(dataDir, c.path), c.category)), skipped };
  }

  // ── the sweep ──
  let sweeping = false;
  async function sweep(opts: { dryRun: boolean; trigger: "schedule" | "manual" }): Promise<SweepResult> {
    const s = await settings();
    if (!opts.dryRun && (!s.enabled || s.mode !== "sweep+alert")) throw new Error("sweep_off: sweeping is not enabled (mode is not sweep+alert)");
    if (sweeping) throw new Error("sweep_busy: a sweep is already running");
    sweeping = true;
    try {
      const before = await usage();
      const result: SweepResult = { id: randomUUID(), at: new Date(now()).toISOString(), trigger: opts.trigger, dryRun: opts.dryRun, freeBefore: before, freeAfter: before, items: [], skipped: [] };
      const { cands, skipped } = await plan(s);
      result.skipped = skipped;
      let planned = 0;
      let current = before;
      for (const cand of cands) {
        if (!low(current, s, MARGIN_PCT)) break;
        const bytes = await du(join(dataDir, cand.path));
        if (!opts.dryRun) {
          try {
            await cand.remove();
          } catch (err) {
            result.skipped.push({ path: cand.path, reason: `failed: ${(err as Error).message}` });
            continue;
          }
          current = await usage();
        } else {
          planned += bytes;
          const free = before.freeBytes + planned;
          current = { ...before, freeBytes: free, freePct: before.totalBytes ? (free / before.totalBytes) * 100 : 0, freeGB: free / 1e9 };
        }
        result.items.push({ category: cand.category, path: cand.path, bytes, reason: cand.reason });
      }
      result.freeAfter = current;
      await mkdir(dir, { recursive: true });
      await appendFile(files.audit, JSON.stringify(result) + "\n");
      sizes = undefined;
      return result;
    } finally {
      sweeping = false;
    }
  }

  // ── the check: the alert, and the sweep when allowed ──
  async function check(): Promise<DiskAlert | null> {
    const s = await settings();
    let alert = await readJson<DiskAlert>(files.alert);
    const u = await usage();
    if (!s.enabled || !low(u, s)) {
      if (alert) await rm(files.alert, { force: true });
      return null;
    }
    alert = { kind: "disk-low", freePct: u.freePct, freeGB: u.freeGB, sweptBytes: alert?.sweptBytes ?? 0, since: alert?.since ?? new Date(now()).toISOString() };
    if (s.mode === "sweep+alert") {
      const r = await sweep({ dryRun: false, trigger: "schedule" }).catch(() => null);
      if (r) {
        alert.sweptBytes += r.items.reduce((n, i) => n + i.bytes, 0);
        alert.freePct = r.freeAfter.freePct;
        alert.freeGB = r.freeAfter.freeGB;
      }
    }
    // Cleared only when a check sees the space recovered: the next one.
    await writeJson(files.alert, alert);
    return alert;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let ticking: Promise<void> | undefined;
  /** Every `checkEveryMin`, from boot. Never in a temp dir (a test's or a
   *  scratch strut's data dir is deleted while the timer lives, and a low
   *  disk would write the alert into it): returns whether it started. */
  const start = (): boolean => {
    const tmp = resolve(tmpdir());
    if (dataDir === tmp || dataDir.startsWith(tmp + sep)) return false;
    stopped = false;
    const once = async () => {
      try {
        await check();
      } catch (err) {
        console.error("[disk] the check failed:", err);
      }
      if (stopped) return;
      timer = setTimeout(tick, (await settings().catch(() => DEFAULT_SETTINGS)).checkEveryMin * 60_000);
      timer.unref?.();
    };
    const tick = () => void (ticking = once());
    timer = setTimeout(tick, 5_000);
    timer.unref?.();
    return true;
  };
  /** Stops the timer and waits for a check in flight, which writes into dataDir. */
  const stop = async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    await ticking;
  };

  const audit = async (limit = 50): Promise<SweepResult[]> => {
    const rows = (await readFile(files.audit, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as SweepResult);
    return rows.slice(-limit).reverse();
  };
  const state = async () => ({ usage: await usage(), settings: await settings(), alert: await readJson<DiskAlert>(files.alert), categories: categorySizes() });

  return { usage, settings, setSettings, sweep, check, start, stop, audit, state, plan: async () => plan(await settings()) };
}
export type Disk = ReturnType<typeof createDisk>;

/** The job layer's answers for `DiskDeps`, over strut's job records and index. */
export function jobDiskDeps(
  dataDir: string,
  io: {
    readRecord: (root: string) => Promise<{ usedAt: string; repos: Record<string, { cache: string }>; holds?: unknown[]; name: string } | null>;
    held: (root: string) => string | undefined;
    runsOf: (name: string) => Promise<Array<{ status: string }>>;
    deliverables: () => Promise<Set<string>>;
    records: () => AsyncIterable<{ repos: Record<string, { cache: string }> }>;
    removeCheckout: (dir: string, cache: string) => Promise<void>;
  },
): Pick<DiskDeps, "jobInfo" | "removeCheckout" | "deliverableRuns" | "cachesInUse"> {
  void dataDir;
  return {
    jobInfo: async (root) => {
      const rec = await io.readRecord(root);
      if (!rec) return null;
      const running = (await io.runsOf(rec.name)).some((r) => r.status === "running" || r.status === "waiting");
      return { usedAtMs: Date.parse(rec.usedAt) || undefined, busy: io.held(root) !== undefined || !!rec.holds?.length || running, repos: Object.fromEntries(Object.entries(rec.repos).map(([d, v]) => [d, v.cache])) };
    },
    removeCheckout: io.removeCheckout,
    deliverableRuns: io.deliverables,
    cachesInUse: async () => {
      const set = new Set<string>();
      for await (const rec of io.records()) for (const v of Object.values(rec.repos)) set.add(v.cache);
      return set;
    },
  };
}
