/**
 * The engine seams (plans/ladybug-backend.md §4): what the graph layer
 * needs from a database, as small interfaces with one implementation per
 * engine — `neo4j-engine.ts` (today's Cypher over bolt, moved here as it
 * was) and `ladybug/engine.ts` (one LadybugDB file). Everything pure —
 * validation, `key`, `search_text` and `title` composition, the edge rules,
 * the schema merge, the seeds' add-only discipline — stays in the writers
 * and the resolver and runs on both.
 *
 * Everything that crosses a seam uses the core attributes' shared names
 * (plans/graph-memory-plan.md "Core attributes"): a node's `key`,
 * `search_text`, `created_at`, `title`; an edge's `created_at`; a Schema's
 * `key_spec`. A Ladybug file stores them so. Neo4j keeps jarvis's names
 * (`node_key`, `Data_Bank`, `date_added_to_graph`, a Schema's `node_key`):
 * its engine and dialect map them (`NEO4J_NAMES`, `neo4j-engine.ts`), so a
 * caller never sees them — except raw Neo4j Cypher in the Neo4j-only
 * modules (seeds, migrations, the embedding pass, the Neo4j reader).
 *
 * Three kinds of thing cross a seam:
 *
 *   - `GraphEngine.query` / `tx`: one auto-commit statement, or a write
 *     transaction, in the engine's own Cypher. The pattern-level readers
 *     (`workspace-store.ts`, later `claims.ts` / `projector.ts`) write
 *     statements both engines accept through the `Dialect` helpers;
 *   - the engine interfaces (`NodeEngine`, `EdgeEngine`, `SchemaSource`):
 *     the statements that cannot be written neutrally — MERGE identity,
 *     labels vs a `node_type` column, `SET n += map`, `shortestPath`, the
 *     Schema meta-graph — each a method with two bodies;
 *   - plain JS values. Integers are plain numbers here; the Neo4j engine
 *     wraps what jarvis stores as an Integer (`bolt.ts`) and the Ladybug
 *     engine writes INT64 columns. No caller touches `int()`.
 *
 * No runtime imports: `claims.ts` must not load neo4j-driver, and the
 * Ladybug engine must not load it either.
 */
import type { Bolt } from "./bolt.js";
import type { Embedder } from "./node-writer.js";
import type { NodeSchema } from "./schema-resolver.js";

export type Params = Record<string, unknown>;
export type Row = Record<string, unknown>;

export type GraphKind = "neo4j" | "ladybug";

/** A statement runner inside one write transaction. */
export interface GraphTx {
  run(cypher: string, params?: Params): Promise<Row[]>;
}

/**
 * The fixed set of dialect helpers (§4), nine of them. A pattern-level
 * statement that cannot be written with these becomes a method on an
 * engine interface — there is no tenth helper. Every argument is Cypher
 * text (an alias, a `$param`, an expression), never a value.
 */
export interface Dialect {
  readonly kind: GraphKind;
  /** A node pattern of one type: ``(a:`Type` {k: $v})`` vs
   *  `(a:Node {node_type: 'Type', k: $v})`. `props` maps a property to the
   *  Cypher expression it must equal — on Ladybug one of the hot columns
   *  (every Strut and claim attribute is one; §3.1). A core attribute is
   *  named by its shared name (`key`), and Neo4j's spells it jarvis's way. */
  node(alias: string, type: string, props?: Record<string, string>): string;
  /** `a` is one of `types`: label checks vs `a.node_type IN [...]`. */
  isType(alias: string, types: readonly string[]): string;
  /** The type of a bound node: `labels(a)` (then `typeLabelOf`) vs `a.node_type`. */
  typeOf(alias: string): string;
  /** The type of a bound relationship: `type(r)` vs `label(r)`. */
  edgeType(alias: string): string;
  /** A node that is not soft-deleted: `NODE_LIVE` (`deletion.ts`) vs
   *  `a.deleted_at IS NULL` — the file has no `is_deleted`. */
  live(alias: string): string;
  /** An edge that carries no legacy flag: `EDGE_LIVE` vs `true` — on
   *  Ladybug an edge is live or gone. */
  edgeLive(alias: string): string;
  /** An integer cast: `toInteger(x)` vs `CAST(x AS INT64)`. */
  int(expr: string): string;
  lower(expr: string): string;
  /** `{a: n.a, b: n.b}` — the projection both engines return as a map;
   *  never `properties(n)` on a hot path (a Ladybug node struct carries
   *  every column). Keys are the shared names: Neo4j's reads a core
   *  attribute from its jarvis name (`{created_at: n.date_added_to_graph}`). */
  project(alias: string, fields: readonly string[]): string;
}

