// Pure adapter for `knowledge/query` Cypher results — no React
// (tested in src/apps/knowledge.test.ts).
//
// Extracts graph entities (node `ref_id`s, labels, names, and relationships)
// from Neo4j- and LadybugDB-shaped Cypher rows (`graphMetadata: true`) to drive
// `NodeGraph` from `strut/views`, and formats arbitrary cell values for the
// tabular and JSON text viewers.
import type { QueryResult } from "./query";

export type ResultViewMode = "graph" | "table" | "json";

export interface ExtractedNode {
  ref_id: string;
  elementId?: string;
  node_type: string;
  name: string;
  labels: string[];
  properties: Record<string, unknown>;
}

export interface ExtractedRelationship {
  key: string;
  elementId?: string;
  type: string;
  startNodeElementId?: string;
  endNodeElementId?: string;
  sourceRefId?: string;
  targetRefId?: string;
  properties: Record<string, unknown>;
}

export interface ExtractedQueryGraph {
  nodes: ExtractedNode[];
  relationships: ExtractedRelationship[];
  edgeTypes: string[];
  hasGraph: boolean;
}

export type FormattedCell =
  | { kind: "null"; text: string }
  | { kind: "boolean"; text: string }
  | { kind: "number"; text: string }
  | { kind: "string"; text: string; full?: string }
  | { kind: "node"; ref_id?: string; node_type: string; name: string; text: string }
  | { kind: "relationship"; type: string; text: string }
  | { kind: "json"; text: string; full?: string };

const GENERIC_LABELS = new Set(["Node", "Thing", "Data_Bank"]);
const MAX_CELL_CHARS = 240;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

/** True when `v` matches a Neo4j / LadybugDB serialized node (`graphMetadata: true`). */
export function isGraphNodeValue(v: unknown): v is {
  elementId?: string;
  labels: string[];
  properties: Record<string, unknown>;
} {
  if (!isRecord(v)) return false;
  if (!Array.isArray(v["labels"]) || !v["labels"].every((l) => typeof l === "string")) return false;
  if (!isRecord(v["properties"])) return false;
  // Relationships have `type` and no `labels`, so checking `labels` + `properties` distinguishes nodes.
  return !("type" in v && typeof v["type"] === "string");
}

/** True when `v` matches a Neo4j / LadybugDB serialized relationship (`graphMetadata: true`). */
export function isGraphRelationshipValue(v: unknown): v is {
  elementId?: string;
  type: string;
  startNodeElementId?: string;
  endNodeElementId?: string;
  properties?: Record<string, unknown>;
} {
  if (!isRecord(v)) return false;
  if (typeof v["type"] !== "string" || !v["type"]) return false;
  const hasEndpoints =
    typeof v["startNodeElementId"] === "string" ||
    typeof v["endNodeElementId"] === "string" ||
    typeof v["elementId"] === "string";
  return hasEndpoints && (v["properties"] === undefined || isRecord(v["properties"]));
}

function deriveNodeType(labels: string[], properties: Record<string, unknown>): string {
  const fromProp = nonEmptyString(properties["node_type"]);
  if (fromProp) return fromProp;
  const specific = labels.find((l) => !GENERIC_LABELS.has(l) && !l.startsWith("Domain_"));
  return specific ?? labels[0] ?? "Node";
}

function deriveNodeName(properties: Record<string, unknown>, fallback: string): string {
  return (
    nonEmptyString(properties["name"]) ??
    nonEmptyString(properties["title"]) ??
    nonEmptyString(properties["node_key"]) ??
    nonEmptyString(properties["key"]) ??
    fallback
  );
}

/**
 * Extract deduplicated graph nodes (with `ref_id`) and relationships from
 * arbitrary `knowledge/query` rows. Recurses into arrays, paths (`nodes` /
 * `relationships` / `segments`), and nested maps, and also recognizes flat rows
 * projecting a string `ref_id` column.
 */
