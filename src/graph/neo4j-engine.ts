/**
 * The Neo4j engine: today's jarvis-dialect Cypher (`plans/jarvis-graph-compat.md`),
 * moved out of the node writer, the edge writer, the schema resolver and
 * the seeders as it was, behind the seams in `engine.ts`. The semantics
 * live in those callers; this file is the statements.
 *
 * Integers: a plain JS number is sent to Neo4j as a FLOAT, so everything
 * jarvis stores as an Integer — `created_at` (`date_added_to_graph`), every
 * `int` / `datetime` attribute, an integral edge `weight` — is wrapped with
 * `int()` HERE, from the schema the caller hands over. Nothing above this
 * file wraps a number.
 *
 * Names: a Neo4j graph keeps the storage names jarvis gave the core
 * attributes (`NEO4J_NAMES`). Everything above this file uses the shared
 * ones; the statements here, and the dialect's `node` / `project`, map them.
 * The Strut types whose own time is now `published_at` / `started_at`
 * (`OWN_CREATED_AT`) keep it as their stored `created_at`, on their nodes
 * and their Schema nodes alike: a Neo4j graph gets no new data shapes.
 */
import type { ManagedTransaction } from "neo4j-driver";
import { Bolt, int, txRows } from "./bolt.js";
import { DELETE_NODE_TAIL, EDGE_IN_SAME_NAMESPACE, EDGE_LIVE, NODE_LIVE, SCHEMA_LIVE, SOFT_DELETE_SET, nowMs } from "./deletion.js";
import type {
  Dialect,
  EdgeEndpoint,
  EdgeEngine,
  EdgeMergeResult,
  EdgeMergeRow,
  EdgeSchemaRow,
  EdgeSchemaWalk,
  EngineLike,
  GraphEngine,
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
  EdgeHint,
  SchemaOf,
  SchemaRow,
  SchemaSource,
  WriteMode,
  WriteOutcome,
} from "./engine.js";
import type { NodeSchema } from "./schema-resolver.js";
import { CHECK_TYPE } from "./claims.js";
import { OWN_CREATED_AT, TYPE_OWNABLE_CORE, typeLabelOf } from "./strut-schemas.js";

const MAX_ANCESTOR_WALK_DEPTH = 10;

/** Identity props never touched after create (shared names; the core
 *  stamp is `date_added_to_graph` on a type that declares its own
 *  `created_at`, node-writer.ts `stampKey`). */
const PRESERVED = new Set(["ref_id", "key", "namespace", "created_at", "date_added_to_graph"]);

/** The core attributes a Neo4j graph keeps under jarvis's names: shared
 *  name → stored name, on nodes and edges alike (an edge has `created_at`
 *  only). A Schema node keeps its key spec as `node_key` (`schemaToNeo4j`). */
export const NEO4J_NAMES: Readonly<Record<string, string>> = { key: "node_key", search_text: "Data_Bank", created_at: "date_added_to_graph" };
const SHARED_NAMES: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(NEO4J_NAMES).map(([a, b]) => [b, a]));

const q = (s: string) => `\`${s}\``;
/** `:TYPE` when the caller knows the edge's type, else nothing (all relationships). */
const rel = (hint?: EdgeHint) => (hint?.edge ? `:${q(hint.edge)}` : "");

/** A property's name as Neo4j stores it, on a node of `type` when known:
 *  a version's `published_at` is its stored `created_at`. */
export const neo4jName = (name: string, type?: string): string => (type && OWN_CREATED_AT[type] === name ? "created_at" : NEO4J_NAMES[name] ?? name);

/** A node's (or edge's) map in shared names as Neo4j stores it. A shared
 *  name whose jarvis name is in the map too is the type's own field
 *  (`fromNeo4j`'s Concept `created_at` beside `date_added_to_graph`): kept. */
export function toNeo4j(props: Record<string, unknown>, type?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) out[NEO4J_NAMES[k] && NEO4J_NAMES[k] in props ? k : neo4jName(k, type)] = v;
  return out;
}

/** A stored node's (or edge's) properties under the shared names. A stored
 *  `created_at` is the type's own: a version's `published_at`, a chat's or
 *  a job's `started_at`. A type that declares `created_at` (jarvis's
 *  Concept, PullRequest, Check, …: TYPE_OWNABLE_CORE) keeps it as its field,
 *  and its core stamp keeps jarvis's name, `date_added_to_graph` — the
 *  writer's rule (`stampKey`). `ownsCreatedAt` is that declaration, from
 *  the type's schema; a reader with no schema at hand leaves it out and a
 *  stored `created_at` is taken as one, which reads right except on a node
 *  of such a type that holds none: its stamp then shows as the field. */
export function fromNeo4j(props: Record<string, unknown>, type?: string, ownsCreatedAt?: boolean): Record<string, unknown> {
  const own = type ? OWN_CREATED_AT[type] : undefined;
  const owns = !own && (ownsCreatedAt ?? "created_at" in props);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    // A `created_at` a type does not declare is no field of it: the stamp has the name.
    if (k === "created_at") {
      if (own) out[own] = v;
      else if (owns) out[k] = v;
    } else if (k === "date_added_to_graph") out[owns ? k : "created_at"] = v;
    else if (!(k in NEO4J_NAMES)) out[SHARED_NAMES[k] ?? k] = v;
  }
  return out;
}

/** Where a property of a node of `schema`'s type is stored: a core name the
 *  type declares as its own field (TYPE_OWNABLE_CORE) as itself, anything
 *  else under `neo4jName`. */
