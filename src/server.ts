// Default strut server — a thin wrapper over createStrut() that keeps
// workflows/steps in a graph by default (see src/graph/wiring.ts): Neo4j
// (NEO4J_* vars, localhost:7687 when unset), or with
// STRUT_WORKSPACE_BACKEND=ladybug one LadybugDB file under STRUT_WORKSPACE
// (plans/ladybug-backend.md — the desktop's backend, no daemon). Runs, chats
// and blobs stay under STRUT_WORKSPACE either way. Set
// STRUT_WORKSPACE_BACKEND=fs to boot with the filesystem-backed defaults
// instead (FileRunStore, workspace loaded from STRUT_WORKSPACE, registry
// built by scanning steps/) — no graph at all. STRUT_HOST_CONFIG names a
// JSON file with the host's delta for the workflows strut ships —
// `{ job?, orchestrator?, builder? }`, each `{ tools?, system? }` as createStrut
// takes it (`builder` also `peer: false` and `reach`), and `automation?: { workflow,
// approve?, grants? }` for the automation/* steps —
// for a host that runs this server rather than embedding createStrut (Peel
// writes it at launch).
//
// This file is the canonical "library usage" example: anything you
// see here, your own consumer code can do too. Pass your own
// `services`, your own in-code `registry`, your own store — and mount
// the returned `app` wherever you like (under another Hono router,
// behind Express, or just call `strut.listen(port)`).

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStrut, type Strut, type StrutOptions } from "./createStrut.js";
import { FileRunStore } from "./store.js";
import { FileChatStore } from "./chat-store.js";
import { FileSecretStore } from "./secret-store.js";
import { workspaceBackendFromEnv } from "./graph/wiring.js";
import { parseGraphReaders } from "./graph/scope.js";
import { bootEnv, scrubProcessEnv, scrubRequested } from "./env.js";
import { installLogTimestamps } from "./log-timestamps.js";
import { startModelCatalog } from "./llm.js";
import { applyMove } from "./moved.js";
import type { BuilderReach } from "./reach.js";

let strutInstance: Strut | null = null;

/** The Concepts this server seeds: what its host config says, and where that
 *  names no root, an organization's (`Organization`, with the dream that tends
 *  it on). `personal: true` names one, `organization: false` says there is
 *  none, and so does a strut that says it is one person's (`STRUT_SOLO`, the
 *  desktop package). Here and not in createStrut: a host that embeds strut
 *  gets a root only by asking for one. */
export function serverConcepts(said: StrutOptions["concepts"], solo: boolean): StrutOptions["concepts"] {
  if (said === false || said?.personal || said?.organization !== undefined || solo) return said;
  return { ...said, organization: true };
}

/** The host's delta for the shipped workflows, from the JSON file
 *  `STRUT_HOST_CONFIG` names: `{ job?, orchestrator?, builder? }`, each
 *  `{ tools?, approve?, system?, model? }` (and `peer: false` to close the
 *  builder to other struts — a file may only close one, never open one;
 *  and on `orchestrator`, `wake?` and `wakeMax?`, src/wake.ts),
 *  `automation?: { workflow, approve?, grants? }`, and `graphReaders?`, who
 *  may read which namespaces of the graph (src/graph/scope.ts), and
 *  `memory?: "graph"`, accepted and ignored (the memory is always the
 *  graph), and `concepts?: false | { personal?: boolean; organization?: boolean;
 *  claims?: boolean }`, the Concept pages seeded (`StrutOptions.concepts`;
 *  `serverConcepts` above fills in the root it does not name), and `assistant?: false
 *  | { title? }`, strut's own assistant app (`StrutOptions.assistant`), and
 *  `jamieConnect?: false`, Jamie offers no Connect because the host links
 *  Peel in its own settings (`StrutOptions.jamieConnect`; a key of its own,
 *  since an older strut takes `"jamie"` only as false), and
 *  `publicRuns?: { principal? }`, who pays for a stranger's run
 *  (`StrutOptions.publicRuns`, plans/paid-runs.md §6).
 *  Nothing when unset.
 *  A file that cannot be read or parsed fails the boot, rather than
 *  seeding the workflows without the host's tools. */
