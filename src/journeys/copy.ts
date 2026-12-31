/**
 * The THROWAWAY STRUT a journey plays on (plans/app-journeys.md "How it
 * runs" 1; the strut itself is ../throwaway.ts), holding what the journey
 * needs of the server it was asked on and nothing else — so nothing live is
 * touched, and the data is the same for every run.
 *
 * - The APPS it opens, each as its files are published there (the version
 *   under test, or a directory not yet published), and the apps they import
 *   (§3.4), each published before its importer. strut's own (`strut/…`) are
 *   the copy's own seeds, as on every server.
 * - Their CLOSURE: every workflow their versions grant and the subflows
 *   those reach, at the versions the server runs (the release lock,
 *   ../apps/releases.ts `takeLock`), and the server's steps as they are now.
 * - The PACKAGES it reaches (an app's steps or workers, a workflow's steps,
 *   one of a package's apps), each installed from the server's own release
 *   of it, and a graph of its own (a LadybugDB file) when one of them, or
 *   an app it publishes, keeps graph types: the server's graph is never the
 *   copy's.
 * - The SEED: each package's own setup, by its `provides.journey` steps
 *   (./package-seed.ts), with the kinds of work the journey names handed to
 *   the package that answers `human`; files and app state.
 * - Model calls through a `Recorder` (./recorded.ts). Pay, tasks, ledgers
 *   and app databases are the copy's own, gone with it — and so is its
 *   DATA ROOT (`ctx.dataRoot`, `STRUT_DATA_ROOT`), where steps keep data
 *   strut does not manage. A closure with a step that keeps data at a fixed
 *   path instead is refused before the copy is made (./guard.ts).
 *
 * Everything the copy is asked goes in process, as one of the personas.
 */
import { cp, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AppsCapability } from "../apps/apps.js";
import { readBuildInfo } from "../apps/build.js";
import { takeLock } from "../apps/releases.js";
import { updateAppState } from "../apps/state.js";
import type { KitLocation } from "../apps/kit.js";
import type { Step, StepRegistry } from "../core.js";
import { walkSteps } from "../closure.js";
import { baseType } from "../step-ref.js";
import yaml from "js-yaml";
import type { StrutFetch } from "../browser/service.js";
import { openThrowaway } from "../throwaway.js";
import type { Upstream, WorkspaceStore } from "../workspace.js";
import { pathInside } from "../links.js";
import { PERSONAS, type Journey, type Persona } from "./journey.js";
import type { Recorder } from "./recorded.js";
import { LiveDataError, liveDataFindings } from "./guard.js";
import { journeyRead, journeySeeded, type ProvidesJourney } from "./package-seed.js";
import type { ProvidesHuman } from "../human-provider.js";
import type { InstalledPackage } from "../packages/installed.js";

/** The server a journey is asked on, as the copy reads it. */
export interface JourneySource {
  workspace: WorkspaceStore;
  apps: AppsCapability;
  /** The server's steps now: core, lib, custom and packages'. */
  registry: () => StepRegistry;
  /** A request to the server itself, in process, as an admin. */
  request: (path: string, init?: RequestInit) => Promise<Response>;
  kit?: KitLocation;
  webDist?: string;
  /** The packages installed on the server: each release's files (in its
   *  package cache) and what it provides. Without it the copy installs none. */
  packages?: () => Promise<SourcePackage[]>;
  /** Run a package's step on the server as strut's own call, in its package
   *  (a `provides.journey.read`), answering its output. */
  runPackageStep?: (type: string, pkg: string, config: Record<string, unknown>) => Promise<unknown>;
}

/** The server's installed packages as the copy takes them: each release by
 *  its directory in the package cache (`dirOf` its digest). */
export function sourcePackages(installed: ReadonlyArray<Pick<InstalledPackage, "package" | "digest" | "graphTypes" | "provides">>, dirOf: (digest: string) => string): SourcePackage[] {
  return installed.flatMap((p) => {
    if (!p.digest) return [];
    const { human, journey } = p.provides ?? {};
    return [{ package: p.package, dir: dirOf(p.digest), ...(p.graphTypes?.length ? { graphTypes: true } : {}), ...(human || journey ? { provides: { ...(human ? { human } : {}), ...(journey ? { journey } : {}) } } : {}) }];
  });
}