export function storedName(schema: Pick<NodeSchema, "type" | "attributes">, name: string): string {
  return schema.attributes[name] && TYPE_OWNABLE_CORE.has(name) ? name : neo4jName(name, schema.type);
}

/** A Schema map in shared names as a Neo4j Schema node stores it: the key
 *  spec as `node_key`, a version's `published_at` attribute as `created_at`. */
function schemaToNeo4j(props: Record<string, unknown>, type: string): Record<string, unknown> {
  const own = OWN_CREATED_AT[type];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) out[k === "key_spec" ? "node_key" : k === own ? "created_at" : k] = v;
  return out;
}

/** A Schema node's properties under the shared names. */
function schemaFromNeo4j(props: Record<string, unknown>): Record<string, unknown> {
  const own = OWN_CREATED_AT[String(props["type"])];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) out[k === "node_key" ? "key_spec" : own && k === "created_at" ? own : k] = v;
  return out;
}

/** A shared field of a node whose type the statement does not name: a
 *  `published_at` / `started_at` reads the stored `created_at` on the types
 *  that keep it there (a run's `started_at` is its own). */
function projected(alias: string, field: string): string {
  const types = Object.entries(OWN_CREATED_AT).filter(([, to]) => to === field).map(([t]) => t);
  if (!types.length) return `${alias}.${q(neo4jName(field))}`;
  return `CASE WHEN ${types.map((t) => `${alias}:${q(t)}`).join(" OR ")} THEN ${alias}.created_at ELSE ${alias}.${q(field)} END`;
}

export const NEO4J_DIALECT: Dialect = {
  kind: "neo4j",
  node: (alias, type, props) =>
    `(${alias}:${q(type)}${props ? ` {${Object.entries(props).map(([k, v]) => `${q(neo4jName(k, type))}: ${v}`).join(", ")}}` : ""})`,
  isType: (alias, types) => `(${types.map((t) => `${alias}:${q(t)}`).join(" OR ")})`,
  typeOf: (alias) => `labels(${alias})`,
  edgeType: (alias) => `type(${alias})`,
  live: (alias) => NODE_LIVE(alias),
  edgeLive: (alias) => EDGE_LIVE(alias),
  int: (expr) => `toInteger(${expr})`,
  lower: (expr) => `toLower(${expr})`,
  project: (alias, fields) => `{${fields.map((f) => `${q(f)}: ${projected(alias, f)}`).join(", ")}}`,
};

const txOf = (mtx: ManagedTransaction, bolt: Bolt): GraphTx => ({ run: (cypher, params = {}) => txRows(mtx, cypher, params, bolt) });

export class Neo4jEngine implements GraphEngine {
  readonly kind = "neo4j" as const;
  readonly dialect = NEO4J_DIALECT;
  readonly nodeEngine: NodeEngine;
  readonly edgeEngine: EdgeEngine;
  readonly schemaSource: SchemaSource;

  constructor(readonly bolt: Bolt) {
    this.nodeEngine = new Neo4jNodes(bolt);
    this.edgeEngine = new Neo4jEdges(bolt);
    this.schemaSource = new Neo4jSchemas(bolt);
  }

  get namespace(): string {
    return this.bolt.namespace;
  }

  query(cypher: string, params: Params = {}): Promise<Row[]> {
    return this.bolt.run(cypher, params);
  }

  /** A managed write transaction — retried by the driver on transient
   *  errors, so `fn` may run more than once. */
  tx<T>(fn: (tx: GraphTx) => Promise<T>): Promise<T> {
    return this.bolt.write((mtx) => fn(txOf(mtx, this.bolt)));
  }
}

/** A bare `Bolt` is the Neo4j engine over it. */
export function asEngine(e: EngineLike): GraphEngine {
  return "kind" in e ? e : new Neo4jEngine(e);
}

/** Runs on the transaction when there is one, else auto-commit. */
const on = (bolt: Bolt, tx: GraphTx | undefined, cypher: string, params: Params = {}) => (tx ? tx.run(cypher, params) : bolt.run(cypher, params));

/** A writer's map as Neo4j stores it: jarvis's names (`NEO4J_NAMES`), and
 *  the values jarvis stores as Neo4j Integers (`int` / `datetime`
 *  attributes, `created_at`, `updated_at`) wrapped; everything else as given. */
function stored(schema: NodeSchema, map: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(map)) {
    const t = schema.attributes[k];
    const base = t ? (t.startsWith("?") ? t.slice(1) : t) : undefined;
    const name = storedName(schema, k);
    const stamp = k === "created_at" || k === "date_added_to_graph" || k === "updated_at";
    out[name] = typeof v === "number" && (stamp || base === "int" || base === "datetime") ? int(v) : v;
  }
  return out;
}

// ── Nodes ───────────────────────────────────────────────────────────────────

class Neo4jNodes implements NodeEngine {
  constructor(private readonly bolt: Bolt) {}

