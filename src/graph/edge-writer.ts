/**
 * jarvis-dialect edge writes (`plans/jarvis-graph-compat.md` §3, §6).
 *
 * Canonical semantics from jarvis's bulk path (`bulk_edge_helper.py:243-254`
 * + `node_service_v2.py` edge stamping) in plain Cypher — no APOC needed
 * because the edge type is static per statement:
 *
 *   - endpoints matched by `ref_id` on `:Data_Bank` (the only unique ref_id
 *     constraint), never by node_key;
 *   - `IS_ALIAS` COALESCE rewrite (jarvis node-merge parks aliases; the
 *     edge lands on the canonical node);
 *   - `edge_key` = the edge schema's `edge_key` pattern sanitized over the
 *     edge properties when it declares one, else `edgeType.toLowerCase()`;
 *   - one edge per (src, type, tgt): ON CREATE only — existing edges are
 *     never mutated, except that a legacy flagged one is made live again;
 *   - stamps: `ref_id`, `edge_key`, `weight` (1 unless given),
 *     `created_at` (epoch ms; Neo4j's `date_added_to_graph`), and `unique_source_id` when both
 *     endpoints carry the same one; NO `namespace` on edges on Neo4j
 *     (jarvis's edges have none). On Ladybug an edge is in one namespace:
 *     the one the write names, else its source node's, plus `created_by`
 *     when the write names an author;
 *   - delete = `DELETE r` (`deletion.ts`): edges are never muted or flagged.
 *
 * Validation: an edge whose SOURCE is a Strut type must be a row of the
 * closed Strut registry (§6 item 6; `ACCESSED` accepts any target). Any
 * other source type needs an edge schema between the endpoint types or
 * their ancestors (or the `*` wildcard). Both endpoints must resolve — a
 * miss is an error, not a silent zero-row no-op. An edge type whose rule is
 * `cardinality: "one"` (`EdgeRule`) holds one live edge per source node: a
 * second target is refused, never a silent replace (that is `assert`'s).
 * On a Ladybug file an edge type whose rule is `temporal` is refused
 * outright: `assert` (`temporal.ts`) alone writes its edges.
 *
 * The statements live behind `EdgeEngine` (`engine.ts`): `neo4j-engine.ts`
 * holds the MERGE and the `shortestPath` cycle check, `ladybug/engine.ts`
 * the rel-table form. This file validates and decides; it issues no Cypher.
 */
import { randomUUID } from "node:crypto";
import type { EdgeDeleteResult, EdgeMergeRow, EngineLike, GraphEngine, GraphKind, GraphTx } from "./engine.js";
import { asEngine } from "./neo4j-engine.js";
import { GraphValidationError, type WriterCallOptions } from "./node-writer.js";
import { SchemaResolver } from "./schema-resolver.js";
import { STRUT_EDGES, WILDCARD_TARGET_EDGES, isStrutType, typeLabelOf } from "./strut-schemas.js";
import { writeNamespace } from "./ladybug/namespaces.js";
import { WrittenListeners } from "./written.js";

export { typeLabelOf };

export interface EdgeInput {
  edge: string;
  source_ref_id: string;
  target_ref_id: string;
  /** Extra edge attributes — unvalidated passthrough, as in jarvis. Stamp
   *  keys (`ref_id`, `edge_key`, `weight`, `created_at`) may not
   *  be supplied — on Neo4j `date_added_to_graph`, where a `created_at` is
   *  the edge's own property (`isStamp`). On Neo4j a plain JS number is written as FLOAT; wrap with
   *  `int()` from `bolt.ts` for an Integer. */
  properties?: Record<string, unknown>;
  /** Overrides the `weight: 1` stamp on create (jarvis accepts a caller
   *  weight on POST /v2/edges). Written as an Integer when integral. */
  weight?: number;
  /** The edge's namespace, where edges have one (Ladybug); default its
   *  source node's. */
  namespace?: string;
  /** Who wrote it: the host's name for the actor (Ladybug stores it). */
  created_by?: string;
  /** The `created_at` of the link this one takes the place of (a node moved,
   *  a page a merge puts under another parent): it is dated as that one, so a
   *  run that replays a past job finds the node where it is now (`cut.ts`). */
  since?: number;
}