export function hostConfigFromEnv(env: NodeJS.ProcessEnv = bootEnv()): Pick<StrutOptions, "job" | "orchestrator" | "builder" | "automation" | "settings" | "graphReaders" | "concepts" | "jamie" | "jamieConnect" | "knowledge" | "earnings" | "publicRuns"> {
  const file = env["STRUT_HOST_CONFIG"];
  if (!file) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf-8"));
  } catch (err) {
    throw new Error(`STRUT_HOST_CONFIG: could not read ${file}: ${err instanceof Error ? err.message : err}`);
  }
  const out: Pick<StrutOptions, "job" | "orchestrator" | "builder" | "automation" | "settings" | "graphReaders" | "concepts" | "jamie" | "jamieConnect" | "knowledge" | "earnings" | "publicRuns"> = {};
  for (const key of ["job", "orchestrator", "builder"] as const) {
    const delta = (raw as Record<string, unknown> | null)?.[key];
    if (delta === undefined) continue;
    const { tools, approve, system, model, peer } = (delta ?? {}) as { tools?: unknown; approve?: unknown; system?: unknown; model?: unknown; peer?: unknown };
    if (
      (tools !== undefined && !(Array.isArray(tools) && tools.every((t) => typeof t === "string"))) ||
      (approve !== undefined && !(Array.isArray(approve) && approve.every((t) => typeof t === "string"))) ||
      (system !== undefined && typeof system !== "string") ||
      (model !== undefined && model !== null && typeof model !== "string") ||
      (peer !== undefined && peer !== false)
    ) {
      throw new Error(`STRUT_HOST_CONFIG: ${file}: "${key}" must be { tools?: string[], approve?: string[], system?: string, model?: string | null, peer?: false }`);
    }
    const reach = key === "builder" ? reachFromConfig((delta ?? {}) as Record<string, unknown>, file) : undefined;
    const wake = key === "orchestrator" ? wakeFromConfig((delta ?? {}) as Record<string, unknown>, file) : {};
    out[key] = {
      ...wake,
      ...(reach ? { reach } : {}),
      ...(tools ? { tools: tools as string[] } : {}),
      ...(approve ? { approve: approve as string[] } : {}),
      ...(system !== undefined ? { system: system as string } : {}),
      ...(peer === false ? { peer: false as const } : {}),
      ...(model !== undefined ? { model: model as string | null } : {}),
    };
  }
  const settings = (raw as Record<string, unknown> | null)?.["settings"];
  if (settings !== undefined && (!settings || typeof settings !== "object" || Array.isArray(settings))) throw new Error(`STRUT_HOST_CONFIG: ${file}: "settings" must be an object`);
  if (settings) out.settings = settings as Record<string, unknown>;
  const readers = (raw as Record<string, unknown> | null)?.["graphReaders"];
  if (readers !== undefined) out.graphReaders = parseGraphReaders(readers, `STRUT_HOST_CONFIG: ${file}: "graphReaders"`);
  // The memory is always the graph: an older config's `memory` is ignored.
  const memory = (raw as Record<string, unknown> | null)?.["memory"];
  if (memory !== undefined && memory !== "graph") console.warn(`STRUT_HOST_CONFIG: ${file}: "memory" is ignored; the memory is this server's graph`);
  const concepts = (raw as Record<string, unknown> | null)?.["concepts"];
  if (
    concepts !== undefined && concepts !== false &&
    !(concepts && typeof concepts === "object" && !Array.isArray(concepts) && Object.entries(concepts).every(([k, v]) => (k === "personal" || k === "organization" || k === "claims") && typeof v === "boolean"))
  ) throw new Error(`STRUT_HOST_CONFIG: ${file}: "concepts" must be false or { personal?: boolean, organization?: boolean, claims?: boolean }`);
  if (concepts !== undefined) out.concepts = concepts as StrutOptions["concepts"];
  const jamie = (raw as Record<string, unknown> | null)?.["jamie"];
  if (jamie !== undefined && jamie !== false) throw new Error(`STRUT_HOST_CONFIG: ${file}: "jamie" must be false`);
  if (jamie === false) out.jamie = false;
  const jamieConnect = (raw as Record<string, unknown> | null)?.["jamieConnect"];
  if (jamieConnect !== undefined && jamieConnect !== false) throw new Error(`STRUT_HOST_CONFIG: ${file}: "jamieConnect" must be false`);
  if (jamieConnect === false) out.jamieConnect = false;
  const publicRuns = (raw as Record<string, unknown> | null)?.["publicRuns"];
  if (publicRuns !== undefined) {
    const principal = (publicRuns as { principal?: unknown } | null)?.principal;
    if (
      !publicRuns || typeof publicRuns !== "object" || Array.isArray(publicRuns) ||
      Object.keys(publicRuns).some((k) => k !== "principal") ||
      (principal !== undefined && (typeof principal !== "string" || !principal.trim()))
    ) throw new Error(`STRUT_HOST_CONFIG: ${file}: "publicRuns" must be { principal?: string }`);
    out.publicRuns = principal !== undefined ? { principal: principal as string } : {};
  }
  const knowledge = (raw as Record<string, unknown> | null)?.["knowledge"];
  if (knowledge !== undefined && knowledge !== false) throw new Error(`STRUT_HOST_CONFIG: ${file}: "knowledge" must be false`);
  if (knowledge === false) out.knowledge = false;
  const earnings = (raw as Record<string, unknown> | null)?.["earnings"];
  if (earnings !== undefined && earnings !== false) throw new Error(`STRUT_HOST_CONFIG: ${file}: "earnings" must be false`);
  if (earnings === false) out.earnings = false;
  const workersApp = (raw as Record<string, unknown> | null)?.["workersApp"];
  if (workersApp !== undefined && workersApp !== false) throw new Error(`STRUT_HOST_CONFIG: ${file}: "workersApp" must be false`);
  // Strut ships no Workers app since 2026-12 (src/apps/workers-app.ts):
  // `"workersApp": false` is still taken, and changes nothing.
  const automation = (raw as Record<string, unknown> | null)?.["automation"];
  if (automation !== undefined) {
    const { workflow, approve, grants } = (automation ?? {}) as { workflow?: unknown; approve?: unknown; grants?: unknown };
    if (
      typeof workflow !== "string" || !workflow ||
      (approve !== undefined && typeof approve !== "string") ||
      (grants !== undefined && typeof grants !== "boolean")
    ) {
      throw new Error(`STRUT_HOST_CONFIG: ${file}: "automation" must be { workflow: string, approve?: string, grants?: boolean }`);
    }
    out.automation = {
      workflow,
      ...(approve !== undefined ? { approve: approve as string } : {}),
      ...(grants !== undefined ? { grants: grants as boolean } : {}),
    };
  }
  return out;
}