  /**
   * The one Cypher template, UNWIND form. Labels = `Type` + Node + Data_Bank
   * + the schema's Domain_* labels; identity = (node_key, namespace). ON
   * CREATE gets the full stamped payload; ON MATCH gets the non-identity
   * payload only when the mode is `upsert` or the node is soft-deleted
   * (restore). A restore clears both delete markers (`deleted_at`,
   * `is_deleted`) and the `deleted_reason`, keeps when the node was gone (`deleted_from`,
   * `deleted_until`: `cut.ts`), and never touches `is_muted`; otherwise the markers are left
   * exactly as they were. Whether the node was deleted is read in a WITH
   * before the MERGE: SET items apply in order, so a CASE reading a marker an
   * earlier item cleared would never fire.
   *
   * Outcome per row comes from a pre-read in the same transaction; the MERGE
   * itself stays race-safe (a concurrent create just turns into a match).
   *
   * `all(…)` sits in its own parentheses inside `coalesce`: Neo4j 5.19 (the
   * swarms') reads `coalesce(all(` as the ALL modifier of a function argument
   * (`count(ALL x)`) and refuses the whole statement.
   */
  async mergeBatch(tx: GraphTx, schema: NodeSchema, namespace: string, nodes: PreparedNode[], mode: WriteMode) {
    const type = schema.type;
    const labels = [q(type), "Node", "Data_Bank", ...schema.domainLabels.map(q)].join(":");
    const before = await tx.run(
      `UNWIND $keys AS k
       MATCH (n:${q(type)} {node_key: k, namespace: $ns})
       RETURN k AS node_key, NOT ${NODE_LIVE("n")} AS deleted`,
      { keys: nodes.map((n) => n.key), ns: namespace },
    );
    const deleted = new Set(before.filter((r) => r["deleted"] === true).map((r) => r["node_key"] as string));

    const rows = await tx.run(
      `UNWIND $rows AS row
       OPTIONAL MATCH (prior:${q(type)} {node_key: row.node_key, namespace: $ns})
       WITH row, prior IS NOT NULL AND NOT ${NODE_LIVE("prior")} AS restore,
            prior IS NOT NULL AND coalesce((all(k IN keys(row.attrs) WHERE prior[k] = row.attrs[k])), false) AS same
       MERGE (node:${labels} {node_key: row.node_key, namespace: $ns})
       ON CREATE SET node += row.on_create
       ON MATCH SET
         node += CASE WHEN $mode = 'upsert' OR restore THEN row.on_match ELSE {} END,
         node.created_by = CASE WHEN ($mode = 'upsert' OR restore) AND row.created_by IS NOT NULL THEN coalesce(node.created_by, row.created_by) ELSE node.created_by END,
         node.updated_at = CASE WHEN restore OR ($mode = 'upsert' AND NOT same) THEN row.stamp ELSE node.updated_at END,
         node.deleted_from = CASE WHEN restore THEN node.deleted_at ELSE node.deleted_from END,
         node.deleted_until = CASE WHEN restore THEN row.stamp ELSE node.deleted_until END,
         node.deleted_at = CASE WHEN restore THEN null ELSE node.deleted_at END,
         node.is_deleted = CASE WHEN restore THEN null ELSE node.is_deleted END,
         node.deleted_reason = CASE WHEN restore THEN null ELSE node.deleted_reason END
       RETURN row.node_key AS node_key, node.ref_id AS ref_id, node.ref_id = row.on_create.ref_id AS created`,
      {
        rows: nodes.map((n) => {
          // The system stamp rides beside the payload: it moves on a restore,
          // or when an upsert changes an attribute (`attrs`; the search text,
          // the title and the vectors follow from them).
          const onMatch: Record<string, unknown> = {};
          const attrs: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(n.props)) {
            if ((PRESERVED.has(k) && !(k in schema.attributes)) || k === "updated_at" || k === "created_by") continue;
            onMatch[k] = v;
            if (k in schema.attributes) attrs[k] = v;
          }
          return {
            node_key: n.key,
            stamp: int(n.props["updated_at"] as number),
            created_by: typeof n.props["created_by"] === "string" ? n.props["created_by"] : null,
            on_create: {
              ...stored(schema, { ...n.props, ref_id: n.ref_id, key: n.key, namespace }),
              // jarvis's Check declares its own required `created_at`, in
              // seconds: strut has always written it, so jarvis's readers keep it.
              ...(type === CHECK_TYPE && !("created_at" in schema.attributes && n.props["created_at"] !== undefined)
                ? { created_at: int(Math.floor(Number(n.props["date_added_to_graph"] ?? n.props["created_at"]) / 1000)) }
                : {}),
            },
            on_match: stored(schema, onMatch),
            attrs: stored(schema, attrs),
          };
        }),
        ns: namespace,
        mode,
      },
    );
    const byKey = new Map(rows.map((r) => [r["node_key"] as string, r]));
    return nodes.map((n) => {
      const r = byKey.get(n.key)!;
      let outcome: WriteOutcome;
      if (r["created"] as boolean) outcome = "created";
      else if (deleted.has(n.key)) outcome = "restored";
      else if (mode === "upsert") outcome = "updated";
      else outcome = "existing";
      return { ref_id: r["ref_id"] as string, key: n.key, outcome };
    });
  }

  async readRaw(tx: GraphTx, ref_id: string, schemaOf?: SchemaOf): Promise<RawNode | null> {
    const rows = await tx.run(`MATCH (n:Data_Bank {ref_id: $ref_id}) RETURN labels(n) AS labels, properties(n) AS props`, { ref_id });
    if (rows.length === 0) return null;
    const type = typeLabelOf(rows[0]!["labels"] as string[]);
    const schema = type && schemaOf ? await schemaOf(type) : null;
    return { ref_id, type, props: fromNeo4j(rows[0]!["props"] as Record<string, unknown>, type, schema ? "created_at" in schema.attributes : undefined) };
  }

  async refByKey(tx: GraphTx, type: string, key: string, namespace: string): Promise<string | null> {
    const rows = await tx.run(`MATCH (m:${q(type)} {node_key: $k, namespace: $ns}) RETURN m.ref_id AS ref_id LIMIT 1`, { k: key, ns: namespace });
    return rows.length ? String(rows[0]!["ref_id"]) : null;
  }

  async readByKeys(tx: GraphTx, type: string, keys: readonly string[], namespace: string): Promise<Map<string, RawNode>> {
    const out = new Map<string, RawNode>();
    if (!keys.length) return out;
    const rows = await tx.run(
      `UNWIND $keys AS k MATCH (n:${q(type)} {node_key: k, namespace: $ns}) RETURN k, n.ref_id AS ref_id, labels(n) AS labels, properties(n) AS props`,
      { keys: [...new Set(keys)], ns: namespace },
    );
    for (const r of rows) {
      const k = String(r["k"]);
      if (out.has(k)) continue; // `refByKey` takes one
      const t = typeLabelOf(r["labels"] as string[]);
      out.set(k, { ref_id: String(r["ref_id"]), type: t, props: fromNeo4j(r["props"] as Record<string, unknown>, t, undefined) });
    }
    return out;
  }

  async holdersOf(tx: GraphTx, type: string, attribute: string, values: unknown[], namespace: string) {
    const rows = await tx.run(
      `MATCH (n:${q(type)} {namespace: $ns}) WHERE n.${q(neo4jName(attribute, type))} IN $values AND ${NODE_LIVE("n")}
       RETURN n.ref_id AS ref_id, n.node_key AS key, n.${q(neo4jName(attribute, type))} AS value`,
      { ns: namespace, values },
    );
    return rows.map((r) => ({ ref_id: String(r["ref_id"]), key: String(r["key"]), value: r["value"] }));
  }

  async ofType(tx: GraphTx, type: string): Promise<RawNode[]> {
    const rows = await tx.run(`MATCH (n:${q(type)}) WHERE NOT n:Schema RETURN n.ref_id AS ref_id, properties(n) AS props`);
    return rows.map((r) => ({ ref_id: String(r["ref_id"]), type, props: fromNeo4j(r["props"] as Record<string, unknown>, type) }));
  }

  async update(tx: GraphTx, schema: NodeSchema, ref_id: string, set: Record<string, unknown>, remove: string[]): Promise<void> {
    const removeClause = remove.length ? `REMOVE ${remove.map((k) => `n.${q(storedName(schema, k))}`).join(", ")}` : "";
    await tx.run(`MATCH (n:Data_Bank {ref_id: $ref_id}) SET n += $set ${removeClause}`, { ref_id, set: stored(schema, set) });
  }

  async softDelete(ref_id: string, namespace: string, guard: NodeGuard, opts: SoftDeleteOptions = {}): Promise<SoftDeleteResult | null> {
    // No domain, no type: any content node in the namespace.
    const label = guard.domainLabel ?? guard.type ?? "Data_Bank";
    const extra = Object.keys(guard.props ?? {});
    const pattern = ["ref_id: $ref_id", "namespace: $ns", ...extra.map((k) => `${q(neo4jName(k, guard.type))}: $p_${k}`)].join(", ");
    const params: Params = { ref_id, ns: namespace, now_ms: nowMs() };
    for (const k of extra) params[`p_${k}`] = guard.props![k];
    let reason = "";
    if (opts.reason !== undefined) {
      params["reason"] = opts.reason;
      reason = "SET n.deleted_reason = coalesce(n.deleted_reason, $reason)";
    }
    const tail = opts.keepEdges
      ? `SET n.deleted_at = coalesce(n.deleted_at, toInteger($now_ms)), n.is_deleted = true RETURN n.ref_id AS ref_id, 0 AS deleted_edge_count`
      : DELETE_NODE_TAIL("n");
    const rows = await on(this.bolt, opts.tx, `MATCH (n:${q(label)} {${pattern}}) ${reason} ${tail}`, params);
    return rows.length > 0 ? { edges: Number(rows[0]!["deleted_edge_count"] ?? 0) } : null;
  }

  async erase(tx: GraphTx, ref_id: string, namespace: string): Promise<SoftDeleteResult | null> {
    // Every edge goes with the node, whatever its other end: a node cannot
    // be removed and keep them. Its vector and search text are properties.
    const rows = await tx.run(
      `MATCH (n:Data_Bank {ref_id: $ref_id, namespace: $ns})
       OPTIONAL MATCH (n)-[r]-()
       WITH n, count(DISTINCT r) AS edges
       DETACH DELETE n
       RETURN edges`,
      { ref_id, ns: namespace },
    );
    return rows.length > 0 ? { edges: Number(rows[0]!["edges"] ?? 0), erased: true } : null;
  }
}

