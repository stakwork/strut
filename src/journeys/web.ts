/**
 * WEB journeys (docs/apps.md "Web journeys"): a folder of journeys played
 * against LINKS — the journeys of something that is not an app here, a web
 * app at a URL — each in fresh browser sessions (./web-driver.ts), with a
 * walkthrough each and the same result as an app's (./result.ts). Strut
 * knows nothing of what serves the app: the caller hands over the links
 * and, optionally, a SHELL where the app runs, for `check.run`, `seed.run`
 * and `{{ env.NAME }}`.
 *
 * - Each link is opened once before the first journey (a dev server
 *   compiles on its first request, which should be no journey's).
 * - A failed journey is played once more from the start, in fresh
 *   sessions: passing then, it is FLAKY — a count of its own, never passed.
 * - No model answer is recorded: an app at a URL calls its models from its
 *   own code, so free mode only leaves `judge` unjudged.
 * - Called for a NODE a package keeps (`node`, a workspace), the journeys
 *   are that node's claims and each play their evidence
 *   (plans/workspace-journey-claims.md, ./runner.ts `web`).
 */
import { randomBytes } from "node:crypto";
import type { StepContext } from "../core.js";
import type { ShotSink } from "../browser/shot.js";
import { Recording } from "../browser/walkthrough.js";
import { VIEWPORTS, envNames, personaName, withValues, type Journey, type JourneyValues, type WebPersona } from "./journey.js";
import { checkFolder, readJourneys, type JourneyFolder } from "./files.js";
import { CHECK_SAID, errorText, type JourneyMode, type JourneyModel } from "./play.js";
import { notPlayed, playInto, type JourneyResult, type JourneysRun } from "./result.js";
import { MAIN_LINK, type WebBrowser, type WebDriver, type WebLink } from "./web-driver.js";

/** Run a command where the app runs: its output (stdout and stderr) and
 *  exit code (null: it was killed). */
export type Shell = (command: string) => Promise<{ output: string; exit: number | null }>;

export interface WebJourneysInput {
  /** What ran, as the report names it: a workspace, a site. */
  what: string;
  folder: JourneyFolder;
  /** Only these journeys, by name; any the folder does not have are left out. */
  journeys?: string[];
  /** By name; `links[MAIN_LINK]` is what `open: /path` opens a path on. */
  links: Record<string, WebLink>;
  shell?: Shell;
  mode: JourneyMode;
  /** Repository → the commit it was at, for the report. */
  commits?: Record<string, string>;
}

/** `ctx.services.journeys.web(…)`: the journeys folder as files, played
 *  for the step that calls it — a package's step as much as one of
 *  strut's, so nothing in it is built by strut's own code. */
export interface WebJourneysCall extends Omit<WebJourneysInput, "folder"> {
  /** The journeys folder: `sign-in.yaml`, `personas.yaml`, `fixtures/x.pdf`. */
  files: Record<string, Uint8Array>;
  /** The calling step's context. Strut takes from it the run's id, where
   *  the walkthroughs go (the job's directory, else the run's artifacts)
   *  and, in full mode, `judge`'s model call, billed as the step's run. */
  step: StepContext<unknown>;
  /** `judge`'s model by name (full mode); a sensible default when omitted. */
  model?: string;
  /** The node a package keeps whose journeys these are, by its graph type
   *  and `name` (`{ type: "Workspace", name: "stadeum" }`): on a server
   *  that keeps claims, the folder's journeys are recorded as its claims and
   *  each play as their evidence (plans/workspace-journey-claims.md). Left
   *  out, nothing is recorded. */
  node?: { type: string; name: string };
}

export interface WebJourneysDeps {
  browser: WebBrowser;
  sink: ShotSink;
  model?: JourneyModel;
}

/** Whether a folder of web journeys reads, nothing played
 *  (`journeys/check`, `ctx.services.journeys.check`): the names that read,
 *  an error for each file that does not, and a warning when it has none. */
export interface WebFolderCheck {
  ok: boolean;
  journeys: string[];
  errors: string[];
  warnings: string[];
}

export async function checkWebFolder(folder: JourneyFolder): Promise<WebFolderCheck> {
  const { errors, warnings, journeys } = await checkFolder(folder, "web");
  if (!journeys.length && !errors.length) warnings.push("no journeys: each is a <name>.yaml file at the folder's top");
  return { ok: errors.length === 0, journeys, errors, warnings };
}

/** Play a folder's web journeys, one after another. */
export async function runWebJourneys(deps: WebJourneysDeps, input: WebJourneysInput, runId: string): Promise<JourneysRun> {
  if (!input.links[MAIN_LINK]) throw new Error(`web journeys need the main link, links.${MAIN_LINK} (this run has ${Object.keys(input.links).join(", ") || "none"})`);
  const { journeys, personas } = await readJourneys(input.folder, "web", input.journeys ? { among: input.journeys } : {});
  if (journeys.length) await deps.browser.warm(input.links, `${runId}/warm-up`);
  const env = envReader(input.shell);
  const results: JourneyResult[] = [];
  for (const [i, j] of journeys.entries()) results.push(await playTwice(deps, input, j, personas, env, `${runId}/journey-${i + 1}`));
  return { app: input.what, target: "web", ...(input.commits ? { commits: input.commits } : {}), results };
}

type EnvReader = (name: string) => Promise<string | undefined>;

/** Play `j`; failing, once more from the start in fresh sessions — flaky
 *  when that passes. A journey that needs a shell this run lacks is not
 *  played at all. */
