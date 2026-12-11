/**
 * The server's disk guard: how much of `dataDir`'s disk is free, whether
 * that is below the threshold an admin set, and what takes the space. It
 * deletes nothing. What leaves the disk is retention's (src/retention.ts,
 * plans/retention.md) and the job sweep's (`sweepJobs`, src/jobs.ts), each
 * with the rules of what it may never touch.
 *
 * The threshold is `<dataDir>/disk/settings.json`. Free space is read on
 * every call (one statfs); the sizes by folder are a cached `du`, which
 * takes minutes over a large data folder.
 */
import { mkdir, readFile, rename, statfs, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runCmd } from "./shell.js";

/** The folders of `dataDir` whose sizes the Disk page shows. */
export const AREAS = ["jobs", "workflows", "artifacts", "steps", "repos", "sessions", "chats"] as const;
export type Area = (typeof AREAS)[number];

export interface DiskSettings {
  /** Low below this percentage free. */
  minFreePct: number;
  /** And/or below this many GB free; null: no GB threshold. */
  minFreeGB: number | null;
}
export const DEFAULT_SETTINGS: DiskSettings = { minFreePct: 20, minFreeGB: null };

export interface Usage {
  totalBytes: number;
  freeBytes: number;
  freePct: number;
  freeGB: number;
}

export interface DiskState {
  usage: Usage;
  settings: DiskSettings;
  low: boolean;
  /** Bytes by folder; `measuredAt` null until the first measure ends. */
  sizes: { measuredAt: string | null; bytes: Partial<Record<Area, number>> };
}

const mergeSettings = (base: DiskSettings, patch: unknown): DiskSettings => {
  const p = (patch ?? {}) as Record<string, unknown>;
  const pct = p["minFreePct"];
  const gb = p["minFreeGB"];
  return {
    minFreePct: typeof pct === "number" && pct >= 0 && pct <= 100 ? pct : base.minFreePct,
    minFreeGB: gb === null ? null : typeof gb === "number" && gb >= 0 ? gb : base.minFreeGB,
  };
};

export const isLow = (u: Usage, s: DiskSettings): boolean =>
  u.freePct < s.minFreePct || (s.minFreeGB !== null && u.freeBytes < s.minFreeGB * 1e9);

const du = (path: string): Promise<number> =>
  runCmd("du", ["-sk", path], "/", 10 * 60_000, 1000).then((out) => (parseInt(out, 10) || 0) * 1024, () => 0);

const SIZES_TTL_MS = 60 * 60_000;

export function createDisk(deps: { dataDir: string; now?: () => number; usage?: () => Promise<Usage> }) {
  const dataDir = resolve(deps.dataDir);
  const file = join(dataDir, "disk", "settings.json");
  const now = deps.now ?? Date.now;

  const usage = deps.usage ?? (async (): Promise<Usage> => {
    const s = await statfs(dataDir);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    return { totalBytes: total, freeBytes: free, freePct: total ? (free / total) * 100 : 0, freeGB: free / 1e9 };
  });

  const settings = async (): Promise<DiskSettings> =>
    mergeSettings(DEFAULT_SETTINGS, await readFile(file, "utf8").then((t) => JSON.parse(t) as unknown, () => null));
  const setSettings = async (patch: unknown): Promise<DiskSettings> => {
    const next = mergeSettings(await settings(), patch);
    await mkdir(join(dataDir, "disk"), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(next, null, 2));
    await rename(`${file}.tmp`, file);
    return next;
  };

  let sizes: { at: number; bytes: Partial<Record<Area, number>> } | undefined;
  let measuring: Promise<void> | undefined;
  /** One `du` per folder, one measure at a time. */
  const measure = (): Promise<void> =>
    (measuring ??= (async () => {
      const bytes: Partial<Record<Area, number>> = {};
      for (const a of AREAS) bytes[a] = await du(join(dataDir, a));
      sizes = { at: now(), bytes };
    })().finally(() => (measuring = undefined)));

  /** Free space now, the threshold, and the sizes as last measured: a
   *  stale measure starts a new one in the background. */
  const state = async (): Promise<DiskState> => {
    if (!sizes || now() - sizes.at > SIZES_TTL_MS) void measure();
    const [u, s] = await Promise.all([usage(), settings()]);
    return {
      usage: u,
      settings: s,
      low: isLow(u, s),
      sizes: sizes ? { measuredAt: new Date(sizes.at).toISOString(), bytes: sizes.bytes } : { measuredAt: null, bytes: {} },
    };
  };

  return { usage, settings, setSettings, state, measure };
}
export type Disk = ReturnType<typeof createDisk>;