// ── Edges ───────────────────────────────────────────────────────────────────

class Neo4jEdges implements EdgeEngine {
  constructor(private readonly bolt: Bolt) {}

  async endpoints(tx: GraphTx, ids: string[]): Promise<Map<string, EdgeEndpoint>> {
    const rows = await tx.run(`UNWIND $ids AS id MATCH (n:Data_Bank {ref_id: id}) RETURN id, labels(n) AS labels, n.unique_source_id AS uid`, { ids });
    return new Map(rows.map((r) => [r["id"] as string, { type: typeLabelOf(r["labels"] as string[]), uid: (r["uid"] as string | null) ?? null }]));
  }

  async mergeBatch(tx: GraphTx, edge: string, edges: EdgeMergeRow[]): Promise<EdgeMergeResult[]> {
    const rows = edges.map((e) => ({
      k: e.k,
      src: e.src,
      tgt: e.tgt,
      edge_key: e.edge_key,
      moved: e.moved ?? false,
      on_create: {
        ...e.props,
        ref_id: e.ref_id,
        edge_key: e.edge_key,
        weight: Number.isInteger(e.weight) ? int(e.weight) : e.weight,
        date_added_to_graph: int(e.created_at),
        ...(e.unique_source_id ? { unique_source_id: e.unique_source_id } : {}),
      },
    }));
    const out = await tx.run(
      `UNWIND $edges AS e
       MATCH (source:Data_Bank {ref_id: e.src})
       MATCH (target:Data_Bank {ref_id: e.tgt})
       OPTIONAL MATCH (source)-[:IS_ALIAS]->(sa)
       OPTIONAL MATCH (target)-[:IS_ALIAS]->(ta)
       WITH COALESCE(sa, source) AS ns, COALESCE(ta, target) AS nt, e
       MERGE (ns)-[r:${q(edge)} {edge_key: e.edge_key}]->(nt)
       ON CREATE SET r += e.on_create
       ON MATCH SET r.deleted_until = CASE WHEN e.moved THEN null WHEN ${EDGE_LIVE("r")} THEN r.deleted_until ELSE timestamp() END,
         r.is_muted = null, r.is_deleted = null, r.muted_by_delete_of = null
       RETURN e.k AS k, r.ref_id AS ref_id, r.ref_id = e.on_create.ref_id AS created,
              ns.ref_id AS source_ref_id, nt.ref_id AS target_ref_id`,
      { edges: rows },
    );
    if (out.length !== edges.length) {
      throw new Error(`edge MERGE for ${edge} returned ${out.length} rows for ${edges.length} inputs`);
    }
    return out.map((r) => ({
      k: r["k"] as number,
      ref_id: r["ref_id"] as string,
      created: r["created"] as boolean,
      source_ref_id: r["source_ref_id"] as string,
      target_ref_id: r["target_ref_id"] as string,
    }));
  }