/** A package installed on the server, as the copy installs it. */
export interface SourcePackage {
  package: string;
  /** Its release's files, read and hashed again by the copy's install. */
  dir: string;
  /** It keeps graph types: the copy then has a graph of its own. */
  graphTypes?: boolean;
  provides?: { human?: ProvidesHuman; journey?: ProvidesJourney };
}

/** An app to put in the copy: by name (its live version or `version`), or a directory. */
export interface CopiedApp {
  name: string;
  version?: string;
  dir?: string;
}

export interface JourneyCopy {
  /** strut's UI and API, as the browser asks them (`hostApp`). */
  fetch: StrutFetch;
  /** The admin's request to the copy, in process. */
  request(path: string, init?: RequestInit): Promise<Response>;
  /** A `check`: a step or workflow run on the copy as its admin. */
  check(c: { step?: string; workflow?: string; config?: Record<string, unknown>; input?: Record<string, unknown> }): Promise<unknown>;
  persona(name: string): Persona | undefined;
  dataDir: string;
  close(): Promise<void>;
}

/** How long a run a package's setup starts may take to wait for someone or end. */
const SETUP_RUN_MS = 30_000;

/** Make the copy for `journey`. `fixtures` is its `journeys/` directory. */
export async function openCopy(
  source: JourneySource,
  o: { journey: Journey; apps: CopiedApp[]; fixtures: string; recorder: Recorder; personas?: Record<string, Persona> },
): Promise<JourneyCopy> {
  const personas: Record<string, Persona> = { ...PERSONAS, ...o.personas };
  // ── What the copy will hold, read off the server BEFORE anything is made,
  // so the live-data guard refuses an unsafe closure up front (./guard.ts).
  const closure = await closureOf(source, o.apps, o.journey, o.fixtures);
  await guard(source, closure);

  const { runSingleStep } = await import("../run-step.js");
  const live = source.registry();
  const admin = personas["admin"]!.actor;
  // The workflows at the versions the server runs, then the journey's own.
  const workflows: Array<{ name: string; yaml: string }> = [];
  for (const [name, version] of closure.workflows) workflows.push({ name, yaml: await source.workspace.getWorkflowSource(name, version) });
  for (const [name, yaml] of closure.seedWorkflows) workflows.push({ name, yaml });
  // Model calls go through the recorder, and are still billed to the person
  // running the journey (./recorded.ts): the copy holds no secret, so a model
  // step in full mode is handed the model keys alone.
  const throwaway = await openThrowaway(
    {
      registry: { ...live, ...o.recorder.wrap(live) },
      admin,
      graph: closure.graphTypes || closure.packages.some((p) => p.graphTypes) || !!o.journey.seed?.graph,
      ...(source.kit ? { kit: source.kit } : {}),
      ...(source.webDist ? { webDist: source.webDist } : {}),
      label: "journey copy",
      // Jamie only for a journey that reaches it: it is the copy's own seed,
      // as on every server (its assistant and jobs are the journey's to seed).
      ...(o.apps.some((a) => a.name === "strut/jamie" && !a.dir) ? { on: ["jamie"] as const } : {}),
    },
    // Each package from the server's own release of it.
    {
      workflows,
      packages: closure.packages.map((p) => ({ ref: `file:${p.dir}`, package: p.package })),
      apps: closure.apps,
      ...(o.journey.seed?.graph ? { graph: o.journey.seed.graph } : {}),
    },
  );
  try {
    const copy = throwaway.strut;
    const { request, call } = throwaway;

    // ── Each package's own setup (./package-seed.ts): what the journey asks,
    // what its `read` found on the server, and the people it is for.
    const people = Object.fromEntries(Object.entries(personas).map(([name, p]) => [name, { actor: p.actor, invited: p.invited }]));
    for (const p of closure.packages) {
      const step = p.provides?.journey?.seed;
      const setup = closure.setups.get(p.package);
      if (!step || !setup) continue;
      const config = { ask: setup.ask, ...(setup.taskTypes ? { task_types: setup.taskTypes } : {}), ...(setup.data !== undefined ? { data: setup.data } : {}), people };
      const r = await runSingleStep(step, copy.getRegistry(), copy.services, { config, literalConfig: true, package: p.package });
      if (r.status !== "success") throw new Error(`journey copy: ${p.package} could not set itself up (${step}): ${r.error?.message ?? r.status}`);
      const seeded = journeySeeded.safeParse(r.output ?? {});
      if (!seeded.success) throw new Error(`journey copy: ${step} answered something that is not { start? } — ${seeded.error.issues.map((i) => `${i.path.join(".") || "answer"}: ${i.message}`).join("; ")}`);
      // The runs its setup needs going, started as the copy's admin; each waits for someone or ends first.
      for (const workflow of seeded.data.start ?? []) {
        const { runId } = (await call("POST", `/workflows/${encodeURIComponent(workflow)}/run`, { input: {} })) as { runId: string };
        const until = Date.now() + SETUP_RUN_MS;
        for (;;) {
          const summary = (await (await request(`/workflows/${encodeURIComponent(workflow)}/runs/${encodeURIComponent(runId)}`)).json().catch(() => ({}))) as { status?: string; error?: { message?: string } };
          if (summary.status === "waiting" || summary.status === "success") break;
          if (summary.status === "error" || summary.status === "cancelled") throw new Error(`journey copy: ${p.package}'s setup started ${workflow}, which ended ${summary.status}${summary.error?.message ? `: ${summary.error.message}` : ""}`);
          if (Date.now() > until) throw new Error(`journey copy: ${p.package}'s setup started ${workflow}, which did not wait for anyone or end within ${SETUP_RUN_MS / 1000} s`);
          await new Promise((res) => setTimeout(res, 100));
        }
      }
    }

    const seed = o.journey.seed ?? {};
    for (const [to, file] of Object.entries(seed.files ?? {})) {
      const at = pathInside(copy.dataDir, to);
      await mkdir(dirname(at), { recursive: true });
      await cp(pathInside(o.fixtures, file), at, { recursive: true });
    }
    for (const [app, byPersona] of Object.entries(seed.app_state ?? {})) {
      for (const [p, state] of Object.entries((byPersona ?? {}) as Record<string, Record<string, unknown>>)) {
        const who = personas[p];
        if (!who) throw new Error(`journey copy: seed.app_state names no persona "${p}"`);
        await updateAppState(copy.dataDir, app, who.actor, state);
      }
    }

    return {
      fetch: throwaway.fetch,
      request,
      dataDir: throwaway.dataDir,
      persona: (name) => personas[name],
      check: (c) => (c.workflow ? throwaway.run(c.workflow, c.input) : throwaway.step(c.step!, c.config, c.input)),
      close: throwaway.close,
    };
  } catch (err) {
    await throwaway.close();
    throw err;
  }
}

