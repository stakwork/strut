/**
 * CONCEPT BRANCHES (plans/concept-evals.md item b; rulings 2, 3 and 10): a
 * named copy of the Concept pages, held in a graph namespace of its own, that
 * a run can be pointed at and that can be dropped. A branch is, per ruling 2,
 * a git branch in the history plus a graph namespace holding the same pages:
 * this file keeps the namespace, and tells the history (src/history.ts, item
 * c) when one is made or dropped, so its git branch of the same name starts
 * at main's commit then and is kept aside under `refs/dropped/` when it goes.
 *
 *   - CREATE copies every live Concept of the graph's own namespace and the
 *     `PARENT_OF` edges among them into `branch-<name>` (`from: "main"`), or
 *     nothing (`from: "empty"`). A copy is the page's attributes and docs
 *     with no source stamp (`unique_source_id`): nothing reads it as a
 *     seeded or a package's page. Its identity is its key in the branch's
 *     namespace, the same key as the page it was copied from. Main may be
 *     written meanwhile: the record keeps the commit that holds the pages as
 *     copied (`fork`), and a merge reads both sides' changes from it.
 *   - A RUN on a branch (`RunOptions.branch`, the launch's `branch`) reads and
 *     writes Concepts there and nowhere else; the rest of the graph is live
 *     (`bindBranch`, src/graph/branch.ts). A run it starts is on it too, and
 *     cannot leave it; a conversation stays on the branch its first turn ran
 *     on. It never crosses to another strut.
 *   - DROP removes the branch's pages and its record; refused while a run on
 *     it is in flight. A run that waits on a dropped branch fails when woken.
 *     Its git branch is kept, out of the name's way (`kept`).
 *
 * A branch may also hold PARAMS (specs/EVAL_SPEC.md §4): overrides of
 * workflows' `params`, keyed by workflow name, set when it is made and fixed
 * from then on. Every run on it gets them as its `paramOverrides`, under its
 * own (`overridesOn`): a branch whose only difference is the builder's model
 * is a candidate model. They narrow what a workflow may do, never widen it
 * (the door that makes one checks, createStrut's `POST /branches`).
 *
 * And it may name VERSIONS (src/branch-versions.ts): workflows and steps that
 * are at another version on it than the live one, fixed as its params are.
 * Every run on it uses them.
 *
 * The record of which branches exist is a file per branch,
 * `<dataDir>/branches/<name>.json`: name, namespace, when, who, from what,
 * its params, its versions.
 * Claims are shared (ruling 4) and follow a page onto a branch by name
 * (item d): a work on a branch is judged by main's claims on the branch's
 * page of that name, its evidence carries the branch, and a Concept's
 * status is read per side (src/graph/claims.ts `claimStatus`).
 */
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mergeBranch, type MergeResult } from "./branch-merge.js";
import type { ConceptSources } from "./concept-sources.js";
import type { GraphBackend } from "./graph/backend.js";
import type { History } from "./history.js";
import type { Proposal } from "./proposals.js";
import { workflowVersionOn, type BranchVersions } from "./branch-versions.js";
import { onBranch } from "./graph/branch.js";
import { branchOf } from "./graph/scope.js";
import { BRANCH_NAMESPACE_PREFIX } from "./graph/search.js";
import { withLock } from "./jobs.js";
import type { KnowledgeCapability } from "./knowledge.js";
import { reachPolicyOf, type ReachPolicy } from "./reach.js";
import type { SessionsCapability } from "./session-store.js";

/** A branch's name: what its namespace is made of, and its git branch's
 *  (item c). Lowercase letters, digits, `-` and `_`, a letter first; a new
 *  one is never `main`, the history's own branch. */
export const BRANCH_NAME = /^[a-z][a-z0-9_-]{0,55}$/;
/** The history's branch (`HISTORY_BRANCH`, src/history.ts): no Concept branch's name. */
const RESERVED = "main";

