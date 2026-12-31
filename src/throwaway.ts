/**
 * A THROWAWAY STRUT (specs/EVAL_SPEC.md §3): `createStrut` on a temp
 * directory, holding the workflows, packages and apps it is handed and
 * nothing of the server's live data, asked in process as its admin, and
 * dropped whole. A journey plays on one (src/journeys/copy.ts), and so does
 * a case that starts fresh: its run is kept home (`runKept`) and its checks
 * run on the throwaway before it is dropped (src/trials.ts).
 *
 * - Its WORKSPACE is its own: plain files, or a LadybugDB file of its own
 *   (`graph`): a journey's copy has one when a package it installs keeps
 *   graph types, and a fresh sample always does. Never the server's graph,
 *   which is live data. With `pages` (a branch's wording) on a graph, the
 *   pages strut seeded from git are rewritten with them.
 * - Its DATA FOLDER is also its steps' data root (`ctx.dataRoot`,
 *   `STRUT_DATA_ROOT`): what a step keeps there is gone with it. Its runs
 *   are in memory.
 * - It holds no secret of the server's, nor of its environment's, except
 *   the model keys and gateway when `models` hands them over: a run that
 *   calls a model is billed as the server's own would be. A fresh case
 *   hands it test `secrets` of its own, and a `web`: the sites its runs'
 *   requests reach answered from fixtures (src/case-web.ts).
 * - Its STEPS are the caller's `registry`, which is the server's own steps
 *   run in this process: whoever opens one first refuses a step that keeps
 *   data at a fixed path (src/journeys/guard.ts), since that path is live.
 *   With `ownSteps` (a fresh case's), its workspace's own are layered over
 *   them: a step its work writes, and its packages' steps.
 * - Nothing runs in the background: no scheduler, resume, polls or package
 *   indexes, and every seeded feature (the orchestrator, the builder, jobs,
 *   Jamie, claims, voice) is off unless `on` names it.
 *
 * What it is handed is published in this order, each as its admin:
 * workflows (an app's grants must name ones that exist), packages, each
 * installed from its files (an install publishes the package's own apps),
 * then the other apps from their files, and last its starting data, nodes
 * and edges in its graph (src/graph-seed.ts).
 */
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inProcessRequest } from "./auth.js";
import type { KitLocation } from "./apps/kit.js";
import type { GraphBackend } from "./graph/backend.js";
import type { StrutFetch } from "./browser/service.js";
import type { RunEvent, RunResult, StepRegistry } from "./core.js";
import type { Strut, StrutRunOptions } from "./createStrut.js";
import type { Payer } from "./payments/payer.js";
import { httpCapability, secretsCapability, type SecretsCapability } from "./capabilities.js";
import { actorSecretStore, type ActorSecretStore } from "./actor-secrets.js";
import { seedGraph, type GraphSeed } from "./graph-seed.js";
import { MemorySecretStore } from "./secret-store.js";
import { fixtureWeb, type WebFixture } from "./case-web.js";
import { conceptFiles, hostConcepts, type ConceptFiles } from "./concept-seed.js";
import { jobRoot } from "./jobs.js";
import { MODEL_SECRET } from "./journeys/recorded.js";
import type { LlmAuth } from "./llm.js";
import { holdStep } from "./packages/fence.js";
import { importStepDef } from "./steps/registry.js";
import { registerStrutResolver } from "./strut-resolver.js";
import type { RunStore } from "./store.js";
import { membersOf, recordCaused, workDone, type RunRef } from "./work.js";
import type { Upstream, WorkspaceStore } from "./workspace.js";

/** The seeded features, each off in a throwaway unless `on` names it. */
const OFF = {
  claims: false,
  history: false,
  voice: false,
  stt: false,
  tts: false,
  job: false,
  orchestrator: false,
  builder: false,
  jamie: false,
  knowledge: false,
  browserWorkflows: false,
  journeyWorkflows: false,
  mediaWorkflows: false,
} as const;
export type ThrowawayFeature = keyof typeof OFF;

/** A fresh sample's strut (specs/EVAL_SPEC.md §3) runs what a server runs
 *  by default, but claims (they are kept home), page history and speech. */
export const FRESH_FEATURES: readonly ThrowawayFeature[] = ["job", "orchestrator", "builder", "jamie", "knowledge", "browserWorkflows", "journeyWorkflows", "mediaWorkflows"];

