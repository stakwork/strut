/**
 * CLEARING A LOAD TEST'S PEOPLE (plans/scale-tests.md item 4, ruling 6):
 * what `DELETE /tests/:id` runs over the test's people before the test is
 * forgotten. Each STORE strut keeps by person is one entry of `stores`,
 * which createStrut fills from what it holds (docs/security.md "Load tests"
 * lists them); each deletes what those people did and nothing of anyone
 * else's, and answers how many records went. Every store may run twice: a
 * DELETE that failed part-way is sent again.
 *
 * A PACKAGE's own data is its own to clear (ruling 7): each installed
 * package whose manifest names `provides.cleanup` has that step called with
 * `{ people }`; the others are `kept`, so the answer says whose data may
 * still hold them.
 */
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { RunStore } from "./store.js";
import type { GraphBackend } from "./graph/backend.js";
import { actorSegment, APP_NAMESPACE, type SessionInfo } from "./session-store.js";
import { appStateFile } from "./apps/state.js";
import { PERSON_TYPE } from "./graph/seed-types.js";

/** One store strut keeps by person: deletes what `people` did there. */
export type StoreClear = (people: readonly string[]) => Promise<number>;

export interface CleanupDeps {
  /** By the store's name (what the answer's `cleared` counts it under). */
  stores: Record<string, StoreClear>;
  /** The packages installed here, and each one's cleanup step. */
  packages(): Promise<Array<{ package: string; cleanup?: string }>>;
  /** Run a package's step as strut's own call. */
  runPackageStep(type: string, pkg: string, config: Record<string, unknown>): Promise<unknown>;
}

export interface Cleared {
  /** Records removed, by store; a package's under `package:<name>` when its
   *  step answered a count (`{ cleared: n }`), else 1 for a step that ran. */
  cleared: Record<string, number>;
  /** Installed packages that name no cleanup step: their data is kept. */
  kept: string[];
  /** Stores and packages whose clearing failed: the test is kept, so the
   *  DELETE may be sent again. */
  failed?: Array<{ store?: string; package?: string; error: string; running?: true }>;
}

/** A store's runs still going: cancelled, and not cleared this time. The
 *  DELETE answers 409 (try again once they ended), not a failure. */
export class StillRunning extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StillRunning";
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Clear `people` from every store, then from each package that says how. */
export async function clearTestPeople(people: readonly string[], deps: CleanupDeps): Promise<Cleared> {
  const cleared: Record<string, number> = {};
  const failed: NonNullable<Cleared["failed"]> = [];
  const kept: string[] = [];
  if (!people.length) return { cleared, kept };
  // One store after another: a store's rows may name another's (a run's
  // files, then the run), and a load test's DELETE is never in a hurry.
  for (const [store, clear] of Object.entries(deps.stores)) {
    try {
      cleared[store] = await clear(people);
    } catch (err) {
      failed.push({ store, error: message(err), ...(err instanceof StillRunning ? { running: true as const } : {}) });
    }
  }
  let packages: Array<{ package: string; cleanup?: string }> = [];
  try {
    packages = await deps.packages();
  } catch (err) {
    failed.push({ store: "packages", error: message(err) });
  }
  for (const p of packages) {
    if (!p.cleanup) {
      kept.push(p.package);
      continue;
    }
    try {
      const out = (await deps.runPackageStep(p.cleanup, p.package, { people: [...people] })) as { cleared?: unknown } | undefined;
      cleared[`package:${p.package}`] = typeof out?.cleared === "number" ? out.cleared : 1;
    } catch (err) {
      failed.push({ package: p.package, error: message(err) });
    }
  }
  kept.sort();
  return { cleared, kept, ...(failed.length ? { failed } : {}) };
}

// ── The stores, as createStrut hands them over ───────────────────────────


/** The runs `people` launched, under every run-store key (`keys`): each
 *  one's record, and its files beside it — artifacts, their index, its git
 *  worktree, its causes and its parked state. `keepArtifacts`: a test's
 *  replay keeps `artifacts/<runId>/` and their index, so its pair can be
 *  judged again (plans/job-evals.md item 5). A run still going is
 *  cancelled and refused this time (`StillRunning`, a 409): the DELETE is
 *  sent again once it ended. */
export function runsOf(deps: {
  store: RunStore;
  dataDir: string;
  keys: () => Promise<string[]>;
  /** A live run's controller, to cancel it. */
  live: (workflow: string, runId: string) => { cancel(): void } | undefined;
  unpark: (workflow: string, runId: string) => Promise<void>;
  keepArtifacts?: boolean;
}): StoreClear {
  return async (people) => {
    const who = new Set(people);
    let n = 0;
    const going: string[] = [];
    for (const key of await deps.keys()) {
      for (const runId of await deps.store.listRuns(key)) {
        const summary = await deps.store.getRunSummary(key, runId);
        const actor = summary?.actor ?? ((await deps.store.getRunStart(key, runId)) as { actor?: string } | null)?.actor;
        if (!actor || !who.has(actor)) continue;
        const live = deps.live(key, runId);
        if (live) {
          live.cancel();
          going.push(`${key}/${runId}`);
          continue;
        }
        await deps.store.deleteRun(key, runId);
        await deps.unpark(key, runId).catch(() => undefined);
        const artifacts = deps.keepArtifacts ? [] : [join(deps.dataDir, "artifacts", runId), join(deps.dataDir, "artifacts-index", `${runId}.jsonl`)];
        for (const path of [...artifacts, join(deps.dataDir, "worktrees", runId), join(deps.dataDir, "works", `${encodeURIComponent(runId)}.jsonl`)]) {
          await rm(path, { recursive: true, force: true });
        }
        n++;
      }
    }
    if (going.length) throw new StillRunning(`${going.length} run(s) were still going and are cancelled: ${going.slice(0, 5).join(", ")} — send the DELETE again once they end`);
    return n;
  };
}

