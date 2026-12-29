/**
 * The Ladybug engine (plans/ladybug-backend.md §3, §4): the three seams of
 * `engine.ts` over one LadybugDB file — one `Node` table whose columns are
 * the ontology's attributes, one rel table per edge type, a `Migration`
 * ledger. The writers and the resolver above it are the
 * shared ones; this file is the statements.
 *
 *   - identity is `(node_type, key)`, resolved by a pre-read in the
 *     write transaction (MERGE needs the primary key): the misses are
 *     CREATEd in one UNWIND with their `ref_id`s, the hits SET one by one
 *     with explicit column lists;
 *   - a delete hides, never erases: a node's delete is its `deleted_at`
 *     alone, its edges and their search rows kept, hidden because an end is
 *     deleted and back when it is restored; an edge's delete is the edge's
 *     `deleted_at` (and its search row's). `edgeLive` is that column unset;
 *   - identity is per namespace (`namespaces.ts`): `(node_type, namespace,
 *     key)`, so one key in two namespaces is two nodes. An edge is in one
 *     namespace too: the writer's, else its source node's;
 *   - the schema source is the file's `Schema` rows (`ontology.ts`), seeded
 *     from `registry.ts` at open and written at runtime: a new attribute
 *     adds its column, a new edge type its rel table. The columns and rel
 *     tables a write checks against are the file's catalog.
 *
 * Integers are plain numbers here (INT64 reads back as a number); a JS
 * number into an INT64 column is written as given, the writer having
 * validated it an integer.
 */
import type {
  Dialect,
  EdgeEndpoint,
  EdgeEngine,
  EdgeMergeResult,
  EdgeMergeRow,
  EdgeSchemaRow,
  EdgeSchemaWalk,
  GraphEngine,
  NamedSchema,
  GraphTx,
  NodeEngine,
  NodeGuard,
  SoftDeleteOptions,
  SoftDeleteResult,
  EdgeDeleteResult,
  Params,
  PreparedNode,
  RawNode,
  Row,
  SchemaRow,
  SchemaSource,
  WriteMode,
  WriteOutcome,
} from "../engine.js";
import { sameStored, type EdgeHint } from "../engine.js";
import { GraphValidationError, type Embedder } from "../node-writer.js";
import type { NodeSchema } from "../schema-resolver.js";
import type { LadybugHandle } from "./db.js";
import * as ontology from "./ontology.js";
import { SCHEMA_EDGE, catalogOf, readCatalog, type Catalog, type LadybugCatalog } from "./ontology.js";
import { mergedInto } from "./merge.js";
import { backFrom } from "../cut.js";
import { namespaceName, writeNamespace } from "./namespaces.js";
import { deleteEdgeRows, embedPendingRows, recomposeRowsOf } from "./temporal.js";
import { ALL_EDGE_COLUMNS, EDGE_TEXT_TYPE, GENERIC_COLUMNS, LADYBUG_STRUT_TYPES, MERGE_TYPE, SCHEMA_TYPE, edgeColumnsOf } from "./registry.js";

const q = (s: string) => `\`${s}\``;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

export const LADYBUG_DIALECT: Dialect = {
  kind: "ladybug",
  node: (alias, type, props) =>
    `(${alias}:Node {node_type: ${lit(type)}${props ? `, ${Object.entries(props).map(([k, v]) => `${q(k)}: ${v}`).join(", ")}` : ""}})`,
  isType: (alias, types) => `${alias}.node_type IN [${types.map(lit).join(", ")}]`,
  typeOf: (alias) => `${alias}.node_type`,
  edgeType: (alias) => `label(${alias})`,
  live: (alias) => `${alias}.deleted_at IS NULL`,
  edgeLive: (alias) => `${alias}.deleted_at IS NULL`,
  int: (expr) => `CAST(${expr} AS INT64)`,
  lower: (expr) => `lower(${expr})`,
  project: (alias, fields) => `{${fields.map((f) => `${q(f)}: ${alias}.${q(f)}`).join(", ")}}`,
};

/** Identity props never touched after create. */
const PRESERVED = new Set(["ref_id", "key", "namespace", "node_type", "created_at"]);
/** Edge stamps the writer sets on create and `setProps` never touches
 *  (`updated_at` it moves itself). */
const EDGE_STAMPS = new Set(["ref_id", "edge_key", "created_at", "namespace", "created_by", "updated_at", "deleted_at", "deleted_from", "deleted_until"]);

/** The SET that brings a deleted edge back, `added` its row's date: now, or,
 *  for one that takes another's place (`moved`), that one's. A moved one was
 *  there as long as that one was, and is never one that was gone. */
const edgeBack = (moved: boolean, added: string) =>
  [
    ...(moved
      ? [`r.created_at = CASE WHEN r.created_at < CAST(${added} AS INT64) THEN r.created_at ELSE CAST(${added} AS INT64) END`, "r.deleted_from = NULL", "r.deleted_until = NULL", "r.deleted_at = NULL"]
      : [backFrom("r", added)]),
    `r.updated_at = CAST(${writtenAt(moved, added)} AS INT64)`,
  ].join(", ");
/** When an edge was written: its own date, but for a moved one, dated as the one it replaces. */
const writtenAt = (moved: boolean, added: string) => (moved ? "$now" : added);

export class LadybugEngine implements GraphEngine {
  readonly kind = "ladybug" as const;
  readonly dialect = LADYBUG_DIALECT;
  readonly nodeEngine: NodeEngine;
  readonly edgeEngine: EdgeEngine;
  readonly schemaSource: LadybugSchemas;
  /** The file's tables, shared by every engine and reader over the handle. */
  readonly catalog: LadybugCatalog;

  constructor(
    readonly lbug: LadybugHandle,
    readonly namespace: string,
  ) {
    this.catalog = catalogOf(lbug);
    this.nodeEngine = new LadybugNodes(lbug, namespace, this.catalog);
    this.edgeEngine = new LadybugEdges(lbug, this.catalog);
    this.schemaSource = new LadybugSchemas(lbug, this.catalog);
  }