export interface EdgeWriteResult {
  ref_id: string;
  edge_key: string;
  created: boolean;
  /** The ref_ids the edge actually landed on after alias rewrite. */
  source_ref_id: string;
  target_ref_id: string;
}

/**
 * How `update` finds its edge: by ref_id, or by the (source, EDGE, target) triple.
 * `edge` on a ref_id locator is a hint (the type the caller knows) that keeps
 * the engine from scanning every relationship.
 */
export type EdgeLocator = { ref_id: string; edge?: string } | { edge: string; source_ref_id: string; target_ref_id: string };

const normEdge = (e: string) => e.toUpperCase().replace(/ /g, "_");
/** The engine's hint for a locator: the type, when the caller named it. */
function hintOf(where: EdgeLocator): { edge?: string } | undefined {
  return where.edge ? { edge: normEdge(where.edge) } : undefined;
}

export interface EdgeUpdate {
  /** Properties to set/overwrite (`undefined` values are skipped). */
  set?: Record<string, unknown>;
  /** Property names to remove. */
  remove?: string[];
}

export interface EdgeUpdateResult {
  ref_id: string;
  edge: string;
  source_ref_id: string;
  target_ref_id: string;
  updated: string[];
  removed: string[];
}

/** What `move` re-homes: the one live `edge` that ties `ref_id` to where it
 *  hangs now, re-pointed at `to_ref_id`. */
export interface EdgeMove {
  /** The node being moved. */
  ref_id: string;
  edge: string;
  /** Which way the edge points, from the moved node's side — graph-neighbors'
   *  `direction`: `reverse` = `(from)-[EDGE]->(node)`, `forward` =
   *  `(node)-[EDGE]->(from)`. The new edge points the same way. */
  direction: "forward" | "reverse";
  /** Where it hangs now. Needed only when it has more than one live `edge`
   *  that way. */
  from_ref_id?: string;
  to_ref_id: string;
}

export interface EdgeMoveResult {
  /** false: it already hung under `to_ref_id` — nothing written. */
  moved: boolean;
  ref_id: string;
  from_ref_id: string;
  to_ref_id: string;
  /** The live edge to `to_ref_id`. */
  edge_ref_id: string;
  /** The edge to `from_ref_id` — deleted by the move. */
  previous_edge_ref_id: string;
}

export interface EdgeWriterOptions {
  resolver?: SchemaResolver;
}

/** The writer's stamps, under the shared names and jarvis's (`created_at` is
 *  Neo4j's `date_added_to_graph`): neither may come from a caller. */
const STAMPS = new Set(["ref_id", "edge_key", "weight", "created_at", "date_added_to_graph", "unique_source_id"]);
/** The core attributes a Ladybug edge has besides the stamps: the
 *  writer's, never carried over as properties. */
const EDGE_CORE = new Set(["namespace", "created_by", "updated_at", "deleted_at", "deleted_from", "deleted_until"]);
/** Stamps `update` may never touch (`weight` is caller-settable, as on create). */
const PROTECTED = new Set(["ref_id", "edge_key", "created_at", "date_added_to_graph", "unique_source_id"]);
/** Whether a caller's property `k` is one of the writer's stamps on this
 *  engine. On Neo4j the stamp is stored as `date_added_to_graph` alone, so a
 *  `created_at` there is a property of the edge's own, as in jarvis (its
 *  Cause -[EVIDENCED_BY]-> and EvalSet -[HAS_CASE]-> declare one). */
const isStamp = (stamps: ReadonlySet<string>, k: string, kind: GraphKind): boolean => stamps.has(k) && !(kind === "neo4j" && k === "created_at");
const IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const EDGE_TYPE = /^[A-Z][A-Z0-9_]*$/;

/** When the first of some edges read off the engine was made
 *  (`EdgeEngine.liveEdgesOf`), for the one that takes their place
 *  (`EdgeInput.since`). */
