/**
 * WHAT A TEST ON A PAST JOB WRITES, kept apart (`RunTrial.own`, src/trials.ts).
 * Its runs read the graph as it was at their cut (./cut.ts), so what they make
 * must be there for them, and not take the place of what was made since. Each
 * sample has a namespace of its own, that only its runs read:
 *
 *   - a NODE they create goes there, unless one they see holds its key: then
 *     the write lands on that one, as any write does. One made since the cut
 *     that holds the key is neither shown nor touched;
 *   - an EDGE they create is marked with it (Neo4j keeps the mark as a
 *     property: its edges have no namespace of their own), under an edge_key
 *     of its own, so an edge made since between the same two nodes is not
 *     taken for it;
 *   - a node or an edge they do not see is not there for a write either.
 *
 * An edit or a delete of what was there before the cut is made where it is, in
 * the graph everyone reads, as every trial's is; so is a move from one place
 * there to another. But nothing there is ended for something that goes with the
 * test: a node moved under one the run made keeps its old place too, and a fact
 * the run's own replaces still holds (graph/assert, ./temporal.ts).
 *
 * The name is a branch's (`branch-…`), so every read that leaves the Concept
 * branches out leaves these out. The branches service makes it and clears it
 * once the sample is judged (src/branches.ts, `apart`).
 */
import type { GraphBackend } from "./backend.js";
import { cutSql, type GraphCut } from "./cut.js";
import { EdgeWriter } from "./edge-writer.js";
import type { EdgeEngine, GraphTx, NodeEngine } from "./engine.js";
import { GraphValidationError, NodeWriter } from "./node-writer.js";

/** Each open namespace, and the sources of the edges written into it: a Neo4j
 *  edge is found from its node, never by a scan of every edge. */
const open = new Map<string, Set<string>>();

export const openApart = (own: string): void => void open.set(own, new Set());

/** An edge of `own` from `source`, for `clearApart`. Refused once the sample
 *  is over: nothing would clear what a run still going writes. */
export function noteApart(own: string, source?: string): void {
  const from = open.get(own);
  if (!from) throw new GraphValidationError("NOT_FOUND", "?", "this test on a past job is over: what it writes is no longer kept");
  if (source) from.add(source);
}

/** The edges of `own` between nodes that stay, gone; its nodes are the
 *  branches service's to delete. After a restart their sources are not
 *  known, and every edge is looked at. */
export async function clearApart(b: GraphBackend, own: string): Promise<void> {
  const from = open.get(own);
  open.delete(own);
  if (from?.size === 0) return;
  const at = b.kind === "neo4j" ? "(s:Data_Bank)" : "(s:Node)";
  await b.tx((tx) => tx.run(`MATCH ${at}-[r]->() WHERE ${from ? "s.ref_id IN $from AND " : ""}r.namespace = $own DELETE r`, { own, ...(from ? { from: [...from] } : {}) }));
}