  query(cypher: string, params: Params = {}): Promise<Row[]> {
    return this.lbug.query(cypher, params);
  }

  tx<T>(fn: (tx: GraphTx) => Promise<T>): Promise<T> {
    return this.lbug.withWrite(fn);
  }
}

/** Runs on the transaction when there is one, else as one auto-commit write. */
const on = (lbug: LadybugHandle, tx: GraphTx | undefined, cypher: string, params: Params = {}) =>
  tx ? tx.run(cypher, params) : lbug.exclusive((w) => w(cypher, params));

/** The catalog, read again on `tx` when it lacks what `has` asks for (a
 *  column or table this transaction just made). The shared cache is left
 *  alone: a miss is as often a name the file never had, and a schema write
 *  drops the cache itself once it commits. */
async function catalogFor(catalog: LadybugCatalog, tx: GraphTx, has: (c: Catalog) => boolean): Promise<Catalog> {
  const cached = await catalog.get();
  if (has(cached)) return cached;
  return readCatalog((cypher, params) => tx.run(cypher, params));
}

// ── Nodes ───────────────────────────────────────────────────────────────────

class LadybugNodes implements NodeEngine {
  constructor(
    private readonly lbug: LadybugHandle,
    private readonly ns: string,
    private readonly catalog: LadybugCatalog,
  ) {}

  /** The file's columns, with every one of `names` in it if the file has it. */
  private async known(tx: GraphTx, names: string[]): Promise<Record<string, string>> {
    return (await catalogFor(this.catalog, tx, (c) => names.every((k) => k in c.columns))).columns;
  }

  /** The writer's props as columns: every key must be an attribute of the
   *  schema or one of the generic columns the writer fills. */
  private async columns(tx: GraphTx, schema: NodeSchema, props: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    const known = await this.known(tx, Object.keys(props));
    for (const [k, v] of Object.entries(props)) {
      if (!(k in schema.attributes) && !(k in GENERIC_COLUMNS)) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", schema.type, "not a column of the ladybug Node table", k);
      if (!known[k]) throw new GraphValidationError("UNKNOWN_ATTRIBUTE", schema.type, "not a column of the ladybug Node table", k);
      out[k] = v;
    }
    return out;
  }

  async mergeBatch(tx: GraphTx, schema: NodeSchema, asked: string, nodes: PreparedNode[], mode: WriteMode) {
    if (schema.type === EDGE_TEXT_TYPE) throw new GraphValidationError("WRONG_TYPE", schema.type, "an edge's search row is written with its edge, by graph/assert");
    if (schema.type === MERGE_TYPE) throw new GraphValidationError("WRONG_TYPE", schema.type, "a merge's record is written by graph/merge");
    const namespace = writeNamespace(schema.type, asked, this.ns);
    const found = await tx.run(
      `UNWIND $keys AS k MATCH (n:Node {node_type: $type, namespace: $ns, \`key\`: k}) RETURN k AS k, n.ref_id AS ref_id, n.deleted_at IS NOT NULL AS deleted`,
      { keys: nodes.map((n) => n.key), type: schema.type, ns: namespace },
    );
    const hits = new Map(found.map((r) => [String(r["k"]), { ref_id: String(r["ref_id"]), deleted: r["deleted"] === true }]));

    const misses = nodes.filter((n) => !hits.has(n.key));
    if (misses.length) {
      const rows = await Promise.all(misses.map(async (n) => ({
        ref_id: n.ref_id,
        key: n.key,
        namespace,
        node_type: schema.type,
        ...(await this.columns(tx, schema, n.props)),
      })));
      // One row shape for the batch; a column null on every row is left out.
      const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => rows.some((r) => r[c as keyof typeof r] != null));
      await tx.run(`UNWIND $rows AS r CREATE (n:Node {${columns.map((c) => `${q(c)}: r.${q(c)}`).join(", ")}})`, {
        rows: rows.map((r) => Object.fromEntries(columns.map((c) => [c, (r as Record<string, unknown>)[c] ?? null]))),
      });
    }

    for (const n of nodes) {
      const hit = hits.get(n.key);
      if (!hit || (mode !== "upsert" && !hit.deleted)) continue;
      const set = await this.columns(tx, schema, n.props);
      if (!hit.deleted && !(await this.changed(tx, schema, hit.ref_id, set))) delete set["updated_at"]; // a resync that changes nothing keeps its stamp
      const params: Params = { ref_id: hit.ref_id };
      const assigns: string[] = [];
      let i = 0;
      for (const [k, v] of Object.entries(set)) {
        if (PRESERVED.has(k)) continue;
        params[`v${i}`] = v;
        // Who made it is kept; one learned later fills a node made without.
        assigns.push(k === "created_by" ? `n.created_by = coalesce(n.created_by, $v${i++})` : `n.${q(k)} = $v${i++}`);
      }
      if (hit.deleted) {
        params["now"] = Date.now();
        assigns.push(backFrom("n", "$now"), "n.deleted_reason = NULL");
      }
      const retitled = await this.retitles(tx, hit.ref_id, set);
      if (assigns.length) await tx.run(`MATCH (n:Node {ref_id: $ref_id}) SET ${assigns.join(", ")}`, params);
      if (retitled && (await recomposeRowsOf(tx, hit.ref_id, Date.now())).length) this.unembedded = true;
    }