// ── Nodes ───────────────────────────────────────────────────────────────────

/** A type's schema, as the resolver merges it (`SchemaResolver.schema`). */
export type SchemaOf = (type: string) => Promise<Pick<NodeSchema, "attributes"> | null>;

export type WriteMode = "create" | "upsert";
export type WriteOutcome = "created" | "existing" | "restored" | "updated";

/** A node the writer validated and composed, ready for the engine: the
 *  identity, and every property as a plain value — attributes (a datetime
 *  as epoch seconds), `search_text` + `_search_fields_used`, `title`,
 *  `created_at`, the vectors. */
export interface PreparedNode {
  schema: NodeSchema;
  key: string;
  ref_id: string;
  namespace: string;
  props: Record<string, unknown>;
}

/** A stored node as the engine holds it: its type and every property,
 *  stamps included (`namespace`, `key`, `search_text`, …, under their
 *  shared names), as Neo4j's `properties(n)` — absent properties absent,
 *  never null. */
export interface RawNode {
  ref_id: string;
  type: string | undefined;
  props: Record<string, unknown>;
}

/** What a soft delete must match besides the ref_id: Strut's own nodes
 *  (`domainLabel`), or a node of one type with given property values. An
 *  EMPTY guard matches any content node in the namespace — `graph/delete-node`,
 *  a delete on a caller's say-so. */
export interface NodeGuard {
  domainLabel?: string;
  type?: string;
  props?: Record<string, unknown>;
}

/** How a soft delete goes, beyond what it matches. */
export interface SoftDeleteOptions {
  /** Run on the caller's write transaction. */
  tx?: GraphTx;
  /** Leave the node's edges in place, for a reader that follows them out of
   *  a deleted node. Readers that check liveness do not cross them. */
  keepEdges?: boolean;
  /** Why, stored as `deleted_reason` (the first delete's kept). */
  reason?: string;
}

/** What a soft delete took with it. */
export interface SoftDeleteResult {
  /** The node's in-scope edges hard-deleted with it (an erase: every edge). */
  edges: number;
  /** True when the node was erased, not hidden (`erase_on_delete`). */
  erased?: true;
}

/** What an edge delete removed: the edge as it was, by its endpoints. */
export interface EdgeDeleteResult {
  ref_id: string;
  edge: string;
  source_ref_id: string;
  target_ref_id: string;
}