/** What a journey's copy holds, read off the server. */
interface CopyClosure {
  /** Apps to publish in the copy, from these files. */
  apps: Array<{ name: string; from: string; upstream?: Upstream }>;
  /** One of them declares graph types (`data.graph`): it builds only on a
   *  strut with a graph, so the copy has one of its own. */
  graphTypes: boolean;
  /** Workflows at the versions the server runs (the release lock). */
  workflows: Map<string, string>;
  /** Custom steps the workflows reach: the server's, run as they are now. */
  steps: Set<string>;
  /** Task types as the server lists them, or as the journey writes them. */
  /** The journey's own workflows (`seed.workflows`), as written in its fixtures. */
  seedWorkflows: Map<string, string>;
  /** The server's packages the journey reaches, installed in the copy. */
  packages: SourcePackage[];
  /** What each sets up: the journey's `seed.packages` entry, what its `read`
   *  answered on the server, and the task types it takes (the one that
   *  answers `human`). */
  setups: Map<string, { ask: Record<string, unknown>; data?: unknown; taskTypes?: unknown[] }>;
}

async function closureOf(source: JourneySource, apps: CopiedApp[], journey: Journey, fixtures: string): Promise<CopyClosure> {
  const out: CopyClosure = { apps: [], graphTypes: false, workflows: new Map(), steps: new Set(), seedWorkflows: new Map(), packages: [], setups: new Map() };
  /** The packages an app's work is (`worker:`). */
  const workers = new Set<string>();
  for (const [name, file] of Object.entries(journey.seed?.workflows ?? {})) {
    const text = await readFile(pathInside(fixtures, file), "utf8");
    out.seedWorkflows.set(name, text);
    const flow = yaml.load(text) as { steps?: Step[] } | undefined;
    walkSteps(Array.isArray(flow?.steps) ? flow.steps : [], (s) => void out.steps.add(baseType(s.type)));
  }
  const lockOf = async (grants: string[], app?: string) => {
    const lock = await takeLock({ grants: { workflows: grants } } as Parameters<typeof takeLock>[0], source.workspace, app);
    for (const [name, at] of Object.entries(lock.workflows)) if (!out.workflows.has(name)) out.workflows.set(name, at.version);
    for (const type of Object.keys(lock.steps)) out.steps.add(type);
  };
  // Each app after the apps it imports (§3.4): the copy builds an app against
  // the apps installed THERE, so what it compiles in is published first.
  const asked = new Map(apps.map((a) => [a.name, a]));
  const added = new Set<string>();
  const add = async (app: CopiedApp): Promise<void> => {
    if (app.name.startsWith("strut/") && !app.dir) return; // the copy's own seed
    if (added.has(app.name)) return;
    added.add(app.name);
    const from = app.dir ?? (await source.apps.versionDir(app.name, app.version))?.path;
    if (!from) throw new Error(`journey copy: no app "${app.name}"${app.version ? ` at ${app.version}` : ""} on this server`);
    const dir = app.dir ? await source.apps.getDir(app.dir) : undefined;
    const manifest = dir ? dir.manifest : (await source.apps.manifestOf(app.name, app.version))?.manifest;
    const upstream = (await source.workspace.getApp(app.name, app.version))?.upstream;
    await lockOf([...(manifest?.grants?.workflows ?? [])], app.name);
    // The steps its page calls, and the package its work is: what it reaches besides its workflows.
    for (const type of manifest?.grants?.steps ?? []) out.steps.add(baseType(type));
    if (manifest?.worker) workers.add(manifest.worker);
    if (manifest?.data?.graph) out.graphTypes = true;
    // What it compiles in, every level down: as built when it was published,
    // or, for a directory behind its sources, built first as app/build would.
    const built = dir?.stale ? await source.apps.build(dir.dir, { name: app.name }) : null;
    for (const imp of built?.ok ? built.imports : ((await readBuildInfo(from))?.imports ?? [])) {
      await add(asked.get(imp.name) ?? { name: imp.name, ...(imp.pinned ? { version: imp.version } : {}) });
    }
    out.apps.push({ name: app.name, from, ...(upstream ? { upstream } : {}) });
  };
  for (const app of apps) await add(app);

  // ── What its `check` steps run: a workflow the work made is the copy's to
  // run whether or not an app grants it. A package's comes with the package
  // (below); any other the server has, at the version it runs. One the
  // server lacks stays out: its check fails, as the work's.
  const installed = (await source.packages?.()) ?? [];
  const packaged = (name: string) => installed.some((p) => name.startsWith(`${p.package}/`));
  const checked = new Set<string>();
  for (const s of journey.steps) {
    // An app's check: a web journey's runs a command instead.
    if (s.verb !== "check" || "run" in s.arg) continue;
    if (s.arg.step) out.steps.add(baseType(s.arg.step));
    const w = s.arg.workflow;
    if (!w || out.workflows.has(w) || out.seedWorkflows.has(w)) continue;
    checked.add(w);
    if (!packaged(w) && (await source.workspace.getWorkflowMetadata(w).catch(() => null))) await lockOf([w]);
  }

  // ── The packages it reaches: an app's steps or work, a workflow's steps, one of its apps, a check's workflow.
  const reaches = (p: SourcePackage) => {
    const own = `${p.package}/`;
    return workers.has(p.package) || [...out.steps].some((t) => t.startsWith(own)) || out.apps.some((a) => a.name.startsWith(own)) || [...out.workflows.keys(), ...checked].some((w) => w.startsWith(own));
  };
  out.packages = installed.filter(reaches);
  const setupAsks = journey.seed?.packages ?? {};
  for (const name of Object.keys(setupAsks)) {
    const p = out.packages.find((x) => x.package === name);
    if (!p) throw new Error(`journey copy: seed.packages names ${name}, which nothing this journey opens reaches${installed.some((x) => x.package === name) ? "" : " (it is not installed on this server)"}`);
    if (!p.provides?.journey) throw new Error(`journey copy: seed.packages names ${name}, which sets up nothing for a journey (provides.journey)`);
  }
  // The task types go to the package that answers `human` when the journey
  // reaches it and it sets itself up: its kinds of work are its own.
  const wanted = journey.seed?.task_types ?? [];
  const provider = out.packages.find((p) => p.provides?.human && p.provides.journey);
  for (const p of out.packages) {
    const journeyOf = p.provides?.journey;
    if (!journeyOf) continue;
    const taskTypes = p === provider && wanted.length ? [...wanted] : undefined;
    const setup: { ask: Record<string, unknown>; data?: unknown; taskTypes?: unknown[] } = { ask: setupAsks[p.package] ?? {}, ...(taskTypes ? { taskTypes } : {}) };
    if (journeyOf.read) {
      if (!source.runPackageStep) throw new Error(`journey copy: ${p.package} reads its setup off the server, and this server runs no package's step for a journey`);
      const read = journeyRead.safeParse(await source.runPackageStep(journeyOf.read, p.package, { ask: setup.ask, ...(taskTypes ? { task_types: taskTypes } : {}) }));
      if (!read.success) throw new Error(`journey copy: ${journeyOf.read} answered something that is not { data?, workflows? } — ${read.error.issues.map((i) => `${i.path.join(".") || "answer"}: ${i.message}`).join("; ")}`);
      if (read.data.data !== undefined) setup.data = read.data.data;
      await lockOf((read.data.workflows ?? []).filter((w) => !out.seedWorkflows.has(w)));
    }
    out.setups.set(p.package, setup);
  }
  if (wanted.length && !provider) {
    throw new Error("journey copy: seed.task_types names kinds of work, and nothing this journey opens reaches a package that answers the human step and sets itself up for a journey (provides.human and provides.journey in its strut.yaml)");
  }
  return out;
}

/** Refuse a closure with a step that keeps data at a fixed path (./guard.ts).
 *  Only the server's custom steps are read: strut's own (core, lib) keep
 *  nothing outside strut, and their text is not code a person wrote here. */
async function guard(source: JourneySource, closure: CopyClosure): Promise<void> {
  const steps: Array<{ type: string; code: string }> = [];
  for (const type of closure.steps) {
    const src = await source.workspace.getStepSource(type).catch(() => null);
    if (src?.origin === "custom") steps.push({ type, code: src.code });
  }
  const workflows: Array<{ name: string; steps: Step[] }> = [];
  const read = (text: string) => (yaml.load(text) as { steps?: Step[] } | undefined)?.steps;
  for (const [name, version] of closure.workflows) {
    const steps = read(await source.workspace.getWorkflowSource(name, version));
    workflows.push({ name, steps: Array.isArray(steps) ? steps : [] });
  }
  for (const [name, text] of closure.seedWorkflows) {
    const steps = read(text);
    workflows.push({ name, steps: Array.isArray(steps) ? steps : [] });
  }
  const findings = await liveDataFindings({ steps, workflows });
  if (findings.length) throw new LiveDataError(findings);
}