export interface ConceptBranch {
  name: string;
  /** The graph namespace its pages are in: `branch-<name>`. */
  namespace: string;
  createdAt: string;
  /** Who made it (the request's actor), when known. */
  createdBy?: string;
  /** What it was made from: the live tree, or nothing. */
  from: "main" | "empty";
  /** What the copy wrote: pages and `PARENT_OF` links. */
  pages: number;
  links: number;
  /** The commit its git branch started with, its pages as copied (src/history.ts
   *  `branched`): what a merge reads the branch's changes, and main's, from.
   *  Null when the history did not record it (it was off, or failed): never
   *  merged. Absent on a branch made before it was kept. */
  fork?: string | null;
  /** Overrides of workflows' `params`, by workflow name, for every run on it. */
  params?: BranchParams;
  /** The workflows and steps that are at another version on it, for every run on it. */
  versions?: BranchVersions;
}

/** A branch's params: by workflow name, each a set of that workflow's `params` knobs. */
export type BranchParams = Record<string, Record<string, unknown>>;

/** A run's `paramOverrides` on a branch: the branch's params under the run's
 *  own, workflow by workflow and knob by knob, the run's winning. */
export function overridesOn(branch: BranchParams | undefined, run: BranchParams | undefined): BranchParams | undefined {
  if (!branch || !Object.keys(branch).length) return run;
  const out: BranchParams = {};
  for (const wf of new Set([...Object.keys(branch), ...Object.keys(run ?? {})])) out[wf] = { ...branch[wf], ...run?.[wf] };
  return out;
}

/** `ctx.services.branches`, which `createStrut` sets on a graph workspace. */
export interface BranchesCapability {
  /** Read the records at boot: what tells a read on main to leave the
   *  branches out (`GraphBackendBase.branches`). */
  load(): Promise<void>;
  list(): Promise<ConceptBranch[]>;
  get(name: string): Promise<ConceptBranch | null>;
  /** `versions` as `parseVersions` (src/branch-versions.ts) answered them: there, and able to run. */
  create(input: { name: string; from?: "main" | "empty"; by?: string; params?: BranchParams; versions?: BranchVersions }): Promise<ConceptBranch>;
  /** The pages it holds whose text is not main's (changed or added), by name:
   *  what a run on it reads that a run on main does not. */
  changes(name: string): Promise<Array<{ name: string; docs: string }>>;
  /** The pages it removed, and where its git branch is kept (`refs/dropped/<name>/<time>`) when the history keeps one. */
  drop(name: string): Promise<BranchDrop>;
  /** What the branch changed since its fork, onto main (item e,
   *  src/branch-merge.ts): ordinary pages at once, pages from git as one
   *  proposal per checkout or skipped; then the branch is dropped. Refused
   *  (`MergeConflict`) where main changed one of its pages too, and while a
   *  run on it is in flight. `dryRun`: what it would do, nothing written,
   *  the branch kept. Refused on a branch that names versions: a merge
   *  brings pages, and would leave those behind. */
  merge(name: string, o?: { actor?: string; run?: string; by?: Proposal["by"]; dryRun?: boolean }): Promise<MergeResult & { dropped?: BranchDrop }>;
}

export type BranchDrop = { name: string; pages: number; kept?: { ref: string; commit: string } };

/** A refusal a route answers with its status. */
export class BranchError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "BranchError";
  }
}

export const branchNamespace = (name: string): string => `${BRANCH_NAMESPACE_PREFIX}${name}`;
export const branchNameOf = (namespace: string): string => namespace.slice(BRANCH_NAMESPACE_PREFIX.length);

/** Why `name` is not a branch name, or null. */
export function branchNameProblem(name: unknown): string | null {
  return typeof name === "string" && BRANCH_NAME.test(name) ? null : `a branch name is ${BRANCH_NAME.source}: lowercase letters, digits, - and _, a letter first`;
}

const CONCEPT = "Concept";
const PARENT_OF = "PARENT_OF";
/** Pages and links written per statement. */
const CHUNK = 200;

