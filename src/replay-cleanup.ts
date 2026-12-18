/**
 * CLEARING A TEST'S REPLAY (plans/job-evals.md item 5): once a replay's PAIR
 * is judged (the judge reads both folders), everything in its scope goes:
 *
 * - its jobs, `<sample>-<hex>` (src/replay.ts), each closed as
 *   `DELETE /jobs/:id` closes one: its pods released
 * - the workflows, steps and apps it published: each one whose first version
 *   its person wrote (a newer version of an older one is not undone)
 * - what its person did, through the test-people cleanup
 *   (src/test-cleanup.ts): its runs, sessions, conversations, proposals,
 *   graph writes (recorded by its work, so an agent's count, src/sample.ts),
 *   app state, the person, and each package's own data (`provides.cleanup`)
 * - the Recent Work entries kept for it, its app screenshots
 *   (`trials/shots/<sample>/`) and the stand-in's notes
 *   (`trials/samples/<sample>.jsonl`: the verdict's file carries them)
 * - its test record (`tests.replayPerson`), last: a clearing that failed
 *   part-way keeps it, so the next one (the batch's end, the boot sweep)
 *   tries again.
 *
 * Kept: `artifacts/<runId>/` (the runs' store keeps them, `keepArtifacts`)
 * and the pair's verdict in `trials/pairs/<test>.json`, so the judge can be
 * run again. Nothing was pushed, so nothing on GitHub needs undoing.
 */
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { clearTestPeople, type CleanupDeps, type Cleared } from "./test-cleanup.js";
import type { Tests } from "./tests.js";
import { appBorn } from "./sample.js";
import { versionLabelOrder, type WorkspaceStore } from "./workspace.js";

/** A replay's test person: `tests.replayPerson` makes them. */
export const REPLAY_PERSON = "replay-";

/** Something a replay published, by kind and name. */
export interface Published {
  kind: "workflow" | "step" | "app";
  name: string;
}

export interface ReplayCleanupDeps {
  dataDir: string;
  tests: Pick<Tests, "get" | "list" | "remove">;
  /** How long a cleared person's sessions are refused (`tests.remove`). */
  sessionMs: number;
  /** The test-people cleanup, with the runs' store keeping artifacts. */
  people: CleanupDeps;
  /** Close a job: its holds released, its directory and record gone. */
  closeJob(id: string): Promise<void>;
  /** What `people` published first: workflows, steps and apps born theirs. */
  published(people: readonly string[]): Promise<Published[]>;
  unpublish(p: Published): Promise<void>;
  /** Forget the Recent Work entries kept for the replay. */
  forgetRecent(sample: string): void;
}

export interface ReplayCleared extends Cleared {
  sample: string;
  jobs: string[];
  published: Published[];
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A replay's jobs: `<sample>-<hex>` under `jobs/`. */
async function jobsOf(dataDir: string, sample: string): Promise<string[]> {
  const names = await readdir(join(dataDir, "jobs")).catch(() => [] as string[]);
  return names
    .filter((n) => !n.endsWith(".json"))
    .map((n) => decodeURIComponent(n))
    .filter((id) => id.startsWith(`${sample}-`));
}

/** What `people` published first: each workflow, step and app whose first version one of them wrote. */
export async function publishedBy(ws: Pick<WorkspaceStore, "listWorkflows" | "getWorkflowMetadata" | "listStepMetadata" | "listApps" | "getApp">, people: readonly string[]): Promise<Published[]> {
  const who = new Set(people);
  const out: Published[] = [];
  for (const w of await ws.listWorkflows()) {
    const meta = await ws.getWorkflowMetadata(w.name).catch(() => null);
    const first = meta ? Object.keys(meta.versions).sort(versionLabelOrder)[0] : undefined;
    const actor = first ? meta!.versions[first]?.actor : undefined;
    if (actor && who.has(actor)) out.push({ kind: "workflow", name: w.name });
  }
  for (const [name, info] of Object.entries(await ws.listStepMetadata())) {
    const first = Object.values(info.versions).sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (first?.actor && who.has(first.actor)) out.push({ kind: "step", name });
  }
  for (const a of await ws.listApps()) {
    const born = appBorn(await ws.getApp(a.name).catch(() => null));
    if (born?.actor && who.has(born.actor)) out.push({ kind: "app", name: a.name });
  }
  return out;
}

/** Clear one replay. Null when it has no record (cleared already, or never a replay's). */
export async function clearReplay(sample: string, deps: ReplayCleanupDeps): Promise<ReplayCleared | null> {
  const rec = await deps.tests.get(sample);
  if (!rec || !rec.people.every((p) => p.startsWith(REPLAY_PERSON))) return null;
  const failed: NonNullable<Cleared["failed"]> = [];
  // The jobs first: a run of one still going would keep its runs.
  const jobs: string[] = [];
  for (const id of await jobsOf(deps.dataDir, sample)) {
    try {
      await deps.closeJob(id);
      jobs.push(id);
    } catch (err) {
      failed.push({ store: `job:${id}`, error: message(err) });
    }
  }
  // What the person did, before what they published: their runs are found
  // under the workflows listed, theirs too.
  const cleared = await clearTestPeople(rec.people, deps.people);
  const published: Published[] = [];
  try {
    for (const p of await deps.published(rec.people)) {
      try {
        await deps.unpublish(p);
        published.push(p);
      } catch (err) {
        failed.push({ store: `${p.kind}:${p.name}`, error: message(err) });
      }
    }
  } catch (err) {
    failed.push({ store: "published", error: message(err) });
  }
  deps.forgetRecent(sample);
  await rm(join(deps.dataDir, "trials", "shots", encodeURIComponent(sample)), { recursive: true, force: true });
  await rm(join(deps.dataDir, "trials", "samples", `${encodeURIComponent(sample)}.jsonl`), { force: true });
  failed.push(...(cleared.failed ?? []));
  if (!failed.length) await deps.tests.remove(sample, deps.sessionMs);
  else console.warn(`[replays] ${sample} was not cleared whole (kept for the next try): ${failed.map((f) => `${f.store ?? f.package}: ${f.error}`).join("; ")}`);
  return { sample, jobs, published, cleared: cleared.cleared, kept: cleared.kept, ...(failed.length ? { failed } : {}) };
}

/** Boot: every replay a restart left behind, cleared (nothing of one is still going). */
export async function sweepReplays(deps: ReplayCleanupDeps): Promise<string[]> {
  const out: string[] = [];
  for (const t of await deps.tests.list()) {
    if (!t.people.length || !t.people.every((p) => p.startsWith(REPLAY_PERSON))) continue;
    const r = await clearReplay(t.id, deps).catch((err) => {
      console.warn(`[replays] ${t.id} was not cleared: ${message(err)}`);
      return null;
    });
    if (r && !r.failed) out.push(t.id);
  }
  return out;
}
