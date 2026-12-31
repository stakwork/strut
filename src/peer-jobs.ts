/**
 * The jobs the person's assistant on ANOTHER strut started for a conversation
 * here, waited for. The assistant here asks that one (strut/run-workflow), it
 * answers "started, I will tell you", and its job ends there an hour later:
 * that strut wakes nobody (its side of the conversation is a relay), so this
 * one asks the peer how the job's run is going until it ended, then wakes the
 * conversation on it as on a job of its own (src/wake.ts, `source`).
 *
 * Asked rather than listened for: a Mac sleeps, and a GET that fails is asked
 * again, where a dropped socket may never say so. Often at first, then less:
 * a tenth of how long the job has run, between 2 s and a minute.
 *
 * Durable: `<dataDir>/peer-jobs.json`, read back at boot. A job leaves it
 * when its end was handed over, when the peer no longer knows it (or is no
 * longer on file), or a week after it was asked for.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactRef } from "./artifact-refs.js";
import type { RunSummary } from "./core.js";
import { withLock } from "./jobs.js";
import type { PeersCapability } from "./peers.js";
import { artifactsOf, replyOf, type WakeEnd } from "./wake.js";

const MIN_MS = 2_000;
const MAX_MS = 60_000;
const KEPT_MS = 7 * 24 * 3600_000;

/** A job's run on a peer, and the conversation here that waits for it. */
export interface PeerJob {
  session: string;
  peer: string;
  workflow: string;
  runId: string;
  job: string;
  /** Whose view of the peer reads it (`PeersCapability.forPrincipal`). */
  principal?: string;
  /** When it was asked for, ISO. */
  since: string;
}

/** How a peer's run is going: its end, `running`, or `gone`. A peer that
 *  cannot be asked now throws. */
export type PeerJobState = WakeEnd | "running" | "gone";

const ENDED = new Set(["success", "error", "cancelled"]);

/** The run read off the peer's own GET routes. `refs` resolves its output's
 *  deliverables, which are the peer's: their files open through it. */
export async function readPeerJob(
  peers: PeersCapability,
  j: PeerJob,
  refs: (output: unknown) => Promise<ArtifactRef[] | undefined>,
): Promise<PeerJobState> {
  const enc = encodeURIComponent;
  const res = await peers.fetch(j.peer, `/workflows/${enc(j.workflow)}/runs/${enc(j.runId)}`);
  const run = (await res.json().catch(() => null)) as (Partial<RunSummary> & { error?: unknown }) | null;
  // strut's own 404 says why in JSON; a proxy's, while the server restarts, does not.
  if (res.status === 404 && typeof run?.error === "string") return "gone";
  if (!res.ok || !run?.status) throw new Error(`peer "${j.peer}" answered ${res.status} for run ${j.runId}`);
  if (!ENDED.has(run.status)) return "running";
  const title = await peers
    .fetch(j.peer, `/jobs/${enc(j.job)}?threads=0&limit=1`)
    .then(async (r) => (r.ok ? ((await r.json()) as { title?: unknown }).title : undefined))
    .catch(() => undefined);
  const delivered = await refs(run.output).catch(() => undefined);
  return {
    runId: j.runId,
    workflow: j.workflow,
    job: j.job,
    ...(typeof title === "string" && title ? { title } : {}),
    status: run.status,
    ...replyOf(run.output),
    ...(run.error?.message ? { error: run.error.message } : {}),
    artifacts: artifactsOf(delivered),
    ...(delivered?.length ? { delivered } : {}),
    source: j.peer,
  };
}

export interface PeerJobsDeps {
  dataDir: string;
  read(job: PeerJob): Promise<PeerJobState>;
  ended(session: string, end: WakeEnd): Promise<unknown>;
  now?: () => number;
  /** How long until a job is asked about again, by how long it has run. */
  every?: (ranMs: number) => number;
}

export interface PeerJobs {
  follow(jobs: PeerJob[]): Promise<void>;
  /** Take up what an earlier process was waiting for. */
  start(): Promise<void>;
  stop(): void;
}

export function peerJobsPath(dataDir: string): string {
  return join(dataDir, "peer-jobs.json");
}

const keyOf = (j: PeerJob) => `${j.peer}/${j.workflow}/${j.runId}/${j.session}`;

export function createPeerJobs(deps: PeerJobsDeps): PeerJobs {
  const now = deps.now ?? Date.now;
  const every = deps.every ?? ((ran: number) => Math.min(MAX_MS, Math.max(MIN_MS, ran / 10)));
  const file = peerJobsPath(deps.dataDir);
  const timers = new Map<string, NodeJS.Timeout>();
  let stopped = false;

  const read = async (): Promise<PeerJob[]> => {
    try {
      const list = JSON.parse(await readFile(file, "utf-8")) as unknown;
      return Array.isArray(list) ? (list as PeerJob[]) : [];
    } catch {
      return [];
    }
  };
  const change = (to: (list: PeerJob[]) => PeerJob[]): Promise<void> =>
    withLock(`peer-jobs:${deps.dataDir}`, async () => {
      await mkdir(deps.dataDir, { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(to(await read())) + "\n", "utf-8");
      await rename(`${file}.tmp`, file);
    });

  const ranFor = (j: PeerJob) => Math.max(0, now() - (Date.parse(j.since) || 0));
  const next = (j: PeerJob) => {
    const key = keyOf(j);
    if (stopped || timers.has(key)) return;
    const timer = setTimeout(() => void look(j).catch((err) => console.error(`[peer-jobs] ${key}:`, err)), every(ranFor(j)));
    timer.unref?.();
    timers.set(key, timer);
  };
  const look = async (j: PeerJob): Promise<void> => {
    const key = keyOf(j);
    // Unreachable now: asked again.
    const state = await deps.read(j).catch((): PeerJobState => "running");
    if (stopped) return;
    timers.delete(key);
    if (state === "running" && ranFor(j) < KEPT_MS) return next(j);
    if (typeof state === "object") await deps.ended(j.session, state);
    else console.warn(`[peer-jobs] ${key}: ${state === "gone" ? "not on the peer any more" : "no end in a week"} — no longer waited for`);
    // After the hand-over: a crash between the two hands it over again, and
    // a conversation is woken once per run.
    await change((list) => list.filter((o) => keyOf(o) !== key));
  };

  return {
    async follow(jobs) {
      if (!jobs.length) return;
      const keys = new Set(jobs.map(keyOf));
      await change((list) => [...list.filter((o) => !keys.has(keyOf(o))), ...jobs]);
      for (const j of jobs) next(j);
    },
    async start() {
      for (const j of await read()) next(j);
    },
    stop() {
      stopped = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
