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
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserService } from "../browser/service.js";
import { workflowOf, type StepContext } from "../core.js";
import { Recording } from "../browser/walkthrough.js";
import type { ShotSink } from "../browser/shot.js";
import { pathInside } from "../links.js";
import { VIEWPORTS, fixturesOf, withSelf, type Journey, type Persona } from "./journey.js";
import { hostFakesScript } from "./fakes.js";
import { dirFolder, folderClaimLines, journeyClaimLines, journeyFiles, memoryFolder, readJourneys as readFolder } from "./files.js";
import { journeyCheckResult, journeyRows, nodeVersion, playedRows, type JourneyClaimRow } from "./claims.js";
import type { ClaimsReconcileOutcome, AppJourneyClaim } from "../claims-authoring.js";
import type { AppVerifyResult, NodePlay } from "../verify.js";
import { nodeSubjectName } from "../graph/claims.js";
import type { LedgerClaim } from "../ledger.js";
export { appPersonas, journeyFiles } from "./files.js";
import { journeyDriver } from "./driver.js";
import { LiveDataError } from "./guard.js";
import { openCopy, type CopiedApp, type JourneySource } from "./copy.js";
import { Recorder, type ModelAccess } from "./recorded.js";
import { CALLS_FILE, CallRecorder, type CallsSummary } from "./calls.js";
import type { JourneyMode, JourneyModel } from "./play.js";
import { FAILURE_CHOICES, notPlayed, playInto, resultOf, type JourneyResult, type JourneysRun } from "./result.js";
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
  /** One journey by its name; with `spec`, the name `spec` is played as. */
  journey?: string;
  /** Only these journeys, by name; any the app does not have are left out. */
  journeys?: string[];
  version?: string;
  /** An app directory not yet published. */
  path?: string;
  /** One journey's YAML, played in place of the app's files: a journey the
   *  app's own code never holds, as a sealed claim's check keeps it
   *  (specs/EVAL_SPEC.md §6). The app's personas and fixtures still serve it. */
  spec?: string;
  mode: JourneyMode;
}

/** Read every journey of an app directory, or only `only` (one, which must
 *  exist), or those of `among` it has. */
export async function readJourneys(dir: string, only?: string, among?: readonly string[]): Promise<{ journeys: Journey[]; personas: Record<string, Persona> }> {
  return readFolder(dirFolder(join(dir, "journeys")), "app", { ...(only ? { only } : {}), ...(among ? { among } : {}) });
}

/** The name a `spec` journey plays as when the call names none. */
const SPEC_NAME = "journey";

/** A `spec` journey, read as a file of the app's `journeys/`: the app's
 *  folder (its personas, its fixtures) with this one journey in place of
 *  the app's own. */
export async function specJourney(dir: string, name: string, spec: string): Promise<{ journeys: Journey[]; personas: Record<string, Persona> }> {
  const own = dirFolder(join(dir, "journeys"));
  const file = `${name}.yaml`;
  const folder = {
    top: async () => [file, ...(await own.top()).filter((f) => !/\.ya?ml$/.test(f) || /^personas\.ya?ml$/.test(f))],
    read: async (rel: string) => (rel === file ? Buffer.from(spec, "utf8") : own.read(rel)),
  };
  return readFolder(folder, "app", { only: name });
}

/** The newest app made on a server, by when it was first published, never
 *  one strut ships (`strut/…`): in a fresh strut (specs/EVAL_SPEC.md §3),
 *  the one its work made. Undefined when there is none. */
export async function newestApp(source: Pick<JourneySource, "workspace">): Promise<string | undefined> {
  let best: { name: string; at: string } | undefined;
  for (const a of await source.workspace.listApps()) {
    if (a.name.startsWith("strut/")) continue;
    const at = (await source.workspace.getApp(a.name).catch(() => null))?.createdAt ?? "";
    if (!best || at > best.at) best = { name: a.name, at };
  }
  return best?.name;
}

/** A `spec` journey where no app was made: it stops at its first step,
 *  with nothing to open. A failure of the work, so the claim is refuted,
 *  never a play that says nothing. */
async function nothingMade(spec: string, name: string): Promise<JourneysRun> {
  const { journeys } = await readFolder(memoryFolder({ [`${name}.yaml`]: Buffer.from(spec, "utf8") }), "app", { only: name });
  const failed = { step: 1, verb: "open", expected: "an app made on this server", seen: "none: only the apps strut ships are here" };
  return { app: "", target: "app", results: journeys.map((j) => ({ ...resultOf(j), failed, choices: FAILURE_CHOICES })) };
}

