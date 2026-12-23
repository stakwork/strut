// Attribute metadata, system-attribute filtering, and payload builders for
// node CRUD in strut/knowledge — pure, no React (tested in knowledge.test.ts).

export type AttrBase = "string" | "boolean" | "int" | "float" | "datetime" | "list" | "complex";

export interface TypeSchema {
  type: string;
  description: string;
  attributes: Record<string, string>;
  inherited_attributes?: Record<string, string>;
  /** The package that keeps this type to itself: shown to an admin, written by nobody here. */
  keptBy?: string;
}

export interface AttributeField {
  name: string;
  rawType: string;
  base: AttrBase;
  required: boolean;
  /** Render as a textarea (short for description/summary/note, tall for docs/body/content). */
  multiline: false | "short" | "long";
}

/** System / graph-plumbing properties that are never user-editable attributes. */
const SYSTEM_ATTRIBUTES = new Set([
  "ref_id",
  "key",
  "node_key",
  "node_type",
  "namespace",
  "created_at",
  "updated_at",
  "created_by",
  "deleted_at",
  "deleted_reason",
  "is_deleted",
  "date_added_to_graph",
  "Data_Bank",
  "search_text",
  "title",
  "text_embeddings",
  "input_embeddings",
  "output_embeddings",
  "embeddings",
  "algo_page_rank",
  "algo_score",
  "algo_community_id",
  "algo_embedding",
  "relevancy_score",
  "spelling_verification",
  "topic_lower",
  "_search_fields_used",
  "is_muted",
  "is_owner",
  "unique_source_id",
]);

/** System IDs excluded from editing, and from creation unless explicitly required by the schema. */
const SYSTEM_ID_ATTRIBUTES = new Set(["id"]);

export function isSystemAttribute(name: string, opts: { required?: boolean; mode?: "create" | "edit" } = {}): boolean {
  if (SYSTEM_ATTRIBUTES.has(name)) return true;
  if (name.endsWith("_embeddings") || name.endsWith("_ref_id")) return true;
  if (SYSTEM_ID_ATTRIBUTES.has(name)) return !(opts.mode === "create" && opts.required === true);
  return false;
}

const LONG_TEXT = new Set(["docs", "body", "content"]);
const SHORT_TEXT = new Set(["description", "summary", "note", "notes"]);
const PRIMARY_ORDER = ["name", "description", "summary", "docs", "body", "content"];

function parseAttrSpec(spec: string): { base: AttrBase; required: boolean } {
  const required = !spec.startsWith("?");
  const raw = required ? spec : spec.slice(1);
  const base: AttrBase =
    raw === "boolean" || raw === "int" || raw === "float" || raw === "datetime" || raw === "list" || raw === "complex"
      ? raw
      : "string";
  return { base, required };
}

const ATTR_SPEC_RE = /^\??(string|boolean|int|float|datetime|list|complex)$/;

/** Merge a schema's own and inherited attributes into one map.
 *  When a schema's `description` field was flattened onto `rawDescription` as an
 *  attribute type spec (e.g. `"?string"` on jarvis/Ladybug schemas), restore it
 *  as the `description` attribute. */
export function mergedSchemaAttributes(
  schema: Pick<TypeSchema, "attributes" | "inherited_attributes"> & { rawDescription?: string } | undefined,
): Record<string, string> {
  if (!schema) return { name: "string", description: "?string" };
  const merged: Record<string, string> = { ...(schema.inherited_attributes ?? {}), ...(schema.attributes ?? {}) };
  const rawDesc = schema.rawDescription?.trim();
  if (rawDesc && ATTR_SPEC_RE.test(rawDesc) && !("description" in merged)) {
    merged["description"] = rawDesc;
  }
  return merged;
}

