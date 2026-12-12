/**
 * `strut/tasks` (plans/human-steps.md §5): a worker app every server has,
 * for task types whose answer is a photo and plain fields — strut/views'
 * `WorkerPage`, which draws any task with no view of its own. A type names
 * it as its `app`; an admin puts it in the public view for workers to sign
 * in. Seeded at boot by tree hash like `strut/earnings` (./earnings-seed.ts),
 * after `strut/views` (it imports it). First-party, but its grants are the
 * worker's steps alone, and a visitor's page gets no first-party rights.
 * `tasksApp: false` seeds nothing.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkspaceStore } from "../workspace.js";
import type { Kit, KitLocation } from "./kit.js";
import { seedBundledApp } from "./views-seed.js";

export const TASKS_APP = "strut/tasks";
/** The app's sources: `src/apps/tasks/` (`build/apps/tasks/` once built). */
export const TASKS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "tasks");

export interface TasksSeedOptions {
  workspace: WorkspaceStore;
  kit?: Kit | KitLocation;
  dir?: string;
  cacheDir?: string;
}

/**
 * The page Tasks' links open while Tasks is OUT of the public view: the box's
 * WORKER PAGE, an app of the package that answers `human` (`provides.human`,
 * src/human-provider.ts) whose `app.yaml` says `worker: <that package>`, in
 * the public view; the first by name. Once a box's work moves to that
 * package, an admin takes Tasks out of the public view and puts the
 * package's page in, and every link to Tasks (an old invite's, the page a
 * worker saved in Peel) opens the package's page. While Tasks is in the
 * public view, it is itself: null. Null too with no such page.
 */
export async function tasksStandIn(o: {
  /** The package that answers `human` on the box, if any. */
  provider: string | undefined;
  /** The apps in the public view. */
  publicApps: readonly string[];
  manifestOf(name: string): Promise<{ manifest: { worker?: string | undefined } } | null>;
}): Promise<string | null> {
  const pkg = o.provider;
  if (!pkg || o.publicApps.includes(TASKS_APP)) return null;
  for (const name of [...o.publicApps].sort()) {
    if (!name.startsWith(`${pkg}/`)) continue;
    if ((await o.manifestOf(name).catch(() => null))?.manifest.worker === pkg) return name;
  }
  return null;
}

/** Seed `strut/tasks`. Null when there is no built kit. */
export async function seedTasksApp(opts: TasksSeedOptions): Promise<{ version: string; changed: boolean } | null> {
  return seedBundledApp({
    workspace: opts.workspace,
    name: TASKS_APP,
    dir: opts.dir ?? TASKS_DIR,
    ...(opts.kit ? { kit: opts.kit } : {}),
    ...(opts.cacheDir ? { cacheDir: opts.cacheDir } : {}),
  });
}
