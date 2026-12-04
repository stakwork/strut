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
 *   and app databases are the copy's own, gone with it.
 *
 * Everything the copy is asked goes in process, as one of the personas.
 */
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AppsCapability } from "../apps/apps.js";
import { takeLock } from "../apps/releases.js";
import { updateAppState } from "../apps/state.js";
import type { KitLocation } from "../apps/kit.js";
import type { StepRegistry } from "../core.js";
import { inProcessRequest } from "../auth.js";
import type { StrutFetch } from "../browser/service.js";
import type { WorkspaceStore } from "../workspace.js";
import { pathInside } from "../links.js";
import { PERSONAS, type Journey, type Persona } from "./journey.js";
import type { Recorder } from "./recorded.js";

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
  const root = await mkdtemp(join(tmpdir(), "strut-journey-"));
  const { createStrut } = await import("../createStrut.js");
  const { WorkspaceManager } = await import("../workspace.js");
  const { MemoryRunStore } = await import("../store.js");
  const personas: Record<string, Persona> = { ...PERSONAS, ...o.personas };
  const live = source.registry();
  let strut: { close(): Promise<void> } | undefined;
  try {
    const copy = await createStrut({
      workspace: new WorkspaceManager(join(root, "ws")),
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
      jamie: false,
      knowledge: false,
      browserWorkflows: false,
      privacyWorkflows: false,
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

    // ── Workflows first: an app's grants must name ones that exist.
    const copied = new Set<string>();
    const copyWorkflows = async (grants: string[], app?: string) => {
      const lock = await takeLock({ grants: { workflows: grants } } as Parameters<typeof takeLock>[0], source.workspace, app);
      for (const [name, at] of Object.entries(lock.workflows)) {
        if (copied.has(name)) continue;
        copied.add(name);
        const yaml = await source.workspace.getWorkflowSource(name, at.version);
        await copy.workspace.publishWorkflowByContent(name, yaml, undefined, undefined, "journey");
      }
    };

    // ── The apps.
    for (const app of o.apps) {
      if (app.name.startsWith("strut/") && !app.dir) continue; // the copy's own seed
      const from = app.dir ?? (await source.apps.versionDir(app.name, app.version))?.path;
      if (!from) throw new Error(`journey copy: no app "${app.name}"${app.version ? ` at ${app.version}` : ""} on this server`);
      const manifest = app.dir ? (await source.apps.getDir(app.dir)).manifest : (await source.apps.manifestOf(app.name, app.version))?.manifest;
      await copyWorkflows([...(manifest?.grants?.workflows ?? [])], app.name);
      const dir = join(root, "apps", app.name);
      await mkdir(dirname(dir), { recursive: true });
      await cp(from, dir, { recursive: true, filter: (f) => !/(^|\/)(node_modules|\.state|\.usage|data\.db.*)$/.test(f) });
      const published = await copy.apps.publish(dir, app.name, { surface: "person", actor: admin, source: "seed" });
      if (!published.ok) throw new Error(`journey copy: ${app.name} did not build: ${published.errors.join("; ")}`);
    }

    // ── Task types, from the server, and the personas they invite.
    const seed = o.journey.seed ?? {};
    if (seed.task_types?.length) {
      const res = await source.request("/tasks/types");
      if (!res.ok) throw new Error(`journey copy: this server's task types could not be read (${res.status})`);
      const { types } = (await res.json()) as { types: Array<Record<string, unknown>> };
      for (const name of seed.task_types) {
        const t = types.find((x) => x["name"] === name);
        if (!t) throw new Error(`journey copy: no task type "${name}" on this server`);
        const starts = [t["standing"], t["round"], t["onGroupSubmit"]].flatMap((w) => (w && typeof w === "object" && "workflow" in w ? [String(w.workflow)] : []));
        await copyWorkflows(starts);
        await call("PUT", `/tasks/types/${encodeURIComponent(name)}`, typeInput(t));
        for (const p of Object.values(personas)) if (p.invited) await call("PUT", `/tasks/workers/${encodeURIComponent(p.actor)}/grants/${encodeURIComponent(name)}`, {});
      }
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
      fetch: async (req, actor) => copy.app.fetch(inProcessRequest(req, actor)),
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

/** A task type as the server lists it → what `PUT /tasks/types/:name` takes. */
function typeInput(t: Record<string, unknown>): Record<string, unknown> {
  const keys = ["app", "answer", "title", "intro", "leaseSeconds", "withinHours", "enabled", "open", "starter", "retake", "pick", "paySats", "holdHours", "payOn", "limits", "tests", "copies", "attachments", "standing", "round", "onGroupSubmit", "check"];
  const out: Record<string, unknown> = {};
  for (const k of keys) if (t[k] !== undefined) out[k] = t[k];
  // Pay is counted in the copy alone; its tests are the server's, not here.
  out["tests"] = null;
  out["open"] = false;
  return out;
}