export interface NodeEngine {
  /** Write one type's batch: create the misses, and on a hit SET the
   *  non-identity properties when `mode` is `upsert` or the node is
   *  soft-deleted (a restore clears both delete markers). Returns the
   *  outcome per row, input order. */
  mergeBatch(tx: GraphTx, schema: NodeSchema, namespace: string, nodes: PreparedNode[], mode: WriteMode): Promise<Array<{ ref_id: string; key: string; outcome: WriteOutcome }>>;
  /** One node as stored. `schemaOf`, when the caller has the schemas: names
   *  are mapped by what the node's type declares, not by what the node holds
   *  (Neo4j: a `created_at` the type declares is its own field, `fromNeo4j`). */
  readRaw(tx: GraphTx, ref_id: string, schemaOf?: SchemaOf): Promise<RawNode | null>;
  /** The ref_id of the node of `type` with this identity, or null. */
  refByKey(tx: GraphTx, type: string, key: string, namespace: string): Promise<string | null>;
  /** `refByKey` + `readRaw` for many identities in one read: the node of
   *  `type` under each key in `namespace`, deleted or not, by key. A key no
   *  node holds is absent. What a caller reconciling hundreds of nodes reads
   *  (concept-seed.ts), instead of a transaction per node. */
  readByKeys(tx: GraphTx, type: string, keys: readonly string[], namespace: string): Promise<Map<string, RawNode>>;
  /** Of `values` of `attribute` (`key`, or an identifier), those held by a
   *  node of `type` merged away (soft-deleted by `graph/merge`), each to the
   *  node it now lives on, chains followed. Ladybug only: a write that would
   *  match such a node lands on that one (`NodeWriter.ontoKept`). */
  mergedAway?(tx: GraphTx, type: string, attribute: string, values: unknown[], namespace: string): Promise<Map<string, string>>;
  /** The live nodes of `type` in `namespace` whose `attribute` is one of
   *  `values`: an identifier's holders (`NodeSchema.identifiers`). */
  holdersOf(tx: GraphTx, type: string, attribute: string, values: unknown[], namespace: string): Promise<Array<{ ref_id: string; key: string; value: unknown }>>;
  /** Every node of `type`, soft-deleted ones too, in every namespace: what
   *  a change of the type's key recomposes. */
  ofType(tx: GraphTx, type: string): Promise<RawNode[]>;
  /** Set `set` (attributes + `key` + search text + title + vectors, plain
   *  values) and remove `remove` on one node. */
  update(tx: GraphTx, schema: NodeSchema, ref_id: string, set: Record<string, unknown>, remove: string[]): Promise<void>;
  /** `deletion.ts`: stamp `deleted_at` (first delete kept) + `is_deleted`
   *  and hard-delete the node's in-scope edges, counted — or keep them
   *  (`keepEdges`, 0 counted). A Ladybug file always keeps them, hidden
   *  (plans/graph-temporal.md). Null when nothing matched. */
  softDelete(ref_id: string, namespace: string, guard: NodeGuard, opts?: SoftDeleteOptions): Promise<SoftDeleteResult | null>;
  /** A delete of a node whose type says `erase_on_delete`: the node, every
   *  edge it has (counted) and its vector are removed, with no `deleted_at`
   *  left to find or restore. On a Ladybug file its edges' search rows go
   *  too. In scope: a content node in `namespace`. Null when nothing matched. */
  erase(tx: GraphTx, ref_id: string, namespace: string): Promise<SoftDeleteResult | null>;
  /** Ladybug: undo a delete — `deleted_at` cleared, so the edges it kept
   *  show again. What it found: `restored`, `live` (not deleted), `merged`
   *  (deleted by a merge: unmerge it instead); null when no such node is
   *  in `namespace`. */
  restore?(ref_id: string, namespace: string): Promise<"restored" | "live" | { merged: string } | null>;
  /** Ladybug: did a write since the last call leave search rows to embed
   *  (a title change recomposed them)? Reading it clears it. */
  takeUnembedded?(): boolean;
  /** Ladybug: embed the facts' search rows still without a vector, one run
   *  at a time per handle (a call during a run asks it to go round again,
   *  and gets its promise). Never rejects: a failure is logged. */
  embedPendingRows?(embedder: Embedder): Promise<number>;
  /** Ladybug: also embed the data nodes with text and no vector, in the
   *  types `embeddable` allows (the open's backfill). Never rejects. */
  embedPendingNodes?(embedder: Embedder, embeddable: (type: string) => Promise<boolean>): Promise<number>;
  /** Ladybug: the run in flight, if any (a close waits for it). */
  idle?(): Promise<void>;
}

// ── Edges ───────────────────────────────────────────────────────────────────

export interface EdgeEndpoint {
  type: string | undefined;
  uid: string | null;
  /** The node's namespace, where the engine keeps one on edges (Ladybug). */
  namespace?: string;
}

/** One edge to merge: the writer's stamps as plain values, the caller's
 *  properties as given. */
export interface EdgeMergeRow {
  k: number;
  src: string;
  tgt: string;
  edge_key: string;
  ref_id: string;
  weight: number;
  created_at: number;
  unique_source_id?: string;
  /** The edge's namespace and author: Ladybug stores them, Neo4j (whose
   *  edges carry no namespace, as in jarvis) does not. */
  namespace?: string;
  created_by?: string;
  props: Record<string, unknown>;
}

export interface EdgeMergeResult {
  k: number;
  ref_id: string;
  created: boolean;
  source_ref_id: string;
  target_ref_id: string;
}

/** What a caller already knows of an edge it addresses by ref_id: its type
 *  lets an engine match one relationship table / type instead of all. */
export interface EdgeHint { edge?: string }

