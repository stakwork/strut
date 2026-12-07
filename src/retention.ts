/**
 * Run retention: the `retain:` workflow field, `STRUT_RETENTION`, and the
 * sweep that evicts finished runs' logs (docs/engine.md "Retention"). The
 * first part of plans/retention.md: a record keeps its index here and its
 * parts leave the disk; a run's index is its summary, its one part so far
 * the log.
 *
 * `retain: 1h` keeps a finished run's log for a window; `retain: { runs: 20 }`
 * keeps the newest 20 finished runs'. Past that a run's `events.jsonl` and
 * run directory go and its summary stays, with `parts.log.evictedAt`. Never touched:
 * running or waiting runs, runs whose artifacts another run references, and
 * anything outside the workflow keys. Claim evidence does not hold a run: the
 * Evidence nodes keep their verdict and content, and a re-verify of an
 * evicted run skips it (`unknown-run`), so a checked workflow is evicted too
 * (with an archive, below, the re-verify's read restores the log).
 *
 * A run with no summary is either in flight or died with its process (heap
 * crash, OOM: the 1 GB logs). It is evicted as `crashed` only when it is not
 * live, boot's auto-resume has settled (a run it is about to relaunch must
 * not look dead), its log was last WRITTEN longer ago than the window (the
 * count form: `CRASHED_STALE_MS`), and a human did not leave it paused.
 *
 * With an archive (plans/run-archive.md, `src/run-archive.ts`) evicting is
 * "upload first, drop the local copy second": the sweep uploads every
 * finished run's log, the ones due for eviction first, and evicts only a
 * run whose upload was checked. The summary records it (`parts.log.archive`), and a
 * read of the evicted log restores it (`FileRunStore`). A sweep the bucket
 * fails evicts nothing.
 */
import { logEvicted, withPart, type ArchivedPart, type RunSummary } from "./core.js";
import { fmtBytes } from "./output-cap.js";
import { errorText } from "./run-archive.js";
import type { RunStore } from "./store.js";

/** With a count (`{ runs: N }`) there is no window, so a summary-less run
 *  counts as crashed only once its log has been silent this long. */
export const CRASHED_STALE_MS = 3_600_000;
/** How much of a log's end is read to find a human's pause. */
const TAIL_BYTES = 64 * 1024;
/** With no `retain:` and no `STRUT_RETENTION`: how long a finished run's log
 *  stays on this disk (with an archive: before it is evicted, uploaded). */
export const DEFAULT_RETENTION: Retention = { windowMs: 7 * 86_400_000 };
/** @deprecated the default no longer depends on an archive. */
export const ARCHIVE_LOCAL_WINDOW = DEFAULT_RETENTION;
/** Values of `STRUT_RETENTION` that turn the fleet default off (keep everything). */
const RETENTION_OFF = new Set(["off", "0", "never", "none", "false", "disabled"]);
/** How much log one sweep uploads. A backlog drains over many sweeps, the
 *  logs due for eviction first; one log bigger than this still goes. */
export const ARCHIVE_BYTES_PER_SWEEP = 4 * 1024 ** 3;
/** How long a log a read restored from the archive stays before it is
 *  evicted again. */
export const RESTORED_KEEP_MS = 86_400_000;

export type Retention = { windowMs: number } | { runs: number };

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** Parse a retention: `"30m"` / `"1h"` / `"7d"` (a window), `{ runs: N }`, or —
 *  for the env var only (`allowBare`) — `"20"` / `"runs:20"` (a count). */
export function parseRetention(value: unknown, opts: { allowBare?: boolean } = {}): Retention | { error: string } {
  const bad = { error: "retention is a duration like 30m, 1h or 7d, or a run count { runs: N } (N a positive integer)" };
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    const d = /^(\d+)([smhdw])$/.exec(s);
    if (d) {
      const windowMs = Number(d[1]) * UNITS[d[2]!]!;
      return windowMs > 0 ? { windowMs } : bad;
    }
    if (opts.allowBare) {
      const n = /^(?:runs:\s*)?(\d+)$/.exec(s);
      if (n) return Number(n[1]) > 0 ? { runs: Number(n[1]) } : bad;
    }
    return bad;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    const runs = (value as { runs?: unknown }).runs;
    if (keys.length === 1 && typeof runs === "number" && Number.isInteger(runs) && runs > 0) return { runs };
  }
  return bad;
}

/** Throws a message naming `retain:` when the value is not a retention. */
export function checkRetain(value: unknown): Retention {
  const r = parseRetention(value);
  if ("error" in r) throw new Error(`Workflow YAML has an invalid \`retain:\` key — ${r.error}.`);
  return r;
}

/** Render a retention as the text the UI and env var use (`1h`, `runs:20`). */
export function formatRetention(r: Retention): string {
  if ("runs" in r) return `runs:${r.runs}`;
  for (const u of ["w", "d", "h", "m", "s"] as const) if (r.windowMs % UNITS[u]! === 0) return `${r.windowMs / UNITS[u]!}${u}`;
  return `${r.windowMs}ms`;
}