    return nodes.map((n) => {
      const hit = hits.get(n.key);
      let outcome: WriteOutcome;
      if (!hit) outcome = "created";
      else if (hit.deleted) outcome = "restored";
      else if (mode === "upsert") outcome = "updated";
      else outcome = "existing";
      return { ref_id: hit?.ref_id ?? n.ref_id, key: n.key, outcome };
    });
  }

  /** Would writing `set` over the stored row change an attribute? The search
   *  text, the title and the vectors follow from the attributes. */
  private async changed(tx: GraphTx, schema: NodeSchema, ref_id: string, set: Record<string, unknown>): Promise<boolean> {
    const rows = await tx.run(`MATCH (n:Node {ref_id: $ref_id}) RETURN n`, { ref_id });
    const stored = (rows[0]?.["n"] ?? {}) as Record<string, unknown>;
    return Object.entries(set).some(([k, v]) => k in schema.attributes && k !== "updated_at" && !sameStored(stored[k], v));
  }

  async readRaw(tx: GraphTx, ref_id: string): Promise<RawNode | null> {
    const rows = await tx.run(`MATCH (n:Node {ref_id: $ref_id}) RETURN n`, { ref_id });
    if (rows.length === 0) return null;
    const { node_type, ...props } = rows[0]!["n"] as Record<string, unknown>;
    return { ref_id, type: typeof node_type === "string" ? node_type : undefined, props };
  }

  async refByKey(tx: GraphTx, type: string, key: string, namespace: string): Promise<string | null> {
    const rows = await tx.run(`MATCH (n:Node {node_type: $type, namespace: $ns, \`key\`: $k}) RETURN n.ref_id AS ref_id LIMIT 1`, { type, k: key, ns: writeNamespace(type, namespace, this.ns) });
    return rows.length ? String(rows[0]!["ref_id"]) : null;
  }

  async readByKeys(tx: GraphTx, type: string, keys: readonly string[], namespace: string): Promise<Map<string, RawNode>> {
    const out = new Map<string, RawNode>();
    if (!keys.length) return out;
    const rows = await tx.run(`UNWIND $keys AS k MATCH (n:Node {node_type: $type, namespace: $ns, \`key\`: k}) RETURN k AS k, n`, {
      keys: [...new Set(keys)],
      type,
      ns: writeNamespace(type, namespace, this.ns),
    });
    for (const r of rows) {
      const k = String(r["k"]);
      if (out.has(k)) continue; // `refByKey` takes one
      const { node_type, ...props } = r["n"] as Record<string, unknown>;
      out.set(k, { ref_id: String(props["ref_id"]), type: typeof node_type === "string" ? node_type : undefined, props });
    }
    return out;
  }

  async mergedAway(tx: GraphTx, type: string, attribute: string, values: unknown[], namespace: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!values.length || !(attribute in (await this.known(tx, [attribute])))) return out;
    const rows = await tx.run(
      `MATCH (n:Node {node_type: $type, namespace: $ns}) WHERE n.${q(attribute)} IN $values AND n.deleted_at IS NOT NULL RETURN n.ref_id AS ref_id, n.${q(attribute)} AS value`,
      { type, values, ns: writeNamespace(type, namespace, this.ns) },
    );
    for (const r of rows) {
      const kept = await mergedInto(tx.run.bind(tx), String(r["ref_id"]));
      if (kept && !out.has(String(r["value"]))) out.set(String(r["value"]), kept);
    }
    return out;
  }

  async holdersOf(tx: GraphTx, type: string, attribute: string, values: unknown[], namespace: string) {
    if (!(attribute in (await this.known(tx, [attribute])))) return [];
    const rows = await tx.run(
      `MATCH (n:Node {node_type: $type, namespace: $ns}) WHERE n.${q(attribute)} IN $values AND n.deleted_at IS NULL RETURN n.ref_id AS ref_id, n.\`key\` AS key, n.${q(attribute)} AS value`,
      { type, values, ns: writeNamespace(type, namespace, this.ns) },
    );
    return rows.map((r) => ({ ref_id: String(r["ref_id"]), key: String(r["key"]), value: r["value"] }));
  }

  async ofType(tx: GraphTx, type: string): Promise<RawNode[]> {
    const rows = await tx.run(`MATCH (n:Node {node_type: $type}) RETURN n`, { type });
    return rows.map((r) => {
      const { node_type: _t, ...props } = r["n"] as Record<string, unknown>;
      for (const k of Object.keys(props)) if (props[k] === null) delete props[k];
      return { ref_id: String(props["ref_id"]), type, props };
    });
  }

  async update(tx: GraphTx, schema: NodeSchema, ref_id: string, set: Record<string, unknown>, remove: string[]): Promise<void> {
    const columns = await this.columns(tx, schema, set);
    const known = await this.known(tx, remove);
    const params: Params = { ref_id };
    const assigns: string[] = [];
    let i = 0;
    for (const [k, v] of Object.entries(columns)) {
      params[`v${i}`] = v;
      assigns.push(`n.${q(k)} = $v${i++}`);
    }
    // A removed name that was never a column (a per-stem vector) is nothing to clear.
    for (const k of remove) if (known[k] && !(k in columns) && !PRESERVED.has(k)) assigns.push(`n.${q(k)} = NULL`);
    const retitled = await this.retitles(tx, ref_id, columns);
    if (assigns.length) await tx.run(`MATCH (n:Node {ref_id: $ref_id}) SET ${assigns.join(", ")}`, params);
    if (retitled && (await recomposeRowsOf(tx, ref_id, Date.now())).length) this.unembedded = true;
  }

  /** Search rows a title change left without a vector, since the last ask. */
  private unembedded = false;
  takeUnembedded(): boolean {
    const was = this.unembedded;
    this.unembedded = false;
    return was;
  }

  private embedding: Promise<number> | null = null;
  private again = false;
  /** Data node types `embedPendingNodes` found nodes to embed in, embedded
   *  with the facts' rows from then on. */
  private nodeTypes: string[] = [];
  private backfill: Promise<number> | null = null;
  /** One run at a time: a call during a run has it go round once more (rows
   *  written since are seen) and shares its promise. A failure is logged,
   *  never thrown, so no open or write waits on it or fails with it. */
  embedPendingRows(embedder: Embedder): Promise<number> {
    if (this.embedding) {
      this.again = true;
      return this.embedding;
    }
    const run = async () => {
      let n = 0;
      do {
        this.again = false;
        n += await embedPendingRows((c, p) => this.lbug.query(c, p), (fn) => this.lbug.withWrite(fn), embedder, 32, [EDGE_TEXT_TYPE, ...this.nodeTypes]);
      } while (this.again);
      return n;
    };
    const done = run()
      .catch((err: unknown) => {
        console.warn(`[graph] embedding the facts' search rows failed: ${String(err).split("\n")[0]}`);
        return 0;
      })
      .finally(() => {
        this.embedding = null;
      });
    this.embedding = done;
    return done;
  }

  /** Embed the data nodes with text and no vector — written while the
   *  embedder was off or failed to load — in the types `embeddable` allows,
   *  through the same background run as the facts' rows. Never rejects. */
  embedPendingNodes(embedder: Embedder, embeddable: (type: string) => Promise<boolean>): Promise<number> {
    const run = async () => {
      const rows = await this.lbug.query(
        `MATCH (n:Node) WHERE n.node_type <> '${EDGE_TEXT_TYPE}' AND n.deleted_at IS NULL AND n.search_text IS NOT NULL AND n.text_embeddings IS NULL
         RETURN DISTINCT n.node_type AS t`,
      );
      for (const r of rows) {
        const t = String(r["t"]);
        if (!this.nodeTypes.includes(t) && (await embeddable(t))) this.nodeTypes.push(t);
      }
      return this.nodeTypes.length ? this.embedPendingRows(embedder) : 0;
    };
    const done: Promise<number> = run()
      .catch((err: unknown) => {
        console.warn(`[graph] embedding the nodes left without a vector failed: ${String(err).split("\n")[0]}`);
        return 0;
      })
      .finally(() => {
        if (this.backfill === done) this.backfill = null;
      });
    this.backfill = done;
    return done;
  }

  async idle(): Promise<void> {
    await this.backfill;
    await this.embedding;
  }

  /** Does writing `set` change the node's title? Its facts' search rows are
   *  composed from it (`recomposeRowsOf`). */
  private async retitles(tx: GraphTx, ref_id: string, set: Record<string, unknown>): Promise<boolean> {
    if (!("title" in set)) return false;
    const rows = await tx.run(`MATCH (n:Node {ref_id: $ref_id}) RETURN n.title AS title`, { ref_id });
    return (rows[0]?.["title"] ?? null) !== (set["title"] ?? null);
  }

  /** Stamp `deleted_at` (the first delete time and reason kept). The
   *  node's edges and their search rows stay: hidden while it is deleted,
   *  back when it is restored. `keepEdges` changes nothing here, every
   *  delete keeps them. In scope: a node in `namespace`. */
  async softDelete(ref_id: string, namespace: string, guard: NodeGuard, opts: SoftDeleteOptions = {}): Promise<SoftDeleteResult | null> {
    const ns = namespaceName(namespace, this.ns);
    if (ns === null) return null;
    const go = async (tx: GraphTx): Promise<SoftDeleteResult | null> => {
      const params: Params = { ref_id, now: Date.now(), ns };
      const pattern = ["ref_id: $ref_id"];
      // A Schema row is the ontology, not a node any delete may take.
      const where: string[] = [`n.node_type <> '${SCHEMA_TYPE}'`, "n.namespace = $ns"];
      if (guard.type) {
        params["type"] = guard.type;
        pattern.push("node_type: $type");
      }
      if (guard.domainLabel) {
        // The one domain the file has: `Domain_strut` is the Strut types.
        if (guard.domainLabel !== "Domain_strut") return null;
        where.push(`n.node_type IN [${LADYBUG_STRUT_TYPES.map(lit).join(", ")}]`);
      }
      let i = 0;
      for (const [k, v] of Object.entries(guard.props ?? {})) {
        if (!(await this.known(tx, [k]))[k]) return null;
        params[`g${i}`] = v;
        pattern.push(`${q(k)}: $g${i++}`);
      }
      const sets = ["n.deleted_at = coalesce(n.deleted_at, CAST($now AS INT64))"];
      if (opts.reason !== undefined) {
        params["reason"] = opts.reason;
        sets.push("n.deleted_reason = coalesce(n.deleted_reason, $reason)");
      }
      const hit = await tx.run(
        `MATCH (n:Node {${pattern.join(", ")}}) ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         SET ${sets.join(", ")} RETURN n.ref_id AS ref_id`,
        params,
      );
      return hit.length === 0 ? null : { edges: 0 };
    };
    return opts.tx ? go(opts.tx) : this.lbug.withWrite(go);
  }

  /** The one delete that does not hide (`erase_on_delete`): the node row,
   *  its edges and the search rows of its edges (facts) are removed. */
  async erase(tx: GraphTx, ref_id: string, namespace: string): Promise<SoftDeleteResult | null> {
    const ns = namespaceName(namespace, this.ns);
    if (ns === null) return null;
    const [hit] = await tx.run(
      `MATCH (n:Node {ref_id: $ref_id}) WHERE n.namespace = $ns AND NOT n.node_type IN [${[SCHEMA_TYPE, EDGE_TEXT_TYPE, MERGE_TYPE].map(lit).join(", ")}]
       OPTIONAL MATCH (n)-[r]-()
       RETURN count(DISTINCT r) AS edges`,
      { ref_id, ns },
    );
    if (!hit) return null;
    await tx.run(`MATCH (t:Node {node_type: '${EDGE_TEXT_TYPE}'}) WHERE t.source_ref_id = $ref_id OR t.target_ref_id = $ref_id DETACH DELETE t`, { ref_id });
    await tx.run(`MATCH (n:Node {ref_id: $ref_id}) DETACH DELETE n`, { ref_id });
    return { edges: Number(hit["edges"] ?? 0), erased: true };
  }

  /** Clear a delete: the node and the edges it kept show again. A node a
   *  merge deleted stays: its edges were moved, so unmerge brings it back. */
  async restore(ref_id: string, namespace: string): Promise<"restored" | "live" | { merged: string } | null> {
    const ns = namespaceName(namespace, this.ns);
    if (ns === null) return null;
    return this.lbug.withWrite(async (tx) => {
      const [hit] = await tx.run(
        `MATCH (n:Node {ref_id: $ref_id}) WHERE n.namespace = $ns AND NOT n.node_type IN [${[SCHEMA_TYPE, EDGE_TEXT_TYPE, MERGE_TYPE].map(lit).join(", ")}]
         RETURN n.deleted_at IS NOT NULL AS deleted`,
        { ref_id, ns },
      );
      if (!hit) return null;
      if (hit["deleted"] !== true) return "live";
      const kept = await mergedInto(tx.run.bind(tx), ref_id);
      if (kept) return { merged: kept };
      await tx.run(`MATCH (n:Node {ref_id: $ref_id}) SET ${backFrom("n", "$now")}, n.deleted_reason = NULL, n.updated_at = CAST($now AS INT64)`, { ref_id, now: Date.now() });
      return "restored";
    });
  }
}