/** Run an app's journeys, one after another, each on a copy of its own. */
export async function runJourneys(deps: RunJourneysDeps, input: RunJourneysInput, runId: string): Promise<JourneysRun> {
  const at = input.path ? undefined : await deps.source.apps.versionDir(input.app, input.version);
  const dir = input.path ?? at?.path;
  if (!dir) throw new Error(`no app "${input.app}"${input.version ? ` at ${input.version}` : ""} on this server`);
  const { journeys, personas } = input.spec ? await specJourney(dir, input.journey ?? SPEC_NAME, input.spec) : await readJourneys(dir, input.journey, input.journeys);
  const results: JourneyResult[] = [];
  for (const [i, j] of journeys.entries()) results.push(await runOne(deps, input, dir, withSelf(j, input.app), personas, `${runId}/journey-${i + 1}`, at?.version));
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

async function runOne(deps: RunJourneysDeps, input: RunJourneysInput, dir: string, j: Journey, personas: Record<string, Persona>, key: string, version?: string): Promise<JourneyResult> {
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
  const calls = new CallRecorder();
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
      calls,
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
    const kept = await keepCalls(rec, calls, { app: input.app, ...(version ? { version } : {}), journey: j, dir, cost: recorder.appCost });
    return { ...result, ...needsFullRun(), ...(kept ? { calls: kept } : {}), cost: result.cost + recorder.cost };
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

/** How long a play waits for answers still coming when it ends; a call
 *  answered later is left out of `calls.json`. */
export const CALLS_SETTLE_MS = 5_000;

/** The play's calls as `calls.json` beside its walkthrough (./calls.ts),
 *  each long value a file beside it; nothing when the page made none.
 *  Best-effort: it never changes the play's verdict. A call still being
 *  answered after `settleMs` is left out, and a file that cannot be
 *  written leaves the play with no calls, said in the log. */
export async function keepCalls(
  rec: Pick<Recording, "addFile">,
  calls: CallRecorder,
  o: { app: string; version?: string; journey: Journey; dir: string; cost?: number },
  settleMs = CALLS_SETTLE_MS,
): Promise<CallsSummary | undefined> {
  try {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([calls.settle(), new Promise<void>((r) => (timer = setTimeout(r, settleMs)))]).finally(() => clearTimeout(timer));
    if (!calls.calls.length) return undefined;
    const known = [JSON.stringify(o.journey), ...(await appTexts(o.dir))];
    const { calls: file, blobs } = calls.file({ app: o.app, ...(o.version ? { version: o.version } : {}), journey: o.journey.name, known, ...(o.cost !== undefined ? { cost: o.cost } : {}) });
    for (const [name, text] of Object.entries(blobs)) await rec.addFile(name, text);
    const url = await rec.addFile(CALLS_FILE, `${JSON.stringify(file, null, 2)}\n`);
    return { url, count: file.calls.length, bytes: file.calls.reduce((n, c) => n + c.bytes, 0), untraced: file.untraced };
  } catch (err) {
    console.warn(`[journeys] ${o.app}/${o.journey.name}: its calls were not kept:`, err instanceof Error ? err.message : err);
    return undefined;
  }
}

/** An app directory's own text files (its code, its manifest), where a
 *  value a page sends as it is (a workflow's name) is written. */
async function appTexts(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (at: string): Promise<void> => {
    for (const e of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const p = join(at, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && APP_TEXT.test(e.name)) {
        const s = await stat(p);
        if (s.size <= APP_TEXT_MAX) out.push(await readFile(p, "utf8"));
      }
    }
  };
  await walk(dir);
  return out;
}
const APP_TEXT = /\.(?:[cm]?[jt]sx?|json|ya?ml|html)$/;
const APP_TEXT_MAX = 5_000_000;

/** What journeys need of the claims layer (plans/journey-claims.md), on a
 *  server that has it (a graph workspace): createStrut's, built after the
 *  capability, so handed over as a getter. */
export interface JourneyClaimsDeps {
  /** Record apps' journeys as their claims (`reconcileAppClaims`). */
  reconcile(apps: ReadonlyArray<{ app: string; journeys: readonly AppJourneyClaim[]; publisher?: string }>): Promise<ClaimsReconcileOutcome[]>;
  /** Play an app's journeys as its claims' checks (`verifyApp`). */
  verify(app: string, opts: { mode: JourneyMode; journeys?: readonly string[]; job?: string; principal?: string }): Promise<AppVerifyResult>;
  /** An app's claims and their status (`appLedger`). */
  ledger(app: string): Promise<LedgerClaim[]>;
  /** A play of a NODE's journeys (plans/workspace-journey-claims.md): its
   *  journeys recorded as its claims (`reconcileNodeClaims`), then each
   *  result as its evidence (`recordNodePlay`). `error`: why they were not
   *  recorded; the claims are then as they stood. */
  recordNode(node: string, o: { journeys: readonly AppJourneyClaim[]; play: NodePlay }): Promise<{ claims: LedgerClaim[]; error?: string }>;
  /** A node's claims and their status (`nodeLedger`). */
  nodeLedger(node: string): Promise<LedgerClaim[]>;
}

/** A web run (`web`), and for a node the claims it is recorded as. */
export interface WebJourneysRun extends JourneysRun {
  /** The node it was played for, `<Type>/<name>`, when the call named one. */
  node?: string;
  /** Its journeys as its claims after this play, where this server keeps
   *  claims: each claim's status, its newest verdict and walkthrough. */
  claims?: JourneyClaimRow[];
  /** Why the play was not recorded, when the call named a node. */
  notRecorded?: string;
}

/** A node's journeys as its claims, as they stand (`journeys/claims`). */
export interface NodeJourneyClaims {
  /** `<Type>/<name>`. */
  node: string;
  journeys: JourneyClaimRow[];
}

/** One app's journeys as its claims: what "run the tests" and the claims
 *  card answer (plans/journey-claims.md). */
export interface AppJourneyClaims {
  app: string;
  /** The version they are about: the live one. */
  version?: string;
  journeys: JourneyClaimRow[];
}

/** What "run the tests" answers (`app/verify`, the `journeys` workflow). */
export interface JourneysVerified {
  mode: JourneyMode;
  /** The plays were recorded as evidence on the apps' claims; false where
   *  this server keeps no claims (a plain-files workspace). */
  recorded: boolean;
  /** Plays this call made that held, that stopped, and journeys not played
   *  (with why, on their row). */
  passed: number;
  failed: number;
  notPlayed: number;
  /** Dollars this call's plays cost. */
  cost: number;
  apps: AppJourneyClaims[];
}

/** `ctx.services.journeys`: what `app/journey` calls, built by createStrut
 *  over the server itself (`createJourneys`). */
export interface JourneysCapability {
  /** Play journeys of `app`; with no `app`, of the newest app here (`newestApp`). */
  run(input: Omit<RunJourneysInput, "app"> & { app?: string }, call: { runId: string; sink: ShotSink; model?: JourneyModel; principal?: string }): Promise<JourneysRun>;
  /** The apps with journeys, and their names (`listJourneys`). */
  list(o?: { apps?: string[]; journeys?: string[] }): Promise<Array<{ app: string; journeys: string[] }>>;
  /** Play a folder of WEB journeys against links (./web.ts): journeys of
   *  something that is not an app here, for the step that calls it. With
   *  `node`, they are that node's claims: recorded, each play their
   *  evidence, and the answer carries them (`claims`). */
  web(call: WebJourneysCall): Promise<WebJourneysRun>;
  /** Whether a folder of web journeys, handed over as files, reads — as
   *  `journeys/check` checks a directory. Nothing is played. */
  check(files: Record<string, Uint8Array>): Promise<WebFolderCheck>;
  /** Record apps' journeys as their claims (every app when none is named):
   *  at boot, after a publish, before a play. Empty where there are no claims. */
  record(apps?: readonly string[]): Promise<ClaimsReconcileOutcome[]>;
  /** RUN THE TESTS: record each app's journeys as its claims, play them (in
   *  `mode`, under the calling step's job), and answer each journey's claim
   *  with its status, verdict and walkthrough. Where there are no claims,
   *  play them and answer the same rows, recording nothing. */
  verify(q: { apps?: string[]; journeys?: string[]; mode: JourneyMode; model?: string }, step: StepContext<unknown>): Promise<JourneysVerified>;
  /** An app's journeys as its claims, as they stand: no play. Null where
   *  there are no claims. */
  claims(app: string): Promise<AppJourneyClaims | null>;
  /** A node's journeys as its claims, as they stand: no play. Null where
   *  there are no claims. */
  nodeClaims(node: { type: string; name: string }): Promise<NodeJourneyClaims | null>;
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
  /** The claims layer, where the server has one (plans/journey-claims.md). */
  claims?: () => JourneyClaimsDeps | null;
}): JourneysCapability {
  const browserOf = (what: string) => o.browser() ?? fail(`${what}: this server's browser is not strut's own (BrowserService), which journeys drive`);
  const claimsOf = () => o.claims?.() ?? null;
  /** Each app's live version's journeys, read for its claims. */
  const record = async (names?: readonly string[]): Promise<ClaimsReconcileOutcome[]> => {
    const claims = claimsOf();
    if (!claims) return [];
    const listed = await o.source.workspace.listApps();
    const apps: Array<{ app: string; journeys: AppJourneyClaim[]; publisher?: string }> = [];
    for (const a of listed) {
      if (names && !names.includes(a.name)) continue;
      const dir = (await o.source.apps.versionDir(a.name).catch(() => null))?.path;
      apps.push({ app: a.name, journeys: dir ? await journeyClaimLines(dir) : [], ...(a.publisher ? { publisher: a.publisher } : {}) });
    }
    return claims.reconcile(apps);
  };
  const capability: JourneysCapability = {
    list: (q) => listJourneys(o.source.apps, q),
    async web({ files, step, model, node, ...input }) {
      // A node's name is checked before anything is played.
      const name = node ? nodeSubjectName(node.type, node.name) : undefined;
      const { runId, ...deps } = webRunOf(step, input.mode, model);
      const run = await runWebJourneys({ browser: webBrowser(browserOf("journeys")), ...deps }, { ...input, folder: memoryFolder(files) }, runId);
      if (!name) return run;
      const claims = claimsOf();
      if (!claims) return { ...run, node: name, notRecorded: "this server keeps no claims (a plain-files workspace)" };
      const ctx = step as Ctx;
      const recorded = await claims.recordNode(name, {
        journeys: await folderClaimLines(memoryFolder(files)),
        play: {
          key: workflowOf(ctx),
          runId,
          version: nodeVersion(run.commits),
          ...(run.commits ? { commits: run.commits } : {}),
          mode: input.mode,
          ...(ctx.job ? { job: ctx.job } : {}),
          results: run.results.map((r) => ({ journey: r.journey, check: journeyCheckResult(r) })),
        },
      });
      return { ...run, node: name, claims: journeyRows(recorded.claims), ...(recorded.error ? { notRecorded: recorded.error } : {}) };
    },
    check: (files) => checkWebFolder(memoryFolder(files)),
    record,
    async verify(q, step) {
      const claims = claimsOf();
      const ctx = step as Ctx;
      const principal = ctx.principal ?? ctx.actor;
      const out: JourneysVerified = { mode: q.mode, recorded: !!claims, passed: 0, failed: 0, notPlayed: 0, cost: 0, apps: [] };
      for (const { app, journeys } of await listJourneys(o.source.apps, { ...(q.apps?.length ? { apps: q.apps } : {}), ...(q.journeys?.length ? { journeys: q.journeys } : {}) })) {
        if (!journeys.length) {
          out.apps.push({ app, journeys: [] });
          continue;
        }
        let rows: JourneyClaimRow[];
        let version: string | undefined;
        if (claims) {
          await record([app]);
          const r = await claims.verify(app, { mode: q.mode, journeys, ...(ctx.job ? { job: ctx.job } : {}), ...(principal ? { principal } : {}) });
          rows = journeyRows(r.claims).filter((x) => journeys.includes(x.journey));
          version = r.version;
          out.cost += r.costUsd;
        } else {
          const { runId, ...call } = webRunOf(step, q.mode, q.model);
          const run = await capability.run({ app, mode: q.mode, journeys }, { runId, ...call, ...(principal ? { principal } : {}) });
          rows = playedRows(run.results);
          out.cost += run.results.reduce((n, x) => n + x.cost, 0);
        }
        for (const x of rows) {
          if (x.notPlayed) out.notPlayed++;
          else if (x.played && x.status === "supported") out.passed++;
          else if (x.played && x.status === "refuted") out.failed++;
        }
        out.apps.push({ app, ...(version ? { version } : {}), journeys: rows });
      }
      return out;
    },
    async claims(app) {
      const claims = claimsOf();
      if (!claims) return null;
      const version = (await o.source.workspace.getApp(app).catch(() => null))?.version;
      return { app, ...(version ? { version } : {}), journeys: journeyRows(await claims.ledger(app)) };
    },
    async nodeClaims(node) {
      const claims = claimsOf();
      if (!claims) return null;
      const name = nodeSubjectName(node.type, node.name);
      return { node: name, journeys: journeyRows(await claims.nodeLedger(name)) };
    },
    async run({ app, ...input }, call) {
      const name = app ?? (await newestApp(o.source));
      if (!name) {
        if (input.spec) return nothingMade(input.spec, input.journey ?? SPEC_NAME);
        throw new Error("no app made on this server: name the app");
      }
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
        { ...input, app: name },
        call.runId,
      );
    },
  };
  return capability;
}

function fail(message: string): never {
  throw new Error(message);
}
