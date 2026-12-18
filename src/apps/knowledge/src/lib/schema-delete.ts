// Node-type (Schema) deletion guards, types, and confirmation rules — pure,
// no React (tested in src/apps/knowledge.test.ts). Mirrors the server's
// `schemaProtection` and impact rules in `src/graph/schema-crud.ts` so the
// Knowledge app disables protected or parent schemas immediately without
// waiting on a round-trip, and reconciles with live `knowledge/schema-impact`.

export type DeleteSchemaMode = "soft" | "permanent";

export interface SchemaImpact {
  type: string;
  ref_id: string | null;
  domain: string | null;
  is_deleted: boolean;
  deleted_at: number | null;
  node_count: number;
  deleted_node_count: number;
  total_node_count: number;
  edge_count: number;
  child_schemas: string[];
  protected: boolean;
  system: boolean;
  protected_reason: string | null;
  can_soft_delete: boolean;
  can_permanent_delete: boolean;
}

export interface SoftDeleteSchemaResult {
  type: string;
  ref_id: string | null;
  mode: "soft";
  deleted_at: number;
  deleted_nodes: number;
  deleted_edges: number;
  already_deleted: boolean;
}

export interface PurgeSchemaResult {
  type: string;
  ref_id: string | null;
  mode: "permanent";
  deleted_nodes: number;
  deleted_edges: number;
  purged_schema: true;
}

export type DeleteSchemaResult = SoftDeleteSchemaResult | PurgeSchemaResult;

/** Internal graph-plumbing types that must never be deleted via schema CRUD. */
const INTERNAL_PLUMBING_TYPES = new Set(["schema", "edgetext", "merge"]);

export interface SchemaProtection {
  protected: boolean;
  system: boolean;
  reason: string | null;
}

/** Client-side mirror of `src/graph/schema-crud.ts`'s `schemaProtection`. */
export function schemaProtection(type: string): SchemaProtection {
  const t = type.trim();
  const lower = t.toLowerCase();
  if (t === "*") return { protected: true, system: true, reason: "Wildcard schema cannot be deleted" };
  if (lower === "thing") {
    return { protected: true, system: true, reason: "Thing is the root ontology schema and cannot be deleted" };
  }
  if (lower.startsWith("strut")) {
    return { protected: true, system: true, reason: "Strut system types are a closed in-code registry and cannot be deleted" };
  }
  if (INTERNAL_PLUMBING_TYPES.has(lower)) {
    return { protected: true, system: true, reason: `${t} is an internal graph type and cannot be deleted` };
  }
  return { protected: false, system: false, reason: null };
}

/** Active (non-deleted) direct child schemas whose `parent` is `type`, sorted alphabetically. */
export function activeChildSchemas(
  type: string,
  schemas: ReadonlyArray<{ type: string; parent?: string | null; deleted?: boolean }>,
): string[] {
  const target = type.trim().toLowerCase();
  if (!target) return [];
  const children: string[] = [];
  for (const s of schemas) {
    if (s.deleted) continue;
    if (s.parent && s.parent.trim().toLowerCase() === target) {
      children.push(s.type);
    }
  }
  return children.sort((a, b) => a.localeCompare(b));
}

export interface SchemaDeleteGuard {
  protected: boolean;
  protectedReason: string | null;
  childSchemas: string[];
  alreadyDeleted: boolean;
  canSoftDelete: boolean;
  canPermanentDelete: boolean;
  softDeleteReason: string | null;
  permanentDeleteReason: string | null;
  /** Single summary reason to show inline when either action is blocked. */
  disabledReason: string | null;
}

function childBlockReason(type: string, children: readonly string[]): string {
  const label = children.length === 1 ? "active child type depends" : "active child types depend";
  return `Cannot delete ${type}: ${label} on it (${children.join(", ")}).`;
}

/**
 * Compute whether soft-delete and permanent-delete are allowed for `type`,
 * combining local schema metadata with live `knowledge/schema-impact` when loaded.
 */
export function schemaDeleteGuard(opts: {
  type: string;
  deleted?: boolean;
  childSchemas?: readonly string[];
  impact?: SchemaImpact | null;
}): SchemaDeleteGuard {
  const { type, impact } = opts;
  const localProt = schemaProtection(type);
  const isProtected = impact ? impact.protected : localProt.protected;
  const protectedReason = impact ? (impact.protected_reason ?? localProt.reason) : localProt.reason;
  const childSchemas = impact ? [...impact.child_schemas] : [...(opts.childSchemas ?? [])];
  const alreadyDeleted = impact ? impact.is_deleted : Boolean(opts.deleted);

  const canSoftDelete = impact
    ? impact.can_soft_delete
    : !isProtected && !alreadyDeleted && childSchemas.length === 0;
  const canPermanentDelete = impact
    ? impact.can_permanent_delete
    : !isProtected && childSchemas.length === 0;

  let softDeleteReason: string | null = null;
  if (!canSoftDelete) {
    if (isProtected) softDeleteReason = protectedReason ?? `${type} is protected and cannot be deleted.`;
    else if (childSchemas.length > 0) softDeleteReason = childBlockReason(type, childSchemas);
    else if (alreadyDeleted) softDeleteReason = `${type} is already soft-deleted.`;
    else softDeleteReason = `${type} cannot be soft-deleted.`;
  }

  let permanentDeleteReason: string | null = null;
  if (!canPermanentDelete) {
    if (isProtected) permanentDeleteReason = protectedReason ?? `${type} is protected and cannot be deleted.`;
    else if (childSchemas.length > 0) permanentDeleteReason = childBlockReason(type, childSchemas);
    else permanentDeleteReason = `${type} cannot be permanently deleted.`;
  }

  const disabledReason = permanentDeleteReason ?? softDeleteReason;

  return {
    protected: isProtected,
    protectedReason,
    childSchemas,
    alreadyDeleted,
    canSoftDelete,
    canPermanentDelete,
    softDeleteReason,
    permanentDeleteReason,
    disabledReason,
  };
}

export interface DeleteModeCopy {
  label: string;
  badge: string;
  summary: string;
  action: string;
}

/** User-facing contrast between Soft Delete (recoverable tombstone) and Permanent Delete (irreversible purge). */
export const DELETE_MODE_COPY: Record<DeleteSchemaMode, DeleteModeCopy> = {
  soft: {
    label: "Soft delete",
    badge: "Recoverable tombstone",
    summary: "Tombstones the node type and soft-deletes live nodes so they no longer appear in normal queries.",
    action: "Soft delete",
  },
  permanent: {
    label: "Permanent delete",
    badge: "Irreversible purge",
    summary: "Permanently deletes the node type, all live and soft-deleted nodes, incident edges, and search vectors. Cannot be undone.",
    action: "Permanently delete",
  },
};

/** Whether the confirmation dialog's submit button should be enabled (exact case-sensitive match required for both modes). */
export function canConfirmSchemaDelete(
  mode: DeleteSchemaMode,
  guard: SchemaDeleteGuard,
  typedName: string,
  typeName: string,
): boolean {
  const allowed = mode === "soft" ? guard.canSoftDelete : guard.canPermanentDelete;
  return allowed && typedName.trim() === typeName;
}

/** Strip internal step-name prefixes so backend errors read cleanly in the dialog. */
export function formatSchemaDeleteError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown error");
  return raw.replace(/^knowledge\/(?:delete-schema|schema-impact):\s*/i, "").trim() || "Deletion failed.";
}
