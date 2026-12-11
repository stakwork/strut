/**
 * The THROWAWAY STRUT a journey plays on (plans/app-journeys.md "How it
 * runs" 1): `createStrut` on a temp directory, holding what the journey
 * needs of the server it was asked on and nothing else — so nothing live is
 * touched, and the data is the same for every run.
 *
 * - The APPS it opens, each as its files are published there (the version
 *   under test, or a directory not yet published). strut's own (`strut/…`)
 *   are the copy's own seeds, as on every server.
 * - Their CLOSURE: every workflow their versions grant and the subflows
 *   those reach, at the versions the server runs (the release lock,
 *   ../apps/releases.ts `takeLock`), and the server's steps as they are now.
 * - The SEED: task types copied from the server (and the workflow each
 *   starts), the personas granted them; files and app state.
 * - Model calls through a `Recorder` (./recorded.ts). Pay, tasks, ledgers
 *   and app databases are the copy's own, gone with it — and so is its
 *   DATA ROOT (`ctx.dataRoot`, `STRUT_DATA_ROOT`), where steps keep data
 *   strut does not manage. A closure with a step that keeps data at a fixed
 *   path instead is refused before the copy is made (./guard.ts).
 *
 * Everything the copy is asked goes in process, as one of the personas.
 */
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AppsCapability } from "../apps/apps.js";
import { readBuildInfo } from "../apps/build.js";
import { takeLock } from "../apps/releases.js";
import { updateAppState } from "../apps/state.js";
import type { KitLocation } from "../apps/kit.js";
import type { Step, StepRegistry } from "../core.js";
import { walkSteps } from "../closure.js";
import { packagePrefixOf } from "../package-lookup.js";
import { baseType } from "../step-ref.js";
import { treeFiles, treeHash } from "../version.js";
import yaml from "js-yaml";
import { inProcessRequest } from "../auth.js";
import type { StrutFetch } from "../browser/service.js";
import type { Upstream, WorkspaceStore } from "../workspace.js";
import type { TaskTypeInput } from "../tasks/tasks.js";
import { pathInside } from "../links.js";
import { PERSONAS, type Journey, type Persona } from "./journey.js";
import type { Recorder } from "./recorded.js";
import { LiveDataError, liveDataFindings } from "./guard.js";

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

  const root = await mkdtemp(join(tmpdir(), "strut-journey-"));
  const { createStrut } = await import("../createStrut.js");
  const { WorkspaceManager } = await import("../workspace.js");
  const { MemoryRunStore } = await import("../store.js");
  const live = source.registry();
  let strut: { close(): Promise<void> } | undefined;
  try {
    const copy = await createStrut({
      workspace: new WorkspaceManager(join(root, "ws")),
      // The copy's data folder is also its steps' data root (ctx.dataRoot,
      // STRUT_DATA_ROOT): what a step keeps there is gone with the copy.
      dataDir: join(root, "data"),
      store: new MemoryRunStore(),
      // No secrets of the server's, nor its environment's: a model step in
      // full mode is handed the model keys alone (./recorded.ts).
      services: { secrets: { get: async () => undefined, git: async () => undefined } },
      registry: { ...live, ...o.recorder.wrap(live) },
      ...(source.kit ? { kit: source.kit } : {}),
      ...(source.webDist ? { webDist: source.webDist } : {}),
      serveUi: true,
      enableMcp: true,
      enableChat: false,
      scheduler: false,
      autoResume: false,
      wakeDelayMs: 0,
      packageIndexes: [],
      serve: false,
      servePoll: false,
      subscriptionPoll: false,
      claims: false,
      history: false,
      voice: false,
      stt: false,
      tts: false,
      job: false,
      orchestrator: false,
      builder: false,
      // Jamie only for a journey that reaches it: it is the copy's own seed,
      // as on every server (its assistant and jobs are the journey's to seed).
      ...(o.apps.some((a) => a.name === "strut/jamie" && !a.dir) || o.journey.apps.includes("strut/jamie") ? {} : { jamie: false as const }),
      knowledge: false,
      browserWorkflows: false,
      journeyWorkflows: false,
      mediaWorkflows: false,
    });
    strut = copy;
    const admin = personas["admin"]!.actor;
    const request = async (path: string, init: RequestInit = {}) =>
      copy.app.fetch(inProcessRequest(new Request(`http://journey.local${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } }), admin));
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await request(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await res.text();
      if (!res.ok) throw new Error(`journey copy: ${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    };

    // ── Workflows first: an app's grants must name ones that exist. Each is
    // published by the copy's admin, so a task type can start it where every
    // run needs someone to bill (STRUT_MOTHERSHIP_REQUIRED, which the copy
    // reads from the server's process). Model calls are still billed to the
    // person running the journey (./recorded.ts).
    for (const [name, version] of closure.workflows) {
      const yaml = await source.workspace.getWorkflowSource(name, version);
      await copy.workspace.publishWorkflowByContent(name, yaml, undefined, undefined, "journey", { actor: admin });
    }
    for (const [name, yaml] of closure.seedWorkflows) await copy.workspace.publishWorkflowByContent(name, yaml, undefined, undefined, "journey", { actor: admin });

    // ── The apps.
    for (const app of closure.apps) {
      const dir = join(root, "apps", app.name);
      await mkdir(dirname(dir), { recursive: true });
      // Not its `journeys/`: the runner reads them where they are, and
      // a journey naming an app the copy has not published yet would fail
      // this build (app/build checks journey files).
      const tests = join(app.from, "journeys");
      await cp(app.from, dir, { recursive: true, filter: (f) => f !== tests && !/(^|\/)(node_modules|\.state|\.usage|data\.db.*)$/.test(f) });
      const published = await copy.apps.publish(dir, app.name, {
        surface: "person",
        actor: admin,
        source: "seed",
        ...(app.upstream ? { upstream: app.upstream } : {}),
      });
      if (!published.ok) throw new Error(`journey copy: ${app.name} did not build: ${published.errors.join("; ")}`);
    }

    // ── Task types, from the server, and the personas they invite.
    const seed = o.journey.seed ?? {};
    for (const t of closure.taskTypes) {
      const name = String(t["name"]);
      await call("PUT", `/tasks/types/${encodeURIComponent(name)}`, typeInput(t));
      for (const p of Object.values(personas)) if (p.invited) await call("PUT", `/tasks/workers/${encodeURIComponent(p.actor)}/grants/${encodeURIComponent(name)}`, {});
    }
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
    if (seed.graph?.length) throw new Error("journey copy: seed.graph needs a graph, and a throwaway strut has none yet");

    return {
      fetch: async (req, actor) => copy.app.fetch(inProcessRequest(req, actor, actor === admin ? "full" : "member")),
      request,
      dataDir: copy.dataDir,
      persona: (name) => personas[name],
      async check(c) {
        if (c.workflow) {
          const r = await copy.run(c.workflow, c.input ?? {}, { actor: admin, principal: admin });
          if (r.status !== "success") throw new Error(`${c.workflow} ended ${r.status}${r.error ? `: ${r.error.message}` : ""}`);
          return r.output;
        }
        const r = (await call("POST", `/steps/${c.step}/run`, { config: c.config ?? {}, input: c.input ?? {} })) as { status?: string; output?: unknown; error?: unknown };
        if (r.status && r.status !== "success") throw new Error(`${c.step} failed: ${JSON.stringify(r.error).slice(0, 300)}`);
        return r.output;
      },
      async close() {
        await copy.close().catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await strut?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    throw err;
  }
}

/** What a journey's copy holds, read off the server. */
interface CopyClosure {
  /** Apps to publish in the copy, from these files. */
  apps: Array<{ name: string; from: string; upstream?: Upstream }>;
  /** Workflows at the versions the server runs (the release lock). */
  workflows: Map<string, string>;
  /** Custom steps the workflows reach: the server's, run as they are now. */
  steps: Set<string>;
  /** Task types as the server lists them, or as the journey writes them. */
  taskTypes: Array<Record<string, unknown>>;
  /** The journey's own workflows (`seed.workflows`), as written in its fixtures. */
  seedWorkflows: Map<string, string>;
}

async function closureOf(source: JourneySource, apps: CopiedApp[], journey: Journey, fixtures: string): Promise<CopyClosure> {
  const out: CopyClosure = { apps: [], workflows: new Map(), steps: new Set(), taskTypes: [], seedWorkflows: new Map() };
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
  const queued = new Set<string>();
  const queue: CopiedApp[] = [];
  const enqueue = (a: CopiedApp) => {
    if (a.name.startsWith("strut/") && !a.dir) return; // the copy's own seed
    if (queued.has(a.name)) return;
    queued.add(a.name);
    queue.push(a);
  };
  for (const app of apps) enqueue(app);
  for (const name of journey.apps) enqueue({ name });

  let installedCache: Set<string> | undefined;
  const installedApps = async (): Promise<ReadonlySet<string>> => {
    if (!installedCache) installedCache = new Set((await source.apps.list()).map((a) => a.name));
    return installedCache;
  };

  const collected: CopyClosure["apps"] = [];
  const depsOf = new Map<string, string[]>();
  while (queue.length) {
    const app = queue.shift()!;
    const from = app.dir ?? (await source.apps.versionDir(app.name, app.version))?.path;
    if (!from) throw new Error(`journey copy: no app "${app.name}"${app.version ? ` at ${app.version}` : ""} on this server`);
    const manifest = app.dir ? (await source.apps.getDir(app.dir)).manifest : (await source.apps.manifestOf(app.name, app.version))?.manifest;
    const upstream = (await source.workspace.getApp(app.name, app.version))?.upstream;
    await lockOf([...(manifest?.grants?.workflows ?? [])], app.name);
    const deps: string[] = [];
    for (const imp of await appImports(app.name, from, installedApps)) {
      if (imp.name === app.name) continue;
      deps.push(imp.name);
      enqueue({ name: imp.name, ...(imp.version ? { version: imp.version } : {}) });
    }
    depsOf.set(app.name, deps);
    collected.push({ name: app.name, from, ...(upstream ? { upstream } : {}) });
  }
  out.apps = orderApps(collected, depsOf);
  const wanted = journey.seed?.task_types ?? [];
  let types: Array<Record<string, unknown>> | undefined;
  for (const want of wanted) {
    let t: Record<string, unknown> | undefined;
    if (typeof want === "string") {
      if (!types) {
        const res = await source.request("/tasks/types");
        if (!res.ok) throw new Error(`journey copy: this server's task types could not be read (${res.status})`);
        types = ((await res.json()) as { types: Array<Record<string, unknown>> }).types;
      }
      t = types.find((x) => x["name"] === want);
      if (!t) throw new Error(`journey copy: no task type "${want}" on this server`);
    } else t = want;
    // The workflows it starts: the journey's own, or the server's.
    const starts = [t["standing"], t["round"], t["onGroupSubmit"]].flatMap((w) => (w && typeof w === "object" && "workflow" in w ? [String(w.workflow)] : []));
    await lockOf(starts.filter((w) => !out.seedWorkflows.has(w)));
    out.taskTypes.push(t);
  }
  return out;
}

const SOURCE_RE = /\.(tsx?|jsx?|mjs)$/;
const IMPORT_RE = /(?:(?:from|import)\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\))/g;

/** The installed apps `dir` imports: read off a fresh `dist/build.json`, or
 *  scanned from `src/` against the server's installed apps for an unbuilt or
 *  edited local directory. */
async function appImports(
  appName: string,
  dir: string,
  installedApps: () => Promise<ReadonlySet<string>>,
): Promise<Array<{ name: string; version?: string }>> {
  const built = await readBuildInfo(dir);
  if (built && built.hash === (await treeHash(dir))) {
    return built.imports.map((i) => ({ name: i.name, ...(i.pinned ? { version: i.version } : {}) }));
  }
  const installed = await installedApps();
  const seen = new Map<string, string | undefined>();
  for (const rel of await treeFiles(join(dir, "src")).catch(() => [] as string[])) {
    if (!SOURCE_RE.test(rel)) continue;
    const raw = await readFile(join(dir, "src", rel), "utf8");
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
      .replace(/(^|[^:\\])\/\/[^\n]*/g, (_m, lead: string) => lead);
    for (const m of stripped.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      const hit = matchInstalledApp(spec, appName, installed);
      if (hit && !seen.has(hit.name)) seen.set(hit.name, hit.version);
    }
  }
  return [...seen.entries()].map(([name, version]) => ({ name, ...(version ? { version } : {}) }));
}

/** Match an import specifier against installed app names using the same
 *  longest-prefix and package-local rules as `src/apps/build.ts`. */
function matchInstalledApp(spec: string, fromName: string, installed: ReadonlySet<string>): { name: string; version?: string } | null {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("@/") || /^https?:/i.test(spec)) return null;
  const segs = spec.split("/");
  const pkg = packagePrefixOf(fromName);
  for (let n = segs.length; n >= 1; n--) {
    const head = segs.slice(0, n).join("/");
    const m = /^(.+?)(?:@(v\d+))?$/.exec(head);
    if (!m) continue;
    const name = m[1]!;
    const version = m[2];
    if (pkg && !name.startsWith(`${pkg}/`) && installed.has(`${pkg}/${name}`)) {
      return { name: `${pkg}/${name}`, ...(version ? { version } : {}) };
    }
    if (installed.has(name)) {
      return { name, ...(version ? { version } : {}) };
    }
  }
  return null;
}

/** Order apps so each is published after every app in the set it imports. */
function orderApps(apps: CopyClosure["apps"], depsOf: ReadonlyMap<string, readonly string[]>): CopyClosure["apps"] {
  const names = new Set(apps.map((a) => a.name));
  const sorted: CopyClosure["apps"] = [];
  const placed = new Set<string>();
  for (let progress = true; progress; ) {
    progress = false;
    for (const app of apps) {
      if (placed.has(app.name)) continue;
      const deps = depsOf.get(app.name) ?? [];
      if (!deps.every((d) => !names.has(d) || placed.has(d))) continue;
      placed.add(app.name);
      sorted.push(app);
      progress = true;
    }
  }
  // Leave any cycle in place so `copy.apps.publish` reports it cleanly.
  for (const app of apps) if (!placed.has(app.name)) sorted.push(app);
  return sorted;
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

/** A type's fields the copy takes as the server has them. */
const COPIED = ["app", "answer", "title", "intro", "leaseSeconds", "withinHours", "enabled", "starter", "retake", "pick", "paySats", "payUnit", "payPer", "holdHours", "payOn", "limits", "copies", "attachments", "standing", "round", "onGroupSubmit", "check", "keep"] as const satisfies ReadonlyArray<keyof TaskTypeInput>;
/** The ones it sets itself: no tests (they are the server's), closed (only
 *  the personas it grants take tasks), no owner (the server's owners have no
 *  account in the copy, so its pay is the house's). */
const SET_HERE = ["tests", "open", "owner"] as const satisfies ReadonlyArray<keyof TaskTypeInput>;
/** Every field a type takes is copied or set here: a field added to
 *  `TaskTypeInput` and not here fails to compile, so the copy never drops a
 *  setting the app depends on (`keep`, `payPer` and `payUnit` were). */
type FieldsMissed = Exclude<keyof TaskTypeInput, (typeof COPIED)[number] | (typeof SET_HERE)[number]>;
const everyTypeField: [FieldsMissed] extends [never] ? true : FieldsMissed = true;
void everyTypeField;

/** A task type as the server lists it → what `PUT /tasks/types/:name` takes. */
function typeInput(t: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of COPIED) if (t[k] !== undefined) out[k] = t[k];
  out["tests"] = null;
  out["open"] = false;
  return out;
}
