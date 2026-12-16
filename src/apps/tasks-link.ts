/**
 * OLD TASKS LINKS. Strut shipped a worker's page of its own, `strut/tasks`
 * (`strut/worker` before that), until work by people became a package's
 * (src/human-provider.ts). Links to it are still out there: on invites sent
 * before, and saved in Peel by the people who came in by them. They open
 * the box's WORKER PAGE instead: an app of the package that answers `human`
 * whose `app.yaml` says `worker: <that package>`, in the public view; the
 * first by name. Null with no such page.
 */

/** The name old links carry. No app has it now. */
export const TASKS_APP = "strut/tasks";

export async function boxWorkerPage(o: {
  /** The package that answers `human` on the box, if any. */
  provider: string | undefined;
  /** The apps in the public view. */
  publicApps: readonly string[];
  manifestOf(name: string): Promise<{ manifest: { worker?: string | undefined } } | null>;
}): Promise<string | null> {
  const pkg = o.provider;
  if (!pkg) return null;
  for (const name of [...o.publicApps].sort()) {
    if (!name.startsWith(`${pkg}/`)) continue;
    if ((await o.manifestOf(name).catch(() => null))?.manifest.worker === pkg) return name;
  }
  return null;
}