export function extractQueryGraph(result: Pick<QueryResult, "rows">): ExtractedQueryGraph {
  const nodesByRef = new Map<string, ExtractedNode>();
  const refByElementId = new Map<string, string>();
  const rawRels: Array<{
    elementId?: string;
    type: string;
    startNodeElementId?: string;
    endNodeElementId?: string;
    properties: Record<string, unknown>;
  }> = [];

  const recordNode = (node: ExtractedNode) => {
    if (node.elementId) refByElementId.set(node.elementId, node.ref_id);
    if (!nodesByRef.has(node.ref_id)) {
      nodesByRef.set(node.ref_id, node);
    }
  };

  const visit = (value: unknown, depth: number): boolean => {
    if (depth > 8 || value === null || value === undefined || typeof value !== "object") return false;
    if (Array.isArray(value)) {
      let found = false;
      for (const item of value) {
        if (visit(item, depth + 1)) found = true;
      }
      return found;
    }
    if (isGraphNodeValue(value)) {
      const props = value.properties;
      const refId = nonEmptyString(props["ref_id"]);
      if (refId) {
        const elementId = nonEmptyString(value.elementId);
        const node_type = deriveNodeType(value.labels, props);
        const name = deriveNodeName(props, refId);
        recordNode({ ref_id: refId, ...(elementId ? { elementId } : {}), node_type, name, labels: value.labels, properties: props });
        return true;
      }
      return false;
    }
    if (isGraphRelationshipValue(value)) {
      const elementId = nonEmptyString(value.elementId);
      const startNodeElementId = nonEmptyString(value.startNodeElementId);
      const endNodeElementId = nonEmptyString(value.endNodeElementId);
      rawRels.push({
        ...(elementId ? { elementId } : {}),
        type: value.type,
        ...(startNodeElementId ? { startNodeElementId } : {}),
        ...(endNodeElementId ? { endNodeElementId } : {}),
        properties: isRecord(value.properties) ? value.properties : {},
      });
      return true;
    }
    let found = false;
    for (const v of Object.values(value)) {
      if (visit(v, depth + 1)) found = true;
    }
    return found;
  };

  for (const row of result.rows) {
    if (!isRecord(row)) continue;
    let rowHadEntity = false;
    for (const v of Object.values(row)) {
      if (visit(v, 0)) rowHadEntity = true;
    }
    // Support scalar projections like `RETURN n.ref_id AS ref_id, n.name AS name, n.node_type AS node_type`.
    if (!rowHadEntity) {
      const refId = nonEmptyString(row["ref_id"]);
      if (refId) {
        const node_type = nonEmptyString(row["node_type"]) ?? nonEmptyString(row["type"]) ?? "Node";
        const name = deriveNodeName(row, refId);
        recordNode({ ref_id: refId, node_type, name, labels: [node_type], properties: row });
      }
    }
  }

  const relsByKey = new Map<string, ExtractedRelationship>();
  const edgeTypeSet = new Set<string>();
  for (const rel of rawRels) {
    const sourceRefId = rel.startNodeElementId ? refByElementId.get(rel.startNodeElementId) : undefined;
    const targetRefId = rel.endNodeElementId ? refByElementId.get(rel.endNodeElementId) : undefined;
    const key =
      rel.elementId ??
      `${sourceRefId ?? rel.startNodeElementId ?? "?"}|${rel.type}|${targetRefId ?? rel.endNodeElementId ?? "?"}`;
    if (!relsByKey.has(key)) {
      relsByKey.set(key, {
        key,
        ...(rel.elementId ? { elementId: rel.elementId } : {}),
        type: rel.type,
        ...(rel.startNodeElementId ? { startNodeElementId: rel.startNodeElementId } : {}),
        ...(rel.endNodeElementId ? { endNodeElementId: rel.endNodeElementId } : {}),
        ...(sourceRefId ? { sourceRefId } : {}),
        ...(targetRefId ? { targetRefId } : {}),
        properties: rel.properties,
      });
    }
    edgeTypeSet.add(rel.type);
  }

  const nodes = [...nodesByRef.values()];
  return {
    nodes,
    relationships: [...relsByKey.values()],
    edgeTypes: [...edgeTypeSet],
    hasGraph: nodes.length > 0,
  };
}

/** Pick the initial result mode: Graph when nodes were extracted, otherwise Table. */
export function defaultResultViewMode(graph: Pick<ExtractedQueryGraph, "hasGraph">): ResultViewMode {
  return graph.hasGraph ? "graph" : "table";
}

/** Keep the current active `ref_id` if it is in the extracted set; otherwise pick the first node. */
export function resolveActiveNodeRef(graph: Pick<ExtractedQueryGraph, "nodes">, currentRefId: string | null): string | null {
  if (graph.nodes.length === 0) return null;
  if (currentRefId && graph.nodes.some((n) => n.ref_id === currentRefId)) return currentRefId;
  return graph.nodes[0]!.ref_id;
}

function truncateText(text: string, max = MAX_CELL_CHARS): { text: string; full?: string } {
  if (text.length <= max) return { text };
  return { text: `${text.slice(0, max)}…`, full: text };
}

/** Format one Cypher cell value for the tabular viewer. */
export function formatCellValue(value: unknown): FormattedCell {
  if (value === null || value === undefined) return { kind: "null", text: "null" };
  if (typeof value === "boolean") return { kind: "boolean", text: String(value) };
  if (typeof value === "number") return { kind: "number", text: String(value) };
  if (typeof value === "string") {
    const { text, full } = truncateText(value);
    return { kind: "string", text, ...(full ? { full } : {}) };
  }
  if (isGraphNodeValue(value)) {
    const ref_id = nonEmptyString(value.properties["ref_id"]);
    const node_type = deriveNodeType(value.labels, value.properties);
    const name = deriveNodeName(value.properties, ref_id ?? value.elementId ?? node_type);
    return {
      kind: "node",
      ...(ref_id ? { ref_id } : {}),
      node_type,
      name,
      text: `${node_type}: ${name}`,
    };
  }
  if (isGraphRelationshipValue(value)) {
    return {
      kind: "relationship",
      type: value.type,
      text: `[:${value.type}]`,
    };
  }
  const serialized = JSON.stringify(value);
  const { text, full } = truncateText(serialized);
  return { kind: "json", text, ...(full ? { full } : {}) };
}

/** Pretty-print Cypher result rows for the raw JSON viewer and clipboard copy. */
export function formatResultJson(result: Pick<QueryResult, "rows">): string {
  return JSON.stringify(result.rows, null, 2);
}