/** Ordered editable fields for a node type, excluding system attributes. */
export function editableFields(
  schema: Pick<TypeSchema, "attributes" | "inherited_attributes"> | undefined,
  currentProps: Record<string, unknown> = {},
  mode: "create" | "edit" = "edit",
): AttributeField[] {
  const attrs = mergedSchemaAttributes(schema);
  // In edit mode, also surface any non-system attribute already present on the node
  // (e.g. `description` when the schema's `description` column held prose `type_description`).
  if (mode === "edit") {
    for (const [k, v] of Object.entries(currentProps)) {
      if (k in attrs || isSystemAttribute(k, { mode })) continue;
      if (v === null || v === undefined) continue;
      const inferred = Array.isArray(v) ? "?list" : typeof v === "boolean" ? "?boolean" : typeof v === "number" ? "?float" : "?string";
      attrs[k] = inferred;
    }
  }
  const fields: AttributeField[] = [];
  for (const [name, rawType] of Object.entries(attrs)) {
    if (typeof rawType !== "string") continue;
    const { base, required } = parseAttrSpec(rawType);
    if (isSystemAttribute(name, { required, mode })) continue;
    const current = currentProps[name];
    const isLong = LONG_TEXT.has(name);
    const isShort = SHORT_TEXT.has(name) || (typeof current === "string" && (current.includes("\n") || current.length > 120));
    fields.push({
      name,
      rawType,
      base,
      required,
      multiline: base === "string" ? (isLong ? "long" : isShort ? "short" : false) : false,
    });
  }
  const hasVal = (k: string) => {
    const v = currentProps[k];
    if (v === null || v === undefined || v === "") return false;
    if (Array.isArray(v) && v.length === 0) return false;
    return true;
  };
  return fields.sort((a, b) => {
    const pa = PRIMARY_ORDER.indexOf(a.name);
    const pb = PRIMARY_ORDER.indexOf(b.name);
    if (pa !== -1 || pb !== -1) return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
    if (a.required !== b.required) return a.required ? -1 : 1;
    const va = hasVal(a.name);
    const vb = hasVal(b.name);
    if (va !== vb) return va ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** Non-system attributes with values (excluding the primary header/docs fields) for read-only display. */
export function displayAttributes(
  properties: Record<string, unknown> | undefined,
  schema?: Pick<TypeSchema, "attributes" | "inherited_attributes">,
): Array<{ name: string; value: string }> {
  if (!properties) return [];
  const attrs = schema ? mergedSchemaAttributes(schema) : undefined;
  const skip = new Set(["name", "description", "summary", "docs", "body", "content"]);
  const out: Array<{ name: string; value: string }> = [];
  for (const [k, v] of Object.entries(properties)) {
    if (skip.has(k) || isSystemAttribute(k, { mode: "edit" })) continue;
    if (v === null || v === undefined || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    const base = attrs && typeof attrs[k] === "string" ? parseAttrSpec(attrs[k]!).base : "string";
    const formatted = formatAttrValue(v, base);
    if (formatted) out.push({ name: k, value: formatted });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Format a stored property value for display or an input control. */
export function formatAttrValue(value: unknown, base: AttrBase): string {
  if (value === null || value === undefined) return "";
  if (base === "list" || Array.isArray(value)) {
    const arr = Array.isArray(value) ? value : [value];
    return arr.map((x) => String(x)).join(", ");
  }
  if (base === "boolean") return value === true ? "true" : value === false ? "false" : "";
  if (base === "datetime" && typeof value === "number" && Number.isFinite(value)) {
    // Graph stores datetime as epoch seconds; guard against ms too.
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
  }
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** Build the initial draft map for a form from a node's current properties. */
export function initialDraft(fields: readonly AttributeField[], currentProps: Record<string, unknown> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) out[f.name] = formatAttrValue(currentProps[f.name], f.base);
  return out;
}

/** Parse a form string back into the typed value the graph writer expects. */
export function parseAttrValue(raw: string, base: AttrBase): { value: unknown } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: undefined };
  switch (base) {
    case "boolean":
      if (trimmed === "true") return { value: true };
      if (trimmed === "false") return { value: false };
      return { error: "must be true or false" };
    case "int": {
      if (!/^-?\d+$/.test(trimmed)) return { error: "must be a whole number" };
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? { value: n } : { error: "number is out of range" };
    }
    case "float": {
      const n = Number(trimmed);
      return Number.isFinite(n) ? { value: n } : { error: "must be a number" };
    }
    case "list": {
      const items = trimmed
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      return { value: items.length ? items : undefined };
    }
    case "complex":
      try {
        return { value: JSON.parse(trimmed) };
      } catch {
        return { error: "must be valid JSON" };
      }
    case "datetime":
      return { value: trimmed };
    case "string":
    default:
      // Preserve intentional newlines / indentation in multiline strings.
      return { value: raw };
  }
}

/** Build `node_data` for `graph/create-node`, or return a validation error. */
export function buildCreateData(
  fields: readonly AttributeField[],
  draft: Record<string, string>,
): { node_data: Record<string, unknown> } | { error: string } {
  const node_data: Record<string, unknown> = {};
  for (const f of fields) {
    const raw = draft[f.name] ?? "";
    const parsed = parseAttrValue(raw, f.base);
    if ("error" in parsed) return { error: `${f.name}: ${parsed.error}` };
    if (parsed.value === undefined) {
      if (f.required) return { error: `${f.name} is required` };
      continue;
    }
    node_data[f.name] = parsed.value;
  }
  return { node_data };
}

// A type, not an interface: it goes to `client.run` as a config (a Record).
export type EditPayload = {
  node_data?: Record<string, unknown>;
  edits?: Array<{ property: string; old: string; new: string }>;
  properties_to_be_deleted?: string[];
};

/** Build the minimal `graph/edit-node` payload for changes in `draft`, or an error / empty. */
export function buildEditPayload(
  nodeType: string,
  fields: readonly AttributeField[],
  currentProps: Record<string, unknown>,
  draft: Record<string, string>,
): { payload: EditPayload; changed: boolean } | { error: string } {
  const node_data: Record<string, unknown> = {};
  const edits: Array<{ property: string; old: string; new: string }> = [];
  const toDelete: string[] = [];

  for (const f of fields) {
    const prevRaw = formatAttrValue(currentProps[f.name], f.base);
    const nextRaw = draft[f.name] ?? "";
    if (nextRaw === prevRaw) continue;

    const parsed = parseAttrValue(nextRaw, f.base);
    if ("error" in parsed) return { error: `${f.name}: ${parsed.error}` };

    if (parsed.value === undefined) {
      if (f.required) return { error: `${f.name} is required` };
      if (prevRaw !== "") toDelete.push(f.name);
      continue;
    }

    // Concept pages with existing docs must use `edits` (src/steps/lib/graph/_concept-page.ts).
    if (nodeType === "Concept" && f.name === "docs" && typeof currentProps["docs"] === "string" && currentProps["docs"].trim()) {
      edits.push({ property: "docs", old: currentProps["docs"], new: String(parsed.value) });
    } else {
      node_data[f.name] = parsed.value;
    }
  }

  const changed = Object.keys(node_data).length > 0 || edits.length > 0 || toDelete.length > 0;
  const payload: EditPayload = {
    ...(Object.keys(node_data).length ? { node_data } : {}),
    ...(edits.length ? { edits } : {}),
    ...(toDelete.length ? { properties_to_be_deleted: toDelete } : {}),
  };
  return { payload, changed };
}

/** Human-friendly label for an attribute name (`alt_names` → `Alt names`). */
export function attrLabel(name: string): string {
  return name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

export interface ConceptMeta {
  createdBy?: string;
  createdAt?: number;
  updatedAt?: number;
}

function validEpochMs(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  return v;
}

/** Extract creator and timestamps from a resolved node (checking both top-level metadata and properties fallback). */
export function conceptMeta(node: {
  created_by?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  properties?: Record<string, unknown>;
}): ConceptMeta {
  const rawBy = typeof node.created_by === "string" ? node.created_by : typeof node.properties?.["created_by"] === "string" ? node.properties["created_by"] : undefined;
  const createdBy = rawBy?.trim() ? rawBy.trim() : undefined;
  const createdAt = validEpochMs(node.created_at) ?? validEpochMs(node.properties?.["created_at"]);
  const updatedAt = validEpochMs(node.updated_at) ?? validEpochMs(node.properties?.["updated_at"]);
  return {
    ...(createdBy ? { createdBy } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

/** Format an epoch-ms timestamp for the Concept detail card (omitting year when in the current year). */
export function formatConceptTime(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const sameYear = new Date(now).getFullYear() === d.getFullYear();
  return d.toLocaleString([], {
    ...(sameYear ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