export function madeAt(...edges: Array<{ props: Record<string, unknown> }>): { since?: number } {
  const at = edges.map((e) => e.props["date_added_to_graph"] ?? e.props["created_at"]).filter((x) => typeof x === "number");
  return at.length ? { since: Math.min(...at) } : {};
}

/** Registry check for one (source type, edge, target type) triple. */
export function isRegisteredEdge(edge: string, sourceType: string, targetType: string): boolean {
  return STRUT_EDGES.some(
    (r) => r.edge === edge && r.source === sourceType && (WILDCARD_TARGET_EDGES.has(edge) || r.target === targetType),
  );
}

export function edgeKeyFor(edge: string): string {
  return edge.toLowerCase();
}

/** jarvis `sanitize_edge_key`: each `-`-token of the schema's edge_key
 *  pattern is looked up (case-insensitively) in the edge properties and
 *  sanitized like node_key values. */
export function composeEdgeKey(pattern: string, properties: Record<string, unknown>): string {
  const lower = new Map(Object.entries(properties).map(([k, v]) => [k.toLowerCase(), v]));
  return pattern
    .split("-")
    .map((tok) => {
      if (!lower.has(tok.toLowerCase())) throw new GraphValidationError("MISSING_REQUIRED", "edge", `edge_key property ${tok} missing from edge data`, tok);
      return String(lower.get(tok.toLowerCase())).trim().replace(/ /g, "").toLowerCase().replace(/[^a-zA-Z0-9\s]/g, "");
    })
    .join("-");
}

interface ResolvedEdge {
  input: EdgeInput;
  edge_key: string;
  unique_source_id?: string;
  namespace?: string;
}

export class EdgeWriter {
  readonly resolver: SchemaResolver;
  /** Told of each edge a write CREATES for a caller (`created_by`): ./written.ts. */
  readonly created = new WrittenListeners();
  private readonly engine: GraphEngine;
  constructor(engine: EngineLike, opts: EdgeWriterOptions = {}) {
    this.engine = asEngine(engine);
    this.resolver = opts.resolver ?? new SchemaResolver(this.engine);
  }

  async write(input: EdgeInput, tx?: GraphTx): Promise<EdgeWriteResult> {
    const [r] = await this.writeMany([input], tx);
    return r!;
  }

  /**
   * Write many edges in one transaction — one UNWIND MERGE per edge type.
   * Results in input order. All-or-nothing: any validation failure
   * (unknown type, unregistered triple, unresolvable endpoint) writes
   * nothing. With `tx`, on the caller's transaction (an engine's `tx()`
   * does not nest), so the edges land with the caller's other statements.
   */
  async writeMany(inputs: EdgeInput[], tx?: GraphTx): Promise<EdgeWriteResult[]> {
    if (inputs.length === 0) return [];
    for (const i of inputs) validateEdgeShape(i, this.engine.kind);
    const results: EdgeWriteResult[] = new Array(inputs.length);
    const go = async (tx: GraphTx) => {
      const resolved = await this.validateEndpoints(tx, inputs);
      const byType = new Map<string, number[]>();
      inputs.forEach((i, idx) => byType.set(i.edge, [...(byType.get(i.edge) ?? []), idx]));
      for (const [edge, idxs] of byType) {
        const out = await this.mergeEdges(tx, edge, idxs.map((i) => resolved[i]!));
        idxs.forEach((i, k) => {
          results[i] = out[k]!;
        });
      }
    };
    await (tx ? go(tx) : this.engine.tx(go));
    if (this.created.size) {
      results.forEach((r, i) => {
        const by = inputs[i]!.created_by;
        if (by && r.created) this.created.tell({ kind: "edge", ref_id: r.ref_id, by });
      });
    }
    return results;
  }

