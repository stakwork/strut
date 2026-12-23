/**
 * Virtual links between an entity (Lingo, Person, …) and its dictation
 * `Mishearing` records. A `Mishearing` is stored in `HIDDEN_TYPES` (never
 * returned by `graph/graph-search` or `graph/find`) and references its entity
 * via its `entity_ref_id` string property rather than a graph edge.
 *
 * Exposing that reference as a `MISHEARING_OF` neighbor in `graph-neighbors`
 * and resolving a `Mishearing` by `ref_id` in `graph-get-batched` lets the
 * Knowledge app draw mishearings in both its graph view and links panel and
 * click through to inspect them or jump back to the term — on both LadybugDB
 * and Neo4j — while keeping them out of general search and find.
 *
 * Leading underscore: imported by sibling steps, skipped by registry discovery.
 */
import type { GraphBackend } from "../../../graph/backend.js";
import type { Row } from "../../../graph/engine.js";
import { NO_CUT } from "../../../graph/cut.js";
import { boundsOf, readsNamespace, SEALED_NAMESPACE } from "../../../graph/scope.js";
import { MISHEARING_TYPE } from "../../../graph/seed-types.js";

/** Synthetic edge type connecting `(Mishearing)-[:MISHEARING_OF]->(Entity)`. */
export const MISHEARING_EDGE = "MISHEARING_OF";

const FIELDS = ["ref_id", "entity_ref_id", "value", "form", "namespace", "created_at", "created_by", "deleted_at"] as const;

export interface MishearingRecord {
  ref_id: string;
  entity_ref_id: string;
  value: string;
  form?: string;
  namespace?: string;
  created_at?: number;
  created_by?: string;
  deleted_at?: number;
}

function rawQuery(b: GraphBackend): GraphBackend["query"] | null {
  const q = boundsOf(b)?.query ?? (typeof b.query === "function" ? b.query.bind(b) : null);
  return q && b.dialect ? q : null;
}

/** The run's cut on a record (`h`): one made after it is not there. */
const cutOn = (b: GraphBackend) => boundsOf(b)?.cut ?? NO_CUT;

function namespaceReadable(b: GraphBackend, ns: string | undefined): boolean {
  const effective = ns ?? b.namespace;
  if (effective.trim().toLowerCase() === SEALED_NAMESPACE) return false;
  const bounds = boundsOf(b);
  if (!bounds) return true;
  return readsNamespace(bounds.list, effective, b.namespace);
}

function parseRow(r: Row): MishearingRecord | null {
  const h = (r["h"] ?? r) as Row;
  const ref_id = typeof h["ref_id"] === "string" ? h["ref_id"] : "";
  const entity_ref_id = typeof h["entity_ref_id"] === "string" ? h["entity_ref_id"] : "";
  const value = typeof h["value"] === "string" ? h["value"] : "";
  if (!ref_id || !entity_ref_id) return null;
  const form = typeof h["form"] === "string" && h["form"].trim() ? h["form"] : undefined;
  const namespace = typeof h["namespace"] === "string" ? h["namespace"] : undefined;
  const created_at = typeof h["created_at"] === "number" || typeof h["created_at"] === "bigint" ? Number(h["created_at"]) : undefined;
  const created_by = typeof h["created_by"] === "string" && h["created_by"] ? h["created_by"] : undefined;
  const deleted_at = typeof h["deleted_at"] === "number" || typeof h["deleted_at"] === "bigint" ? Number(h["deleted_at"]) : undefined;
  return { ref_id, entity_ref_id, value, form, namespace, created_at, created_by, deleted_at };
}

/** Mishearing records pointing at `entityRefId` (readable in this backend's scope). */
export async function mishearingsForEntity(
  b: GraphBackend,
  entityRefId: string,
  opts: { include_deleted?: boolean } = {},
): Promise<MishearingRecord[]> {
  const query = rawQuery(b);
  if (!query) return [];
  try {
    const cut = cutOn(b);
    const live = `${opts.include_deleted ? "" : ` AND ${b.dialect.live("h")}`}${cut.node("h")}`;
    const rows = await query(
      `MATCH ${b.dialect.node("h", MISHEARING_TYPE)} WHERE h.entity_ref_id = $id${live} RETURN ${b.dialect.project("h", FIELDS)} AS h`,
      { id: entityRefId, ...cut.params },
    );
    const out: MishearingRecord[] = [];
    for (const r of rows) {
      const rec = parseRow(r);
      if (rec && namespaceReadable(b, rec.namespace)) out.push(rec);
    }
    return out;
  } catch {
    return [];
  }
}

/** Live mishearing counts for a batch of entity ref_ids, keyed by entity_ref_id. */
export async function mishearingCountsForEntities(
  b: GraphBackend,
  entityRefIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const query = rawQuery(b);
  if (!query || entityRefIds.length === 0) return counts;
  try {
    const cut = cutOn(b);
    const rows = await query(
      `MATCH ${b.dialect.node("h", MISHEARING_TYPE)} WHERE h.entity_ref_id IN $ids AND ${b.dialect.live("h")}${cut.node("h")} RETURN ${b.dialect.project("h", ["ref_id", "entity_ref_id", "value", "namespace"])} AS h`,
      { ids: [...new Set(entityRefIds)], ...cut.params },
    );
    for (const r of rows) {
      const rec = parseRow(r);
      if (rec && namespaceReadable(b, rec.namespace)) {
        counts.set(rec.entity_ref_id, (counts.get(rec.entity_ref_id) ?? 0) + 1);
      }
    }
  } catch {
    // Best effort: graphs without a Mishearing schema return empty counts.
  }
  return counts;
}

/** Resolve one Mishearing record by `ref_id` (readable in this backend's scope), or null. */
export async function getMishearingRecord(
  b: GraphBackend,
  refId: string,
  opts: { include_deleted?: boolean } = {},
): Promise<MishearingRecord | null> {
  const query = rawQuery(b);
  if (!query) return null;
  try {
    const cut = cutOn(b);
    const live = `${opts.include_deleted ? "" : ` AND ${b.dialect.live("h")}`}${cut.node("h")}`;
    const rows = await query(
      `MATCH ${b.dialect.node("h", MISHEARING_TYPE)} WHERE h.ref_id = $id${live} RETURN ${b.dialect.project("h", FIELDS)} AS h LIMIT 1`,
      { id: refId, ...cut.params },
    );
    if (rows.length === 0) return null;
    const rec = parseRow(rows[0]!);
    return rec && namespaceReadable(b, rec.namespace) ? rec : null;
  } catch {
    return null;
  }
}

/** Format a MishearingRecord as a `graph-get-batched` node payload. */
export function mishearingAsNode(rec: MishearingRecord): Record<string, unknown> {
  return {
    ref_id: rec.ref_id,
    node_type: MISHEARING_TYPE,
    name: rec.value || rec.ref_id.slice(0, 8),
    ...(rec.created_at ? { created_at: rec.created_at } : {}),
    ...(rec.created_by ? { created_by: rec.created_by } : {}),
    properties: {
      value: rec.value,
      ...(rec.form ? { form: rec.form } : {}),
      entity_ref_id: rec.entity_ref_id,
      ...(rec.deleted_at ? { deleted_at: rec.deleted_at } : {}),
    },
    edges: { [MISHEARING_EDGE]: 1 },
  };
}
