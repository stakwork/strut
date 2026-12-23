import { mkdir } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import type { StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { AppsCapability } from "../../../apps/apps.js";
import { jobRoot, openJobFiles } from "../../../jobs.js";
import { idProblem } from "../../../session-store.js";
import { pathInside } from "../../../links.js";

/**
 * The `app/*` steps are thin over the apps capability (`src/apps/apps.ts`)
 * that `createStrut` builds into `ctx.services.apps` — the same reads and
 * writes the `/apps` routes serve. One implementation, three doors: these
 * steps as an agent's tools (`agentTools: ["app/*"]`, the builder's grant),
 * `run_step`, and HTTP.
 */
export interface AppsServices {
  apps?: AppsCapability;
}

export function requireApps(services: unknown): AppsCapability {
  const apps = (services as AppsServices | undefined)?.apps;
  if (!apps) {
    throw new Error(
      "app/* steps need the apps capability (ctx.services.apps). " +
        "The standard strut server provides it; embedders build one with createApps (import from 'strut').",
    );
  }
  return apps;
}

/**
 * Where an app directory a step names lives: relative to the JOB's directory
 * when the run has one (or `job` names another's), else the run's own
 * artifact directory — and
 * never outside it (the job file routes' guard). With neither — the CHAT
 * builder, whose tools run under no run — relative to where its editor and
 * bash work: the server's data directory, or in container mode the folder of
 * its own (`ctx.sandbox`) — and with no data directory either, an absolute
 * path as given.
 *
 * Never that directory ITSELF: an app's version is the tree of its
 * directory, and the job's holds what else the job keeps — screenshots
 * (`shots/`, which every `app/look` adds to), checkouts, notes — so each
 * publish of it would be a new version with nothing of the app changed.
 * `app/get` may read one back (`root: true`), to say what is there.
 */
export async function resolveAppPath(ctx: StepContext<StrutCapabilities>, path: string, job?: string, opts?: { root?: boolean }): Promise<string> {
  const services = ctx.services as Partial<StrutCapabilities> | undefined;
  const jobId = job ?? ctx.job;
  let base: string | undefined;
  if (jobId) {
    const problem = idProblem(jobId);
    if (problem) throw new Error(`job id "${jobId}" ${problem}`);
    if (!services?.dataDir) throw new Error("a job's directory needs the server's dataDir (ctx.services.dataDir)");
    base = jobRoot(services.dataDir, jobId);
    // Another job's files may be in the archive bucket (src/jobs.ts):
    // brought back before anything looks in its folder.
    await openJobFiles(base);
  } else if (services?.artifacts && ctx.runId) {
    base = await services.artifacts.dir(ctx.runId);
  } else if (ctx.sandbox) {
    base = ctx.sandbox.folders[0]!;
    await mkdir(base, { recursive: true });
  } else if (services?.dataDir) {
    base = services.dataDir;
  }
  if (!base) {
    if (!isAbsolute(path)) throw new Error(`"${path}": with no job and no run directory to resolve against, an app path must be absolute`);
    return resolve(path);
  }
  // A relative data dir (`./workspace`) would make every path inside it read as leaving it.
  base = resolve(base);
  const abs = resolve(base, path);
  const where = jobId ? "job's" : ctx.runId ? "run's" : ctx.sandbox ? "chat's" : "data";
  if (abs !== base && !abs.startsWith(base + sep)) throw new Error(`"${path}" leaves the ${where} directory (${base})`);
  // The real path, refused when a link leads out (the link rule,
  // src/links.ts): every read and write of the app is under it.
  const real = pathInside(base, abs);
  if (real === pathInside(base, "") && !opts?.root) {
    throw new Error(`"${path}" is the ${where} directory itself — an app lives in a folder of its own inside it (app/init { path: "app" }): everything in its folder is part of each version`);
  }
  return real;
}
