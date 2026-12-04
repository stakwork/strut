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
import { join } from "node:path";
import type { BrowserService } from "../browser/service.js";
import type { StepContext } from "../core.js";
import { Recording } from "../browser/walkthrough.js";
import type { ShotSink } from "../browser/shot.js";
import { pathInside } from "../links.js";
import { VIEWPORTS, fixturesOf, withSelf, type Journey, type Persona } from "./journey.js";
import { hostFakesScript } from "./fakes.js";
import { dirFolder, journeyFiles, memoryFolder, readJourneys as readFolder } from "./files.js";
export { appPersonas, journeyFiles } from "./files.js";
import { journeyDriver } from "./driver.js";
import { LiveDataError } from "./guard.js";
import { openCopy, type CopiedApp, type JourneySource } from "./copy.js";
import { Recorder, type ModelAccess } from "./recorded.js";
import type { JourneyMode, JourneyModel } from "./play.js";
import { notPlayed, playInto, type JourneyResult, type JourneysRun } from "./result.js";
export { FAILURE_CHOICES, type JourneyResult, type JourneysRun } from "./result.js";
import { checkWebFolder, runWebJourneys, type WebFolderCheck, type WebJourneysCall } from "./web.js";
import { webBrowser } from "./web-driver.js";
import { journeyModel } from "./model.js";
import { shotSinkOf, type Ctx } from "../steps/lib/browser/_shared.js";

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
  return readFolder(dirFolder(join(dir, "journeys")), "app", { ...(only ? { only } : {}), ...(among ? { among } : {}) });
}

/** Run an app's journeys, one after another, each on a copy of its own. */
export async function runJourneys(deps: RunJourneysDeps, input: RunJourneysInput, runId: string): Promise<JourneysRun> {
  const dir = input.path ?? (await deps.source.apps.versionDir(input.app, input.version))?.path;
  if (!dir) throw new Error(`no app "${input.app}"${input.version ? ` at ${input.version}` : ""} on this server`);
  const { journeys, personas } = await readJourneys(dir, input.journey, input.journeys);
  const results: JourneyResult[] = [];
  for (const [i, j] of journeys.entries()) results.push(await runOne(deps, input, dir, withSelf(j, input.app), personas, `${runId}/journey-${i + 1}`));
  return { app: input.app, target: "app", results };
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
  const apps: CopiedApp[] = [
    input.path ? { name: input.app, dir: input.path } : { name: input.app, ...(input.version ? { version: input.version } : {}) },
    ...j.apps.filter((a) => a !== input.app).map((name) => ({ name })),
  ];
  const needsFullRun = () => (recorder.missing.length ? { needsFullRun: recorder.missing } : {});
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
    rec = await Recording.start(deps.sink, { title: `${input.app} · ${j.name}: ${j.claim}`, url: `app/${input.app}` });
    const c = copy;
    const result = await playInto(rec, j, {
      driver,
      mode: input.mode,
      ...(deps.model ? { model: deps.model } : {}),
      check: (q) => ("run" in q ? Promise.reject(new Error("an app journey's check calls a step or a workflow")) : c.check(q)),
      persona: (name) => c.persona(name),
    });
    await recorder.save();
    return { ...result, ...needsFullRun(), cost: result.cost + recorder.cost };
  } catch (err) {
    // The journey could not be played at all: the copy would not start, the
    // browser is gone. A result too, step 0, never a throw.
    // The live-data guard refused it before anything was made (./guard.ts).
    const seen = err instanceof Error ? err.message : String(err);
    await rec?.finish([seen]).catch(() => undefined);
    const result =
      err instanceof LiveDataError
        ? notPlayed(j, "live-data", "no step it runs keeps data at a fixed path outside strut", seen, rec?.url)
        : notPlayed(j, "setup", "the journey's throwaway strut and browser", seen, rec?.url);
    return { ...result, ...needsFullRun() };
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
  /** Play a folder of WEB journeys against links (./web.ts): journeys of
   *  something that is not an app here, for the step that calls it. */
  web(call: WebJourneysCall): Promise<JourneysRun>;
  /** Whether a folder of web journeys, handed over as files, reads — as
   *  `journeys/check` checks a directory. Nothing is played. */
  check(files: Record<string, Uint8Array>): Promise<WebFolderCheck>;
}

/** What a web run takes from the step that asks for it (`web`'s `step`),
 *  so a package's step calls it as one of strut's own does: the run's id,
 *  where its walkthroughs go (`shotSinkOf`: the job's directory, else the
 *  run's artifacts) and, in full mode, `judge`'s model, by name. */
export function webRunOf(step: StepContext<unknown>, mode: JourneyMode, model?: string): { runId: string; sink: ShotSink; model?: JourneyModel } {
  const ctx = step as Ctx;
  const runId = ctx.runId || `journeys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return { runId, sink: shotSinkOf({ ...ctx, runId }), ...(mode === "full" ? { model: journeyModel(ctx, model) } : {}) };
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
  const browserOf = (what: string) => o.browser() ?? fail(`${what}: this server's browser is not strut's own (BrowserService), which journeys drive`);
  return {
    list: (q) => listJourneys(o.source.apps, q),
    web: ({ files, step, model, ...input }) => {
      const { runId, ...deps } = webRunOf(step, input.mode, model);
      return runWebJourneys({ browser: webBrowser(browserOf("journeys")), ...deps }, { ...input, folder: memoryFolder(files) }, runId);
    },
    check: (files) => checkWebFolder(memoryFolder(files)),
    async run(input, call) {
      const browser = browserOf("app/journey");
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

function fail(message: string): never {
  throw new Error(message);
}