  async setProps(tx: GraphTx, ref_id: string, set: Record<string, unknown>, remove: string[], hint?: EdgeHint) {
    // A caller's properties, stored as named: the stamps are not settable
    // (edge-writer.ts), and a `created_at` here is the edge's own.
    const wrapped: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(set)) wrapped[k] = k === "weight" && typeof v === "number" && Number.isInteger(v) ? int(v) : v;
    const removeClause = remove.length ? `REMOVE ${remove.map((k) => `r.${q(k)}`).join(", ")}` : "";
    const rows = await tx.run(
      `MATCH (s)-[r${rel(hint)} {ref_id: $ref_id}]->(t) SET r += $set ${removeClause}
       RETURN r.ref_id AS ref_id, type(r) AS edge, s.ref_id AS source_ref_id, t.ref_id AS target_ref_id`,
      { ref_id, set: wrapped },
    );
    const r = rows[0];
    if (!r) return null;
    return { ref_id: String(r["ref_id"]), edge: String(r["edge"]), source_ref_id: String(r["source_ref_id"]), target_ref_id: String(r["target_ref_id"]) };
  }

  async findByTriple(tx: GraphTx, edge: string, src: string, tgt: string): Promise<string[]> {
    const found = await tx.run(
      `MATCH (source:Data_Bank {ref_id: $src})
       MATCH (target:Data_Bank {ref_id: $tgt})
       OPTIONAL MATCH (source)-[:IS_ALIAS]->(sa)
       OPTIONAL MATCH (target)-[:IS_ALIAS]->(ta)
       WITH COALESCE(sa, source) AS s, COALESCE(ta, target) AS t
       MATCH (s)-[r:${q(edge)}]->(t)
       WHERE ${EDGE_LIVE("r")}
       RETURN r.ref_id AS ref_id`,
      { src, tgt },
    );
    return found.map((r) => String(r["ref_id"]));
  }

  async delete(ref_id: string, tx?: GraphTx, hint?: EdgeHint): Promise<EdgeDeleteResult | null> {
    const rows = await on(
      this.bolt,
      tx,
      `MATCH (s)-[r${rel(hint)} {ref_id: $ref_id}]->(t)
       WITH r, r.ref_id AS ref_id, type(r) AS edge, s.ref_id AS source_ref_id, t.ref_id AS target_ref_id
       DELETE r
       RETURN ref_id, edge, source_ref_id, target_ref_id`,
      { ref_id },
    );
    const r = rows[0];
    if (!r) return null;
    return { ref_id: String(r["ref_id"]), edge: String(r["edge"]), source_ref_id: String(r["source_ref_id"]), target_ref_id: String(r["target_ref_id"]) };
  }

  async liveEdgesOf(tx: GraphTx, ref_id: string, edge: string, forward: boolean) {
    const hop = forward ? `-[r:${q(edge)}]->` : `<-[r:${q(edge)}]-`;
    const rows = await tx.run(
      `MATCH (x:Data_Bank {ref_id: $ref_id})
       OPTIONAL MATCH (x)-[:IS_ALIAS]->(xa)
       WITH COALESCE(xa, x) AS n
       OPTIONAL MATCH (n)${hop}(p) WHERE ${NODE_LIVE("n")} AND ${EDGE_LIVE("r")} AND ${NODE_LIVE("p")}
       RETURN n.ref_id AS node, p.ref_id AS other, r.ref_id AS edge_ref_id, properties(r) AS props`,
      { ref_id },
    );
    if (rows.length === 0) return null;
    return {
      node: String(rows[0]!["node"]),
      edges: rows
        .filter((r) => r["other"] != null)
        .map((r) => ({ other: String(r["other"]), edge_ref_id: String(r["edge_ref_id"]), props: fromNeo4j((r["props"] ?? {}) as Record<string, unknown>) })),
    };
  }

  async liveEdgesOfMany(tx: GraphTx, ref_ids: readonly string[], edge: string, forward: boolean) {
    const out = new Map<string, { node: string; edges: Array<{ other: string; edge_ref_id: string; props: Record<string, unknown> }> }>();
    if (!ref_ids.length) return out;
    const hop = forward ? `-[r:${q(edge)}]->` : `<-[r:${q(edge)}]-`;
    const rows = await tx.run(
      `UNWIND $refs AS ref
       MATCH (x:Data_Bank {ref_id: ref})
       OPTIONAL MATCH (x)-[:IS_ALIAS]->(xa)
       WITH ref, COALESCE(xa, x) AS n
       OPTIONAL MATCH (n)${hop}(p) WHERE ${NODE_LIVE("n")} AND ${EDGE_LIVE("r")} AND ${NODE_LIVE("p")}
       RETURN ref, n.ref_id AS node, p.ref_id AS other, r.ref_id AS edge_ref_id, properties(r) AS props`,
      { refs: [...new Set(ref_ids)] },
    );
    for (const r of rows) {
      const ref = String(r["ref"]);
      const at = out.get(ref) ?? out.set(ref, { node: String(r["node"]), edges: [] }).get(ref)!;
      if (r["other"] != null) at.edges.push({ other: String(r["other"]), edge_ref_id: String(r["edge_ref_id"]), props: fromNeo4j((r["props"] ?? {}) as Record<string, unknown>) });
    }
    return out;
  }

  async wouldCycle(tx: GraphTx, edge: string, node: string, to: string, forward: boolean): Promise<boolean> {
    const cycle = await tx.run(
      `MATCH (t0:Data_Bank {ref_id: $to})
       OPTIONAL MATCH (t0)-[:IS_ALIAS]->(ta)
       WITH COALESCE(ta, t0) AS t
       MATCH (n:Data_Bank {ref_id: $node})
       MATCH path = shortestPath(${forward ? `(t)-[:${q(edge)}*1..]->(n)` : `(n)-[:${q(edge)}*1..]->(t)`})
       WHERE ALL(rel IN relationships(path) WHERE ${EDGE_LIVE("rel")})
       RETURN t.ref_id AS t LIMIT 1`,
      { to, node },
    );
    return cycle.length > 0;
  }

  /** The old edge's properties verbatim (Integers stay Integers), the new
   *  edge's own stamps back on top. */
  async copyProps(tx: GraphTx, fromRef: string, toRef: string, uid: string | null, hint?: EdgeHint): Promise<void> {
    await tx.run(
      `MATCH ()-[old${rel(hint)} {ref_id: $old}]->()
       MATCH ()-[new${rel(hint)} {ref_id: $new}]->()
       WITH old, new, new.edge_key AS edge_key, new.date_added_to_graph AS added
       SET new += properties(old)
       SET new.ref_id = $new, new.edge_key = edge_key, new.date_added_to_graph = added, new.unique_source_id = $uid, new.deleted_until = null`,
      { old: fromRef, new: toRef, uid },
    );
  }
}

