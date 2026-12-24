/**
 * GRAPH WRITES, HEARD (plans/live-feeds.md §2, §3): what a run writes to the
 * graph through strut's writers, told to the run's job and kept in the
 * deployment's change feed — so a host or a page showing what the graph
 * holds reads it again when it changes, not when the job ends.
 *
 * The runner gives every run a VIEW of `services.graph` (`bindGraph`, the
 * twin of `bindPrincipal`): the backend with its `nodes` and `edges`
 * writers wrapped, so each mutating call reports what it changed when it
 * returns. A step that calls `graph/*` steps through `ctx.registry` passes
 * the same `ctx`, and so the same view: nothing for a step author to do.
 *
 * Reports are gathered per run and sent a second after the run's last
 * write (at most five after the first), and when the run ends:
 *
 *   - to the run's JOB, as `job.update { kind: "graph", id: <runId>,
 *     state: "written", detail: { writes, types, refs } }` — `detail`
 *     cumulative for the run, so an outbox replacing a pending update with
 *     a newer one loses nothing. Hive reads the card's trees again on any
 *     update for a job on a canvas card;
 *   - to the deployment's FEED (`createGraphChangeFeed`), which
 *     `graph/changes` and `GET /graph/changes` read: ids, types and time
 *     only, the latest per node or edge.
 *
 *   - to the HISTORY (src/history.ts, plans/concept-history.md §3), when
 *     the bag has one and the flush held a write the history records
 *     (`historyRecords`: a Concept, a `PARENT_OF` edge, a step's claim or
 *     check, or a type or an edge rule written through the view's
 *     `schemaSource` or `schemas` — `createNodeSchema`, `createEdgeSchema`
 *     — noted as a `Schema` change): told that the run (or the proposal)
 *     flushed, never what, and before anything is left out as strut's own.
 *     A write whose type is not known is one it records. A flush of
 *     instances alone tells it nothing: a snapshot reads every Concept,
 *     and an ingest run would make it read them all every few seconds for
 *     a commit that never comes. On a Concept branch (a run's view bound
 *     by `bindBranch`, src/branches.ts) a page or a `PARENT_OF` link is the
 *     branch's and touches its git branch; a type, a claim or a check is the
 *     live graph's (ruling 3) and touches main; one of unknown type, both
 *     (`historySides`).
 *
 *   - to a package's `on:` (src/packages/on.ts, plans/package-seams.md §2),
 *     when the bag has `onWrites`: each send's node writes folded to one op
 *     per node (`netOps`), with who wrote — never a branch's or a trial's.
 *     A delete carries the node's small values as they were (`lastValues`,
 *     read before it): a node gone for good can't be read after.
 *
 * Not heard: a write through raw Cypher (`graph.query`), a write by another
 * process (jarvis, an ingest, a host writing the database itself), and
 * strut's own bookkeeping (`QUIET`). A transaction that rolls back after a
 * write returned is reported anyway: a reader reads again and finds the
 * graph as it was.
 */

import type { OnWriteMark } from "./core.js";
import type { HistoryCapability } from "./history.js";
import type { JobUpdateInput } from "./jobs.js";
import { LiveFeed, type FeedRead } from "./live-feed.js";
import { branchOf, fullReaderOf } from "./graph/scope.js";
import { BRANCH_NAMESPACE_PREFIX } from "./graph/search.js";

/** One write, as the feed keeps it. */
export interface GraphChange {
  kind: "node" | "edge";
  op: "created" | "updated" | "deleted";
  /** The node's ref_id, or the edge's. */
  ref_id: string;
  at: string;
  /** A node's type. */
  node_type?: string;
  /** An edge's type and endpoints, and their types where known. */
  edge_type?: string;
  source?: string;
  target?: string;
  types?: string[];
}

/** Strut's own bookkeeping, never reported: the projector's run nodes, the
 *  claims layer (its own updates are `evidence` / `verify`) and the ontology. */
const QUIET_TYPES = new Set(["claim", "check", "evidence", "testcase", "thing", "schema"]);
export const isQuietType = (t: string | undefined): boolean => !!t && (/^strut/i.test(t) || QUIET_TYPES.has(t.toLowerCase()));

/** What a history snapshot reads of the graph (`wholeFiles`,
 *  src/packages/build.ts): every Concept with its `PARENT_OF` parents, the
 *  ontology (a `Schema` change, `watchSchemas`), and each custom step's
 *  claims (a Claim, its Checks, and the claim edges between them). */