export interface EdgeEngine {
  /** Type and `unique_source_id` of every resolvable id. */
  endpoints(tx: GraphTx, ids: string[]): Promise<Map<string, EdgeEndpoint>>;
  /** One edge per (source, type, target) after the `IS_ALIAS` rewrite:
   *  ON CREATE the stamps and properties; ON MATCH a legacy flagged edge
   *  is made live and nothing else changes. */
  mergeBatch(tx: GraphTx, edge: string, rows: EdgeMergeRow[]): Promise<EdgeMergeResult[]>;
  /** Set / remove properties on the edge with this ref_id; null when there
   *  is none. */
  setProps(tx: GraphTx, ref_id: string, set: Record<string, unknown>, remove: string[], hint?: EdgeHint): Promise<{ ref_id: string; edge: string; source_ref_id: string; target_ref_id: string } | null>;
  /** The live `edge` edges from `src` to `tgt` (alias-rewritten), by ref_id. */
  findByTriple(tx: GraphTx, edge: string, src: string, tgt: string): Promise<string[]>;
  /** `DELETE r` by ref_id: the edge as it was, or null when there is none. */
  delete(ref_id: string, tx?: GraphTx, hint?: EdgeHint): Promise<EdgeDeleteResult | null>;
  /** The node `ref_id` names (its canonical ref after the alias rewrite)
   *  and its live `edge` edges that way — `forward` = `(node)-[edge]->(other)`.
   *  Null when there is no such node. */
  liveEdgesOf(tx: GraphTx, ref_id: string, edge: string, forward: boolean): Promise<{ node: string; edges: Array<{ other: string; edge_ref_id: string; props: Record<string, unknown> }> } | null>;
  /** `liveEdgesOf` for many nodes in one read, by the ref_id asked. A
   *  ref_id no node holds is absent. */
  liveEdgesOfMany(tx: GraphTx, ref_ids: readonly string[], edge: string, forward: boolean): Promise<Map<string, { node: string; edges: Array<{ other: string; edge_ref_id: string; props: Record<string, unknown> }> }>>;
  /** Would hanging `node` under `to` along `edge` make a cycle: is `to`
   *  (alias-rewritten) already below `node` that way? */
  wouldCycle(tx: GraphTx, edge: string, node: string, to: string, forward: boolean): Promise<boolean>;
  /** Copy every property of the old edge onto the new one, then put the new
   *  one's own stamps back, with `uid` as its `unique_source_id`. */
  copyProps(tx: GraphTx, fromRef: string, toRef: string, uid: string | null, hint?: EdgeHint): Promise<void>;
}

// ── The Schema meta-graph ───────────────────────────────────────────────────

/** One Schema as jarvis stores it: the flat property map (core keys and
 *  attribute declarations alike), its key spec as `key_spec`. */
export interface SchemaRow {
  type: string;
  ref_id: string | undefined;
  props: Record<string, unknown>;
}

export interface EdgeSchemaRow {
  source: string;
  target: string;
  edge_type: string;
  props: Record<string, unknown>;
}

/** The lookups `SchemaResolver.edgeSchema` tries in order (jarvis
 *  `get_schema_edge_by_edge_type`). */
export type EdgeSchemaWalk = "exact" | "source-ancestor" | "target-ancestor" | "both-ancestors" | "wildcard";

/** A live Schema matched by its type or an alias (decision 9 of
 *  plans/memory-in-workspace-graph.md): who holds the name. */
export interface NamedSchema {
  type: string;
  aliases: string[];
  managed_by?: string;
}

export interface SchemaSource {
  /** True when Strut's own types are Schema rows in the store too (a
   *  Ladybug file, seeded from `ladybug/registry.ts`): the resolver reads
   *  them there instead of from `strut-schemas.ts`. */
  readonly holdsStrutTypes: boolean;
  /** The Schema whose type matches case-insensitively, exact case first.
   *  `live` skips soft-deleted ones and the `*` sentinel. */
  schemaRow(type: string, opts?: { live?: boolean }, tx?: GraphTx): Promise<SchemaRow | null>;
  /** A node LABEL in the catalog matching case-insensitively (exact case
   *  first) — Neo4j's `db.labels()`; no such catalog on Ladybug (null). */
  labelLike(type: string, tx?: GraphTx): Promise<string | null>;
  /** The CHILD_OF ancestors of `type` (exact), nearest first, along the
   *  longest chain: their types and flat property maps. */
  ancestors(type: string, tx?: GraphTx): Promise<{ chain: string[]; rows: Array<Record<string, unknown>> }>;
  /** jarvis's `About` node: `hidden_domains` / `hidden_types` as stored
   *  (unknown shape), and `about` — whether the graph holds one at all,
   *  which says jarvis shares it (jarvis's migrations create it; strut never
   *  does). */
  hidden(tx?: GraphTx): Promise<{ domains: unknown; types: unknown; about?: boolean }>;
  findEdgeSchema(walk: EdgeSchemaWalk, source: string, edge: string, target: string, tx?: GraphTx): Promise<EdgeSchemaRow | null>;

