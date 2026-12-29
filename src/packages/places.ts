/**
 * NEVER SOMEONE ELSE'S (2026-12-24). A catalog holds what its publisher put
 * in it, under any name, so strut never replaces a package a person got from
 * someone else. To switch, they uninstall theirs, or follow that package by
 * its name.
 *
 * Every install, whichever door it came through, notes the PLACE its packages
 * came from (`<dataDir>/packages/places.json`, written by ./install.ts), what
 * the package asked for requires included: a publisher (its key), a
 * repository, this box's own catalog, or the ref itself. A subscription
 * (./subscriptions.ts) may change a package that is here when it came from
 * the same place, its own ref (one a release required) included, or the
 * subscription brought it, a bundle and its parts being one: `elsewhere`. The sync asks first, to say what is `held`; the installer
 * asks again before a write, for what only it sees.
 */
import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseGitRef, refSource } from "./git-source.js";
import type { InstalledPackage } from "./installed.js";
import { parsePkRef } from "./pk.js";

/** Where an install's packages come from, and what brought them: `subscription:<id>`, else the ref. */
export interface Place {
  place: string;
  by: string;
}
/** A subscription's: the one `package` it follows by name, and the releases this strut pushed there itself. */
export interface Followed extends Place {
  package?: string;
  own?: string[];
}
export type Places = Record<string, Place>;

/** The place a ref names: its publisher's key, its repository, else the ref. */
export function placeOf(ref: string): string {
  const pk = ref.startsWith("pk:") ? parsePkRef(ref) : ref;
  if (typeof pk !== "string") return pk.key;
  const git = ref.startsWith("git+") ? parseGitRef(ref) : ref;
  return typeof git === "string" ? ref : refSource(git).split("#")[0]!;
}

/** `root`: `<dataDir>/packages/`. */
export async function readPlaces(root: string): Promise<Places> {
  try {
    return JSON.parse(await readFile(join(root, "places.json"), "utf8")) as Places;
  } catch (err: any) {
    if (err?.code === "ENOENT") return {};
    throw err;
  }
}

/** Note where an install's packages came from. Installs run one at a time. */
export async function notePlaces(root: string, packages: string[], { place, by }: Place): Promise<void> {
  const places = { ...(await readPlaces(root)), ...Object.fromEntries(packages.map((p) => [p, { place, by }])) };
  const tmp = join(root, `.places-${randomBytes(6).toString("hex")}`);
  await writeFile(tmp, JSON.stringify(places, null, 2));
  await rename(tmp, join(root, "places.json"));
}

/** Whose the package `here` is, when `from` may not put its build `digest` in
 *  its place. One from before places were noted is a person's when their door
 *  put it in; any other is taken, as it was then. */
export function elsewhere(here: InstalledPackage, digest: string, places: Places, from: Followed): string | undefined {
  const ref = here.source?.ref;
  const own = ref && placeOf(ref);
  const at = places[here.package] ?? (own && here.door === "install" ? { place: own, by: ref } : undefined);
  if (!at || at.place === from.place || own === from.place || at.by.split("/")[0] === from.by.split("/")[0]) return undefined;
  return here.package === from.package || from.own?.includes(digest) ? undefined : at.by;
}