// ── The Schema meta-graph ───────────────────────────────────────────────────

class Neo4jSchemas implements SchemaSource {
  readonly holdsStrutTypes = false;
  constructor(private readonly bolt: Bolt) {}

  async schemaRow(type: string, opts: { live?: boolean } = {}, tx?: GraphTx): Promise<SchemaRow | null> {
    const liveClause = opts.live ? `AND ${SCHEMA_LIVE("n")} AND n.type <> "*"` : "";
    const rows = await on(
      this.bolt,
      tx,
      `MATCH (n:Schema) WHERE toLower(n.type) = toLower($t) ${liveClause}
       RETURN properties(n) AS props ORDER BY CASE WHEN n.type = $t THEN 0 ELSE 1 END, n.type LIMIT 1`,
      { t: type },
    );
    if (rows.length === 0) return null;
    const props = schemaFromNeo4j(rows[0]!["props"] as Record<string, unknown>);
    return { type: String(props["type"]), ref_id: typeof props["ref_id"] === "string" ? props["ref_id"] : undefined, props };
  }

  async labelLike(type: string, tx?: GraphTx): Promise<string | null> {
    const labels = await on(
      this.bolt,
      tx,
      `CALL db.labels() YIELD label WHERE toLower(label) = toLower($t)
       RETURN label ORDER BY CASE WHEN label = $t THEN 0 ELSE 1 END, label LIMIT 1`,
      { t: type },
    );
    return labels.length ? String(labels[0]!["label"]) : null;
  }

  async ancestors(type: string, tx?: GraphTx) {
    const rows = await on(
      this.bolt,
      tx,
      `MATCH (n:Schema {type: $t})
       OPTIONAL MATCH path = (n)-[:CHILD_OF*1..${MAX_ANCESTOR_WALK_DEPTH}]->(ancestor:Schema)
       RETURN [node IN nodes(path) WHERE node <> n | node.type] AS chain, [node IN nodes(path) WHERE node <> n | properties(node)] AS ancestors
       ORDER BY size(chain) DESC LIMIT 1`,
      { t: type },
    );
    if (rows.length === 0) return { chain: [], rows: [] };
    return {
      chain: ((rows[0]!["chain"] as string[] | null) ?? []).filter(Boolean),
      rows: ((rows[0]!["ancestors"] as Array<Record<string, unknown>> | null) ?? []).map(schemaFromNeo4j),
    };
  }

