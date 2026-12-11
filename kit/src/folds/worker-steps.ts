/** WORKER STEPS: what a worker's page calls, by job. Strut's own `task/*`,
 *  or the worker steps of the package the page names (`worker:` in its
 *  app.yaml: the package's `provides.worker`, which strut runs for a
 *  signed-in visitor with the package's reach). Strut's worker screen
 *  (strut/views' WorkerPage, the kit's worker hooks), the host's account
 *  corner and its withdraw sheet all call through these, so one screen
 *  runs over either. Pure. */

/** A worker page's jobs: the step of each is `<worker>/<job>`. */
export const WORKER_JOBS = ["next", "submit", "skip", "file", "me", "history", "withdraw", "list", "save"] as const;
export type WorkerJob = (typeof WORKER_JOBS)[number];
export type WorkerSteps = Readonly<Record<WorkerJob, string>>;

/** The `<meta name>` the build writes a page's `worker:` into its document
 *  with (src/apps/build.ts): the kit and the host read it there. */
export const WORKER_META = "strut-worker";

/** The worker's steps: `<worker>/<job>` for the package a page names,
 *  strut's own `task/<job>` without one. */
export function workerSteps(worker?: string | null): WorkerSteps {
  const base = worker?.trim() || "task";
  return Object.fromEntries(WORKER_JOBS.map((job) => [job, `${base}/${job}`])) as unknown as WorkerSteps;
}
