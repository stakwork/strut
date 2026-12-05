/**
 * A FOLDER of journeys (plans/app-journeys.md): `<name>.yaml` files at its
 * top, `personas.yaml` beside them and `fixtures/` — an app's `journeys/`,
 * or the journeys of a web app (the web target) — read the same way by the
 * runners, `app/build` and `journeys/check`, wherever it is kept: a
 * directory, or files handed over in memory.
 */
import { readFile, readdir } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import yaml from "js-yaml";
import { JourneyError, fixturesOf, parseJourney, parseWebPersonas, type Journey, type JourneyTarget, type Persona, type WebPersona } from "./journey.js";
import { pathInside } from "../links.js";

export interface JourneyFolder {
  /** The names at its top: files, and folders such as `fixtures`. */
  top(): Promise<string[]>;
  /** A file's bytes by its path in the folder (`fixtures/a.png`);
   *  undefined when there is none. A path out of the folder throws. */
  read(rel: string): Promise<Uint8Array | undefined>;
}

/** A directory's journeys. */
export function dirFolder(dir: string): JourneyFolder {
  return {
    async top() {
      try {
        return await readdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
    },
    async read(rel) {
      try {
        return await readFile(pathInside(dir, rel));
      } catch (err) {
        if (["ENOENT", "ENOTDIR", "EISDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return undefined;
        throw err;
      }
    },
  };
}

/** Journeys handed over as files, by path in the folder. */
export function memoryFolder(files: Record<string, Uint8Array>): JourneyFolder {
  const at = (rel: string) => {
    const p = posix.normalize(rel);
    if (p.startsWith("../") || p === ".." || posix.isAbsolute(p)) throw new Error(`"${rel}" is outside the folder`);
    return p;
  };
  return {
    top: async () => [...new Set(Object.keys(files).map((f) => at(f).split("/")[0]!))],
    read: async (rel) => files[at(rel)],
  };
}

/** A directory's files, by path in it — what `ctx.services.journeys.web`
 *  takes. A link that leads out of it is refused. */
export async function filesOf(dir: string): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  const folder = dirFolder(dir);
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() && !e.isSymbolicLink()) continue;
    const rel = relative(dir, join(e.parentPath, e.name)).split(sep).join("/");
    const bytes = await folder.read(rel);
    if (bytes) out[rel] = bytes;
  }
  return out;
}

const PERSONAS_FILE = /^personas\.ya?ml$/;

/** The journeys in a folder, name → file: `<name>.yaml` (or `.yml`) at its top. */
async function journeysIn(folder: JourneyFolder): Promise<Map<string, string>> {
  const files = (await folder.top()).filter((f) => /\.ya?ml$/.test(f) && !PERSONAS_FILE.test(f)).sort();
  return new Map(files.map((f) => [f.replace(/\.ya?ml$/, ""), f]));
}

/** The journey names of an app directory: `journeys/<slug>.yaml`. */
export async function journeyFiles(dir: string): Promise<string[]> {
  return [...(await journeysIn(dirFolder(join(dir, "journeys")))).keys()];
}

/** Each journey of an app directory with its `claim:` line, by name: what
 *  the app's claims are recorded from (plans/journey-claims.md). A file
 *  whose YAML does not load, or that has no `claim:`, is left out — its
 *  steps are app/build's to judge. */
export async function journeyClaimLines(dir: string): Promise<Array<{ journey: string; claim: string }>> {
  return folderClaimLines(dirFolder(join(dir, "journeys")));
}

/** The same of a journeys folder itself: a web run's, handed over as files. */
export async function folderClaimLines(folder: JourneyFolder): Promise<Array<{ journey: string; claim: string }>> {
  const out: Array<{ journey: string; claim: string }> = [];
  for (const [journey, file] of await journeysIn(folder)) {
    try {
      const raw = yaml.load(Buffer.from((await folder.read(file)) ?? new Uint8Array()).toString("utf8")) as { claim?: unknown } | null;
      if (typeof raw?.claim === "string" && raw.claim.trim()) out.push({ journey, claim: raw.claim.trim() });
    } catch {
      // Not YAML: no claim.
    }
  }
  return out;
}

async function personasText(folder: JourneyFolder): Promise<string | undefined> {
  const file = (await folder.top()).find((f) => PERSONAS_FILE.test(f));
  const bytes = file ? await folder.read(file) : undefined;
  return bytes ? Buffer.from(bytes).toString("utf8") : undefined;
}

/** An app's own personas, `journeys/personas.yaml`: `{ <name>: { actor, invited? } }`. */
export async function appPersonas(dir: string): Promise<Record<string, Persona>> {
  return folderAppPersonas(dirFolder(join(dir, "journeys")));
}