// ── Edges ───────────────────────────────────────────────────────────────────


/** An edge struct (`RETURN r`) as its properties: the columns it has. */
function edgeProps(rel: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(ALL_EDGE_COLUMNS)) if (rel[k] !== undefined && rel[k] !== null) out[k] = rel[k];
  return out;
}

/** Caller properties as edge columns of `edge`'s type (a claim column
 *  only on the claim edge that has it); anything else is an error, not a blob. */
function edgeColumns(edge: string, props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const columns = edgeColumnsOf(edge);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue;
    if (!columns[k] || EDGE_STAMPS.has(k)) {
      throw new GraphValidationError("UNKNOWN_ATTRIBUTE", edge, `not a column of the ladybug file's ${edge} edges (${Object.keys(columns).filter((c) => !EDGE_STAMPS.has(c)).join(", ")})`, k);
    }
    out[k] = v;
  }
  return out;
}

class LadybugEdges implements EdgeEngine {
  constructor(
    private readonly lbug: LadybugHandle,
    private readonly catalog: LadybugCatalog,
  ) {}

  /** Does the file have a rel table for `edge`? */
  private async table(tx: GraphTx, edge: string): Promise<boolean> {
    return (await catalogFor(this.catalog, tx, (c) => c.edges.has(edge))).edges.has(edge);
  }

