/**
 * The LIVE-DATA GUARD (plans/app-journeys.md item 2): a journey's throwaway
 * strut runs the server's own steps, so a step that keeps its data at a
 * fixed path outside strut — a ledger, a database of its own — would reach
 * the server's live data from inside a test. Steps keep such data under the
 * DATA ROOT instead (`ctx.dataRoot`, `STRUT_DATA_ROOT` for a script), which
 * is the copy's own folder in a journey.
 *
 * Before a journey plays, every custom step and every workflow step in its
 * closure is read for absolute paths that reach this machine's disk (the
 * path, or its folder, exists) outside the system's own folders. Any one
 * found refuses the journey, naming each step and path: a journey never
 * runs half-safe. A file straight in a temp folder (`/tmp/out.jpg`) is a
 * run's scratch, not data a step keeps, and does not count. Code that is only READ may stay where it is: a path to a
 * script (`.py`, `.js`, `.sh`, …) is allowed, and the script itself is read
 * the same way, one level deep, since it is what would open the data.
 */
import { readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { walkSteps } from "../closure.js";
import type { Step } from "../core.js";

export interface LiveDataFinding {
  /** Who names it: `step type book/ledger`, or `workflow book-scan-page, step save (exec)`. */
  step: string;
  /** The absolute path it names. */
  path: string;
  /** A script it runs that names the path, when the path was found there. */
  via?: string;
}

/** A journey refused by the guard, before anything opened. */
export class LiveDataError extends Error {
  constructor(readonly findings: LiveDataFinding[]) {
    super(
      `refused: ${findings.length === 1 ? "a step keeps" : "steps keep"} data at a fixed path outside strut, which a journey would reach on the live server — ` +
        findings.map((f) => `${f.step}${f.via ? ` (in ${f.via})` : ""}: ${f.path}`).join("; ") +
        ". Keep that data under the data root (ctx.dataRoot in a step, $STRUT_DATA_ROOT in a script).",
    );
  }
}

/** Folders of the system itself, never a step's data. */
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/proc", "/sys", "/dev", "/run", "/opt", "/nix", "/snap", "/System", "/Library", "/Applications"];

/** Temp folders: a file straight in one is scratch, never data a step keeps.
 *  A folder made inside one (`/tmp/books/ledger.db`) still counts. */
const SCRATCH = ["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp"];

/** A path that is code to run, read where it is. */
const CODE = /\.(py|js|mjs|cjs|ts|mts|cts|sh|bash|zsh|rb|pl|php|lua|r|jl)$/i;

/** Absolute paths written in a text: `/a/b`, not a URL's path (`https://h/a`),
 *  a template's (`{{ x }}/a`), a variable's (`$HOME/a`) or a relative one. */
const ABSOLUTE = /(?<![\w.:/$}<>~\\@-])\/(?:[\w.@+-]+\/)*[\w.@+-]+/g;

export function absolutePaths(text: string): string[] {
  return [...new Set(text.match(ABSOLUTE) ?? [])];
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Whether a path written in code reaches this machine's disk outside the
 *  system's folders: it exists, or its folder does (a file not made yet). */
async function reachesDisk(p: string): Promise<boolean> {
  if (SYSTEM.some((s) => p === s || p.startsWith(`${s}/`))) return false;
  if (SCRATCH.includes(p) || SCRATCH.includes(dirname(p))) return false;
  if (await exists(p)) return true;
  const parent = dirname(p);
  return parent !== "/" && (await exists(parent));
}

/** The data paths a text names, and those named in the scripts it runs. */
async function dataPathsIn(text: string, step: string, scripts: Map<string, string[]>): Promise<LiveDataFinding[]> {
  const out: LiveDataFinding[] = [];
  for (const p of absolutePaths(text)) {
    if (!(await reachesDisk(p))) continue;
    if (!CODE.test(p)) {
      out.push({ step, path: p });
      continue;
    }
    if (!scripts.has(p)) {
      const named: string[] = [];
      for (const q of absolutePaths(await readScript(p))) if (!CODE.test(q) && (await reachesDisk(q))) named.push(q);
      scripts.set(p, named);
    }
    for (const q of scripts.get(p)!) out.push({ step, path: q, via: p });
  }
  return out;
}

async function readScript(p: string): Promise<string> {
  try {
    const s = await stat(p);
    return s.isFile() && s.size <= 1_000_000 ? await readFile(p, "utf8") : "";
  } catch {
    return "";
  }
}

/** Every string inside a value. */
function stringsOf(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => stringsOf(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => stringsOf(x, out));
  return out;
}

/**
 * What in a journey's closure would reach live data: `steps` are its custom
 * steps' sources, `workflows` its workflows as parsed (their steps are
 * walked through loop and foreach bodies and onError handlers).
 */
export async function liveDataFindings(o: {
  steps: Array<{ type: string; code: string }>;
  workflows: Array<{ name: string; steps: readonly Step[] }>;
}): Promise<LiveDataFinding[]> {
  const seen = new Map<string, string[]>();
  const out: LiveDataFinding[] = [];
  for (const s of o.steps) out.push(...(await dataPathsIn(s.code, `step type ${s.type}`, seen)));
  for (const w of o.workflows) {
    const steps: Step[] = [];
    walkSteps(w.steps, (s) => void steps.push(s));
    for (const s of steps) {
      // A loop's or foreach's body is walked as a step of its own.
      const { body, ...rest } = (s.config ?? {}) as Record<string, unknown>;
      const config = s.type === "loop" || s.type === "foreach" ? rest : { body, ...rest };
      out.push(...(await dataPathsIn(stringsOf(config).join("\n"), `workflow ${w.name}, step ${s.id} (${s.type})`, seen)));
    }
  }
  const unique = new Map(out.map((f) => [`${f.step}\0${f.path}\0${f.via ?? ""}`, f]));
  return [...unique.values()];
}
