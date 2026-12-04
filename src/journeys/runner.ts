/**
 * The journey RUNNER (plans/app-journeys.md "How it runs"): an app's
 * journeys, read from its directory (a published version's, or one not yet
 * published), each played on a throwaway strut of its own (./copy.ts) in
 * the server's browser (./driver.ts), with a walkthrough per journey. What
 * `app/journey` is thin over.
 *
 * A failure never blocks anything: it is a result, with the step that
 * failed, what was expected and seen, and the two choices a person has —
 * fix the app, or update the test.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserService } from "../browser/service.js";
import { Recording } from "../browser/walkthrough.js";
import type { ShotSink } from "../browser/shot.js";
import { pathInside } from "../links.js";
import { VIEWPORTS, fixturesOf, parseJourney, withSelf, type Journey, type Persona } from "./journey.js";
import { hostFakesScript } from "./fakes.js";
import { appPersonas, journeyFiles } from "./files.js";
export { appPersonas, journeyFiles } from "./files.js";
import { journeyDriver } from "./driver.js";
import { LiveDataError } from "./guard.js";
import { openCopy, type CopiedApp, type JourneySource } from "./copy.js";
import { Recorder, type ModelAccess } from "./recorded.js";
import { playJourney, type JourneyFailure, type JourneyMode, type JourneyModel } from "./play.js";

/** The two choices every failure offers (plans/app-journeys.md "Choices on a failure"). */
export const FAILURE_CHOICES = ["fix-app", "update-test"] as const;

export interface JourneyResult {
  journey: string;
  claim: string;
  layer: "app" | "e2e";
  pass: boolean;
  failed?: JourneyFailure;
  /** On a failure: what the person may do about it. */
  choices?: typeof FAILURE_CHOICES;
  healed: Array<{ step: number; suggested: string; why: string }>;
  notJudged: number[];
  /** Model calls free mode had no recording for: the journey needs one full
   *  run, which says nothing about the app. */
  needsFullRun?: string[];
  /** The walkthrough's manifest: a frame per step. */
  walkthrough?: string;
  /** Dollars: the journey's own judge/ai calls, and the apps' model calls in full mode. */
  cost: number;
}

export interface RunJourneysDeps {
  source: JourneySource;
  browser: BrowserService;
  sink: ShotSink;
  /** Where full mode keeps the apps' model answers for free mode. */
  recordings: string;
  model?: JourneyModel;
  modelAccess?: ModelAccess;
}

export interface RunJourneysInput {
  app: string;
  journey?: string;
  /** Only these journeys, by name; any the app does not have are left out. */
  journeys?: string[];
  version?: string;
  /** An app directory not yet published. */
  path?: string;
  mode: JourneyMode;
}

/** Read every journey of an app directory, or only `only` (one, which must
 *  exist), or those of `among` it has. */
export async function readJourneys(dir: string, only?: string, among?: readonly string[]): Promise<{ journeys: Journey[]; personas: Record<string, Persona> }> {
  const personas = await appPersonas(dir);
  const names = await journeyFiles(dir);
  if (only && !names.includes(only)) throw new Error(`no journey "${only}" in journeys/ (${names.join(", ") || "none"})`);
  const journeys: Journey[] = [];
  for (const name of only ? [only] : among ? names.filter((n) => among.includes(n)) : names) {
    journeys.push(parseJourney(await readFile(join(dir, "journeys", `${name}.yaml`), "utf8"), name, { personas: Object.keys(personas) }));
  }
  return { journeys, personas };
}

/** Run an app's journeys, one after another, each on a copy of its own. */
export async function runJourneys(deps: RunJourneysDeps, input: RunJourneysInput, runId: string): Promise<JourneysRun> {
  const dir = input.path ?? (await deps.source.apps.versionDir(input.app, input.version))?.path;
  if (!dir) throw new Error(`no app "${input.app}"${input.version ? ` at ${input.version}` : ""} on this server`);
  const { journeys, personas } = await readJourneys(dir, input.journey, input.journeys);
  const results: JourneyResult[] = [];
  for (const [i, j] of journeys.entries()) results.push(await runOne(deps, input, dir, withSelf(j, input.app), personas, `${runId}/journey-${i + 1}`));
  return { app: input.app, results };
}

/** One app's journeys, played. */
export interface JourneysRun {
  app: string;
  results: JourneyResult[];
}

/** The apps on a server that have journeys at their active version, each
 *  with its journeys' names: `apps` narrows to those (an app named that has
 *  none is listed with none), `journeys` to those names. */
export async function listJourneys(apps: JourneySource["apps"], o: { apps?: string[]; journeys?: string[] } = {}): Promise<Array<{ app: string; journeys: string[] }>> {
  const names = o.apps?.length ? o.apps : (await apps.list()).map((a) => a.name).sort();
  const out: Array<{ app: string; journeys: string[] }> = [];
  for (const app of names) {
    const dir = (await apps.versionDir(app))?.path;
    if (!dir && o.apps?.length) throw new Error(`no app "${app}" on this server`);
    const all = dir ? await journeyFiles(dir) : [];
    const journeys = o.journeys?.length ? all.filter((j) => o.journeys!.includes(j)) : all;
    if (journeys.length || o.apps?.length) out.push({ app, journeys });
  }
  return out;
}