export interface ThrowawayOptions {
  /** The steps it runs. */
  registry: StepRegistry;
  /** The actor its admin requests are made as. */
  admin: string;
  /** A graph of its own (a LadybugDB file), for packages that keep graph types. */
  graph?: boolean;
  kit?: KitLocation;
  webDist?: string;
  /** Names it in errors and its temp folder: `journey copy` → `strut-journey-`. */
  label?: string;
  /** The seeded features it runs, as a server does by default (`jamie`); the rest are off. */
  on?: readonly ThrowawayFeature[];
  /** The server's model access, for runs there that call a model: its
   *  secrets answer the model keys alone (`MODEL_SECRET`), and its gateway. */
  models?: { secrets?: SecretsCapability; llmAuth?: LlmAuth };
  /** Concept pages its runs read in place of those strut ships, by name: a
   *  branch's changes (src/branches.ts `changes`), so a case run fresh on a
   *  branch reads the branch's wording. A page strut does not ship is new. */
  pages?: ReadonlyArray<{ name: string; docs: string }>;
  /** What its runs' web requests get, site by site (a fresh case's `start.web`). */
  web?: readonly WebFixture[];
  /** Secrets its runs read, by name: a fresh case's test values. Never a model key, which `models` answers. */
  secrets?: Readonly<Record<string, string>>;
  /** Its workspace's own steps over `registry` (createStrut's `ownSteps`):
   *  its work may write a step, and a package it installs brings its own. */
  ownSteps?: boolean;
  /** Secrets its `admin`, the person every run here is, holds as their own
   *  (a fresh case's `person.secrets`): read first by a run of theirs, and
   *  a package step's `secrets.own`. */
  ownSecrets?: Readonly<Record<string, string>>;
  /** Cards its `admin`, the test person, says yes to the moment they are
   *  made, as its admin (createStrut's `testPerson`): every one, or those of
   *  these step types (globs). Absent: each waits for a person, as on a server. */
  approves?: true | readonly string[];
}

export interface ThrowawayContents {
  /** Custom steps published into the throwaway workspace before workflows/apps.
   *  Loaded into a fresh shallow copy of `o.registry` so the caller's live
   *  registry and workspace are never mutated. */
  steps?: ReadonlyArray<{ name: string; code: string; description?: string }>;
  /** Published first, in order, at these sources. */
  workflows?: ReadonlyArray<{ name: string; yaml: string }>;
  /** Installed before the apps, each from a ref `package/install` takes
   *  (`file:<dir>`, a git URL); `package`, its name when known, keeps its
   *  apps from being published again below. */
  packages?: ReadonlyArray<{ ref: string; package?: string }>;
  /** Published from these files. One a package installed is left to it. */
  apps?: ReadonlyArray<{ name: string; from: string; upstream?: Upstream }>;
  /** Nodes and edges written into its graph last, once the packages that
   *  declare their types are in (src/graph-seed.ts). Needs `graph`. */
  graph?: GraphSeed;
}

export interface Throwaway {
  /** The throwaway strut itself. */
  strut: Strut;
  dataDir: string;
  /** A request to it, in process, as its admin. */
  request(path: string, init?: RequestInit): Promise<Response>;
  /** The same, its JSON answer; a status that is not ok throws. */
  call(method: string, path: string, body?: unknown): Promise<Record<string, unknown>>;
  /** Its UI and API as the browser asks them (`hostApp`): its admin with full access, anyone else as a member. */
  fetch: StrutFetch;
  /** A workflow run on it as its admin: the run's output; an end that is not success throws. */
  run(workflow: string, input?: Record<string, unknown>): Promise<unknown>;
  /** A step run on it as its admin: the step's output; a failure throws. */
  step(type: string, config?: Record<string, unknown>, input?: Record<string, unknown>): Promise<unknown>;
  /** Drop it: the strut, its graph and its folder. */
  close(): Promise<void>;
}

/** What a throwaway strut pays with: nothing. It reads its server's
 *  environment, wallet included, and a fresh sample's test person says yes
 *  to every card, a purchase's among them: no sat leaves for a throwaway. */
const PAYS_NOTHING: Payer = (() => {
  const refuse = async (): Promise<never> => {
    throw new Error("wallet_refused: a throwaway strut pays nothing");
  };
  return { provider: "sphinx", id: "throwaway", capsFee: true, minFeeMsat: () => 0, pay: refuse, status: refuse };
})();

