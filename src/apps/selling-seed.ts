/**
 * `strut/selling` (specs/API.md §14.14): what anyone may run on this server
 * and for how much, as an app strut ships, for a host that frames apps for
 * an admin (Stadeum's Publishing page) and never shows strut's own UI. One
 * price per workflow up front; markup, caps, what a buyer gets and what
 * anyone sees behind each row's settings; who may sign in in one card. It
 * reads and saves the public view's record through its `selling/*` steps
 * (the admin door, src/steps/lib/selling/_door.ts) and the books through
 * `earnings/*`. Seeded at boot beside `strut/earnings`, by tree hash
 * (./views-seed.ts); `admin: true` in its manifest leaves it out of anyone
 * else's `GET /apps`. `earnings: false` seeds neither.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkspaceStore } from "../workspace.js";
import type { Kit, KitLocation } from "./kit.js";
import { seedBundledApp } from "./views-seed.js";

export const SELLING_APP = "strut/selling";
/** The app's sources: `src/apps/selling/` (`build/apps/selling/` once built). */
export const SELLING_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "selling");

export interface SellingSeedOptions {
  workspace: WorkspaceStore;
  kit?: Kit | KitLocation;
  dir?: string;
  cacheDir?: string;
}

/** Seed `strut/selling`. Null when there is no built kit. */
export async function seedSellingApp(opts: SellingSeedOptions): Promise<{ version: string; changed: boolean } | null> {
  return seedBundledApp({
    workspace: opts.workspace,
    name: SELLING_APP,
    dir: opts.dir ?? SELLING_DIR,
    ...(opts.kit ? { kit: opts.kit } : {}),
    ...(opts.cacheDir ? { cacheDir: opts.cacheDir } : {}),
  });
}