  async findEdgeSchema(walk: EdgeSchemaWalk, source: string, edge: string, target: string, tx?: GraphTx): Promise<EdgeSchemaRow | null> {
    const p = { s: source, t: target, e: edge };
    const D = MAX_ANCESTOR_WALK_DEPTH;
    const cypher = {
      exact: `MATCH (source:Schema)-[r]->(target:Schema)
           WHERE toLower(source.type) = toLower($s) AND toLower(target.type) = toLower($t) AND toLower(type(r)) = toLower($e)
           RETURN source.type AS source, target.type AS target, type(r) AS edge_type, properties(r) AS props LIMIT 1`,
      "source-ancestor": `MATCH path = (child:Schema)-[:CHILD_OF*1..${D}]->(ancestor:Schema)
           MATCH (ancestor)-[r]->(target:Schema)
           WHERE toLower(child.type) = toLower($s) AND toLower(target.type) = toLower($t) AND toLower(type(r)) = toLower($e)
           RETURN child.type AS source, target.type AS target, type(r) AS edge_type, properties(r) AS props
           ORDER BY length(path) ASC LIMIT 1`,
      "target-ancestor": `MATCH path = (child:Schema)-[:CHILD_OF*1..${D}]->(ancestor:Schema)
           MATCH (source:Schema)-[r]->(ancestor)
           WHERE toLower(child.type) = toLower($t) AND toLower(source.type) = toLower($s) AND toLower(type(r)) = toLower($e)
           RETURN source.type AS source, child.type AS target, type(r) AS edge_type, properties(r) AS props
           ORDER BY length(path) ASC LIMIT 1`,
      "both-ancestors": `MATCH src_path = (src_child:Schema)-[:CHILD_OF*1..${D}]->(src_anc:Schema)
           MATCH tgt_path = (tgt_child:Schema)-[:CHILD_OF*1..${D}]->(tgt_anc:Schema)
           MATCH (src_anc)-[r]->(tgt_anc)
           WHERE toLower(src_child.type) = toLower($s) AND toLower(tgt_child.type) = toLower($t) AND toLower(type(r)) = toLower($e)
           RETURN src_child.type AS source, tgt_child.type AS target, type(r) AS edge_type, properties(r) AS props
           ORDER BY (length(src_path) + length(tgt_path)) ASC LIMIT 1`,
      wildcard: `MATCH (source:Schema {type: "*"})-[r]->(target:Schema {type: "*"})
           WHERE toLower(type(r)) = toLower($e)
           RETURN source.type AS source, target.type AS target, type(r) AS edge_type, properties(r) AS props LIMIT 1`,
    }[walk];
    const rows = await on(this.bolt, tx, cypher, p);
    const r = rows[0];
    if (!r) return null;
    return { source: String(r["source"]), target: String(r["target"]), edge_type: String(r["edge_type"]), props: r["props"] as Record<string, unknown> };
  }

  async createSchema(flat: Record<string, unknown>, tx?: GraphTx): Promise<void> {
    await on(this.bolt, tx, `MERGE (s:Schema {type: $type}) ON CREATE SET s = $flat`, { type: flat["type"], flat: schemaToNeo4j(flat, String(flat["type"])) });
  }

  async extendSchema(type: string, props: Record<string, unknown>, tx?: GraphTx): Promise<void> {
    await on(this.bolt, tx, `MATCH (s:Schema {type: $t}) SET s += $missing`, { t: type, missing: schemaToNeo4j(props, type) });
  }

  async deleteSchema(type: string, tx?: GraphTx): Promise<void> {
    await on(this.bolt, tx, `MATCH (s:Schema {type: $t}) DETACH DELETE s`, { t: type });
  }

  async childSchemas(type: string, tx?: GraphTx): Promise<string[]> {
    const rows = await on(
      this.bolt,
      tx,
      `MATCH (child:Schema)-[:CHILD_OF]->(parent:Schema {type: $t})
       WHERE ${SCHEMA_LIVE("child")} AND child.type <> "*"
       RETURN DISTINCT child.type AS type ORDER BY type`,
      { t: type },
    );
    return rows.map((r) => String(r["type"])).filter(Boolean);
  }

  async schemaStats(type: string, tx?: GraphTx): Promise<{ live_nodes: number; deleted_nodes: number; edges: number }> {
    const rows = await on(
      this.bolt,
      tx,
      `MATCH (n:${q(type)}) WHERE NOT n:Schema
       WITH n, (${NODE_LIVE("n")}) AS live
       OPTIONAL MATCH (n)-[r]-()
       RETURN count(DISTINCT CASE WHEN live THEN n END) AS live_nodes,
              count(DISTINCT CASE WHEN NOT live THEN n END) AS deleted_nodes,
              count(DISTINCT r) AS edges`,
    );
    const r = rows[0];
    return {
      live_nodes: Number(r?.["live_nodes"] ?? 0),
      deleted_nodes: Number(r?.["deleted_nodes"] ?? 0),
      edges: Number(r?.["edges"] ?? 0),
    };
  }