const HISTORY_NODE_TYPES = new Set(["concept", "schema", "claim", "check"]);
const HISTORY_EDGE_TYPES = new Set(["PARENT_OF", "ABOUT", "TESTS", "SUPERSEDES"]);

/** Whether a write may change what the history records. One whose type is
 *  not known may. */
export const historyRecords = (c: Pick<GraphChange, "kind" | "node_type" | "edge_type">): boolean =>
  c.kind === "node"
    ? !c.node_type || HISTORY_NODE_TYPES.has(c.node_type.toLowerCase())
    : !c.edge_type || HISTORY_EDGE_TYPES.has(c.edge_type.toUpperCase());

/** Where the history records a write a run made: main, its Concept branch
 *  (`onBranch`), both or neither. On a branch a page or a `PARENT_OF` link
 *  is the branch's; anything else it records is the live graph's (ruling 3);
 *  a write of unknown type may be either. */
export const historySides = (c: Pick<GraphChange, "kind" | "node_type" | "edge_type">, onBranch: boolean): { main: boolean; branch: boolean } => {
  if (!historyRecords(c)) return { main: false, branch: false };
  if (!onBranch) return { main: true, branch: false };
  const type = c.kind === "node" ? c.node_type : c.edge_type;
  if (!type) return { main: true, branch: true };
  const page = c.kind === "node" ? type.toLowerCase() === "concept" : type.toUpperCase() === "PARENT_OF";
  return { main: !page, branch: page };
};

/** The writes the deployment's feed keeps. */
export const GRAPH_FEED_MAX = 5_000;
/** The most a read answers. */
export const GRAPH_FEED_READ_MAX = 500;

export interface GraphChangesRead {
  cursor: string;
  reset?: true;
  more?: true;
  changes: GraphChange[];
}

export interface GraphChangeFeed {
  push(changes: readonly GraphChange[]): void;
  /** The writes after `since`, the latest per node or edge; `types` keeps
   *  a node of one of them, and an edge with an end of one of them (or
   *  whose ends could not be typed). With `wait`, held until one lands. */
  read(o?: { types?: readonly string[]; since?: string; wait?: number; limit?: number; signal?: AbortSignal }): Promise<GraphChangesRead>;
  /** Let every waiting read answer (the server closing). */
  close(): void;
}

export function createGraphChangeFeed(opts: { max?: number; gatherMs?: number } = {}): GraphChangeFeed {
  const feed = new LiveFeed<GraphChange>({ max: opts.max ?? GRAPH_FEED_MAX, keyOf: (c) => `${c.kind}:${c.ref_id}`, ...(opts.gatherMs !== undefined ? { gatherMs: opts.gatherMs } : {}) });
  return {
    push(changes) {
      for (const c of changes) feed.push(c);
    },
    async read(o = {}) {
      const types = o.types?.length ? new Set(o.types.map((t) => t.toLowerCase())) : undefined;
      const filter = types
        ? (c: GraphChange) =>
            c.kind === "node"
              ? !!c.node_type && types.has(c.node_type.toLowerCase())
              : !c.types?.length || c.types.some((t) => types.has(t.toLowerCase()))
        : undefined;
      const limit = Math.min(GRAPH_FEED_READ_MAX, o.limit && o.limit > 0 ? o.limit : GRAPH_FEED_READ_MAX);
      const read: FeedRead<GraphChange> = await feed.read({ since: o.since, wait: o.wait, limit, signal: o.signal, ...(filter ? { filter } : {}) });
      const { items, ...rest } = read;
      return { ...rest, changes: items };
    },
    close() {
      feed.wakeAll();
    },
  };
}

// ── what a send's node writes start ──────────────────────────────────────

/** A deleted node's values as they were (`lastValues`). */
export type NodeValues = Record<string, string | number | boolean>;

/** The longest string a deleted node's values keep… */
export const NODE_VALUE_MAX = 1_000;
/** …and the most characters they hold in all, names included. */
export const NODE_VALUES_MAX = 16_000;

/**
 * What a delete carries of the node (plans/package-seams.md §2), so an
 * `on: deleted` workflow can read a node that is gone: its small scalar
 * fields. A string over `NODE_VALUE_MAX` characters (a Concept's body), a
 * list (an embedding) or an object is left out, and so is a field that
 * would take the whole past `NODE_VALUES_MAX`.
 */