async function runOne(deps: RunJourneysDeps, input: RunJourneysInput, dir: string, j: Journey, personas: Record<string, Persona>, key: string): Promise<JourneyResult> {
  const fixtures = join(dir, "journeys");
  for (const f of fixturesOf(j)) pathInside(fixtures, f); // a fixture outside journeys/ is refused before anything opens
  const recorder = await Recorder.open(join(deps.recordings, input.app, `${j.name}.json`), input.mode, deps.modelAccess);
  const base: JourneyResult = { journey: j.name, claim: j.claim, layer: j.layer, pass: false, healed: [], notJudged: [], cost: 0 };
  const apps: CopiedApp[] = [
    input.path ? { name: input.app, dir: input.path } : { name: input.app, ...(input.version ? { version: input.version } : {}) },
    ...j.apps.filter((a) => a !== input.app).map((name) => ({ name })),
  ];
  let copy: Awaited<ReturnType<typeof openCopy>> | undefined;
  let rec: Recording | undefined;
  let driver: ReturnType<typeof journeyDriver> | undefined;
  try {
    copy = await openCopy(deps.source, { journey: j, apps, fixtures, recorder, personas });
    driver = journeyDriver({
      browser: deps.browser,
      key,
      strut: copy.fetch,
      viewport: VIEWPORTS[j.viewport],
      init: hostFakesScript(j.fakes),
      photos: Array.isArray(j.fakes?.camera) ? j.fakes.camera.map((f) => pathInside(fixtures, f)) : [],
      ...(j.timeoutMs ? { timeoutMs: j.timeoutMs } : {}),
    });
    const d = driver;
    const recording = (rec = await Recording.start(deps.sink, { title: `${input.app} · ${j.name}: ${j.claim}`, url: `app/${input.app}` }));
    const c = copy;
    const played = await playJourney(j, {
      driver: d,
      mode: input.mode,
      ...(deps.model ? { model: deps.model } : {}),
      check: (q) => c.check(q),
      persona: (name) => c.persona(name),
      frame: async (caption, step, failed) => {
        const looked = await d.look();
        await recording.addFrame(looked.png, { caption, pageUrl: looked.url, ...(step ? { step: { [step.verb]: step.arg } } : {}), ...(failed ? { failed } : {}) });
      },
    });
    await recorder.save();
    const needsFullRun = recorder.missing.length ? { needsFullRun: recorder.missing } : {};
    await recording.finish(played.failed ? [`step ${played.failed.step} (${played.failed.verb}): expected ${played.failed.expected}; saw ${played.failed.seen}`] : []);
    return {
      ...base,
      pass: played.pass,
      ...(played.failed ? { failed: played.failed, choices: FAILURE_CHOICES } : {}),
      healed: played.healed,
      notJudged: played.notJudged,
      ...needsFullRun,
      walkthrough: recording.url,
      cost: played.cost + recorder.cost,
    };
  } catch (err) {
    // The journey could not be played at all: the copy would not start, the
    // browser is gone. A result too, step 0, never a throw.
    // The live-data guard refused it before anything was made (./guard.ts).
    const seen = err instanceof Error ? err.message : String(err);
    await rec?.finish([seen]).catch(() => undefined);
    const refused = err instanceof LiveDataError;
    return {
      ...base,
      failed: refused
        ? { step: 0, verb: "live-data", expected: "no step it runs keeps data at a fixed path outside strut", seen }
        : { step: 0, verb: "setup", expected: "the journey's throwaway strut and browser", seen },
      choices: FAILURE_CHOICES,
      ...(recorder.missing.length ? { needsFullRun: recorder.missing } : {}),
      ...(rec ? { walkthrough: rec.url } : {}),
    };
  } finally {
    await driver?.close();
    await copy?.close();
  }
}

/** `ctx.services.journeys`: what `app/journey` calls, built by createStrut
 *  over the server itself (`createJourneys`). */
export interface JourneysCapability {
  run(input: RunJourneysInput, call: { runId: string; sink: ShotSink; model?: JourneyModel; principal?: string }): Promise<JourneysRun>;
  /** The apps with journeys, and their names (`listJourneys`). */
  list(o?: { apps?: string[]; journeys?: string[] }): Promise<Array<{ app: string; journeys: string[] }>>;
}

/** The capability over a server: its workspace, apps and steps, the
 *  browser its UI is hosted in, where recordings are kept, and its model
 *  access for the apps' model calls in full mode. */
export function createJourneys(o: {
  source: JourneySource;
  browser: () => BrowserService | undefined;
  dataDir: string;
  modelAccess?: Omit<ModelAccess, "principal">;
}): JourneysCapability {
  return {
    list: (q) => listJourneys(o.source.apps, q),
    async run(input, call) {
      const browser = o.browser();
      if (!browser) throw new Error("app/journey: this server's browser is not strut's own (BrowserService), which journeys drive");
      return runJourneys(
        {
          source: o.source,
          browser,
          sink: call.sink,
          recordings: join(o.dataDir, "journeys", "recordings"),
          ...(call.model ? { model: call.model } : {}),
          modelAccess: { ...o.modelAccess, ...(call.principal ? { principal: call.principal } : {}) },
        },
        input,
        call.runId,
      );
    },
  };
}