  async endpoints(tx: GraphTx, ids: string[]): Promise<Map<string, EdgeEndpoint>> {
    const rows = await tx.run(`UNWIND $ids AS id MATCH (n:Node {ref_id: id}) RETURN id, n.node_type AS type, n.namespace AS ns`, { ids });
    return new Map(
      rows.map((r) => [String(r["id"]), { type: typeof r["type"] === "string" ? r["type"] : undefined, uid: null, ...(typeof r["ns"] === "string" ? { namespace: r["ns"] } : {}) }]),
    );
  }

  /**
   * The rows of one shape (the same optional fields and extra columns, each
   * value of one type: a list of structs is one type) in two statements —
   * the revive, then an UNWIND MERGE — instead of two per row: a package's
   * Concept tree is hundreds of edges (openlaw/legal-desk: 820, ~4 s one at
   * a time). A row whose identity (source, `edge_key`, target) an earlier
   * row of the batch has, and a shape of one row, go one at a time
   * (`mergeRow`), after, as they always did: the later row finds the edge
   * the earlier one made.
   */
  async mergeBatch(tx: GraphTx, edge: string, rows: EdgeMergeRow[]): Promise<EdgeMergeResult[]> {
    if (!(await this.table(tx, edge))) throw new GraphValidationError("WRONG_TYPE", edge, "not an edge type this graph holds: register it between two types first (graph/create-triplet's create_schema_if_missing)");
    const seen = new Set<string>();
    const later: EdgeMergeRow[] = [];
    const shapes = new Map<string, Array<{ e: EdgeMergeRow; extra: Record<string, unknown> }>>();
    for (const e of rows) {
      const id = `${e.src}\u0000${e.edge_key}\u0000${e.tgt}`;
      if (seen.has(id)) {
        later.push(e);
        continue;
      }
      seen.add(id);
      const extra = edgeColumns(edge, e.props);
      const kind = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "int" : typeof v);
      const shape = JSON.stringify([!!e.moved, e.namespace !== undefined, e.created_by !== undefined, kind(e.weight), ...Object.keys(extra).sort().map((k) => [k, kind(extra[k])])]);
      shapes.set(shape, [...(shapes.get(shape) ?? []), { e, extra }]);
    }
    const out = new Map<number, EdgeMergeResult>();
    for (const group of shapes.values()) {
      if (group.length === 1) {
        out.set(group[0]!.e.k, await this.mergeRow(tx, edge, group[0]!.e));
        continue;
      }
      const { e: first, extra: firstExtra } = group[0]!;
      const cols = Object.keys(firstExtra).sort();
      const sets = ["r.ref_id = e.ref_id", "r.weight = e.weight", "r.created_at = CAST(e.added AS INT64)", `r.updated_at = CAST(${writtenAt(!!first.moved, "e.added")} AS INT64)`];
      const now = first.moved ? { now: Date.now() } : {};
      if (first.namespace !== undefined) sets.push("r.namespace = e.ns");
      if (first.created_by !== undefined) sets.push("r.created_by = e.by");
      cols.forEach((c, i) => sets.push(`r.${q(c)} = e.p${i}`));
      const params = group.map(({ e, extra }) => ({
        k: e.k,
        src: e.src,
        tgt: e.tgt,
        edge_key: e.edge_key,
        ref_id: e.ref_id,
        weight: e.weight,
        added: e.created_at,
        ...(first.namespace !== undefined ? { ns: e.namespace } : {}),
        ...(first.created_by !== undefined ? { by: e.created_by } : {}),
        ...Object.fromEntries(cols.map((c, i) => [`p${i}`, extra[c]])),
      }));
      // A deleted edge of the same identity is brought back, as a node is.
      const revived = new Set(
        (
          await tx.run(
            `UNWIND $rows AS e
             MATCH (s:Node {ref_id: e.src})-[r:${q(edge)} {edge_key: e.edge_key}]->(t:Node {ref_id: e.tgt}) WHERE r.deleted_at IS NOT NULL
             SET ${edgeBack(!!first.moved, "e.added")} RETURN e.k AS k`,
            { rows: params, ...now },
          )
        ).map((r) => Number(r["k"])),
      );
      const merged = await tx.run(
        `UNWIND $rows AS e
         MATCH (s:Node {ref_id: e.src}), (t:Node {ref_id: e.tgt})
         MERGE (s)-[r:${q(edge)} {edge_key: e.edge_key}]->(t)
         ON CREATE SET ${sets.join(", ")}
         RETURN e.k AS k, r.ref_id AS ref_id, r.ref_id = e.ref_id AS created, s.ref_id AS source_ref_id, t.ref_id AS target_ref_id`,
        { rows: params, ...now },
      );
      for (const r of merged) {
        const k = Number(r["k"]);
        out.set(k, { k, ref_id: String(r["ref_id"]), created: r["created"] === true || revived.has(k), source_ref_id: String(r["source_ref_id"]), target_ref_id: String(r["target_ref_id"]) });
      }
      for (const { e } of group) if (!out.has(e.k)) throw new Error(`edge MERGE for ${edge} matched no endpoints (${e.src} → ${e.tgt})`);
    }
    for (const e of later) out.set(e.k, await this.mergeRow(tx, edge, e));
    return rows.map((e) => out.get(e.k)!);
  }

  /** One row: the revive, then the MERGE. */
  private async mergeRow(tx: GraphTx, edge: string, e: EdgeMergeRow): Promise<EdgeMergeResult> {
    const extra = edgeColumns(edge, e.props);
    const params: Params = { src: e.src, tgt: e.tgt, edge_key: e.edge_key, ref_id: e.ref_id, weight: e.weight, added: e.created_at, ...(e.moved ? { now: Date.now() } : {}) };
    const sets = ["r.ref_id = $ref_id", "r.weight = $weight", "r.created_at = CAST($added AS INT64)", `r.updated_at = CAST(${writtenAt(!!e.moved, "$added")} AS INT64)`];
    if (e.namespace !== undefined) {
      params["ns"] = e.namespace;
      sets.push("r.namespace = $ns");
    }
    if (e.created_by !== undefined) {
      params["by"] = e.created_by;
      sets.push("r.created_by = $by");
    }
    let i = 0;
    for (const [k, v] of Object.entries(extra)) {
      params[`p${i}`] = v;
      sets.push(`r.${q(k)} = $p${i++}`);
    }
    // A deleted edge of the same identity is brought back, as a node is.
    const revived = await tx.run(
      `MATCH (s:Node {ref_id: $src})-[r:${q(edge)} {edge_key: $edge_key}]->(t:Node {ref_id: $tgt}) WHERE r.deleted_at IS NOT NULL
       SET ${edgeBack(!!e.moved, "$added")} RETURN r.ref_id AS ref_id`,
      { src: e.src, tgt: e.tgt, edge_key: e.edge_key, added: e.created_at, ...(e.moved ? { now: params["now"] } : {}) },
    );
    const r = await tx.run(
      `MATCH (s:Node {ref_id: $src}), (t:Node {ref_id: $tgt})
       MERGE (s)-[r:${q(edge)} {edge_key: $edge_key}]->(t)
       ON CREATE SET ${sets.join(", ")}
       RETURN r.ref_id AS ref_id, r.ref_id = $ref_id AS created, s.ref_id AS source_ref_id, t.ref_id AS target_ref_id`,
      params,
    );
    const row = r[0];
    if (!row) throw new Error(`edge MERGE for ${edge} matched no endpoints (${e.src} → ${e.tgt})`);
    return { k: e.k, ref_id: String(row["ref_id"]), created: row["created"] === true || revived.length > 0, source_ref_id: String(row["source_ref_id"]), target_ref_id: String(row["target_ref_id"]) };
  }

  private async locate(tx: GraphTx, ref_id: string, hint?: EdgeHint): Promise<{ edge: string; src: string; tgt: string } | null> {
    // A known type reads one rel table; the ontology's edge is never one, nor a deleted edge.
    if (hint?.edge) {
      if (hint.edge === SCHEMA_EDGE || !(await this.table(tx, hint.edge))) return null;
      const typed = await tx.run(`MATCH (s:Node)-[r:${q(hint.edge)} {ref_id: $ref_id}]->(t:Node) WHERE r.deleted_at IS NULL RETURN s.ref_id AS src, t.ref_id AS tgt LIMIT 1`, { ref_id });
      const t = typed[0];
      return t ? { edge: hint.edge, src: String(t["src"]), tgt: String(t["tgt"]) } : null;
    }
    // The ontology's own edges are not edges a writer may touch, nor a deleted one.
    const rows = await tx.run(`MATCH (s:Node)-[r {ref_id: $ref_id}]->(t:Node) WHERE label(r) <> '${SCHEMA_EDGE}' AND r.deleted_at IS NULL RETURN label(r) AS edge, s.ref_id AS src, t.ref_id AS tgt LIMIT 1`, { ref_id });
    const r = rows[0];
    return r ? { edge: String(r["edge"]), src: String(r["src"]), tgt: String(r["tgt"]) } : null;
  }

  async setProps(tx: GraphTx, ref_id: string, set: Record<string, unknown>, remove: string[], hint?: EdgeHint) {
    const at = await this.locate(tx, ref_id, hint);
    if (!at) return null;
    const columns = edgeColumns(at.edge, set);
    for (const k of remove) edgeColumns(at.edge, { [k]: true });
    const params: Params = { ref_id };
    const assigns: string[] = [];
    let i = 0;
    for (const [k, v] of Object.entries(columns)) {
      params[`v${i}`] = v;
      assigns.push(`r.${q(k)} = $v${i++}`);
    }
    for (const k of remove) if (!(k in columns)) assigns.push(`r.${q(k)} = NULL`);
    if (assigns.length) {
      params["now"] = Date.now();
      assigns.push("r.updated_at = CAST($now AS INT64)");
      await tx.run(`MATCH ()-[r:${q(at.edge)} {ref_id: $ref_id}]->() SET ${assigns.join(", ")}`, params);
    }
    return { ref_id, edge: at.edge, source_ref_id: at.src, target_ref_id: at.tgt };
  }

  async findByTriple(tx: GraphTx, edge: string, src: string, tgt: string): Promise<string[]> {
    if (!(await this.table(tx, edge))) return [];
    const rows = await tx.run(`MATCH (s:Node {ref_id: $src})-[r:${q(edge)}]->(t:Node {ref_id: $tgt}) WHERE r.deleted_at IS NULL RETURN r.ref_id AS ref_id`, { src, tgt });
    return rows.map((r) => String(r["ref_id"]));
  }

  async delete(ref_id: string, tx?: GraphTx, hint?: EdgeHint): Promise<EdgeDeleteResult | null> {
    const go = async (t: GraphTx): Promise<EdgeDeleteResult | null> => {
      const at = await this.locate(t, ref_id, hint);
      if (!at) return null;
      // Hidden, never erased: the edge and its search row are stamped.
      const now = Date.now();
      await t.run(`MATCH ()-[r:${q(at.edge)} {ref_id: $ref_id}]->() SET r.deleted_at = CAST($now AS INT64), r.updated_at = CAST($now AS INT64)`, { ref_id, now });
      await deleteEdgeRows(t, [ref_id], now);
      return { ref_id, edge: at.edge, source_ref_id: at.src, target_ref_id: at.tgt };
    };
    return tx ? go(tx) : this.lbug.withWrite(go);
  }

  async liveEdgesOf(tx: GraphTx, ref_id: string, edge: string, forward: boolean) {
    const node = await tx.run(`MATCH (x:Node {ref_id: $ref_id}) RETURN x.ref_id AS ref_id`, { ref_id });
    if (node.length === 0) return null;
    if (!(await this.table(tx, edge))) return { node: ref_id, edges: [] };
    const hop = forward ? `-[r:${q(edge)}]->` : `<-[r:${q(edge)}]-`;
    // The edge and both ends live: a deleted node keeps its edges.
    const rows = await tx.run(`MATCH (n:Node {ref_id: $ref_id})${hop}(p:Node) WHERE n.deleted_at IS NULL AND p.deleted_at IS NULL AND r.deleted_at IS NULL RETURN p.ref_id AS other, r.ref_id AS edge_ref_id, r AS rel`, { ref_id });
    return {
      node: ref_id,
      edges: rows.map((r) => ({ other: String(r["other"]), edge_ref_id: String(r["edge_ref_id"]), props: edgeProps(r["rel"] as Record<string, unknown>) })),
    };
  }

  async liveEdgesOfMany(tx: GraphTx, ref_ids: readonly string[], edge: string, forward: boolean) {
    const out = new Map<string, { node: string; edges: Array<{ other: string; edge_ref_id: string; props: Record<string, unknown> }> }>();
    if (!ref_ids.length) return out;
    const refs = [...new Set(ref_ids)];
    for (const r of await tx.run(`MATCH (x:Node) WHERE x.ref_id IN $refs RETURN x.ref_id AS ref_id`, { refs })) {
      out.set(String(r["ref_id"]), { node: String(r["ref_id"]), edges: [] });
    }
    if (!out.size || !(await this.table(tx, edge))) return out;
    const hop = forward ? `-[r:${q(edge)}]->` : `<-[r:${q(edge)}]-`;
    const rows = await tx.run(
      `MATCH (n:Node)${hop}(p:Node) WHERE n.ref_id IN $refs AND n.deleted_at IS NULL AND p.deleted_at IS NULL AND r.deleted_at IS NULL RETURN n.ref_id AS ref, p.ref_id AS other, r.ref_id AS edge_ref_id, r AS rel`,
      { refs },
    );
    for (const r of rows) out.get(String(r["ref"]))?.edges.push({ other: String(r["other"]), edge_ref_id: String(r["edge_ref_id"]), props: edgeProps(r["rel"] as Record<string, unknown>) });
    return out;
  }

  async wouldCycle(tx: GraphTx, edge: string, node: string, to: string, forward: boolean): Promise<boolean> {
    if (!(await this.table(tx, edge))) return false;
    const [a, b] = forward ? [to, node] : [node, to];
    const rows = await tx.run(
      `MATCH (a:Node {ref_id: $a}), (b:Node {ref_id: $b}) MATCH p = (a)-[:${q(edge)}* SHORTEST 1..30 (r, _n | WHERE r.deleted_at IS NULL)]->(b) RETURN count(p) AS c`,
      { a, b },
    );
    return Number(rows[0]?.["c"] ?? 0) > 0;
  }

  async copyProps(tx: GraphTx, fromRef: string, toRef: string, _uid?: string | null, hint?: EdgeHint): Promise<void> {
    const old = hint?.edge && hint.edge !== SCHEMA_EDGE
      ? (await this.table(tx, hint.edge)) ? await tx.run(`MATCH ()-[r:${q(hint.edge)} {ref_id: $ref_id}]->() RETURN r AS rel LIMIT 1`, { ref_id: fromRef }) : []
      : await tx.run(`MATCH ()-[r {ref_id: $ref_id}]->() WHERE label(r) <> '${SCHEMA_EDGE}' RETURN r AS rel LIMIT 1`, { ref_id: fromRef });
    const at = await this.locate(tx, toRef, hint);
    if (!old[0] || !at) return;
    const props = edgeProps(old[0]["rel"] as Record<string, unknown>);
    const params: Params = { ref_id: toRef };
    const assigns: string[] = [];
    let i = 0;
    for (const [k, v] of Object.entries(props)) {
      if (EDGE_STAMPS.has(k)) continue;
      params[`v${i}`] = v;
      assigns.push(`r.${q(k)} = $v${i++}`);
    }
    if (assigns.length) await tx.run(`MATCH ()-[r:${q(at.edge)} {ref_id: $ref_id}]->() SET ${assigns.join(", ")}`, params);
  }
}