export function lastValues(props: Record<string, unknown>): NodeValues {
  const out: NodeValues = {};
  let size = 0;
  for (const [k, v] of Object.entries(props)) {
    const small = typeof v === "string" ? v.length <= NODE_VALUE_MAX : typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
    if (!small) continue;
    const cost = k.length + String(v).length;
    if (size + cost > NODE_VALUES_MAX) continue;
    size += cost;
    out[k] = v as string | number | boolean;
  }
  return out;
}

/** One node's writes in a send, folded to one op (`netOps`). */
export interface NodeWrite {
  ref_id: string;
  type: string;
  op: GraphChange["op"];
  /** On a `deleted`, the node's values as they were (`lastValues`). */
  node?: NodeValues;
}

/** Who wrote: the run (or `proposal:<id>`), its person, its job, and the
 *  run's own `on:` mark when a package's `on:` started it. */
export interface WriteBy {
  runId: string;
  actor?: string;
  /** Nobody here knows them (`StepContext.unknownActor`). */
  unknownActor?: true;
  /** The writing run's job, when it has one. */
  job?: string;
  mark?: OnWriteMark;
}

/** The bag's `onWrites` (src/packages/on.ts, plans/package-seams.md §2):
 *  told each send's node writes, folded, unless the writes are on a
 *  Concept branch or in a trial. Never awaited, never a failed write. */
export interface OnWrites {
  fire(writes: readonly NodeWrite[], by: WriteBy): void;
}

/**
 * One op per node for a send's writes, in the order they were made: a node
 * created, then updated, is `created`; created and deleted in the same send,
 * nothing; updated, then deleted, `deleted`; deleted and then restored,
 * `updated` — it was there before and is there after. A node whose type
 * the send could not learn is left out. A `deleted` keeps the values its
 * last delete read.
 */
export function netOps(writes: ReadonlyArray<{ ref_id: string; op: GraphChange["op"]; type?: string | undefined; node?: NodeValues | undefined }>): NodeWrite[] {
  const by = new Map<string, { first: GraphChange["op"]; last: GraphChange["op"]; type?: string; node?: NodeValues }>();
  for (const w of writes) {
    const had = by.get(w.ref_id);
    if (!had) by.set(w.ref_id, { first: w.op, last: w.op, ...(w.type ? { type: w.type } : {}), ...(w.node ? { node: w.node } : {}) });
    else {
      had.last = w.op;
      if (w.type) had.type = w.type;
      if (w.node) had.node = w.node;
    }
  }
  const out: NodeWrite[] = [];
  for (const [ref_id, { first, last, type, node }] of by) {
    if (!type) continue;
    const op = first === "created" ? (last === "deleted" ? null : "created") : last === "deleted" ? "deleted" : "updated";
    if (op) out.push({ ref_id, type, op, ...(op === "deleted" && node ? { node } : {}) });
  }
  return out;
}

/** What a reporter reads a node's type with (and a deleted one's values):
 *  the backend's reader. */
interface TypeReader {
  getNode(ref_id: string): Promise<{ node_type?: string | undefined; properties?: Record<string, unknown> } | null>;
}

/** A write as the reporter is told it: a delete carries the node's values
 *  as they were, for `on:` alone — never the feed's or the job's. */
export type NotedChange = Omit<GraphChange, "at"> & { node?: NodeValues };

export interface GraphReporter {
  note(change: NotedChange): void;
  /** Send what is gathered now (the run ending, a proposal applied). */
  flush(): Promise<void>;
}

/** A write is sent this long after the run's last one… */
export const GRAPH_REPORT_DEBOUNCE_MS = 1_000;
/** …and never later than this after the first one waiting. */
export const GRAPH_REPORT_MAX_DELAY_MS = 5_000;
/** An edge's ends looked up per send, at most (a type learned from the
 *  run's own node writes costs nothing). */
const TYPE_LOOKUPS_MAX = 50;
/** A graph update's `refs`: the run's last this-many nodes. */
const REFS_MAX = 20;

/**
 * One run's reports (or one proposal's apply): gathered, typed, then sent
 * to the job (`notify`) and the feed. Never throws, never holds a write:
 * the writer has returned before a note is taken, and a send that fails is
 * dropped with one line — a report is a notification, never the record.
 */