/** Make a throwaway strut holding `contents`. On any failure nothing is left behind. */
export async function openThrowaway(o: ThrowawayOptions, contents: ThrowawayContents = {}): Promise<Throwaway> {
  const label = o.label ?? "throwaway strut";
  const root = await mkdtemp(join(tmpdir(), `strut-${label.split(" ")[0]}-`));
  const { createStrut } = await import("./createStrut.js");
  const { MemoryRunStore } = await import("./store.js");
  let strut: Strut | undefined;
  /** Its own graph, when it has one. */
  let graph: GraphBackend | undefined;
  const drop = async () => {
    await strut?.close().catch(() => undefined);
    await graph?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  };
  try {
    const packages = contents.packages ?? [];
    const ws = await workspaceOf(root, o.graph, (g) => (graph = g));
    let registry = o.registry;
    if (contents.steps?.length) {
      registerStrutResolver();
      const isolated: StepRegistry = { ...o.registry };
      for (const s of contents.steps) {
        const pub = await ws.publishStep(s.name, s.code, s.description, "candidate-fix");
        const mat = await ws.materializeStepVersion(s.name, pub.version);
        isolated[s.name] = holdStep(await importStepDef(mat.path));
      }
      registry = isolated;
    }
    const made = await createStrut<unknown>({
      workspace: ws,
      dataDir: join(root, "data"),
      store: new MemoryRunStore(),
      services: {
        // Strut's own capability over its own values, so a run with a
        // principal reads its person's first and a package step gets `own`.
        // No git token: a repository is cloned as no one.
        secrets: secretsCapability(
          { get: async (name: string) => (MODEL_SECRET.test(name) ? o.models?.secrets?.get(name) : o.secrets?.[name]) },
          { actors: await heldBy(o.admin, o.ownSecrets), gitSecret: () => undefined },
        ),
        ...(o.web?.length ? { http: fixtureWeb(o.web, httpCapability()) } : {}),
        ...(o.pages?.length ? { conceptFiles: pagesOver(conceptFiles(hostConcepts(undefined).sets), o.pages) } : {}),
      },
      ...(o.models?.llmAuth ? { llmAuth: o.models.llmAuth } : {}),
      registry,
      // The caller's registry holds the steps of the packages it installs,
      // unless its own are layered over it.
      ...(o.ownSteps ? { ownSteps: true } : packages.length ? { registryHoldsPackages: true } : {}),
      ...(o.approves ? { testPerson: { actor: o.admin, approves: o.approves } } : {}),
      // In container mode its runs' homes are its own, gone with it.
      ownHomes: true,
      payments: { payer: PAYS_NOTHING },
      ...(o.kit ? { kit: o.kit } : {}),
      ...(o.webDist ? { webDist: o.webDist } : {}),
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
      ...Object.fromEntries(Object.entries(OFF).filter(([f]) => !o.on?.includes(f as ThrowawayFeature))),
    });
    strut = made;
    const request = async (path: string, init: RequestInit = {}) =>
      made.app.fetch(inProcessRequest(new Request(`http://throwaway.local${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } }), o.admin));
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await request(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await res.text();
      if (!res.ok) throw new Error(`${label}: ${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    };

    // ── A branch's wording, on a graph: boot seeded strut's pages from git,
    // and a read finds the graph's page before the files (`pages`, above).
    // Written as the seed writes a page (a graph step refuses to change a
    // page from git): an upsert by name keeps its description and parents.
    if (graph && o.pages?.length) {
      for (const p of o.pages) await graph.nodes.write({ type: "Concept", data: { name: p.name, docs: p.docs } }, "upsert", { embed: "later" });
    }

    // ── Workflows first: an app's grants must name ones that exist. Each is
    // published by the admin, so a task type can start it where every run
    // needs someone to bill (STRUT_MOTHERSHIP_REQUIRED, read from this process).
    for (const w of contents.workflows ?? []) await made.workspace.publishWorkflowByContent(w.name, w.yaml, undefined, undefined, "journey", { actor: o.admin });

    // ── The packages, before the apps: an app on a package's work is checked
    // against it. An install publishes the package's own apps.
    for (const p of packages) await call("POST", "/packages/install", { ref: p.ref });
    const theirs = (name: string) => packages.some((p) => !!p.package && name.startsWith(`${p.package}/`));

    // ── The apps.
    for (const app of contents.apps ?? []) {
      if (theirs(app.name)) continue;
      const dir = join(root, "apps", app.name);
      await mkdir(dirname(dir), { recursive: true });
      // Not its `journeys/`: they are played from where they are, and one
      // naming an app not yet published here would fail this build
      // (app/build checks journey files).
      const tests = join(app.from, "journeys");
      await cp(app.from, dir, { recursive: true, filter: (f) => f !== tests && !/(^|\/)(node_modules|\.state|\.usage|data\.db.*)$/.test(f) });
      const published = await made.apps.publish(dir, app.name, {
        surface: "person",
        actor: o.admin,
        source: "seed",
        ...(app.upstream ? { upstream: app.upstream } : {}),
      });
      if (!published.ok) throw new Error(`${label}: ${app.name} did not build: ${published.errors.join("; ")}`);
    }

    // ── Its starting data, through the graph steps a run uses.
    if (contents.graph && (contents.graph.nodes.length || contents.graph.edges.length)) {
      if (!o.graph) throw new Error(`${label}: starting data needs a graph of its own (\`graph\`)`);
      await seedGraph(async (type, config) => {
        const r = (await call("POST", `/steps/${encodeURIComponent(type)}/run`, { config })) as { status?: string; output?: unknown; error?: unknown };
        if (r.status && r.status !== "success") throw new Error(`${type} failed: ${JSON.stringify(r.error).slice(0, 300)}`);
        return r.output;
      }, contents.graph);
    }

    return {
      strut: made,
      dataDir: made.dataDir,
      request,
      call,
      fetch: async (req, actor) => made.app.fetch(inProcessRequest(req, actor, actor === o.admin ? "full" : "member")),
      async run(workflow, input = {}) {
        const r = await made.run(workflow, input, { actor: o.admin, principal: o.admin });
        if (r.status !== "success") throw new Error(`${workflow} ended ${r.status}${r.error ? `: ${r.error.message}` : ""}`);
        return r.output;
      },
      async step(type, config = {}, input = {}) {
        const r = (await call("POST", `/steps/${type}/run`, { config, input })) as { status?: string; output?: unknown; error?: unknown };
        if (r.status && r.status !== "success") throw new Error(`${type} failed: ${JSON.stringify(r.error).slice(0, 300)}`);
        return r.output;
      },
      close: drop,
    };
  } catch (err) {
    await drop();
    throw err;
  }
}

/** An actor-secret store holding `values` as `actor`'s own. */
async function heldBy(actor: string, values: Readonly<Record<string, string>> = {}): Promise<ActorSecretStore> {
  const store = actorSecretStore(new MemorySecretStore());
  for (const [name, value] of Object.entries(values)) await store.set(actor, name, value);
  return store;
}

/** Its workspace: files, or a LadybugDB file of its own under `root`. */
async function workspaceOf(root: string, withGraph: boolean | undefined, opened: (g: GraphBackend) => void): Promise<WorkspaceStore> {
  const { WorkspaceManager } = await import("./workspace.js");
  if (!withGraph) return new WorkspaceManager(join(root, "ws"));
  // Lazily: the native addon loads only for a throwaway that needs a graph.
  const { openGraphBackend } = await import("./graph/backend.js");
  const { GraphWorkspaceStore } = await import("./graph/workspace-store.js");
  const { ladybugConfigFromEnv } = await import("./graph/wiring.js");
  const { appsRoot } = await import("./apps/files.js");
  const { bootEnv } = await import("./env.js");
  const cfg = { ...ladybugConfigFromEnv(bootEnv(), join(root, "graph")), path: join(root, "graph", "journey.lbug") };
  const backend = await openGraphBackend(cfg, { embeddings: false });
  opened(backend);
  return new GraphWorkspaceStore(backend, { materializeDir: join(root, "steps"), appsDir: appsRoot(join(root, "data")) });
}

/** What a run kept home needs of the server it is kept on. */
export interface Home {
  store: RunStore;
  dataDir: string;
  /** What a kept run that spends a job's budget here cost (`totals.cost`):
   *  the throwaway's jobs never heard of that job, so home's records it. */
  spent?(job: string, runId: string, usd: number): Promise<void>;
  /** Home's workflows: where a kept run's version of one is recorded, beside
   *  the active one, when home has the workflow but not that version. */
  workspace?: Pick<WorkspaceStore, "getWorkflowMetadata" | "getWorkflowHash" | "publishWorkflowByContent">;
}

/** How long `runKept` waits for the rest of a work once its first run ended. */
const WORK_WAIT_MS = 30 * 60_000;

/**
 * A run on a throwaway strut, KEPT HOME (specs/EVAL_SPEC.md §3): it runs
 * there as `o` says, and once its work is done (the run and every run it
 * caused, ended) each of those runs is copied into home's store under its
 * own workflow and id, with what caused it, and its job's directory into
 * home's jobs, without `node_modules`. Home then reads it as one of its own
 * runs: its verify pass, its trial's sample, and a budget's spend (each
 * top-level run's, as a run that settles here records it). The
 * throwaway's other data stays there and goes with it.
 */
export async function runKept(t: Throwaway, home: Home, workflow: string, input: unknown, o: StrutRunOptions<unknown>, kept: { branch?: string } = {}): Promise<RunResult> {
  const result = await t.strut.run(workflow, input, o);
  const root: RunRef = { workflow, runId: result.runId };
  const there = { store: t.strut.store, dataDir: t.dataDir };
  const until = Date.now() + WORK_WAIT_MS;
  let members = await membersOf(there.dataDir, root);
  for (let state = await workDone(there, members, root); !state.done; state = await workDone(there, members, root)) {
    if (Date.now() > until) throw new Error(`the run's work did not end within ${WORK_WAIT_MS / 60_000} minutes: ${state.why}`);
    await new Promise((r) => setTimeout(r, 1000));
    members = await membersOf(there.dataDir, root);
  }
  for (const m of members) {
    if (await home.store.getRunStart(m.workflow, m.runId)) throw new Error(`this server already has the run ${m.workflow}/${m.runId}`);
    await keepVersion(t, home, m.workflow, (await there.store.getRunStart(m.workflow, m.runId))?.workflowHash);
    // A run made for a branch says so here, as one run on it would: its
    // verdicts count on that branch (src/graph/claims.ts `evidenceOn`).
    const events: RunEvent[] = (await there.store.getRunEvents(m.workflow, m.runId)).map((e) => (kept.branch && e.type === "run.start" ? { ...e, branch: kept.branch } : e));
    for (const e of events) await home.store.append(m.workflow, m.runId, e);
    const was = await there.store.getRunSummary(m.workflow, m.runId);
    const summary = was && kept.branch ? { ...was, branch: kept.branch } : was;
    if (summary) await home.store.finalize(m.workflow, m.runId, summary);
    // Its recorded model calls (`RunTrial.record`) come home with it.
    for (const c of (await there.store.modelCalls?.(m.workflow, m.runId)) ?? []) await home.store.putModelCalls?.(m.workflow, m.runId, c.name, c.record);
    const start = events.find((e) => e.type === "run.start");
    if (start) await recordCaused(home.dataDir, m.workflow, start);
    const cost = summary?.totals?.cost;
    if (start?.budgetJob && !start.parentRunId && typeof cost === "number") await home.spent?.(start.budgetJob, m.runId, cost);
  }
  const job = o.job ? jobRoot(t.dataDir, o.job) : undefined;
  if (job && existsSync(job)) await cp(job, jobRoot(home.dataDir, o.job!), { recursive: true, filter: (f) => !/(^|\/)node_modules$/.test(f) });
  return result;
}

/** The version of `name` a kept run ran (`hash`, its `run.start.workflowHash`),
 *  recorded at home, not active, when home has the workflow but not that
 *  version: a fresh strut seeds its own `job` with its packages' grants, and
 *  a check's evidence is about the version the run ran, so without it the
 *  verdict had no version to be about. A workflow home lacks (the work's
 *  own) stays the throwaway's. */
async function keepVersion(t: Throwaway, home: Home, name: string, hash: string | undefined): Promise<void> {
  if (!hash || !home.workspace || !(await home.workspace.getWorkflowMetadata(name))) return;
  if (await versionWithHash(home.workspace, name, hash)) return;
  const at = await versionWithHash(t.strut.workspace, name, hash);
  if (!at) return;
  const yaml = await t.strut.workspace.getWorkflowSource(name, at);
  await home.workspace.publishWorkflowByContent(name, yaml, undefined, undefined, "trial", { activate: false, reactivateKnown: false });
}

async function versionWithHash(ws: Pick<WorkspaceStore, "getWorkflowMetadata" | "getWorkflowHash">, name: string, hash: string): Promise<string | undefined> {
  const meta = await ws.getWorkflowMetadata(name);
  for (const v of Object.keys(meta?.versions ?? {})) if ((await ws.getWorkflowHash(name, v)) === hash) return v;
  return undefined;
}

/** `pages` read in place of `shipped`'s, by name as a Concept's key is
 *  (case, spaces and punctuation ignored): a page strut ships keeps its
 *  place in the tree with the new wording; one it does not is new. */
export function pagesOver(shipped: ConceptFiles, pages: ReadonlyArray<{ name: string; docs: string }>): ConceptFiles {
  const keyOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const byKey = new Map(pages.map((p) => [keyOf(p.name), p]));
  return {
    async get(nameOrRef) {
      const page = await shipped.get(nameOrRef);
      const over = byKey.get(keyOf(page?.name ?? nameOrRef));
      if (!over) return page;
      return page ? { ...page, docs: over.docs } : { ref_id: `file:branch/${keyOf(over.name)}`, name: over.name, attributes: {}, docs: over.docs, parents: [], children: [] };
    },
  };
}