export interface BranchesDeps {
  dataDir: string;
  graph: GraphBackend;
  /** Whether a run on the branch is in flight in this process. */
  inFlight(name: string): boolean;
  /** The history (src/history.ts), when it is on: told when a branch is made
   *  and dropped (a record; a failure there fails neither), and read by a
   *  merge for what the branch changed. */
  history?: Pick<History, "branched" | "dropBranch" | "settle" | "sync" | "git" | "touch">;
  /** Which pages' text comes from git, and their proposals (item e). */
  sources?: ConceptSources;
  now?: () => Date;
}

export function createBranches(deps: BranchesDeps): BranchesCapability {
  const { graph } = deps;
  const dir = join(deps.dataDir, "branches");
  const fileOf = (name: string) => join(dir, `${name}.json`);

  const read = async (name: string): Promise<ConceptBranch | null> => {
    if (branchNameProblem(name)) return null;
    try {
      return JSON.parse(await readFile(fileOf(name), "utf-8")) as ConceptBranch;
    } catch {
      return null;
    }
  };

  /** Every node in the namespace, gone: its pages and whatever rows hang off them. */
  const purge = async (ns: string): Promise<number> => {
    const at = graph.kind === "neo4j" ? "(n:Data_Bank {namespace: $ns})" : "(n:Node {namespace: $ns})";
    const [row] = await graph.query(`MATCH ${at} RETURN count(n) AS c`, { ns });
    const count = Number(row?.["c"] ?? 0);
    if (count) await graph.tx((tx) => tx.run(`MATCH ${at} DETACH DELETE n`, { ns }));
    return count;
  };

  /** When a node or an edge was made, and when it was gone, as this graph
   *  stores the writers' stamps (src/graph/cut.ts). */
  const stamps = [graph.kind === "neo4j" ? "date_added_to_graph" : "created_at", "deleted_from", "deleted_until"];
  const stampsOf = (x: string) => `[${stamps.map((s) => `${x}.${s}`).join(", ")}] AS at`;
  /** Each copy dated as what it copies, not now: a run that replays a past
   *  job reads a branch's pages as main's were then (src/graph/cut.ts). */
  const dated = async (match: string, x: string, rows: Array<Record<string, unknown> & { at: unknown }>) => {
    const at = (i: number) => (graph.kind === "neo4j" ? `toInteger(row.at${i})` : `CAST(row.at${i} AS INT64)`);
    // One statement per stamp: most have only the first.
    for (const [i, stamp] of stamps.entries()) {
      const known = rows.flatMap(({ at: was, ...row }) => (Array.isArray(was) && typeof was[i] === "number" ? [{ ...row, [`at${i}`]: was[i] as number }] : []));
      if (known.length) await graph.tx((tx) => tx.run(`UNWIND $rows AS row MATCH ${match} SET ${x}.${stamp} = ${at(i)}`, { rows: known }));
    }
  };

  /** The live tree, copied into `ns`. */
  const copy = async (ns: string): Promise<{ pages: number; links: number }> => {
    const schema = await graph.schemas.schema(CONCEPT);
    if (!schema) throw new BranchError(409, "this graph has no Concept type to copy");
    const d = graph.dialect;
    // Every attribute of the page but its source stamp: a copy is nobody's seed or package.
    const fields = [...new Set(["ref_id", "name", ...Object.keys(schema.attributes)])].filter((f) => f !== "unique_source_id");
    const rows = await graph.query(`MATCH ${d.node("c", CONCEPT, { namespace: "$ns" })} WHERE ${d.live("c")} RETURN ${d.project("c", fields)} AS p, ${stampsOf("c")}`, { ns: graph.namespace });
    const pages = rows
      .map((r) => ({ p: r["p"] as Record<string, unknown>, at: r["at"] }))
      .filter(({ p }) => typeof p["name"] === "string" && p["name"])
      .map(({ p, at }) => {
        const data: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(p)) if (k !== "ref_id" && v !== null && v !== undefined) data[k] = v;
        return { from: String(p["ref_id"]), data, at };
      });
    const to = new Map<string, string>();
    for (let i = 0; i < pages.length; i += CHUNK) {
      const chunk = pages.slice(i, i + CHUNK);
      const out = await graph.nodes.writeMany(chunk.map((p) => ({ type: CONCEPT, data: p.data })), "upsert", { namespace: ns, embed: "later" });
      chunk.forEach((p, k) => to.set(p.from, out[k]!.ref_id));
      await dated(d.node("n", CONCEPT, { ref_id: "row.ref" }), "n", chunk.map((p, k) => ({ ref: out[k]!.ref_id, at: p.at })));
    }
    const ups = await graph.query(
      `MATCH ${d.node("p", CONCEPT, { namespace: "$ns" })}-[r:\`${PARENT_OF}\`]->${d.node("c", CONCEPT, { namespace: "$ns" })}
       WHERE ${d.edgeLive("r")} AND ${d.live("p")} AND ${d.live("c")} RETURN p.ref_id AS p, c.ref_id AS c, ${stampsOf("r")}`,
      { ns: graph.namespace },
    );
    const links = ups
      .map((r) => ({ from: to.get(String(r["p"])), to: to.get(String(r["c"])), at: r["at"] }))
      .filter((l): l is { from: string; to: string; at: unknown } => !!l.from && !!l.to);
    for (let i = 0; i < links.length; i += CHUNK) {
      const chunk = links.slice(i, i + CHUNK);
      await graph.edges.writeMany(chunk.map((l) => ({ edge: PARENT_OF, source_ref_id: l.from, target_ref_id: l.to })));
      await dated(`${d.node("p", CONCEPT, { ref_id: "row.from" })}-[r:\`${PARENT_OF}\`]->${d.node("c", CONCEPT, { ref_id: "row.to" })}`, "r", chunk);
    }
    return { pages: pages.length, links: links.length };
  };

  /** Creates in progress: a branch's pages are there before its record is. */
  let making = 0;
  /** Whether the graph holds a branch: read again before a create writes a
   *  page, and once a create or a drop is done. One at a time: an older read
   *  never lands over a newer one. */
  const mark = () =>
    withLock("branches-held", async () => {
      if (graph.branches) graph.branches.held = making > 0 || (await cap.list()).length > 0;
    });

  /** Drop, inside the branch's lock. */
  const dropLocked = async (name: string): Promise<BranchDrop> => {
    const branch = await read(name);
    if (!branch) throw new BranchError(404, `no branch "${name}"`);
    if (deps.inFlight(name)) throw new BranchError(409, `branch "${name}" has a run in flight — drop it once the run ends (or cancel it)`);
    // The record first: a run that starts from here on finds no branch.
    await unlink(fileOf(name));
    // Its git branch, what it last wrote committed, kept aside while the pages are still there to read.
    const kept = await deps.history?.dropBranch(name).catch((err: unknown) => {
      console.warn(`[branches] ${name}: the history did not keep it: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    });
    const pages = await purge(branch.namespace);
    if (graph.kind === "neo4j") {
      await graph.tx((tx) => tx.run(`MATCH (s:NameSpace) SET s.data = [x IN coalesce(s.data, []) WHERE x <> $ns]`, { ns: branch.namespace }));
    }
    await mark();
    return { name, pages, ...(kept ? { kept } : {}) };
  };

  const cap: BranchesCapability = {
    load: () => mark(),

    async list() {
      let names: string[];
      try {
        names = (await readdir(dir)).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
      } catch {
        return [];
      }
      const out = (await Promise.all(names.map(read))).filter((b): b is ConceptBranch => b !== null);
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },

    get: read,

    async create({ name, from = "main", by, params, versions }) {
      const problem = name === RESERVED ? `"${RESERVED}" is the history's own branch: name the Concept branch otherwise` : branchNameProblem(name);
      if (problem) throw new BranchError(400, problem);
      if (from !== "main" && from !== "empty") throw new BranchError(400, `from is "main" (a copy of the live tree) or "empty"`);
      return withLock(`branch:${name}`, async () => {
        if (await read(name)) throw new BranchError(409, `branch "${name}" exists — drop it first, or pick another name`);
        const namespace = branchNamespace(name);
        // A Neo4j graph searches a registered namespace only.
        await graph.reader.registerNamespace(namespace);
        // What a create cut off before its record left behind.
        await purge(namespace);
        making++;
        try {
          await mark();
          const made = from === "main" ? await copy(namespace) : { pages: 0, links: 0 };
          // Its git branch, from main's commit now (item c): before the record,
          // so no run is on the branch until its git branch is there, and the
          // fork holds the pages as copied, whatever main did since.
          const fork = await deps.history?.branched(name, { cause: `branch ${name} from ${from}`, ...(by ? { actor: by } : {}) }).catch((err: unknown) => {
            console.warn(`[branches] ${name}: the history did not record it: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
          });
          const branch: ConceptBranch = {
            name,
            namespace,
            createdAt: (deps.now?.() ?? new Date()).toISOString(),
            ...(by ? { createdBy: by } : {}),
            from,
            ...made,
            fork: fork ?? null,
            ...(params && Object.keys(params).length ? { params } : {}),
            ...(versions ? { versions } : {}),
          };
          await mkdir(dir, { recursive: true });
          await writeFile(`${fileOf(name)}.tmp`, JSON.stringify(branch, null, 2) + "\n", "utf-8");
          await rename(`${fileOf(name)}.tmp`, fileOf(name));
          return branch;
        } catch (err) {
          await purge(namespace).catch(() => {});
          throw err;
        } finally {
          making--;
          await mark();
        }
      });
    },

    drop: (name) => withLock(`branch:${name}`, () => dropLocked(name)),
    async changes(name) {
      const branch = await read(name);
      if (!branch) throw new BranchError(404, `no branch "${name}"`);
      const d = graph.dialect;
      const pagesOf = async (ns: string) => {
        const rows = await graph.query(`MATCH ${d.node("c", CONCEPT, { namespace: "$ns" })} WHERE ${d.live("c")} RETURN c.name AS name, c.docs AS docs`, { ns });
        return new Map(rows.filter((r) => typeof r["name"] === "string" && r["name"]).map((r) => [String(r["name"]), typeof r["docs"] === "string" ? r["docs"] : ""]));
      };
      const [mine, main] = await Promise.all([pagesOf(branch.namespace), pagesOf(graph.namespace)]);
      return [...mine].filter(([page, docs]) => main.get(page) !== docs).map(([page, docs]) => ({ name: page, docs }));
    },

    async merge(name, o = {}) {
      return withLock(`branch:${name}`, async () => {
        const branch = await read(name);
        if (!branch) throw new BranchError(404, `no branch "${name}"`);
        if (branch.versions) {
          const named = [...Object.entries(branch.versions.workflows ?? {}), ...Object.entries(branch.versions.steps ?? {})].map(([n, v]) => `${n} ${v}`);
          throw new BranchError(409, `branch "${name}" names other versions (${named.join(", ")}), and a merge brings its pages alone: nothing was merged`);
        }
        if (!o.dryRun && deps.inFlight(name)) throw new BranchError(409, `branch "${name}" has a run in flight — merge it once the run ends (or cancel it)`);
        const merged = await mergeBranch({ graph, ...(deps.history ? { history: deps.history } : {}), ...(deps.sources ? { sources: deps.sources } : {}) }, branch, o);
        if (o.dryRun) return merged;
        // What it changed is on main, or waits as a proposal that carries
        // the pages: the branch goes, its git branch kept under refs/dropped/.
        return { ...merged, dropped: await dropLocked(name) };
      });
    },
  };
  return cap;
}

// ── a run's view ──────────────────────────────────────────────────────────

/** The branch a services bag is already bound to (`bindBranch`), by name:
 *  what a run launched with a bound bag (a step's `ctx.services`) is on. */
export function branchOfServices(services: unknown): string | undefined {
  const ns = branchOf((services as { graph?: unknown } | null | undefined)?.graph);
  return ns ? branchNameOf(ns) : undefined;
}

/** The record of the branch a run is on, off its bag: `branch`, else the one
 *  the bag is bound to. Null on main, with nothing read. */
export async function branchRecord(services: unknown, branch?: string): Promise<ConceptBranch | null> {
  const on = branch ?? branchOfServices(services);
  return on ? ((await (services as { branches?: BranchesCapability } | null | undefined)?.branches?.get(on)) ?? null) : null;
}

/**
 * The run's view of the bag on `branch` (one seam, beside `bindPrincipal`
 * and `bindGraph` in the runner): the graph's Concepts are the branch's
 * (src/graph/branch.ts), so are the Knowledge door's pages and the
 * status of each claim it reads, whether the AI wrote a workflow is asked
 * of the version the branch names, and the
 * automation steps schedule nothing (a fire is a run of its own, on the live
 * tree). On every run, on a branch or not, a conversation stays on the
 * branch its first turn ran on (`sessions`). The consumer's bag is never
 * mutated.
 */
export function bindBranch<TServices>(services: TServices, branch: string | undefined): TServices {
  if (services == null || typeof services !== "object") return services;
  const bag = services as Record<string, unknown>;
  const out: Record<string, unknown> = { ...bag };
  const sessions = bag["sessions"] as SessionsCapability | undefined;
  if (typeof sessions?.open === "function") out["sessions"] = sessionsOn(sessions, branch);
  if (branch) {
    const ns = branchNamespace(branch);
    if (bag["graph"]) out["graph"] = onBranch(bag["graph"] as GraphBackend, ns);
    const knowledge = bag["knowledge"] as KnowledgeCapability | undefined;
    if (knowledge) out["knowledge"] = knowledge.onBranch ? knowledge.onBranch(ns) : undefined;
    const reach = reachPolicyOf(bag);
    if (reach) {
      const aiWorkflow: ReachPolicy["aiWorkflow"] = async (name, which) => {
        const version = which ? undefined : workflowVersionOn(await branchRecord(bag, branch), name);
        return reach.aiWorkflow(name, version ? { version } : which);
      };
      out["reach"] = Object.freeze({ ...reach, aiWorkflow });
    }
    const automations = bag["automations"] as { api?: Record<string, unknown> } | undefined;
    if (automations?.api) {
      const refuse = async () => {
        throw new Error(`this run is on Concept branch "${branch}": it does not schedule — an automation's fires are runs of their own, on the live tree`);
      };
      out["automations"] = { ...automations, api: { ...automations.api, create: refuse, update: refuse, fire: refuse } };
    }
  }
  return out as TServices;
}

/** The sessions a run on `branch` (none: main) opens: one whose first turn
 *  ran on another is refused, and each turn it commits says its branch. */
function sessionsOn(sessions: SessionsCapability, branch: string | undefined): SessionsCapability {
  const where = (b: string | undefined) => (b ? `branch "${b}"` : "main");
  return {
    holder: (id) => sessions.holder(id),
    turns: (id) => sessions.turns(id),
    async open(id, holder) {
      const s = await sessions.open(id, holder);
      const first = s.turns[0];
      if (first && first.branch !== branch) {
        s.release();
        throw new Error(`session_branch: conversation "${id}" is on ${where(first.branch)}, where its first turn ran; this run is on ${where(branch)} — a conversation stays on its first turn's branch`);
      }
      return branch ? { ...s, commit: (turn) => s.commit({ ...turn, record: { ...turn.record, branch } }) } : s;
    },
  };
}