/** `orchestrator.wake` / `orchestrator.wakeMax` (src/wake.ts): whether strut
 *  wakes a conversation when its job ends, and how many wake turns in a row
 *  at most. A bad value fails the boot. */
function wakeFromConfig(orchestrator: Record<string, unknown>, file: string): { wake?: boolean; wakeMax?: number } {
  const { wake, wakeMax } = orchestrator;
  if (wake !== undefined && typeof wake !== "boolean") throw new Error(`STRUT_HOST_CONFIG: ${file}: "orchestrator.wake" must be true or false`);
  if (wakeMax !== undefined && !(typeof wakeMax === "number" && Number.isInteger(wakeMax) && wakeMax >= 0)) {
    throw new Error(`STRUT_HOST_CONFIG: ${file}: "orchestrator.wakeMax" must be a whole number of turns`);
  }
  return { ...(wake !== undefined ? { wake } : {}), ...(wakeMax !== undefined ? { wakeMax: wakeMax as number } : {}) };
}

/** `builder.reach` (src/reach.ts): `{ tools?, builtins?, secrets? }`, each a
 *  string list. A malformed one fails the boot, as any bad delta does —
 *  read as "no reach" it would lift the limit it was written to set. */
function reachFromConfig(builder: Record<string, unknown>, file: string): BuilderReach | undefined {
  const reach = builder["reach"];
  if (reach === undefined) return undefined;
  const lists = ["tools", "builtins", "secrets"] as const;
  const ok =
    !!reach && typeof reach === "object" && !Array.isArray(reach) &&
    Object.keys(reach).every((k) => (lists as readonly string[]).includes(k)) &&
    lists.every((k) => {
      const v = (reach as Record<string, unknown>)[k];
      return v === undefined || (Array.isArray(v) && v.every((t) => typeof t === "string"));
    });
  if (!ok) throw new Error(`STRUT_HOST_CONFIG: ${file}: "builder.reach" must be { tools?: string[], builtins?: string[], secrets?: string[] }`);
  return reach as BuilderReach;
}

