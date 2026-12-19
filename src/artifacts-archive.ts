/**
 * The archive tier for a run's files (docs/engine.md "Artifacts";
 * plans/retention.md §7). With an archive bucket, a file a step writes
 * (`artifacts.write`) is uploaded to `<prefix>/artifacts/<runId>/<path>`,
 * and its copy on this disk goes once it is an hour old (`FILES_LOCAL_MS`)
 * and its run is not running: a parked run (a scan its workers add pages to
 * for days) or a finished one. So a box keeps about the last hour of the
 * files its runs write, not all of them.
 *
 * What reads through the capability sees no difference: `read` takes a file
 * that left from the bucket (into memory, never back onto the disk), and
 * `list` names it. `dir`, which hands a program the folder, first brings back
 * the run's files that left, so a program opens every file by its path; they
 * leave again once the run is not running, with no second upload. `remove`
 * takes a file off the disk and out of the bucket.
 *
 * Only what `write` wrote leaves: what a program made in the folder (a
 * checkout, a script's output) stays, as does a file written before this
 * existed. A run's index of its files is a log beside the folders,
 * `<index>/<runId>.jsonl`, one line a change:
 *
 *   { p, w }          written here by a step
 *   { p, k, v, s }    in the bucket as `k`: the copy last changed at `v` (ms), `s` bytes
 *   { p, gone }       no longer on this disk: the bucket's copy stands in
 *   { p, back }       brought back to this disk (`dir`)
 *   { p, rm }         removed
 *
 * The sweep (every `FILES_SWEEP_MS`, beside the retention sweep) uploads and
 * takes off. It never deletes an object: only `remove` does.
 */