// ── The schema source: the file's Schema rows ───────────────────────────────

/** `ontology.ts` over the handle: reads on the caller's transaction when
 *  there is one, else the read connection; writes in the caller's
 *  transaction, else one of their own. Every write drops the catalog. */
export class LadybugSchemas implements SchemaSource {
  readonly holdsStrutTypes = true;
  constructor(
    private readonly lbug: LadybugHandle,
    private readonly catalog: LadybugCatalog,
  ) {}

  private reader(tx?: GraphTx): ontology.Run {
    return tx ? (c, p) => tx.run(c, p) : (c, p) => this.lbug.query(c, p);
  }

  /** A schema write. The shared catalog is dropped now and again once the
   *  transaction is over: a read on the read connection before the COMMIT
   *  caches the tables as they were, so the second drop is queued behind
   *  the transaction on the handle's write queue, where it runs after the
   *  COMMIT (or ROLLBACK) whoever opened the transaction. */
  private async write<T>(tx: GraphTx | undefined, fn: (run: ontology.Run, catalog: Catalog) => Promise<T>): Promise<T> {
    const go = async (t: GraphTx) => {
      const run: ontology.Run = (c, p) => t.run(c, p);
      this.catalog.invalidate();
      void this.lbug.exclusive(async () => this.catalog.invalidate()).catch(() => this.catalog.invalidate());
      return fn(run, await readCatalog(run));
    };
    return tx ? go(tx) : this.lbug.withWrite(go);
  }