/** The fleet default's variable. `STRUT_RUN_RETENTION`, its first name
 *  (#698), is read when it is unset. */
export const RETENTION_ENV = "STRUT_RETENTION";
const RETENTION_ENV_FIRST = "STRUT_RUN_RETENTION";

/** The fleet default, and where it came from: the first of `STRUT_RETENTION`,
 *  `STRUT_RUN_RETENTION` that is set, else `DEFAULT_RETENTION` (`env: "default"`).
 *  `off` / `0` / `never` turns it off: `undefined`, nothing is evicted by default.
 *  An invalid value is warned about and the default applies. */
export function fleetRetentionFromEnv(env: Record<string, string | undefined>): { retention: Retention; env: string } | undefined {
  const name = [RETENTION_ENV, RETENTION_ENV_FIRST].find((n) => env[n]?.trim());
  if (!name) return { retention: DEFAULT_RETENTION, env: "default" };
  const raw = env[name]!;
  if (RETENTION_OFF.has(raw.trim().toLowerCase())) return undefined;
  const r = parseRetention(raw, { allowBare: true });
  if ("error" in r) {
    console.warn(`[retention] ignoring ${name}="${raw}" (using the default ${formatRetention(DEFAULT_RETENTION)}): ${r.error}`);
    return { retention: DEFAULT_RETENTION, env: "default" };
  }
  return { retention: r, env: name };
}

export interface RetentionDeps {
  store: RunStore;
  workspace: { listWorkflows(): Promise<Array<{ name: string }>>; getWorkflow(name: string): Promise<{ retain?: Retention }> };
  /** The fleet default (`STRUT_RETENTION`, default 7d; absent: off), for workflows with no `retain`. */
  fallback?: Retention;
  /** True while the run is in this process's active set. Absent: nothing is live. */
  isLive?: (workflow: string, runId: string) => boolean;
  /** Settles once boot's auto-resume scan has run; a sweep waits for it, so
   *  a cut-off run about to be resumed is never taken for a crashed one. */
  resumeSettled?: Promise<unknown>;
  /** The archive is on, and `store` has it (`RunStore.archiveRun`). `check`
   *  settles when the bucket answers and rejects with why not: a sweep it
   *  rejects archives and evicts nothing. */
  archive?: { check(): Promise<void>; bytesPerSweep?: number };
  now?: () => number;
  intervalMs?: number;
}

export interface Retainer {
  /** Sweep now; resolves to the number of runs evicted. */
  sweep(): Promise<number>;
  /** Sweep at once, then hourly. Timers are unref'd. */
  start(): void;
  stop(): void;
}