/** Is this agent session one of `people`'s: their own (`<actor>`,
 *  `<actor>/…`), theirs inside an app (`app/<name>/<actor>/…`), or one
 *  they started? */
export function sessionOfPeople(s: Pick<SessionInfo, "id" | "createdBy">, people: ReadonlySet<string>): boolean {
  if (s.createdBy && people.has(s.createdBy)) return true;
  for (const p of people) {
    if (s.id === p || s.id.startsWith(`${p}/`)) return true;
    if (s.id.startsWith(APP_NAMESPACE) && s.id.slice(APP_NAMESPACE.length).split("/")[1] === actorSegment(p)) return true;
  }
  return false;
}

/** Each app's state for each of `people` (`<app>/.state/<sha256(actor)>.json`). */
export function appStateOf(deps: { dataDir: string; apps: () => Promise<string[]> }): StoreClear {
  return async (people) => {
    let n = 0;
    for (const app of await deps.apps()) {
      for (const p of people) {
        const file = appStateFile(deps.dataDir, app, p);
        if (await stat(file).then(() => true, () => false)) {
          await rm(file, { force: true });
          n++;
        }
      }
    }
    return n;
  };
}

/** Graph nodes and edges `people` created: what was recorded as it was
 *  written (`recorded`, src/graph/written.ts — on both engines, whatever the
 *  type — and, for a test's replay, whatever its runs created, src/sample.ts),
 *  the nodes that carry `created_by` them (where it is kept), their Person
 *  nodes, the runs and proposals projected for them (`StrutRun.actor`,
 *  `StrutProposal.proposed_by`). Nodes
 *  are erased with their edges; recorded edges are deleted. */
export function graphOf(graph: GraphBackend, o: { erased?: (ref_id: string) => Promise<unknown>; recorded?: (people: readonly string[]) => Promise<Array<{ kind: "node" | "edge"; ref_id: string; namespace?: string }>> } = {}): StoreClear {
  return async (people) => {
    const d = graph.dialect;
    const any = `(n:${graph.kind === "ladybug" ? "Node" : "Data_Bank"})`;
    const found = new Map<string, string>();
    const edges = new Set<string>();
    for (const w of (await o.recorded?.(people)) ?? []) {
      if (w.kind === "node") found.set(w.ref_id, w.namespace ?? "");
      else edges.add(w.ref_id);
    }
    const add = (rows: Array<Record<string, unknown>>) => {
      for (const r of rows) if (typeof r["id"] === "string") found.set(r["id"], String(r["ns"] ?? ""));
    };
    const list = [...people];
    add(await graph.query(`MATCH ${any} WHERE n.created_by IN $people RETURN n.ref_id AS id, n.namespace AS ns`, { people: list }));
    add(await graph.query(`MATCH ${d.node("n", PERSON_TYPE)} WHERE n.actor IN $people RETURN n.ref_id AS id, n.namespace AS ns`, { people: list }).catch(() => []));
    add(await graph.query(`MATCH ${d.node("n", "StrutRun")} WHERE n.actor IN $people RETURN n.ref_id AS id, n.namespace AS ns`, { people: list }).catch(() => []));
    add(await graph.query(`MATCH ${d.node("n", "StrutProposal")} WHERE n.proposed_by IN $people RETURN n.ref_id AS id, n.namespace AS ns`, { people: list }).catch(() => []));
    let n = 0;
    // The edges first: one between two nodes that stay goes only this way.
    for (const ref of edges) {
      const gone = await graph.edges.delete(ref).catch(() => null);
      if (!gone) continue;
      n++;
      // A Ladybug delete hides the edge; a test person's is erased, as their
      // nodes are: the edge row and its search row.
      if (graph.kind === "ladybug") {
        await graph.tx(async (tx) => {
          await tx.run(`MATCH ()-[r:\`${gone.edge.replace(/`/g, "")}\` {ref_id: $ref}]->() DELETE r`, { ref });
          await tx.run(`MATCH (n:Node {node_type: 'EdgeText', edge_ref_id: $ref}) DELETE n`, { ref }).catch(() => undefined);
        });
      }
    }
    for (const [ref, ns] of found) {
      const gone = await graph.tx(async (tx) => ((await graph.nodeEngine.readRaw(tx, ref)) ? graph.nodeEngine.erase(tx, ref, ns || graph.namespace) : null));
      if (!gone) continue;
      n++;
      // The files kept on it (src/node-files.ts) go with it.
      await o.erased?.(ref);
    }
    return n;
  };
}
