/**
 * The box's WORKERS APP (plans/human-steps.md §9): the admin's page over the
 * task store. Strut finds it in four places: Support keeps its tables in its
 * SQLite (src/steps/lib/support/_shared.ts), so the engine's payout and
 * welcome lines go there and a run it launches sends as Support; the Sphinx
 * daemon's push names it (`strut/workers`, or `strut/staff` from before
 * 2026-11-25); and strut's UI opens a waiting task in it.
 *
 * Strut ships one, `strut/workers` (./workers-seed.ts). An installed
 * PACKAGE's app takes its place: an `admin: true` app whose manifest says
 * `workers: true`, at a version the package installed (a fork's carried
 * forward, as the app door reads a package's own admin app). With several,
 * the first by name. `workers: true` on any other app — one a model wrote,
 * one made on this server — means nothing.
 *
 * Taking strut's place (`takesWorkersPlace`): the install's publish of that
 * app takes strut/workers' database and its viewers' state before its own
 * migrations run, when it has no database of its own yet (createStrut's
 * `beforeMigrate`), and strut/workers is deleted; no boot after that seeds
 * it. So the package carries strut/workers' migrations as they are: one
 * already applied is skipped, and one whose file changed is a warning.
 */
import { existsSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Upstream } from "../workspace.js";
import type { AppVersionManifest } from "./apps.js";
import { appDir, appsRoot, isFirstPartyName } from "./files.js";
import type { AppManifest } from "./manifest.js";
import { APP_STATE_DIR } from "./state.js";
import { WORKERS_APP } from "./workers-seed.js";

/** An admin's app whose manifest says it is a Workers app. */
export const saysWorkers = (m: AppManifest | undefined): boolean => m?.workers === true && m.admin === true;

/** May `name`, at the version read (`found`), be the box's Workers app?
 *  strut/workers at a version strut seeded, or a package's own app. */
export function mayBeWorkersApp(name: string, found: Pick<AppVersionManifest, "manifest" | "seeded" | "package"> | null | undefined): boolean {
  if (!found || !saysWorkers(found.manifest)) return false;
  return name === WORKERS_APP ? found.seeded : !isFirstPartyName(name) && !!found.package;
}

/** The box's Workers app among the apps `names`: a package's over strut's
 *  own, the first by name; null when none may be. */
export async function workersAppOf(names: Iterable<string>, manifestOf: (name: string) => Promise<AppVersionManifest | null>): Promise<string | null> {
  let own = false;
  for (const name of [...names].sort()) {
    if (!mayBeWorkersApp(name, await manifestOf(name).catch(() => null))) continue;
    if (name !== WORKERS_APP) return name;
    own = true;
  }
  return own ? WORKERS_APP : null;
}

/** Does this publish make `name` a package's Workers app, taking
 *  strut/workers' place? An install's (its `upstream`) of an app under
 *  that package's prefix whose manifest says so. */
export function takesWorkersPlace(name: string, manifest: AppManifest, upstream: Upstream | null | undefined): boolean {
  const pkg = upstream?.package;
  return !!pkg && name.startsWith(`${pkg}/`) && !isFirstPartyName(name) && saysWorkers(manifest);
}

/** `from`'s viewers' state moved into `to`'s folder, unless `to` has its
 *  own. Whether it moved. */
export async function moveAppState(dataDir: string, from: string, to: string): Promise<boolean> {
  const src = join(appDir(appsRoot(dataDir), from), APP_STATE_DIR);
  const dst = join(appDir(appsRoot(dataDir), to), APP_STATE_DIR);
  if (!existsSync(src) || existsSync(dst)) return false;
  await mkdir(dirname(dst), { recursive: true });
  await rename(src, dst);
  return true;
}