async function playTwice(deps: WebJourneysDeps, input: WebJourneysInput, j: Journey, personas: Record<string, WebPersona>, env: EnvReader, key: string): Promise<JourneyResult> {
  if (needs(j, personas).shell && !input.shell) {
    return notPlayed(j, "shell", "a shell where the app runs, for check.run, seed.run and {{ env.* }}", "this run was given none (a plain URL has no shell)");
  }
  const first = await playOnce(deps, input, j, personas, env, key);
  if (first.pass) return first;
  const again = await playOnce(deps, input, j, personas, env, `${key}/again`);
  const cost = first.cost + again.cost;
  if (!again.pass) return { ...again, cost };
  return { ...again, flaky: true, ...(first.failed ? { failed: first.failed } : {}), ...(first.walkthrough ? { walkthrough: first.walkthrough } : {}), cost };
}

/** One play: its values, its seed, then its steps in sessions of its own. */
async function playOnce(deps: WebJourneysDeps, input: WebJourneysInput, j: Journey, personas: Record<string, WebPersona>, env: EnvReader, key: string): Promise<JourneyResult> {
  const values: JourneyValues = { run: playId(), env: {} };
  for (const name of needs(j, personas).env) {
    const expected = `${name} set where the app runs ({{ env.${name} }})`;
    let v: string | undefined;
    try {
      v = await env(name);
    } catch (err) {
      return notPlayed(j, "env", expected, errorText(err));
    }
    if (v === undefined) return notPlayed(j, "env", expected, "it is not set");
    values.env[name] = v;
  }
  const seed = j.seed?.run;
  if (seed) {
    const r = await input.shell!(withValues(seed, values)).catch((err) => ({ output: errorText(err), exit: null }));
    if (r.exit !== 0) return notPlayed(j, "seed", `seed.run exits 0: ${seed}`, `exit ${r.exit ?? "none"}: ${said(r.output) || "(no output)"}`);
  }
  let driver: WebDriver | undefined;
  let rec: Recording | undefined;
  try {
    driver = deps.browser.driver({
      key,
      links: input.links,
      viewport: VIEWPORTS[j.viewport],
      fixture: (f) => input.folder.read(f),
      ...(j.fakes?.location ? { location: j.fakes.location } : {}),
      ...(j.timeoutMs ? { timeoutMs: j.timeoutMs } : {}),
    });
    rec = await Recording.start(deps.sink, { title: `${input.what} · ${j.name}: ${j.claim}`, url: input.what });
    const shell = input.shell;
    return await playInto(rec, j, {
      driver,
      mode: input.mode,
      ...(deps.model ? { model: deps.model } : {}),
      check: async (c) => {
        if (!("run" in c) || !shell) throw new Error("a web journey's check runs a command: `check: { run, expect }`");
        return commandAnswer(await shell(c.run), Object.keys(c.expect));
      },
      persona: (name) => (personas[name] ? withValues(personas[name], values) : undefined),
      signIn: (person) => personas[person]?.sign_in,
      resolve: (s) => withValues(s, values),
    });
  } catch (err) {
    // The journey could not be played: the browser is gone, a link would
    // not open. A result too, step 0, never a throw.
    const seen = errorText(err);
    await rec?.finish([seen]).catch(() => undefined);
    return notPlayed(j, "setup", "a browser session on the run's links", seen, rec?.url);
  } finally {
    await driver?.close();
  }
}

/** What playing `j` needs beyond a browser: the environment variables it
 *  reads (its persons' sign-in included), and whether it needs a shell. */
function needs(j: Journey, personas: Record<string, WebPersona>): { env: string[]; shell: boolean } {
  const people = [j.as, ...j.steps.flatMap((s) => (s.verb === "as" ? [s.arg] : []))].map(personaName);
  const theirs = [...new Set(people)].map((p) => personas[p]);
  const env = envNames([j.steps, j.seed?.run, theirs]);
  const checks = [...j.steps, ...theirs.flatMap((p) => p?.sign_in ?? [])].some((s) => s.verb === "check");
  return { env, shell: env.length > 0 || Boolean(j.seed?.run) || checks };
}

/** `{{ env.NAME }}` read through the shell, once a run: undefined when
 *  it is not set (or there is no shell). */
function envReader(shell: Shell | undefined): EnvReader {
  const read = new Map<string, Promise<string | undefined>>();
  return (name) => {
    if (!shell) return Promise.resolve(undefined);
    let v = read.get(name);
    if (!v) read.set(name, (v = shell(`printenv ${name}`).then((r) => (r.exit === 0 ? r.output.replace(/\r?\n$/, "") : undefined))));
    return v;
  };
}

/** A command's answer as a check reads it: its output read as JSON (when
 *  a path asks for more than `exit`), with `exit` its exit code — and what
 *  it said, for a failure's `seen`. */
export function commandAnswer(r: { output: string; exit: number | null }, paths: string[]): Record<string, unknown> {
  let json: unknown;
  if (paths.some((p) => p !== "exit")) {
    try {
      json = JSON.parse(r.output);
    } catch {
      json = undefined;
    }
  }
  return Object.assign(json && typeof json === "object" ? { ...json } : {}, { exit: r.exit, [CHECK_SAID]: said(r.output) });
}

/** The end of what a command said, on one line. */
function said(output: string): string {
  const words = output.replace(/\s+/g, " ").trim();
  return words.length > 300 ? `…${words.slice(-300)}` : words;
}

/** `{{ run }}`: unique to each play, and safe in a path or an email. */
function playId(): string {
  return `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
}