export function graphReporter(o: {
  /** The run that wrote: the update's `runId`, and its `id` unless `id` says otherwise. */
  runId?: string;
  /** What the update is about when it is not a run (a proposal's apply). */
  id?: string;
  job?: string;
  notify?: (job: string, update: JobUpdateInput) => void;
  feed?: GraphChangeFeed;
  reader?: TypeReader;
  /** The history, told when this run or proposal flushed a write it
   *  records (and by whom). */
  history?: Pick<HistoryCapability, "waiting" | "touch" | "skipped">;
  actor?: string;
  unknownActor?: true;
  /** The Concept branch the writes are on (src/branches.ts). */
  branch?: string;
  /** Told each send's node writes, folded (`netOps`): a package's `on:`
   *  (src/packages/on.ts). Never on a Concept branch. */
  onWrites?: OnWrites;
  /** The run's own mark, when a package's `on:` started it. */
  onWrite?: OnWriteMark;
  debounceMs?: number;
  maxDelayMs?: number;
}): GraphReporter {
  const debounce = o.debounceMs ?? GRAPH_REPORT_DEBOUNCE_MS;
  const maxDelay = o.maxDelayMs ?? GRAPH_REPORT_MAX_DELAY_MS;
  let pending: Array<GraphChange & { node?: NodeValues }> = [];
  let firstAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Node types this run learned: from its writes, and its lookups. */
  const typeOf = new Map<string, string>();
  // Cumulative for the run: what the job's `graph` update says.
  let writes = 0;
  const types: Record<string, number> = {};
  const refs: string[] = [];
  let chain: Promise<void> = Promise.resolve();

  const send = async (): Promise<void> => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const batch = pending;
    pending = [];
    if (batch.length === 0) return;
    // Decided once every write is typed; a send that fails before then
    // touches, so the history never misses one.
    const recorded = { main: false, branch: false };
    let typed = false;
    const note = (c: Pick<GraphChange, "kind" | "node_type" | "edge_type">) => {
      if (recorded.main && (recorded.branch || !o.branch)) return;
      const sides = historySides(c, !!o.branch);
      recorded.main ||= sides.main;
      recorded.branch ||= sides.branch;
    };
    const tellHistory = () => {
      const h = o.history;
      if (!h) return;
      const main = recorded.main || !typed;
      const branch = !!o.branch && (recorded.branch || !typed);
      if (main || branch) {
        const proposal = o.id?.startsWith("proposal:") ? o.id.slice("proposal:".length) : undefined;
        const cause = o.runId ? `run ${o.runId}` : proposal ? `proposal ${proposal}` : (o.id ?? "graph");
        const t = { cause, ...(o.actor ? { actor: o.actor } : {}), ...(o.runId ? { run: o.runId } : {}) };
        if (main) h.touch(t, flush);
        if (branch) h.touch({ ...t, branch: o.branch! }, flush);
      } else h.skipped(flush);
      // A write noted while this batch was being typed is still waiting.
      if (pending.length > 0) h.waiting(flush);
    };
    let lookups = 0;
    const resolve = async (ref: string | undefined): Promise<string | undefined> => {
      if (!ref) return undefined;
      if (typeOf.has(ref)) return typeOf.get(ref);
      if (!o.reader || lookups >= TYPE_LOOKUPS_MAX) return undefined;
      lookups++;
      const t = (await o.reader.getNode(ref).catch(() => null))?.node_type ?? undefined;
      if (t) typeOf.set(ref, t);
      return t;
    };
    const out: Array<GraphChange & { node?: NodeValues }> = [];
    try {
      for (const c of batch) {
        if (c.kind === "node") {
          const node_type = c.node_type ?? (await resolve(c.ref_id));
          note({ kind: "node", node_type });
          if (isQuietType(node_type)) continue;
          out.push(node_type ? { ...c, node_type } : c);
        } else {
          note(c);
          const ends = [await resolve(c.source), await resolve(c.target)];
          if (ends.some(isQuietType)) continue;
          const known = ends.filter((t): t is string => !!t);
          out.push(known.length ? { ...c, types: known } : c);
        }
      }
      typed = true;
    } finally {
      tellHistory();
    }
    if (out.length === 0) return;
    // A package's `on:` (plans/package-seams.md §2): what this send did to
    // each node, once. A branch's writes are a try, not a change to the box.
    if (o.onWrites && !o.branch) {
      const nodes = netOps(out.filter((c) => c.kind === "node").map((c) => ({ ref_id: c.ref_id, op: c.op, type: c.node_type, node: c.node })));
      const by = o.runId ?? o.id;
      if (nodes.length && by) {
        try {
          o.onWrites.fire(nodes, { runId: by, ...(o.actor ? { actor: o.actor } : {}), ...(o.unknownActor ? { unknownActor: true } : {}), ...(o.job ? { job: o.job } : {}), ...(o.onWrite ? { mark: o.onWrite } : {}) });
        } catch (err) {
          console.warn(`[graph-writes] on: for ${by} not fired: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    // A deleted node's values are `on:`'s alone.
    o.feed?.push(out.map(({ node: _values, ...c }) => c));
    if (!o.job || !o.notify) return;
    writes += out.length;
    for (const c of out) {
      if (c.kind !== "node") continue;
      if (c.node_type) types[c.node_type] = (types[c.node_type] ?? 0) + 1;
      const at = refs.indexOf(c.ref_id);
      if (at >= 0) refs.splice(at, 1);
      refs.push(c.ref_id);
      if (refs.length > REFS_MAX) refs.shift();
    }
    const id = o.id ?? o.runId;
    o.notify(o.job, {
      kind: "graph",
      ...(id ? { id } : {}),
      ...(o.runId ? { runId: o.runId } : {}),
      state: "written",
      detail: { writes, types: { ...types }, refs: [...refs] },
    });
  };

  const flush = (): Promise<void> => {
    chain = chain.then(send).catch((err: unknown) => {
      console.warn(`[graph-writes] report for ${o.id ?? o.runId ?? "-"} not sent: ${err instanceof Error ? err.message : String(err)}`);
    });
    return chain;
  };

  return {
    note(change) {
      const at = new Date().toISOString();
      if (change.kind === "node" && change.node_type) typeOf.set(change.ref_id, change.node_type);
      if (pending.length === 0) o.history?.waiting(flush);
      pending.push({ ...change, at });
      const now = Date.now();
      if (!timer) firstAt = now;
      else clearTimeout(timer);
      timer = setTimeout(() => void flush(), Math.max(0, Math.min(debounce, firstAt + maxDelay - now)));
      timer.unref?.();
    },
    flush,
  };
}

// ── the view ──────────────────────────────────────────────────────────────

interface NodeWriteLike { ref_id: string; node_type?: string; outcome?: string }
interface EdgeWriteLike { ref_id: string; created?: boolean; source_ref_id: string; target_ref_id: string }
interface EdgeChangedLike { ref_id: string; edge: string; source_ref_id: string; target_ref_id: string }

const nodeOp = (outcome: string | undefined): GraphChange["op"] | null =>
  outcome === "created" || outcome === "restored" ? "created" : outcome === "updated" ? "updated" : null;

/** The node writer, each mutating call reported when it returns. A call the
 *  writer makes on itself goes to the writer, not here: no write is
 *  reported twice. */
function watchNodes<W extends object>(writer: W, r: GraphReporter, reader: TypeReader | undefined): W {
  const noteWrite = (res: NodeWriteLike | undefined) => {
    const op = nodeOp(res?.outcome);
    if (res && op) r.note({ kind: "node", op, ref_id: res.ref_id, ...(res.node_type ? { node_type: res.node_type } : {}) });
  };
  // A deleted node can no longer be read: its type is read first, and its
  // values, which an `on: deleted` workflow is handed (`lastValues`).
  const before = async (ref: string): Promise<{ node_type?: string; node?: NodeValues }> => {
    const n = reader ? await reader.getNode(ref).catch(() => null) : null;
    return { ...(n?.node_type ? { node_type: n.node_type } : {}), ...(n?.properties ? { node: lastValues(n.properties) } : {}) };
  };
  return new Proxy(writer, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function") return v;
      const fn = v as (...args: unknown[]) => Promise<unknown>;
      switch (prop) {
        case "write":
          return async (...args: unknown[]) => {
            const res = (await fn.apply(target, args)) as NodeWriteLike;
            noteWrite(res);
            return res;
          };
        case "writeMany":
          return async (...args: unknown[]) => {
            const res = (await fn.apply(target, args)) as NodeWriteLike[];
            for (const one of res ?? []) noteWrite(one);
            return res;
          };
        case "update":
          return async (...args: unknown[]) => {
            const res = (await fn.apply(target, args)) as { ref_id?: string } | undefined;
            const ref = res?.ref_id ?? (typeof args[0] === "string" ? args[0] : undefined);
            if (ref) r.note({ kind: "node", op: "updated", ref_id: ref });
            return res;
          };
        case "softDelete":
        case "deleteNode":
          return async (...args: unknown[]) => {
            const ref = typeof args[0] === "string" ? args[0] : undefined;
            const was = ref ? await before(ref) : {};
            const res = await fn.apply(target, args);
            if (ref && res) r.note({ kind: "node", op: "deleted", ref_id: ref, ...was });
            return res;
          };
        default:
          return fn.bind(target);
      }
    },
  });
}

/** The edge writer, the same way. */
function watchEdges<W extends object>(writer: W, r: GraphReporter): W {
  const noteChanged = (op: GraphChange["op"], e: EdgeChangedLike | null | undefined) => {
    if (e) r.note({ kind: "edge", op, ref_id: e.ref_id, edge_type: e.edge, source: e.source_ref_id, target: e.target_ref_id });
  };
  const noteWritten = (edge: unknown, e: EdgeWriteLike | undefined) => {
    if (e?.created) r.note({ kind: "edge", op: "created", ref_id: e.ref_id, ...(typeof edge === "string" ? { edge_type: edge } : {}), source: e.source_ref_id, target: e.target_ref_id });
  };
  const edgeOf = (input: unknown) => (input as { edge?: unknown } | undefined)?.edge;
  return new Proxy(writer, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function") return v;
      const fn = v as (...args: unknown[]) => Promise<unknown>;
      switch (prop) {
        case "write":
          return async (...args: unknown[]) => {
            const res = (await fn.apply(target, args)) as EdgeWriteLike;
            noteWritten(edgeOf(args[0]), res);
            return res;
          };
        case "writeMany":
          return async (...args: unknown[]) => {
            const res = (await fn.apply(target, args)) as EdgeWriteLike[];
            const inputs = Array.isArray(args[0]) ? args[0] : [];
            (res ?? []).forEach((one, i) => noteWritten(edgeOf(inputs[i]), one));
            return res;
          };
        case "update":
          return async (...args: unknown[]) => {
            const res = (await fn.apply(target, args)) as EdgeChangedLike;
            noteChanged("updated", res);
            return res;
          };
        case "delete":
          return async (...args: unknown[]) => {
            const res = (await fn.apply(target, args)) as EdgeChangedLike | null;
            noteChanged("deleted", res);
            return res;
          };
        case "move":
          return async (...args: unknown[]) => {
            const m = args[0] as { edge: string; direction: "forward" | "reverse" };
            const res = (await fn.apply(target, args)) as {
              moved: boolean; ref_id: string; from_ref_id: string; to_ref_id: string; edge_ref_id: string; previous_edge_ref_id: string;
            };
            if (res?.moved) {
              // `reverse` = (from)-[EDGE]->(node); `forward` = (node)-[EDGE]->(from).
              const ends = (other: string) => (m.direction === "reverse" ? { source: other, target: res.ref_id } : { source: res.ref_id, target: other });
              r.note({ kind: "edge", op: "deleted", ref_id: res.previous_edge_ref_id, edge_type: m.edge, ...ends(res.from_ref_id) });
              r.note({ kind: "edge", op: "created", ref_id: res.edge_ref_id, edge_type: m.edge, ...ends(res.to_ref_id) });
            }
            return res;
          };
        default:
          return fn.bind(target);
      }
    },
  });
}

/** The ontology's writers: a `SchemaSource`'s that change it, and the
 *  resolver's `createEdgeSchema`. */
const SCHEMA_WRITES = new Set([
  "createSchema", "extendSchema", "deleteSchema", "ensureChildOf", "ensureEdgeSchema", "ensureWildcardSchema", "setEdgeRule", "setEdgeAliases",
  "createEdgeSchema",
]);

/** A schema writer (the engine's `schemaSource`, the backend's `schemas`
 *  resolver), each write reported as a change to a `Schema` — strut's own
 *  type, so the job and the feed never hear it; the history does. */
function watchSchemas<W extends object>(writer: W, r: GraphReporter): W {
  return new Proxy(writer, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function") return v;
      const fn = v as (...args: unknown[]) => Promise<unknown>;
      if (typeof prop !== "string" || !SCHEMA_WRITES.has(prop)) return fn.bind(target);
      return async (...args: unknown[]) => {
        const res = await fn.apply(target, args);
        r.note({ kind: "node", op: "updated", ref_id: `schema:${String(args[0])}`, node_type: "Schema" });
        return res;
      };
    },
  });
}

/** A graph backend whose writers report to `r`; everything else is the
 *  backend's own. */
export function reportingGraph<G extends object>(graph: G, r: GraphReporter): G {
  const g = graph as { nodes?: object; edges?: object; reader?: TypeReader; schemaSource?: object; schemas?: object };
  return {
    ...graph,
    ...(g.nodes ? { nodes: watchNodes(g.nodes, r, (fullReaderOf(graph) as TypeReader | undefined) ?? g.reader) } : {}),
    ...(g.edges ? { edges: watchEdges(g.edges, r) } : {}),
    ...(g.schemaSource ? { schemaSource: watchSchemas(g.schemaSource, r) } : {}),
    ...(g.schemas ? { schemas: watchSchemas(g.schemas, r) } : {}),
  } as G;
}

/**
 * The run's view of `services.graph` (plans/live-feeds.md §2): its writes
 * reported to the run's job (through `services.jobs.notify`), to the
 * deployment's feed (`services.graphChanges`) and to the history
 * (`services.history`). The bag as it is when there is no graph, or nobody
 * to tell. The consumer's bag is never mutated.
 */
export function bindGraph<TServices>(
  services: TServices,
  o: {
    runId?: string;
    id?: string;
    job?: string;
    actor?: string;
    unknownActor?: true;
    /** The run's own `on:` mark (src/packages/on.ts). */
    onWrite?: OnWriteMark;
    /** A trial: its writes start nothing (`onWrites` is not told). */
    trial?: boolean;
    debounceMs?: number;
    maxDelayMs?: number;
  },
): { services: TServices; reporter?: GraphReporter } {
  if (services == null || typeof services !== "object") return { services };
  const bag = services as {
    graph?: object & { nodes?: object; edges?: object; reader?: TypeReader };
    graphChanges?: GraphChangeFeed;
    jobs?: { notify?: (job: string, update: JobUpdateInput) => void };
    history?: Pick<HistoryCapability, "waiting" | "touch" | "skipped">;
    onWrites?: OnWrites;
  };
  const graph = bag.graph;
  if (!graph || (!graph.nodes && !graph.edges)) return { services };
  // A view on a Concept branch (`bindBranch`): its pages are recorded on the branch's git branch.
  const ns = branchOf(graph);
  const branch = ns ? ns.slice(BRANCH_NAMESPACE_PREFIX.length) : undefined;
  const notify = bag.jobs?.notify ? (job: string, update: JobUpdateInput) => bag.jobs!.notify!(job, update) : undefined;
  // A package's `on:`: never for a trial's writes, nor a branch's.
  const onWrites = bag.onWrites && !o.trial && !branch ? bag.onWrites : undefined;
  if (!bag.graphChanges && !bag.history && !onWrites && !(o.job && notify)) return { services };
  // The change feed's types come from the whole graph, whoever wrote
  // (a view's reader is held to the jobs list, src/graph/scope.ts).
  const typeReader = (fullReaderOf(graph) as TypeReader | undefined) ?? graph.reader;
  const reporter = graphReporter({
    ...(o.runId ? { runId: o.runId } : {}),
    ...(o.id ? { id: o.id } : {}),
    ...(o.job ? { job: o.job } : {}),
    ...(notify ? { notify } : {}),
    ...(bag.graphChanges ? { feed: bag.graphChanges } : {}),
    ...(typeReader ? { reader: typeReader } : {}),
    ...(bag.history ? { history: bag.history } : {}),
    ...(o.actor ? { actor: o.actor } : {}),
    ...(o.unknownActor ? { unknownActor: true } : {}),
    ...(branch ? { branch } : {}),
    ...(onWrites ? { onWrites } : {}),
    ...(o.onWrite ? { onWrite: o.onWrite } : {}),
    ...(o.debounceMs !== undefined ? { debounceMs: o.debounceMs } : {}),
    ...(o.maxDelayMs !== undefined ? { maxDelayMs: o.maxDelayMs } : {}),
  });
  return { services: { ...(services as object), graph: reportingGraph(graph, reporter) } as TServices, reporter };
}