async function folderAppPersonas(folder: JourneyFolder): Promise<Record<string, Persona>> {
  const text = await personasText(folder);
  if (text === undefined) return {};
  const raw = (yaml.load(text) ?? {}) as Record<string, { actor?: unknown; invited?: unknown }>;
  const out: Record<string, Persona> = {};
  for (const [name, p] of Object.entries(raw)) {
    if (typeof p?.actor !== "string") throw new JourneyError("journeys/personas.yaml", [`${name}: actor is a string`]);
    out[name] = { actor: p.actor, invited: p.invited === true };
  }
  return out;
}

/** A web folder's personas: its `personas.yaml`, and `guest` (signed out). */
export async function webPersonas(folder: JourneyFolder): Promise<Record<string, WebPersona>> {
  return parseWebPersonas((await personasText(folder)) ?? "");
}

/** What a target's personas are, by name. */
export type PersonasOf<T extends JourneyTarget> = T extends "web" ? Record<string, WebPersona> : Record<string, Persona>;

/**
 * Read a folder's journeys as `target` plays them: every one, or only
 * `only` (one, which must exist), or those of `among` it has — with the
 * folder's personas. Throws a `JourneyError` on a file that does not read.
 */
export async function readJourneys<T extends JourneyTarget>(
  folder: JourneyFolder,
  target: T,
  o: { only?: string; among?: readonly string[] } = {},
): Promise<{ journeys: Journey[]; personas: PersonasOf<T> }> {
  const personas = (target === "web" ? await webPersonas(folder) : await folderAppPersonas(folder)) as PersonasOf<T>;
  const files = await journeysIn(folder);
  const names = [...files.keys()];
  if (o.only && !files.has(o.only)) throw new Error(`no journey "${o.only}" in journeys/ (${names.join(", ") || "none"})`);
  const journeys: Journey[] = [];
  for (const name of o.only ? [o.only] : o.among ? names.filter((n) => o.among!.includes(n)) : names) {
    const text = Buffer.from((await folder.read(files.get(name)!)) ?? new Uint8Array()).toString("utf8");
    journeys.push(parseJourney(text, name, { target, personas: Object.keys(personas) }));
  }
  return { journeys, personas };
}

/**
 * What `app/build` says about an app's journeys: an error for each file that
 * does not read (YAML, an unknown key or verb, a persona nobody defined),
 * each fixture that is not a file in `journeys/`, and each app it opens that
 * this server does not have (`appExists`; the app itself always does); a
 * warning when it has none and `expect` asks for them.
 */
export async function checkJourneys(dir: string, o: { self?: string; appExists?: (name: string) => Promise<boolean>; expect?: boolean } = {}): Promise<{ errors: string[]; warnings: string[] }> {
  const { errors, warnings } = await checkFolder(dirFolder(join(dir, "journeys")), "app", o);
  if (o.expect && !(await journeyFiles(dir)).length) {
    warnings.push("no journeys: every app ships with at least its main path and one way it can go wrong, as journeys/<name>.yaml (the App page's Journeys section); app/journey plays them");
  }
  return { errors, warnings };
}

/**
 * Whether a folder of journeys reads as `target` plays them: an error for
 * each file that does not (its personas.yaml too), each fixture that is not
 * a file in the folder, and on the app target each app it opens that this
 * server does not have (`appExists`; `self` always does). `journeys`: the
 * names that read.
 */
export async function checkFolder(
  folder: JourneyFolder,
  target: JourneyTarget,
  o: { self?: string; appExists?: (name: string) => Promise<boolean> } = {},
): Promise<{ errors: string[]; warnings: string[]; journeys: string[] }> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const read: string[] = [];
  let personas: Record<string, Persona | WebPersona> = {};
  try {
    personas = target === "web" ? await webPersonas(folder) : await folderAppPersonas(folder);
  } catch (err) {
    if (err instanceof JourneyError) errors.push(...err.problems.map((p) => `${err.file}: ${p}`));
    else errors.push(err instanceof Error ? err.message : String(err));
  }
  const fixture = async (file: string, f: string) => {
    let ok = false;
    try {
      ok = (await folder.read(f)) !== undefined;
    } catch {
      ok = false;
    }
    if (!ok) errors.push(`${file}: fixture "${f}" is not a file in journeys/`);
  };
  for (const [name, p] of Object.entries(personas)) {
    if ("sign_in" in p && p.sign_in) for (const f of fixturesOf({ steps: p.sign_in })) await fixture(`journeys/personas.yaml: ${name}`, f);
  }
  for (const [name, f] of await journeysIn(folder)) {
    const file = `journeys/${name}.yaml`;
    let j: Journey;
    try {
      j = parseJourney(Buffer.from((await folder.read(f)) ?? new Uint8Array()).toString("utf8"), name, { target, personas: Object.keys(personas) });
    } catch (err) {
      if (err instanceof JourneyError) errors.push(...err.problems.map((p) => `${file}: ${p}`));
      else errors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    read.push(name);
    for (const fx of fixturesOf(j)) await fixture(file, fx);
    if (o.appExists) {
      for (const app of j.apps) if (app !== o.self && !(await o.appExists(app))) errors.push(`${file}: no app "${app}" on this server`);
    }
  }
  return { errors, warnings, journeys: read };
}