/** Lazily build the default Strut instance. Kept lazy so importing this
 *  module doesn't kick off filesystem I/O at module-load time. */
async function getDefault(): Promise<Strut> {
  if (!strutInstance) {
    // STRUT_MOTHERSHIP=1 routes every LLM call through the stakgraph gateway
    // with a per-actor macaroon (src/mothership.ts); delegations arrive via
    // PUT /llm/delegations/:actor.
    const dataDir = bootEnv()["STRUT_WORKSPACE"] ?? "./workspace";
    // A folder copied from another host: point it at this one before
    // anything reads it (src/moved.ts).
    await applyMove(dataDir);
    // With STRUT_MOTHERSHIP_GRANTS_URL, `ctx.services.llm` too: model calls
    // for a machine outside strut, through a key the host makes for it. With
    // STRUT_MOTHERSHIP_PROVIDERS_URL, its `addProvider`: a provider added to
    // the host's gateway on an admin's yes (src/gateway-providers.ts).
    const mothership =
      bootEnv()["STRUT_MOTHERSHIP"] === "1"
        ? (await import("./mothership.js")).createMothership({
            dataDir,
            grantsUrl: bootEnv()["STRUT_MOTHERSHIP_GRANTS_URL"] || undefined,
            providersUrl: bootEnv()["STRUT_MOTHERSHIP_PROVIDERS_URL"] || undefined,
          })
        : null;
    const host = hostConfigFromEnv();
    const shared: Pick<StrutOptions, "llmAuth" | "services" | "publicUrl" | "eventsSink" | "job" | "orchestrator" | "builder" | "automation" | "graphReaders" | "concepts"> = {
      ...(mothership ? { llmAuth: mothership.llmAuth } : {}),
      ...(mothership?.grants ? { services: { llm: mothership.grants } } : {}),
      // Where a caller outside the UI (the MCP door) is told this server
      // is; else each request's own origin.
      ...(bootEnv()["STRUT_PUBLIC_URL"] ? { publicUrl: bootEnv()["STRUT_PUBLIC_URL"] } : {}),
      // Where every run's events are POSTed, the envelope only (src/events-sink.ts).
      ...(bootEnv()["STRUT_EVENTS_SINK"] ? { eventsSink: { url: bootEnv()["STRUT_EVENTS_SINK"]! } } : {}),
      // The host's delta for the shipped workflows (STRUT_HOST_CONFIG).
      ...host,
      concepts: serverConcepts(host.concepts, bootEnv()["STRUT_SOLO"] === "1"),
    };
    // dataDir keeps its file default (STRUT_WORKSPACE / ./workspace) on a
    // graph workspace: runs, chats, secrets, artifacts, cassettes, and the
    // materialized custom steps stay local. Explicit file stores, since a
    // non-file workspace would otherwise default to memory.
    const fileStores = () => ({
      dataDir,
      store: new FileRunStore(dataDir),
      chatStore: new FileChatStore(dataDir),
      secretStore: new FileSecretStore(dataDir),
    });
    const kind = workspaceBackendFromEnv();
    if (kind === "ladybug") {
      const { ladybugWorkspaceFromEnv } = await import("./graph/wiring.js");
      const { backend, workspace, imported } = await ladybugWorkspaceFromEnv(bootEnv(), { dataDir });
      if (imported.status === "failed") {
        // The flip to the file happens only once the import succeeds
        // (plans/ladybug-backend.md §7.1): until then the filesystem
        // workspace, every file where it was, is what this server serves.
        console.error(
          `[graph] the filesystem workspace under ${dataDir} could not be imported into ${backend.cfg.path}: ${imported.error}\n` +
            `[graph] booting on the filesystem workspace instead (nothing was moved); the import runs again at the next boot`,
        );
        await backend.close();
        strutInstance = await createStrut(shared);
      } else {
        strutInstance = await createStrut({ workspace, graph: backend, ...fileStores(), ...shared });
      }
    } else if (kind === "neo4j") {
      const { graphWorkspaceFromEnv } = await import("./graph/wiring.js");
      const { backend, workspace } = await graphWorkspaceFromEnv(bootEnv(), { dataDir });
      strutInstance = await createStrut({ workspace, graph: backend, ...fileStores(), ...shared });
    } else {
      strutInstance = await createStrut(shared);
    }
    mothership?.mount(strutInstance);
  }
  return strutInstance;
}