  async softDeleteSchema(type: string, now: number, tx?: GraphTx): Promise<{ ref_id: string | null; deleted_at: number; deleted_nodes: number; deleted_edges: number }> {
    const sRows = await on(
      this.bolt,
      tx,
      `MATCH (s:Schema {type: $t})
       ${SOFT_DELETE_SET("s")}
       RETURN s.ref_id AS ref_id, s.deleted_at AS deleted_at`,
      { t: type, now_ms: now },
    );
    const ref_id = typeof sRows[0]?.["ref_id"] === "string" ? (sRows[0]["ref_id"] as string) : null;
    const deleted_at = Number(sRows[0]?.["deleted_at"] ?? now);
    const nRows = await on(
      this.bolt,
      tx,
      `MATCH (n:${q(type)})
       WHERE NOT n:Schema AND ${NODE_LIVE("n")}
       ${SOFT_DELETE_SET("n")}
       WITH n
       OPTIONAL MATCH (n)-[r]-(m) WHERE ${EDGE_IN_SAME_NAMESPACE("n", "m")}
       DELETE r
       RETURN count(DISTINCT n) AS deleted_nodes, count(DISTINCT r) AS deleted_edges`,
      { now_ms: now },
    );
    return {
      ref_id,
      deleted_at,
      deleted_nodes: Number(nRows[0]?.["deleted_nodes"] ?? 0),
      deleted_edges: Number(nRows[0]?.["deleted_edges"] ?? 0),
    };
  }

  async purgeSchema(type: string, tx?: GraphTx): Promise<{ ref_id: string | null; deleted_nodes: number; deleted_edges: number }> {
    const sRows = await on(this.bolt, tx, `MATCH (s:Schema {type: $t}) RETURN s.ref_id AS ref_id`, { t: type });
    const ref_id = typeof sRows[0]?.["ref_id"] === "string" ? (sRows[0]["ref_id"] as string) : null;
    const countRows = await on(
      this.bolt,
      tx,
      `MATCH (n:${q(type)}) WHERE NOT n:Schema
       OPTIONAL MATCH (n)-[r]-()
       RETURN count(DISTINCT n) AS deleted_nodes, count(DISTINCT r) AS deleted_edges`,
    );
    const deleted_nodes = Number(countRows[0]?.["deleted_nodes"] ?? 0);
    const deleted_edges = Number(countRows[0]?.["deleted_edges"] ?? 0);
    if (deleted_nodes > 0) {
      await on(this.bolt, tx, `MATCH (n:${q(type)}) WHERE NOT n:Schema DETACH DELETE n`);
    }
    await on(this.bolt, tx, `MATCH (s:Schema {type: $t}) DETACH DELETE s`, { t: type });
    return { ref_id, deleted_nodes, deleted_edges };
  }

  async ensureChildOf(child: string, parent: string, ref_id: string, tx?: GraphTx): Promise<boolean | null> {
    const rows = await on(
      this.bolt,
      tx,
      `MATCH (child:Schema {type: $child}), (parent:Schema {type: $parent})
       MERGE (child)-[r:CHILD_OF]->(parent)
       ON CREATE SET r.ref_id = $ref_id
       RETURN r.ref_id = $ref_id AS created`,
      { child, parent, ref_id },
    );
    return rows.length ? Boolean(rows[0]!["created"]) : null;
  }

  /** The props may carry a caller's ref_id (the fixture keeps jarvis's), so
   *  "did MERGE create?" cannot be read off it — a transient marker says. */
  async ensureEdgeSchema(source: string, edge: string, target: string, props: Record<string, unknown>, tx?: GraphTx) {
    const rows = await on(
      this.bolt,
      tx,
      `MATCH (s:Schema {type: $s}), (t:Schema {type: $t})
       MERGE (s)-[r:${q(edge)}]->(t)
       ON CREATE SET r = $props, r.__created = true
       WITH r, coalesce(r.__created, false) AS created
       REMOVE r.__created
       RETURN created, r.ref_id AS ref_id`,
      { s: source, t: target, props },
    );
    if (rows.length === 0) return null;
    return { created: Boolean(rows[0]!["created"]), ref_id: String(rows[0]!["ref_id"]) };
  }

  async ensureWildcardSchema(ref_id: string, tx?: GraphTx): Promise<void> {
    await on(this.bolt, tx, `MERGE (s:Schema {type: "*"}) ON CREATE SET s.ref_id = $r, s.is_system = true`, { r: ref_id });
  }

  async edgeRule(edge: string, tx?: GraphTx): Promise<Record<string, unknown> | null> {
    const rows = await on(this.bolt, tx, `MATCH (:Schema)-[r]->(:Schema) WHERE type(r) = $e RETURN properties(r) AS props ORDER BY r.ref_id LIMIT 1`, { e: edge });
    return rows.length ? (rows[0]!["props"] as Record<string, unknown>) : null;
  }

  async setEdgeRule(edge: string, rule: { temporal?: boolean; cardinality?: string }, tx?: GraphTx): Promise<void> {
    await on(this.bolt, tx, `MATCH (:Schema)-[r]->(:Schema) WHERE type(r) = $e SET r.temporal = $t, r.cardinality = $c`, { e: edge, t: rule.temporal ?? null, c: rule.cardinality ?? null });
  }

  async stampMigration(id: string): Promise<void> {
    await this.bolt.run(`MERGE (m:Migration {migration_id: $id}) ON CREATE SET m.executed_at = timestamp()`, { id });
  }
}