  /** Write a new Schema from its flat map (`ref_id` included). */
  createSchema(flat: Record<string, unknown>, tx?: GraphTx): Promise<void>;
  /** Add keys to an existing Schema (exact type); nothing present changes. */
  extendSchema(type: string, props: Record<string, unknown>, tx?: GraphTx): Promise<void>;
  /** Hard-delete a Schema and its edges (a soft-deleted one being replaced). */
  deleteSchema(type: string, tx?: GraphTx): Promise<void>;
  /** Active (non-deleted) direct child schemas linked via CHILD_OF to `type`. */
  childSchemas(type: string, tx?: GraphTx): Promise<string[]>;
  /** Instance and incident edge counts for `type` across all namespaces. */
  schemaStats(type: string, tx?: GraphTx): Promise<{ live_nodes: number; deleted_nodes: number; edges: number }>;
  /** Tombstone a `:Schema` node (`deleted_at` + `is_deleted` on Neo4j; `deleted_at` on Ladybug)
   *  and soft-delete its live instances. */
  softDeleteSchema(type: string, now: number, tx?: GraphTx): Promise<{ ref_id: string | null; deleted_at: number; deleted_nodes: number; deleted_edges: number }>;
  /** Permanently detach-delete all instances (and their vectors / edge-text rows)
   *  and the `:Schema` node itself. */
  purgeSchema(type: string, tx?: GraphTx): Promise<{ ref_id: string | null; deleted_nodes: number; deleted_edges: number }>;
  /** `MERGE (child)-[:CHILD_OF]->(parent)`, stamping `ref_id` on create.
   *  False when it already existed; null when an endpoint is missing. */
  ensureChildOf(child: string, parent: string, ref_id: string, tx?: GraphTx): Promise<boolean | null>;
  /** `MERGE (source)-[:EDGE]->(target)` between two Schemas, `props`
   *  (`ref_id` included) set on create only; the edge's ref_id either way.
   *  Null when an endpoint Schema is missing. */
  ensureEdgeSchema(source: string, edge: string, target: string, props: Record<string, unknown>, tx?: GraphTx): Promise<{ created: boolean; ref_id: string } | null>;
  /** The `*` wildcard Schema sentinel. */
  ensureWildcardSchema(ref_id: string, tx?: GraphTx): Promise<void>;
  /** The properties of one live rule of edge type `edge` (its `temporal`
   *  and `cardinality` among them); null when the type has no rule. */
  edgeRule(edge: string, tx?: GraphTx): Promise<Record<string, unknown> | null>;
  /** Set `temporal` and `cardinality` (an unset one cleared) on every rule
   *  of edge type `edge`. */
  setEdgeRule(edge: string, rule: { temporal?: boolean; cardinality?: string; volatility?: string }, tx?: GraphTx): Promise<void>;
  /** Every edge type's aliases, by edge type. Present on a Ladybug file only. */
  edgeAliases?(tx?: GraphTx): Promise<Map<string, string[]>>;
  /** Set an edge type's aliases on every one of its rules. Ladybug only. */
  setEdgeAliases?(edge: string, aliases: string[], tx?: GraphTx): Promise<void>;
  /** Live Schemas whose type or an alias is one of `names`, case-blind.
   *  Present where a type's names are one-to-one across the ontology (a
   *  Ladybug file, decision 9 of plans/memory-in-workspace-graph.md); a
   *  Neo4j graph keeps jarvis's rules. */
  typesNamed?(names: string[], tx?: GraphTx): Promise<NamedSchema[]>;
  /** The migration ledger: stamp `id` as done (idempotent). */
  stampMigration(id: string): Promise<void>;
}

// ── The engine ──────────────────────────────────────────────────────────────

export interface GraphEngine {
  readonly kind: GraphKind;
  /** The namespace every node is written into (`cfg.namespace`). */
  readonly namespace: string;
  readonly dialect: Dialect;
  /** One auto-commit statement in the engine's Cypher, for a read: on a
   *  LadybugDB file it runs on the read connection, outside the writes'
   *  queue, so a write there fails while any write transaction is open.
   *  A write goes through `tx`. */
  query(cypher: string, params?: Params): Promise<Row[]>;
  /** One write transaction: all of `fn`'s statements land, or none. */
  tx<T>(fn: (tx: GraphTx) => Promise<T>): Promise<T>;
  readonly nodeEngine: NodeEngine;
  readonly edgeEngine: EdgeEngine;
  readonly schemaSource: SchemaSource;
  /** Neo4j only: the driver, for the DDL and migrations that have no
   *  Ladybug twin. */
  readonly bolt?: Bolt;
}

/** What the writers, resolver and seeds take: an engine, or a bare `Bolt`
 *  (the Neo4j engine over it — `asEngine` in `neo4j-engine.ts`). */
export type EngineLike = GraphEngine | Bolt;

/** A stored attribute value against the writer's, for whether a write changes
 *  the node (`updated_at`): scalars by value (bigint / number alike), lists
 *  elementwise; null, absent and "" are all no value, as the writer drops "". */
export function sameStored(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => sameStored(x, b[i]));
  }
  const none = (v: unknown) => v === null || v === undefined || v === "";
  if (none(a) || none(b)) return none(a) && none(b);
  return String(a) === String(b);
}