/** The default strut's `markCleanStop`, for a stop handler (this file's,
 *  scripts/desktop.js's): its runs resume as a planned restart. A no-op
 *  before the strut is made. */
export function markCleanStop(): void {
  strutInstance?.markCleanStop();
}

/**
 * Hono app for the default strut. Returns the same
 * instance on repeated calls. Most code should call `createStrut()`
 * directly and mount `strut.app` — this helper exists for ergonomic
 * scripting and backwards compatibility.
 */
export async function getApp() {
  return (await getDefault()).app;
}

/**
 * Boot the default strut server on `port` (defaults to
 * `STRUT_PORT` or `3000`). Equivalent to:
 *
 * ```ts
 * const strut = await createStrut();
 * await strut.listen(port);
 * ```
 */
export async function startServer(port?: number, host?: string): Promise<number> {
  // Prefix every server console log with an ISO 8601 UTC timestamp (and add
  // `timestamp` to structured JSON lines like `{"event":"ready",...}`).
  installLogTimestamps();
  // The default server holds the deployment's keys in its env (src/env.ts):
  // take the boot snapshot and empty process.env before anything else runs,
  // so a step — or a child it spawns with process.env — finds nothing there.
  // Every read of strut's own goes through bootEnv(). STRUT_ENV_SCRUB=0 keeps
  // the env as it is. A host that embeds createStrut decides for itself.
  if (scrubRequested()) {
    const gone = scrubProcessEnv();
    if (gone.length) console.log(`[env] ${gone.length} variable(s) taken out of process.env (kept in the boot snapshot): ${gone.join(", ")}`);
  }
  const strut = await getDefault();
  // Prices, windows and output caps from bifrost's datasheet (llm.ts);
  // detached, so a slow or failed fetch never holds the boot.
  void startModelCatalog(strut.dataDir);
  return strut.listen(port, host);
}

/** True only when THIS file is the process entry — `tsx src/server.ts`,
 *  `node build/server.js`, or a symlink to either — decided by comparing
 *  the entry's canonical path with this module's own. A name check
 *  (`endsWith("server.js")`) once booted the default server inside any HOST
 *  whose own entry was called `server.js` and imported the barrel, before
 *  the host's createStrut() ran (EADDRINUSE on :3000, or worse, a healthy
 *  container serving the wrong strut).
 *
 *  pm2 runs a script through its own wrapper, so there `argv[1]` is pm2's
 *  file and the script it runs is `pm_exec_path` in the env: that is
 *  compared the same way. A host run by pm2 has its own entry there, so it
 *  still never boots a second server; and the default server takes
 *  `pm_exec_path` out of process.env with the rest (src/env.ts, unless
 *  STRUT_ENV_SCRUB=0), so a child it spawns does not inherit it. */
function isMainModule(): boolean {
  const canonical = (p: string) => {
    const abs = path.resolve(p);
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  };
  const self = canonical(fileURLToPath(import.meta.url));
  return [process.argv[1], bootEnv()["pm_exec_path"]].some((entry) => !!entry && canonical(entry) === self);
}

if (isMainModule()) {
  // A stop (a container's SIGTERM) is recorded as a clean one, so the next
  // boot does not count the runs it cut off as a crash loop (§5.3), then
  // closes the Ladybug graph: a process that exits with it open leaves a
  // WAL, which names this host's extension paths (src/move/archive.ts
  // `checkpointGraph`) and costs an FTS rebuild. desktop.js does the same
  // for the desktop package.
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, () => {
      markCleanStop();
      setTimeout(() => process.exit(0), 1500).unref();
      // Lazy: the addon is loaded only on the ladybug backend.
      void import("./graph/ladybug/db.js")
        .then((m) => m.closeAllLadybug())
        .catch((err: unknown) => console.error("[graph] closing the graph failed:", err))
        .finally(() => process.exit(0));
    });
  }
  startServer();
}