  /**
   * Patch an existing edge's properties — jarvis `PATCH /v2/edges/:ref_id`
   * (`set_edge_properties`), the one way to change an edge after the
   * ON-CREATE-only MERGE. Located by `ref_id`, or by the
   * `(source, EDGE, target)` triple (alias-rewritten like a write; legacy
   * flagged edges are skipped; more than one live edge of that type between the
   * endpoints — distinct edge_keys — is an error: pass the ref_id).
   * Identity stamps (`ref_id`, `edge_key`, `created_at`,
   * `unique_source_id`) cannot be set or removed; `weight` can. On Neo4j
   * numbers write as FLOAT (an integral `weight` as Integer, like create).
   * With `tx`, on the caller's transaction.
   */
  async update(where: EdgeLocator, patch: EdgeUpdate, opts: WriterCallOptions = {}): Promise<EdgeUpdateResult> {
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch.set ?? {})) {
      if (v === undefined) continue;
      if (isStamp(PROTECTED, k, this.engine.kind)) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", "edge", "edge stamp is system-managed", k);
      if (!IDENT.test(k)) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", "edge", "edge property is not a bare identifier", k);
      set[k] = v;
    }
    const remove = [...new Set(patch.remove ?? [])];
    for (const k of remove) {
      if (isStamp(PROTECTED, k, this.engine.kind) || k === "weight") throw new GraphValidationError("UNKNOWN_ATTRIBUTE", "edge", "edge stamp is system-managed", k);
      if (!IDENT.test(k)) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", "edge", "edge property is not a bare identifier", k);
    }
    if (Object.keys(set).length === 0 && remove.length === 0) throw new GraphValidationError("MISSING_REQUIRED", "edge", "nothing to set or remove");

    const go = async (tx: GraphTx): Promise<EdgeUpdateResult> => {
      const ref_id = await this.locateEdge(tx, where);
      const r = await this.engine.edgeEngine.setProps(tx, ref_id, set, remove, hintOf(where));
      if (!r) throw new GraphValidationError("NOT_FOUND", "edge", `no edge with ref_id ${ref_id}`);
      return { ...r, updated: Object.keys(set), removed: remove };
    };
    return opts.tx ? go(opts.tx) : this.engine.tx(go);
  }

  /** The ref_id of the one edge `where` names: a ref_id as given, or the
   *  live (source, EDGE, target) triple — none is NOT_FOUND, several (distinct
   *  edge_keys) DUPLICATE_KEY. Shared by `update` and `delete`. */
  private async locateEdge(tx: GraphTx, where: EdgeLocator): Promise<string> {
    if ("ref_id" in where) {
      if (!where.ref_id) throw new GraphValidationError("MISSING_REQUIRED", "edge", "ref_id is required");
      if (where.edge !== undefined && !EDGE_TYPE.test(normEdge(where.edge))) throw new GraphValidationError("UNKNOWN_TYPE", where.edge, "edge type must match ^[A-Z][A-Z0-9_]*$");
      return where.ref_id;
    }
    const edge = where.edge.toUpperCase().replace(/ /g, "_");
    if (!EDGE_TYPE.test(edge)) throw new GraphValidationError("UNKNOWN_TYPE", edge, "edge type must match ^[A-Z][A-Z0-9_]*$");
    if (!where.source_ref_id || !where.target_ref_id) throw new GraphValidationError("MISSING_REQUIRED", edge, "source_ref_id and target_ref_id are required");
    const found = await this.engine.edgeEngine.findByTriple(tx, edge, where.source_ref_id, where.target_ref_id);
    if (found.length === 0) throw new GraphValidationError("NOT_FOUND", edge, `no ${edge} edge from ${where.source_ref_id} to ${where.target_ref_id}`);
    if (found.length > 1) throw new GraphValidationError("DUPLICATE_KEY", edge, `${found.length} ${edge} edges between those nodes — pass the edge ref_id`);
    return found[0]!;
  }

  /** Edge delete (`DELETE r`, `deletion.ts`: hard, never muted), by edge
   *  ref_id or by the (source, EDGE, target) triple like `update`. Returns the
   *  edge as it was; null when a ref_id names no edge (a triple that names
   *  none throws NOT_FOUND, like `update`). With `tx`, on the caller's
   *  transaction. */
  async delete(where: string | EdgeLocator, opts: WriterCallOptions = {}): Promise<EdgeDeleteResult | null> {
    const at: EdgeLocator = typeof where === "string" ? { ref_id: where } : where;
    const go = async (tx: GraphTx) => this.engine.edgeEngine.delete(await this.locateEdge(tx, at), tx, hintOf(at));
    return opts.tx ? go(opts.tx) : this.engine.tx(go);
  }

  /**
   * Move a node: re-point the live `edge` that ties it to where it hangs now
   * at `to_ref_id`, in one transaction. Edges cannot be re-pointed in place,
   * so the old edge is deleted and a new one written the same way round,
   * carrying the old edge's properties and its date (`EdgeInput.since`; the
   * triple is validated like any write). Refused when `to_ref_id` is the node itself or hangs under it
   * along `edge` (a cycle would cut the subtree loose). A legacy muted edge
   * to `to_ref_id` is made live rather than duplicated (`mergeEdges`).
   * With `tx`, on the caller's transaction.
   */
  async move(m: EdgeMove, opts: WriterCallOptions = {}): Promise<EdgeMoveResult> {
    const edge = m.edge.toUpperCase().replace(/ /g, "_");
    if (!EDGE_TYPE.test(edge)) throw new GraphValidationError("UNKNOWN_TYPE", edge, "edge type must match ^[A-Z][A-Z0-9_]*$");
    if (!m.ref_id || !m.to_ref_id) throw new GraphValidationError("MISSING_REQUIRED", edge, "ref_id and to_ref_id are required");
    if (m.direction !== "forward" && m.direction !== "reverse") throw new GraphValidationError("MISSING_REQUIRED", edge, "direction must be forward or reverse");
    const forward = m.direction === "forward";
    const way = forward ? `(node)-[${edge}]->(…)` : `(…)-[${edge}]->(node)`;
    const go = async (tx: GraphTx): Promise<EdgeMoveResult> => {
      const found = await this.engine.edgeEngine.liveEdgesOf(tx, m.ref_id, edge, forward);
      if (!found) throw new GraphValidationError("NOT_FOUND", edge, `no node with ref_id ${m.ref_id}`);
      const node = found.node;
      const current = found.edges;
      const hits = m.from_ref_id ? current.filter((r) => r.other === m.from_ref_id) : current;
      if (hits.length === 0) {
        throw new GraphValidationError(
          "NOT_FOUND",
          edge,
          m.from_ref_id
            ? `no live ${way} edge between ${node} and ${m.from_ref_id}`
            : `${node} has no live ${way} edge — nothing to move (graph/create-triplet attaches it)`,
        );
      }
      if (hits.length > 1) {
        throw new GraphValidationError("DUPLICATE_KEY", edge, `${node} has ${hits.length} live ${way} edges (to ${hits.map((h) => h.other).join(", ")}) — pass from_ref_id`);
      }
      const old = hits[0]!;
      const from = old.other;
      const unmoved = { moved: false, ref_id: node, from_ref_id: from, to_ref_id: m.to_ref_id, edge_ref_id: old.edge_ref_id, previous_edge_ref_id: old.edge_ref_id };
      if (m.to_ref_id === from) return unmoved;
      if (m.to_ref_id === node) throw new GraphValidationError("WRONG_TYPE", edge, "a node cannot be moved under itself");

      // Everything below the node along `edge` — the target must not be there.
      if (await this.engine.edgeEngine.wouldCycle(tx, edge, node, m.to_ref_id, forward)) {
        throw new GraphValidationError("WRONG_TYPE", edge, `${m.to_ref_id} is under ${node} along ${edge} — moving there would make a cycle`);
      }

      const props = Object.fromEntries(Object.entries(old.props).filter(([k]) => !STAMPS.has(k) && !EDGE_CORE.has(k) && k !== "is_muted" && k !== "is_deleted"));
      // The moved edge keeps its namespace and author (Ladybug's; Neo4j has neither).
      const kept = { ...Object.fromEntries(["namespace", "created_by"].filter((k) => typeof old.props[k] === "string").map((k) => [k, old.props[k] as string])), ...madeAt(old) };
      const input: EdgeInput = forward
        ? { edge, source_ref_id: node, target_ref_id: m.to_ref_id, properties: props, ...kept }
        : { edge, source_ref_id: m.to_ref_id, target_ref_id: node, properties: props, ...kept };
      validateEdgeShape(input, this.engine.kind);
      const resolved = await this.validateEndpoints(tx, [input], old.edge_ref_id);
      // Where the new parent already lists it, that edge stands with its own
      // date: a run with a cut before it finds the node under neither.
      const [written] = await this.mergeEdges(tx, edge, resolved);
      // `to_ref_id` was an alias of where it already hangs.
      if (written!.ref_id === old.edge_ref_id) return unmoved;
      // The old edge's properties verbatim, its own stamps back on top.
      if (written!.created) await this.engine.edgeEngine.copyProps(tx, old.edge_ref_id, written!.ref_id, resolved[0]!.unique_source_id ?? null, { edge });
      await this.engine.edgeEngine.delete(old.edge_ref_id, tx, { edge });
      return {
        moved: true,
        ref_id: node,
        from_ref_id: from,
        to_ref_id: forward ? written!.target_ref_id : written!.source_ref_id,
        edge_ref_id: written!.ref_id,
        previous_edge_ref_id: old.edge_ref_id,
      };
    };
    return opts.tx ? go(opts.tx) : this.engine.tx(go);
  }

  /** Resolve every endpoint's type label and check each triple: Strut
   *  registry for Strut sources, the edge-schema rules for the rest, then the edge type's cardinality. Throws on a missing endpoint, a
   *  disallowed triple or a full slot. `replacing`: the edge a move deletes
   *  once this one is written, which holds no slot. */
  private async validateEndpoints(tx: GraphTx, inputs: EdgeInput[], replacing?: string): Promise<ResolvedEdge[]> {
    const ids = [...new Set(inputs.flatMap((i) => [i.source_ref_id, i.target_ref_id]))];
    const nodes = await this.engine.edgeEngine.endpoints(tx, ids);
    const out: ResolvedEdge[] = [];
    const single: EdgeInput[] = [];
    for (const i of inputs) {
      const s = nodes.get(i.source_ref_id);
      const t = nodes.get(i.target_ref_id);
      if (!s) throw new GraphValidationError("MISSING_REQUIRED", i.edge, `source ${i.source_ref_id} does not resolve`, "source_ref_id");
      if (!t) throw new GraphValidationError("MISSING_REQUIRED", i.edge, `target ${i.target_ref_id} does not resolve`, "target_ref_id");
      const st = s.type;
      const tt = t.type;
      if (!st) throw new GraphValidationError("WRONG_TYPE", i.edge, "source node has no type label", "source_ref_id");
      let edge_key = edgeKeyFor(i.edge);
      if (isStrutType(st)) {
        if (!isRegisteredEdge(i.edge, st, tt ?? "")) {
          throw new GraphValidationError("WRONG_TYPE", i.edge, `${st}-[${i.edge}]->${tt ?? "?"} is not a registered Strut edge`);
        }
      } else {
        const match = await this.resolver.edgeSchema(i.edge, st, tt ?? "", tx);
        if (!match) throw new GraphValidationError("WRONG_TYPE", i.edge, `Invalid edge type: ${i.edge} (no edge schema ${st}-[${i.edge}]->${tt ?? "?"})`);
        const pattern = match.properties["edge_key"];
        if (typeof pattern === "string" && pattern) edge_key = composeEdgeKey(pattern, i.properties ?? {});
        // A temporal type's edges carry two clocks and a sentence: `assert` alone writes them (`temporal.ts`).
        if (match.rule.temporal && this.engine.kind === "ladybug") throw new GraphValidationError("WRONG_TYPE", i.edge, `${i.edge} is a temporal edge type: write it with graph/assert`);
        if (match.rule.cardinality === "one") single.push(i);
      }
      out.push({ input: i, edge_key, unique_source_id: s.uid && s.uid === t.uid ? s.uid : undefined, namespace: edgeNamespace(i, s.namespace) });
    }
    await this.refuseFullSlots(tx, single, replacing);
    return out;
  }

  /** `cardinality: "one"`: one live edge of the type per source node (the
   *  slot). An edge to another target than the one the slot holds, or two
   *  in one write, is refused; the same edge again is the existing one. */
  private async refuseFullSlots(tx: GraphTx, inputs: EdgeInput[], replacing?: string): Promise<void> {
    const wanted = new Map<string, string>();
    for (const i of inputs) {
      const slot = `${i.source_ref_id}\u0000${i.edge}`;
      const other = wanted.get(slot);
      if (other !== undefined && other !== i.target_ref_id) throw new GraphValidationError("DUPLICATE_KEY", i.edge, `${i.edge} has cardinality one: this write gives ${i.source_ref_id} two (to ${other} and ${i.target_ref_id})`);
      wanted.set(slot, i.target_ref_id);
    }
    for (const i of inputs) {
      const held = await this.engine.edgeEngine.liveEdgesOf(tx, i.source_ref_id, i.edge, true);
      const other = held?.edges.find((e) => e.other !== i.target_ref_id && e.edge_ref_id !== replacing);
      if (other) throw new GraphValidationError("DUPLICATE_KEY", i.edge, `${i.edge} has cardinality one and ${i.source_ref_id} already has one, to ${other.other}: delete or move it first`);
    }
  }

  /** Stamp every edge (`ref_id`, `edge_key`, `weight` 1 unless given,
   *  `created_at`, `unique_source_id` when both ends share one) and
   *  merge the batch; results in input order. */
  private async mergeEdges(tx: GraphTx, edge: string, edges: ResolvedEdge[]): Promise<EdgeWriteResult[]> {
    const rows: EdgeMergeRow[] = edges.map((e, k) => ({
      k,
      src: e.input.source_ref_id,
      tgt: e.input.target_ref_id,
      edge_key: e.edge_key,
      ref_id: randomUUID(),
      weight: e.input.weight ?? 1,
      created_at: e.input.since ?? Date.now(),
      ...(e.input.since !== undefined ? { moved: true as const } : {}),
      ...(e.unique_source_id ? { unique_source_id: e.unique_source_id } : {}),
      ...(e.namespace ? { namespace: e.namespace } : {}),
      ...(e.input.created_by !== undefined ? { created_by: e.input.created_by } : {}),
      props: e.input.properties ?? {},
    }));
    const out = await this.engine.edgeEngine.mergeBatch(tx, edge, rows);
    const byK = new Map(out.map((r) => [r.k, r]));
    return edges.map((e, k) => {
      const r = byK.get(k)!;
      return { ref_id: r.ref_id, edge_key: e.edge_key, created: r.created, source_ref_id: r.source_ref_id, target_ref_id: r.target_ref_id };
    });
  }
}

/** An edge's namespace where its endpoints have one (Ladybug): the one asked
 *  for, else the source's. Undefined on Neo4j. */
function edgeNamespace(i: EdgeInput, source: string | undefined): string | undefined {
  if (source === undefined) return undefined;
  return i.namespace === undefined ? source : writeNamespace(i.edge, i.namespace, source);
}

function validateEdgeShape(i: EdgeInput, kind: GraphKind): void {
  if (!EDGE_TYPE.test(i.edge)) throw new GraphValidationError("UNKNOWN_TYPE", i.edge, "edge type must match ^[A-Z][A-Z0-9_]*$");
  if (!i.source_ref_id || !i.target_ref_id) throw new GraphValidationError("MISSING_REQUIRED", i.edge, "source_ref_id and target_ref_id are required");
  for (const k of Object.keys(i.properties ?? {})) {
    if (isStamp(STAMPS, k, kind)) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", i.edge, "edge stamp is system-managed", k);
    if (!IDENT.test(k)) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", i.edge, "edge property is not a bare identifier", k);
  }
}
