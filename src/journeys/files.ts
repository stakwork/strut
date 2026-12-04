/**
 * An app directory's journey files (plans/app-journeys.md): what the runner
 * plays and `app/build` checks, read the same way by both.
 */
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import yaml from "js-yaml";
import { JourneyError, fixturesOf, parseJourney, type Persona } from "./journey.js";
import { pathInside } from "../links.js";

/** The journey files of an app directory: `journeys/<slug>.yaml`. */
export async function journeyFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(join(dir, "journeys")))
      .filter((f) => /\.ya?ml$/.test(f) && !/^personas\.ya?ml$/.test(f))
      .map((f) => f.replace(/\.ya?ml$/, ""))
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** An app's own personas, `journeys/personas.yaml`: `{ <name>: { actor, invited? } }`. */
export async function appPersonas(dir: string): Promise<Record<string, Persona>> {
  let text: string;
  try {
    text = await readFile(join(dir, "journeys", "personas.yaml"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const raw = (yaml.load(text) ?? {}) as Record<string, { actor?: unknown; invited?: unknown }>;
  const out: Record<string, Persona> = {};
  for (const [name, p] of Object.entries(raw)) {
    if (typeof p?.actor !== "string") throw new JourneyError("journeys/personas.yaml", [`${name}: actor is a string`]);
    out[name] = { actor: p.actor, invited: p.invited === true };
  }
  return out;
}

/**
 * What `app/build` says about an app's journeys: an error for each file that
 * does not read (YAML, an unknown key or verb, a persona nobody defined),
 * each fixture that is not a file in `journeys/`, and each app it opens that
 * this server does not have (`appExists`; the app itself always does); a
 * warning when it has none and `expect` asks for them.
 */
export async function checkJourneys(dir: string, o: { self?: string; appExists?: (name: string) => Promise<boolean>; expect?: boolean } = {}): Promise<{ errors: string[]; warnings: string[] }> {
  const errors: string[] = [];
  const warnings: string[] = [];
  let personas: Record<string, Persona> = {};
  try {
    personas = await appPersonas(dir);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  const names = await journeyFiles(dir);
  if (!names.length && o.expect) {
    warnings.push("no journeys: every app ships with at least its main path and one way it can go wrong, as journeys/<name>.yaml (the App page's Journeys section); app/journey plays them");
  }
  for (const name of names) {
    const file = `journeys/${name}.yaml`;
    let text: string;
    try {
      text = await readFile(join(dir, file), "utf8");
    } catch {
      text = "";
    }
    let j;
    try {
      j = parseJourney(text, name, { personas: Object.keys(personas) });
    } catch (err) {
      if (err instanceof JourneyError) errors.push(...err.problems.map((p) => `${file}: ${p}`));
      else errors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    for (const f of fixturesOf(j)) {
      let ok = false;
      try {
        ok = (await stat(pathInside(join(dir, "journeys"), f))).isFile();
      } catch {
        ok = false;
      }
      if (!ok) errors.push(`${file}: fixture "${f}" is not a file in journeys/`);
    }
    if (o.appExists) {
      for (const app of j.apps) if (app !== o.self && !(await o.appExists(app))) errors.push(`${file}: no app "${app}" on this server`);
    }
  }
  return { errors, warnings };
}