import { createReadStream } from "node:fs";
import { appendFile, lstat, mkdir, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { artifactPath, fileArtifactsCapability, type ArtifactsCapability } from "./capabilities.js";
import { pathInside } from "./links.js";
import { RunArchiveError, errorText, type RunArchive } from "./run-archive.js";

/** How long a file a step wrote stays on this disk once it is uploaded. */
export const FILES_LOCAL_MS = 60 * 60 * 1000;
/** How often the sweep runs. */
export const FILES_SWEEP_MS = 10 * 60 * 1000;
/** Uploads, and downloads by `dir`, at once. */
const AT_ONCE = 8;
/** Runs whose index is held in memory: a scan's is a few thousand lines,
 *  read again from its file when it is not held. */
const INDEXES_KEPT = 100;

type Line = { p: string } & ({ w: number } | { k: string; v: number; s: number } | { gone: number } | { back: number } | { rm: number });

interface Entry {
  /** The copy in the bucket, of the last write. */
  up?: { k: string; v: number; s: number };
  /** Not on this disk: the bucket's copy stands in. */
  gone: boolean;
  /** Writes so far: an upload is recorded only for the write it read. */
  n: number;
}

type Index = Map<string, Entry>;

function apply(index: Index, line: Line): void {
  if ("rm" in line) return void index.delete(line.p);
  const entry = index.get(line.p) ?? { gone: false, n: 0 };
  if ("k" in line) entry.up = { k: line.k, v: line.v, s: line.s };
  else if ("w" in line) {
    // A new copy: the bucket's is of an older one.
    entry.n++;
    entry.gone = false;
    delete entry.up;
  } else entry.gone = "gone" in line;
  index.set(line.p, entry);
}

/** `fn` over `items`, `n` at a time. */
async function pool<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

const mb = (n: number): string => `${(n / (1024 * 1024)).toFixed(1)} MB`;

export interface ArchivedArtifacts extends ArtifactsCapability {
  /** Upload what was written, and take off this disk what is due. One at a time. */
  sweep(): Promise<void>;
  /** Sweep now, then every `intervalMs`. The timer is unref'd. */
  start(): void;
  stop(): void;
}

export interface ArchivedArtifactsOptions {
  /** The runs' folders: `<root>/<runId>/`. */
  root: string;
  /** Where each run's index is kept. */
  index: string;
  archive: RunArchive;
  /** Whether a run is running now: its files stay on this disk. */
  live?: (runId: string) => boolean;
  /** Awaited before the first sweep: boot's resume, whose runs have no
   *  controller yet and would look parked. */
  ready?: () => Promise<unknown>;
  localMs?: number;
  intervalMs?: number;
  now?: () => number;
}

export function archivedArtifacts(o: ArchivedArtifactsOptions): ArchivedArtifacts {
  const local = fileArtifactsCapability(o.root);
  const now = o.now ?? Date.now;
  const localMs = o.localMs ?? FILES_LOCAL_MS;
  const { objects } = o.archive;
  const keyOf = (runId: string, p: string) => `${o.archive.prefix}/artifacts/${runId}/${p}`;
  const indexFile = (runId: string) => join(o.index, `${runId}.jsonl`);
  /** The path as the index keys it: relative to the run's folder, `/` between names. */
  const relOf = (runId: string, relPath: string) => relative(artifactPath(o.root, runId), artifactPath(o.root, runId, relPath)).split(sep).join("/");
  /** The file's real path, never through a link out of the run's folder. */
  const realOf = (runId: string, p: string) => pathInside(artifactPath(o.root, runId), artifactPath(o.root, runId, p));
  /** The file's version: when it last changed (in ms, rounded: a time set
   *  back on a file brought back reads within a microsecond of it), and its
   *  size. Null when it is not a file here. */
  const versionOf = async (runId: string, p: string): Promise<{ v: number; s: number } | null> => {
    try {
      const st = await lstat(realOf(runId, p));
      return st.isFile() ? { v: Math.round(st.mtimeMs), s: st.size } : null;
    } catch {
      return null;
    }
  };

  const indexes = new Map<string, Index>();
  /** Runs with a file the sweep has yet to settle, each with a count that
   *  moves when it is written to (so a sweep keeps a run written meanwhile). */
  const due = new Map<string, number>();
  let dueCount = 0;
  const markDue = (runId: string) => due.set(runId, ++dueCount);
  let scanned = false;

  // One change to a run's index at a time, and the file changes that go with it.
  const locks = new Map<string, Promise<unknown>>();
  function locked<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const run = (locks.get(runId) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => {});
    locks.set(runId, tail);
    void tail.then(() => locks.get(runId) === tail && locks.delete(runId));
    return run;
  }

  /** The run's index. Under its lock. */
  async function load(runId: string): Promise<Index> {
    const held = indexes.get(runId);
    if (held) {
      indexes.delete(runId);
      indexes.set(runId, held);
      return held;
    }
    let text = "";
    try {
      text = await readFile(indexFile(runId), "utf8");
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    const index: Index = new Map();
    for (const raw of text.split("\n")) {
      if (!raw) continue;
      try {
        apply(index, JSON.parse(raw) as Line);
      } catch {
        // A line a crash cut short.
      }
    }
    indexes.set(runId, index);
    if (indexes.size > INDEXES_KEPT) indexes.delete(indexes.keys().next().value!);
    return index;
  }

  const entryOf = (runId: string, p: string) => locked(runId, async () => (await load(runId)).get(p));

  /** One change, onto the run's index. Under its lock. */
  async function record(runId: string, line: Line): Promise<void> {
    await mkdir(o.index, { recursive: true });
    await appendFile(indexFile(runId), `${JSON.stringify(line)}\n`);
    const index = indexes.get(runId);
    if (index) apply(index, line);
  }

  /** A file's copy in the bucket, checked to be the one uploaded. */
  async function download(up: { k: string; s: number }): Promise<Buffer> {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of await objects.get(up.k)) chunks.push(Buffer.from(chunk as Uint8Array));
    } catch (err) {
      throw new RunArchiveError(`this run's file is in ${o.archive.label} and could not be read from there: ${errorText(err)}`);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== up.s) throw new RunArchiveError(`"${up.k}" holds ${bytes.length} bytes where ${up.s} were uploaded`);
    return bytes;
  }

  /** Every file of the run that left this disk, back on it, as it was
   *  (its time too, so the sweep takes it off again once the run is not
   *  running, with no second upload). */
  async function bringBack(runId: string): Promise<void> {
    const index = await locked(runId, () => load(runId));
    const away = [...index].filter(([, e]) => e.gone && e.up).map(([p, e]) => ({ p, up: e.up! }));
    if (!away.length) return;
    await mkdir(o.index, { recursive: true });
    await pool(away, AT_ONCE, async ({ p, up }) => {
      const bytes = await download(up);
      // Written beside the indexes (the same disk) and renamed in: no half file under its name.
      const tmp = join(o.index, `.back-${runId}-${process.hrtime.bigint()}`);
      await writeFile(tmp, bytes);
      try {
        await locked(runId, async () => {
          const e = (await load(runId)).get(p);
          if (!e?.gone || e.up?.k !== up.k || e.up.v !== up.v) return;
          const real = realOf(runId, p);
          await mkdir(dirname(real), { recursive: true });
          await utimes(tmp, new Date(), new Date(up.v));
          await rename(tmp, real);
          await record(runId, { p, back: now() });
        });
      } finally {
        await rm(tmp, { force: true });
      }
    });
    markDue(runId);
  }

  /** What the sweep does for one file: upload a copy the bucket lacks, take
   *  one it holds off this disk when it is due. */
  async function settle(runId: string, p: string): Promise<{ uploaded?: number; removed?: boolean; waiting?: boolean }> {
    const e = await entryOf(runId, p);
    if (!e || e.gone) return {};
    const here = await versionOf(runId, p);
    if (!here) {
      // A program in the folder took it away: forgotten. Its copy in the bucket, if any, stays.
      await locked(runId, async () => {
        const cur = (await load(runId)).get(p);
        if (cur && !cur.gone && !(await versionOf(runId, p))) await record(runId, { p, rm: now() });
      });
      return {};
    }
    if (e.up?.v !== here.v || e.up.s !== here.s) {
      const k = keyOf(runId, p);
      const n = e.n;
      await objects.put(k, createReadStream(realOf(runId, p)));
      const held = await objects.head(k);
      if (held?.size !== here.s) throw new Error(`"${k}" is ${held ? `${held.size} bytes` : "missing"} after an upload of ${here.s}`);
      // Recorded only when the copy uploaded is still the one here.
      await locked(runId, async () => {
        const after = await versionOf(runId, p);
        if (after?.v === here.v && after.s === here.s && (await load(runId)).get(p)?.n === n) await record(runId, { p, k, v: here.v, s: here.s });
      });
      return { uploaded: here.s, waiting: true };
    }
    if (now() - here.v < localMs || o.live?.(runId)) return { waiting: true };
    const removed = await locked(runId, async () => {
      const cur = (await load(runId)).get(p);
      const after = await versionOf(runId, p);
      if (!cur || cur.gone || !after || after.v !== cur.up?.v || after.s !== cur.up.s) return false;
      // Marked first: a crash between leaves the file here, never a file in neither place.
      await record(runId, { p, gone: now() });
      await rm(realOf(runId, p), { force: true });
      return true;
    });
    return removed ? { removed: true } : { waiting: true };
  }

  async function sweepOnce(): Promise<void> {
    await o.ready?.();
    if (!scanned) {
      for (const name of await readdir(o.index).catch(() => [] as string[])) {
        if (name.endsWith(".jsonl") && !due.has(name.slice(0, -6))) markDue(name.slice(0, -6));
      }
      scanned = true;
    }
    const runs = [...due];
    const work: Array<{ runId: string; p: string }> = [];
    for (const [runId] of runs) {
      for (const [p, e] of await locked(runId, () => load(runId))) if (!e.gone) work.push({ runId, p });
    }
    const waiting = new Set<string>();
    let failed: unknown;
    let uploaded = 0;
    let bytes = 0;
    let removed = 0;
    await pool(work, AT_ONCE, async ({ runId, p }) => {
      if (failed) return void waiting.add(runId);
      try {
        const done = await settle(runId, p);
        if (done.uploaded !== undefined) {
          uploaded++;
          bytes += done.uploaded;
        }
        if (done.removed) removed++;
        if (done.waiting) waiting.add(runId);
      } catch (err) {
        failed ??= err;
        waiting.add(runId);
      }
    });
    for (const [runId, count] of runs) if (!waiting.has(runId) && due.get(runId) === count) due.delete(runId);
    if (uploaded || removed) console.log(`[archive] run files: ${uploaded} uploaded (${mb(bytes)}), ${removed} taken off this disk`);
    if (failed) console.warn(`[archive] the bucket failed, so this sweep moves no more run files: ${errorText(failed)}`);
  }

  let running: Promise<void> | null = null;
  const sweep = () => (running ??= sweepOnce().finally(() => (running = null)));
  let timer: ReturnType<typeof setInterval> | null = null;

  return {
    async dir(runId) {
      const d = await local.dir(runId);
      await bringBack(runId);
      return d;
    },
    write(runId, relPath, content) {
      const p = relOf(runId, relPath);
      return locked(runId, async () => {
        const abs = await local.write(runId, relPath, content);
        await record(runId, { p, w: now() });
        markDue(runId);
        return abs;
      });
    },
    async read(runId, relPath) {
      try {
        return await local.read(runId, relPath);
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw err;
        const e = await entryOf(runId, relOf(runId, relPath));
        if (!e?.gone || !e.up) throw err;
        return new Uint8Array(await download(e.up));
      }
    },
    // A file that left is not at its path: the caller takes `read`.
    path: (runId, relPath) => local.path!(runId, relPath),
    async list(runId) {
      const here = await local.list(runId);
      const away = [...(await locked(runId, () => load(runId)))].filter(([, e]) => e.gone).map(([p]) => p);
      return away.length ? [...new Set([...here, ...away])].sort() : here;
    },
    async remove(runId, relPath) {
      const p = relOf(runId, relPath);
      const up = await locked(runId, async () => {
        const e = (await load(runId)).get(p);
        await local.remove!(runId, relPath);
        if (e) await record(runId, { p, rm: now() });
        return e?.up;
      });
      if (up) await objects.delete(up.k).catch((err) => console.warn(`[archive] a removed run file stays in ${o.archive.label}: ${errorText(err)}`));
    },
    sweep,
    start() {
      if (timer) return;
      const run = () => void sweep().catch((err) => console.warn("[archive] the run files sweep failed:", err));
      run();
      timer = setInterval(run, o.intervalMs ?? FILES_SWEEP_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
