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

/** What a page that names no package is told when it calls a worker hook. */
export const NO_WORKER = "no_worker: this page names no package for its worker steps — add `worker: <publisher>/<name>` to app.yaml (the package that answers the human step on this server) and grant its steps";

/** The worker's steps: `<worker>/<job>` for the package a page names
 *  (`worker:` in its app.yaml). A page that names none has none: this
 *  throws `no_worker:`. */
export function workerSteps(worker: string | null | undefined): WorkerSteps {
  const base = worker?.trim();
  if (!base) throw new Error(NO_WORKER);
  return Object.fromEntries(WORKER_JOBS.map((job) => [job, `${base}/${job}`])) as unknown as WorkerSteps;
}
