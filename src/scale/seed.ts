/**
 * What strut ships for scale runs (plans/scale-tests.md item 6), seeded at
 * boot like the `journeys` workflow (src/journeys/seed.ts) and strut's own
 * apps (src/apps/views-seed.ts):
 *
 * - the `scale` workflow (src/workflows/scale.yaml), one `app/scale` step,
 *   by content hash;
 * - `strut/scale` (src/apps/scale/), the wall a run is watched on, opened
 *   from Jamie's job card (`{ kind: "app", app: "strut/scale", input: { run } }`),
 *   by tree hash. An admin's (`admin: true`): a load test is an admin's.
 *
 * Seeded only where scale runs are on (`createStrut({ scale })`, as
 * `STRUT_SCALE=1`, the desktop's default); a box carries neither.
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkspaceStore } from "../workspace.js";
import type { Kit, KitLocation } from "../apps/kit.js";
import { seedBundledApp } from "../apps/views-seed.js";
import { SCALE_APP } from "./scale.js";

export const SCALE_DESCRIPTION =
  "Load-test a box before it goes live: many test people on its journeys at once — each journey a phone on the wall (strut/scale) with up to 40 replays behind it — its pulse read every second, and the walls it hit. Input { peer, journeys: [{ app, journey, copies }], ramp, hold, goal?, keep?, estimate? } (seconds; estimate: true starts nothing and says what would run and cost); output { held, stopped?, peak, journeys, walls, pulse, cost, test, wall }.";

/** The app's sources: `src/apps/scale/` (`build/apps/scale/` once built). */
export const SCALE_APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../apps/scale");

export async function seedScaleWorkflow(workspace: WorkspaceStore): Promise<{ name: string; version: string; changed: boolean } | undefined> {
  try {
    const text = await readFile(new URL("../workflows/scale.yaml", import.meta.url), "utf-8");
    return { name: "scale", ...(await workspace.publishWorkflowByContent("scale", text, SCALE_DESCRIPTION, "apps", undefined, { source: "seed" })) };
  } catch (err) {
    console.warn('[scale] could not seed workflow "scale":', err instanceof Error ? err.message : err);
    return undefined;
  }
}

/** Seed `strut/scale`. Null when there is no built kit. */
export async function seedScaleApp(opts: { workspace: WorkspaceStore; kit?: Kit | KitLocation; dir?: string; cacheDir?: string }): Promise<{ version: string; changed: boolean } | null> {
  return seedBundledApp({
    workspace: opts.workspace,
    name: SCALE_APP,
    dir: opts.dir ?? SCALE_APP_DIR,
    ...(opts.kit ? { kit: opts.kit } : {}),
    ...(opts.cacheDir ? { cacheDir: opts.cacheDir } : {}),
  });
}