/** Run ids named by `artifacts/<runId>` in a summary's input/output, with who names them. */
async function artifactReferences(store: RunStore, workflows: string[]): Promise<Map<string, Set<string>>> {
  const refs = new Map<string, Set<string>>();
  for (const wf of workflows) {
    for (const id of await store.listRuns(wf)) {
      const s = await store.getRunSummary(wf, id);
      if (!s) continue;
      const text = JSON.stringify([s.input ?? null, s.output ?? null]);
      for (const m of text.matchAll(/artifacts\/([^/"\\\s?]+)/g)) {
        const set = refs.get(m[1]!) ?? new Set<string>();
        set.add(id);
        refs.set(m[1]!, set);
      }
    }
  }
  return refs;
}

export function createRetention(deps: RetentionDeps): Retainer {
  const now = deps.now ?? Date.now;
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<number> | null = null;

  /** The summary to leave for a summary-less run that died, or null when it
   *  is live, recent, paused by a human, or unreadable. */
  async function crashedSummary(workflow: string, runId: string, policy: Retention): Promise<RunSummary | null> {
    if (deps.isLive?.(workflow, runId)) return null;
    const written = await deps.store.runWrittenAt(workflow, runId);
    if (written === null) return null;
    const staleMs = "runs" in policy ? CRASHED_STALE_MS : policy.windowMs;
    if (now() - written <= staleMs) return null;
    const marker = (await deps.store.readLogTail(workflow, runId, TAIL_BYTES))
      .reverse()
      .find((e) => e.type === "run.paused" || e.type === "run.resumed" || e.type === "run.cancelling");
    if (marker?.type === "run.paused") return null; // a human paused it: resume it by hand
    const start = (await deps.store.getRunStart(workflow, runId)) as { ts?: string; parentRunId?: string } | null;
    const startedMs = start?.ts ? Date.parse(start.ts) : Number(runId);
    const startedAt = new Date(Number.isFinite(startedMs) ? startedMs : written).toISOString();
    return {
      runId,
      workflow,
      status: "error",
      crashed: true,
      startedAt,
      finishedAt: new Date(written).toISOString(),
      durationMs: Math.max(0, written - Date.parse(startedAt)),
      input: null,
      error: { message: "run died with its process (no summary); log evicted by retention" },
      ...(start?.parentRunId ? { parentRunId: start.parentRunId } : {}),
    };
  }

  async function sweepOnce(): Promise<number> {
    await deps.resumeSettled;
    const names = (await deps.workspace.listWorkflows()).map((w) => w.name);
    const policies = new Map<string, Retention>();
    for (const name of names) {
      const retain = await deps.workspace.getWorkflow(name).then((f) => f.retain, () => undefined);
      const policy = retain ?? deps.fallback;
      if (policy) policies.set(name, policy);
    }
    if (!policies.size) return 0;
    const archive = deps.archive;
    if (archive) {
      try {
        await archive.check();
      } catch (err) {
        console.warn(`[archive] the bucket does not answer, so this sweep archives and evicts nothing: ${errorText(err)}`);
        return 0;
      }
    }
    const refs = await artifactReferences(deps.store, names);
    const at = () => new Date(now()).toISOString();
    let evicted = 0;
    const byWorkflow: string[] = [];

    // The archive's side of the pass.
    let budget = archive?.bytesPerSweep ?? ARCHIVE_BYTES_PER_SWEEP;
    let uploads = 0;
    let uploadedBytes = 0;
    let waiting = 0;
    let failed = false;
    /** Finished runs not due for eviction and not uploaded yet: after the due ones. */
    const later: Array<{ name: string; id: string; s: RunSummary }> = [];
    /** With an archive: see the bucket holds this run's log, uploading it
     *  within the sweep's budget. Resolves to what a crashed run's summary
     *  gains, or null when the log is not held yet (the next sweep's).
     *  Without one there is nothing to hold. */
    const hold = async (name: string, id: string, s: RunSummary): Promise<{ archive?: ArchivedPart } | null> => {
      if (!archive) return {};
      if (failed) return null;
      const bytes = await deps.store.logSize(name, id);
      const recorded = s.parts?.log?.archive;
      const upload = bytes > 0 && !(recorded && bytes <= recorded.bytes);
      if (upload && uploads > 0 && bytes > budget) {
        waiting++;
        return null;
      }
      try {
        const held = await deps.store.archiveRun!(name, id, at());
        if (upload && held) {
          uploads++;
          uploadedBytes += bytes;
          budget -= bytes;
        }
        return held;
      } catch (err) {
        failed = true;
        console.warn(`[archive] the bucket failed, so this sweep archives and evicts nothing more: ${errorText(err)}`);
        return null;
      }
    };
    for (const [name, policy] of policies) {
      const before = evicted;
      let finished = 0;
      for (const id of await deps.store.listRuns(name)) {
        let s = await deps.store.getRunSummary(name, id);
        // `waiting`: parked, never touched.
        if (s?.status === "waiting") continue;
        let crashed = false;
        if (!s) {
          // In flight, or died with its process: only a crashed run counts.
          const dead = await crashedSummary(name, id, policy).catch(() => null);
          if (!dead) continue;
          s = dead;
          crashed = true;
        }
        finished++;
        if (logEvicted(s)) continue;
        const restoredAt = s.parts?.log?.restoredAt;
        const due = "runs" in policy ? finished > policy.runs : now() - Date.parse(s.finishedAt) > policy.windowMs;
        const stays =
          !due ||
          (s as { kept?: boolean }).kept ||
          [...(refs.get(id) ?? [])].some((by) => by !== id) ||
          // A log a read just restored: left a day, whatever the policy.
          (restoredAt !== undefined && now() - Date.parse(restoredAt) <= RESTORED_KEEP_MS);
        if (stays) {
          // It stays on this disk, and still goes to the bucket.
          if (archive && !crashed && !s.parts?.log?.archive) later.push({ name, id, s });
          continue;
        }
        const held = await hold(name, id, s);
        if (!held) continue;
        // A dead run resumed by hand while its log was uploaded is not dead.
        if (archive && crashed && deps.isLive?.(name, id)) continue;
        const fallback = crashed ? (held.archive ? withPart(s, "log", { archive: held.archive }) : s) : undefined;
        if (await deps.store.evictRun(name, id, at(), fallback)) evicted++;
      }
      if (evicted > before) byWorkflow.push(`${name} ${evicted - before}`);
    }
    for (const { name, id, s } of later) await hold(name, id, s);
    // The lines a sweep that did something leaves: what to look for in the logs.
    if (uploads || waiting) {
      console.log(`[archive] archived ${uploads} run log(s), ${fmtBytes(uploadedBytes)}${waiting ? `; ${waiting} more wait for the next sweep` : ""}`);
    }
    if (evicted) console.log(`[retention] evicted ${evicted} run log(s): ${byWorkflow.join(", ")}`);
    return evicted;
  }

  const sweep = () => (running ??= sweepOnce().finally(() => (running = null)));

  return {
    sweep,
    start() {
      if (timer) return;
      const run = () => void sweep().catch((err) => console.warn("[retention] sweep failed:", err));
      run();
      timer = setInterval(run, deps.intervalMs ?? 3_600_000);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