/** `base` with some methods replaced; every other runs on `base` itself. */
const over = <T extends object>(base: T, mine: Partial<T>): T =>
  new Proxy(base, {
    get(target, prop) {
      if (prop in mine) return mine[prop as keyof T];
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });

/** `b` writing as above for a run held to `cut`, its reads as they were.
 *  `query` is its unscoped one. */
export function writesApart<B extends GraphBackend>(b: B, cut: GraphCut & { own: string }, query: GraphBackend["query"]): B {
  const { own } = cut;
  const { nodeEngine: nodes, edgeEngine: edges } = b;
  const sql = cutSql(b.kind, cut);
  const label = b.kind === "neo4j" ? "Data_Bank" : "Node";

  /** Of `ids`, the nodes the run sees, each with whether it is its own. */
  const seen = async (tx: GraphTx, ids: string[]): Promise<Map<string, boolean>> => {
    if (!ids.length) return new Map();
    const rows = await tx.run(`UNWIND $ids AS id MATCH (n:${label} {ref_id: id}) WHERE true${sql.node("n")} RETURN id, n.namespace = $cut_own AS own`, { ids: [...new Set(ids)], ...sql.params });
    return new Map(rows.map((r) => [String(r["id"]), r["own"] === true]));
  };
  /** The edges of one type at any of `refs` that the run sees. */
  const seenEdges = async (tx: GraphTx, edge: string, refs: string[]): Promise<Set<string>> =>
    new Set((await tx.run(`MATCH (a:${label})-[r:\`${edge}\`]-() WHERE a.ref_id IN $refs${sql.edge("r")} RETURN DISTINCT r.ref_id AS id`, { refs, ...sql.params })).map((r) => String(r["id"])));
  /** The namespace a node is in, asked for in `ns`; undefined when the run does not see it. */
  const placeOf = async (ref_id: string, ns: string, tx: GraphTx = { run: query }): Promise<string | undefined> => {
    const mine = (await seen(tx, [ref_id])).get(ref_id);
    return mine === undefined ? undefined : mine ? own : ns;
  };

  const nodeEngine = over<NodeEngine>(nodes, {
    readRaw: async (tx, ref_id, schemaOf) => ((await seen(tx, [ref_id])).size ? nodes.readRaw(tx, ref_id, schemaOf) : null),
    async mergeBatch(tx, schema, namespace, batch, mode) {
      const held = await nodes.readByKeys(tx, schema.type, batch.map((n) => n.key), namespace);
      const sees = await seen(tx, [...held.values()].map((n) => n.ref_id));
      const at = batch.map((n) => (sees.has(held.get(n.key)?.ref_id ?? "") ? namespace : own));
      if (at.includes(own)) noteApart(own);
      const out: Awaited<ReturnType<NodeEngine["mergeBatch"]>> = new Array(batch.length);
      for (const ns of new Set(at)) {
        const idx = at.flatMap((n, k) => (n === ns ? [k] : []));
        const done = await nodes.mergeBatch(tx, schema, ns, idx.map((k) => ({ ...batch[k]!, namespace: ns })), mode);
        idx.forEach((k, j) => (out[k] = done[j]!));
      }
      return out;
    },
    async holdersOf(tx, type, attribute, values, namespace) {
      const all = (await Promise.all([...new Set([namespace, own])].map((ns) => nodes.holdersOf(tx, type, attribute, values, ns)))).flat();
      const sees = await seen(tx, all.map((h) => h.ref_id));
      return all.filter((h) => sees.has(h.ref_id));
    },
    // Made in place, in the graph everyone reads: an identifier a node the run
    // does not see holds stays that node's (a key is refused the same way).
    async update(tx, schema, ref_id, set, remove) {
      const ns = String((await nodes.readRaw(tx, ref_id))?.props["namespace"] ?? b.namespace);
      for (const id of schema.identifiers ?? []) {
        const value = set[id];
        if (value === undefined || value === null || value === "") continue;
        if ((await nodes.holdersOf(tx, schema.type, id, [value], ns)).some((h) => h.ref_id !== ref_id)) throw new GraphValidationError("DUPLICATE_KEY", schema.type, "another node already has it: an identifier names one node", id);
      }
      return nodes.update(tx, schema, ref_id, set, remove);
    },
    async softDelete(ref_id, namespace, guard, opts) {
      const ns = await placeOf(ref_id, namespace, opts?.tx);
      return ns ? nodes.softDelete(ref_id, ns, guard, opts) : null;
    },
    async erase(tx, ref_id, namespace) {
      const ns = await placeOf(ref_id, namespace, tx);
      return ns ? nodes.erase(tx, ref_id, ns) : null;
    },
    ...(nodes.restore
      ? {
          async restore(ref_id: string, namespace: string) {
            const ns = await placeOf(ref_id, namespace);
            return ns ? nodes.restore!(ref_id, ns) : null;
          },
        }
      : {}),
  });

  const edgeEngine = over<EdgeEngine>(edges, {
    async endpoints(tx, ids) {
      const sees = await seen(tx, ids);
      return edges.endpoints(tx, ids.filter((id) => sees.has(id)));
    },
    async mergeBatch(tx, edge, rows) {
      const there = new Set(
        (
          await tx.run(
            `UNWIND $rows AS e MATCH (s:${label} {ref_id: e.src})-[r:\`${edge}\` {edge_key: e.key}]->(t:${label} {ref_id: e.tgt}) WHERE ${b.dialect.edgeLive("r")}${sql.edge("r")} RETURN e.k AS k`,
            { rows: rows.map((e) => ({ k: e.k, src: e.src, tgt: e.tgt, key: e.edge_key })), ...sql.params },
          )
        ).map((r) => Number(r["k"])),
      );
      return edges.mergeBatch(
        tx,
        edge,
        rows.map((e) => {
          if (there.has(e.k)) return e;
          noteApart(own, e.src);
          return { ...e, edge_key: `${e.edge_key}-${own}`, namespace: own, ...(b.kind === "neo4j" ? { props: { ...e.props, namespace: own } } : {}) };
        }),
      );
    },
    async findByTriple(tx, edge, src, tgt) {
      const found = await edges.findByTriple(tx, edge, src, tgt);
      const sees = found.length ? await seenEdges(tx, edge, [src]) : new Set<string>();
      return found.filter((id) => sees.has(id));
    },
    async liveEdgesOf(tx, ref_id, edge, forward) {
      const of = await edges.liveEdgesOf(tx, ref_id, edge, forward);
      if (!of?.edges.length) return of;
      const sees = await seenEdges(tx, edge, [of.node]);
      return { ...of, edges: of.edges.filter((e) => sees.has(e.edge_ref_id)) };
    },
    async liveEdgesOfMany(tx, ref_ids, edge, forward) {
      const all = await edges.liveEdgesOfMany(tx, ref_ids, edge, forward);
      const at = [...all.values()].filter((x) => x.edges.length).map((x) => x.node);
      const sees = at.length ? await seenEdges(tx, edge, at) : new Set<string>();
      return new Map([...all].map(([id, x]) => [id, { ...x, edges: x.edges.filter((e) => sees.has(e.edge_ref_id)) }]));
    },
  });

  const move: EdgeWriter["move"] = (m, opts) => {
    let mine: boolean | undefined;
    let edit = false;
    const engineOf = over<EdgeEngine>(edgeEngine, {
      async liveEdgesOf(tx, ref_id, edge, forward) {
        const of = await edgeEngine.liveEdgesOf(tx, ref_id, edge, forward);
        mine ??= of?.edges.some((e) => (!m.from_ref_id || e.other === m.from_ref_id) && e.props["namespace"] === own) ?? false;
        return of;
      },
      async mergeBatch(tx, edge, rows) {
        edit = !mine && ![...(await seen(tx, rows.flatMap((e) => [e.src, e.tgt]))).values()].includes(true);
        return (edit ? edges : edgeEngine).mergeBatch(tx, edge, rows);
      },
      delete: async (ref_id, tx, hint) => (mine || edit ? edges.delete(ref_id, tx, hint) : null),
    });
    return new EdgeWriter({ ...engine, edgeEngine: engineOf }, { resolver: b.schemas }).move(m, opts);
  };

  const engine = { kind: b.kind, dialect: b.dialect, namespace: b.namespace, query, tx: b.tx.bind(b), nodeEngine, edgeEngine, schemaSource: b.schemaSource };
  return {
    ...b,
    nodeEngine,
    edgeEngine,
    nodes: new NodeWriter(engine, { ...(b.embedder ? { embedder: b.embedder } : {}), resolver: b.schemas }),
    edges: over(new EdgeWriter(engine, { resolver: b.schemas }), { move }),
  };
}