  async schemaRow(type: string, opts: { live?: boolean } = {}, tx?: GraphTx): Promise<SchemaRow | null> {
    return ontology.schemaRow(this.reader(tx), type, opts.live);
  }
  async labelLike(): Promise<string | null> {
    return null; // no label catalog: a type is a Schema row or nothing
  }
  async ancestors(type: string, tx?: GraphTx): Promise<{ chain: string[]; rows: Array<Record<string, unknown>> }> {
    return ontology.ancestors(this.reader(tx), type);
  }
  async findEdgeSchema(walk: EdgeSchemaWalk, source: string, edge: string, target: string, tx?: GraphTx): Promise<EdgeSchemaRow | null> {
    return ontology.findEdgeSchema(this.reader(tx), walk, source, edge, target);
  }
  async typesNamed(names: string[], tx?: GraphTx): Promise<NamedSchema[]> {
    return ontology.typesNamed(this.reader(tx), names);
  }
  /** Every live Schema and edge rule: the reader's ontology (all schemas when `includeDeleted`). */
  async ontology(includeDeleted = false): Promise<{ schemas: SchemaRow[]; edges: Array<{ edge: string; source: string; target: string }> }> {
    const run = this.reader();
    return { schemas: await ontology.schemaRows(run, includeDeleted), edges: await ontology.edgeSchemaRows(run) };
  }
  async createSchema(flat: Record<string, unknown>, tx?: GraphTx): Promise<void> {
    await this.write(tx, (run, c) => ontology.createSchemaRow(run, c, flat));
  }
  async extendSchema(type: string, props: Record<string, unknown>, tx?: GraphTx): Promise<void> {
    await this.write(tx, (run, c) => ontology.extendSchemaRow(run, c, type, props));
  }
  async deleteSchema(type: string, tx?: GraphTx): Promise<void> {
    await this.write(tx, (run) => ontology.deleteSchemaRow(run, type));
  }
  async childSchemas(type: string, tx?: GraphTx): Promise<string[]> {
    return ontology.childSchemaRows(this.reader(tx), type);
  }
  async schemaStats(type: string, tx?: GraphTx): Promise<{ live_nodes: number; deleted_nodes: number; edges: number }> {
    return ontology.schemaRowStats(this.reader(tx), type);
  }
  async softDeleteSchema(type: string, now: number, tx?: GraphTx): Promise<{ ref_id: string | null; deleted_at: number; deleted_nodes: number; deleted_edges: number }> {
    return this.write(tx, (run) => ontology.softDeleteSchemaRow(run, type, now));
  }
  async purgeSchema(type: string, tx?: GraphTx): Promise<{ ref_id: string | null; deleted_nodes: number; deleted_edges: number }> {
    return this.write(tx, (run) => ontology.purgeSchemaRow(run, type));
  }
  async ensureChildOf(child: string, parent: string, ref_id: string, tx?: GraphTx): Promise<boolean | null> {
    return this.write(tx, (run, c) => ontology.ensureChildOf(run, c, child, parent, ref_id));
  }
  async ensureEdgeSchema(source: string, edge: string, target: string, props: Record<string, unknown>, tx?: GraphTx) {
    return this.write(tx, (run, c) => ontology.ensureEdgeSchema(run, c, source, edge, target, props));
  }
  async ensureWildcardSchema(ref_id: string, tx?: GraphTx): Promise<void> {
    await this.write(tx, (run) => ontology.ensureWildcardSchema(run, ref_id));
  }
  async edgeRule(edge: string, tx?: GraphTx): Promise<Record<string, unknown> | null> {
    return ontology.edgeRule(this.reader(tx), edge);
  }
  async edgeAliases(tx?: GraphTx): Promise<Map<string, string[]>> {
    return ontology.edgeAliases(this.reader(tx));
  }
  async setEdgeAliases(edge: string, aliases: string[], tx?: GraphTx): Promise<void> {
    await this.write(tx, (run) => ontology.setEdgeAliases(run, edge, aliases));
  }
  async setEdgeRule(edge: string, rule: { temporal?: boolean; cardinality?: string; volatility?: string }, tx?: GraphTx): Promise<void> {
    await this.write(tx, (run) => ontology.setEdgeRule(run, edge, rule));
  }
  async stampMigration(id: string): Promise<void> {
    await this.lbug.exclusive((w) => w(`MERGE (m:Migration {migration_id: $id}) ON CREATE SET m.executed_at = CAST($now AS INT64)`, { id, now: Date.now() }));
  }
}
