// Unfiltered Ontology data and graph layout — pure, no React (tested in
// src/apps/knowledge.test.ts). Preserves every Schema node and edge stored in
// the graph (including system types, empty types, deleted schemas, Thing, and
// every raw core property from Neo4j / LadybugDB).
import { isSystemType } from "./ontology";

export interface RawOntologyEdge {
  edge_type: string;
  source_type: string;
  target_type: string;
}

export interface RawOntologySchema {
  type: string;
  domain: string;
  description: string;
  parent: string | null;
  count: number;
  system: boolean;
  deleted: boolean;
  untypedSearch: boolean;
  keptBy?: string;
  attributes: Record<string, string>;
  inheritedAttributes: Record<string, string>;
  /** Full raw SchemaEnvelope object as stored in Neo4j / LadybugDB. */
  raw: Record<string, unknown>;
}

export interface RawOntologyData {
  domains: string[];
  schemas: RawOntologySchema[];
  edges: RawOntologyEdge[];
}

export interface GetOntologyRawPayload {
  domains?: string[];
  node_types?: Record<
    string,
    Array<{
      type: string;
      description?: string;
      untyped_search?: boolean;
      kept_by?: string;
      is_deleted?: boolean;
      attributes?: Record<string, string>;
      inherited_attributes?: Record<string, string>;
      raw?: Record<string, unknown>;
    }>
  >;
  edges?: RawOntologyEdge[];
}

const DOMAIN_PRIORITY = ["entity", "knowledge", "codeartifact"];

/** Order domains predictably: primary entity/knowledge domains first, then alphabetical, strut and ungrouped last. */
export function sortDomains(domains: Iterable<string>): string[] {
  const rank = (d: string) => {
    const i = DOMAIN_PRIORITY.indexOf(d);
    if (i >= 0) return i;
    if (d === "strut") return 1000;
    if (d === "ungrouped") return 1001;
    return 100;
  };
  return [...new Set(domains)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Build the unfiltered ontology from `graph/get-ontology { include_edges: true, include_attributes: true, include_raw: true }`. */
export function buildRawOntology(
  payload: GetOntologyRawPayload,
  counts: ReadonlyMap<string, number> = new Map(),
): RawOntologyData {
  const schemas: RawOntologySchema[] = [];
  const seen = new Set<string>();
  const domainSet = new Set<string>(payload.domains ?? []);

  for (const [domainKey, entries] of Object.entries(payload.node_types ?? {})) {
    const domain = domainKey || "ungrouped";
    domainSet.add(domain);
    for (const entry of entries ?? []) {
      if (!entry?.type || seen.has(entry.type)) continue;
      seen.add(entry.type);
      const raw = (entry.raw && typeof entry.raw === "object" ? entry.raw : {
        type: entry.type,
        domain: domain === "ungrouped" ? null : domain,
        description: entry.description ?? "",
        attributes: entry.attributes ?? {},
        inherited_attributes: entry.inherited_attributes ?? {},
      }) as Record<string, unknown>;
      const parent = typeof raw["parent"] === "string" && raw["parent"].trim() ? (raw["parent"] as string).trim() : null;
      schemas.push({
        type: entry.type,
        domain,
        description: (entry.description ?? "").trim(),
        parent,
        count: counts.get(entry.type) ?? 0,
        system: isSystemType(entry.type),
        deleted: Boolean(entry.is_deleted ?? raw["is_deleted"]),
        untypedSearch: entry.untyped_search !== false,
        ...(entry.kept_by ? { keptBy: entry.kept_by } : {}),
        attributes: { ...(entry.attributes ?? {}) },
        inheritedAttributes: { ...(entry.inherited_attributes ?? {}) },
        raw,
      });
    }
  }

  schemas.sort((a, b) => a.type.localeCompare(b.type));
  const edges = (payload.edges ?? []).filter((e) => e && e.edge_type && e.source_type && e.target_type);
  return {
    domains: sortDomains(domainSet),
    schemas,
    edges,
  };
}

/** Every raw core property stored on the Schema node (excluding attributes/inherited_attributes which have their own tables). */
export function rawCoreProperties(schema: RawOntologySchema): Array<[string, unknown]> {
  const skip = new Set(["attributes", "inherited_attributes"]);
  return Object.entries(schema.raw)
    .filter(([k, v]) => !skip.has(k) && v !== undefined && v !== null && v !== "")
    .sort(([a], [b]) => a.localeCompare(b));
}

/** Outgoing, incoming, and wildcard ontology edges touching `type`. */
export function edgesForSchema(
  type: string,
  edges: readonly RawOntologyEdge[],
): { outgoing: RawOntologyEdge[]; incoming: RawOntologyEdge[]; wildcard: RawOntologyEdge[] } {
  const outgoing: RawOntologyEdge[] = [];
  const incoming: RawOntologyEdge[] = [];
  const wildcard: RawOntologyEdge[] = [];
  for (const e of edges) {
    const isWild = e.source_type === "*" || e.target_type === "*";
    if (e.source_type === type && e.target_type === type) {
      outgoing.push(e);
    } else if (e.source_type === type) {
      if (isWild) wildcard.push(e);
      else outgoing.push(e);
    } else if (e.target_type === type) {
      if (isWild) wildcard.push(e);
      else incoming.push(e);
    }
  }
  return { outgoing, incoming, wildcard };
}

/** Filter schemas by search query and optional domain subset (empty = unfiltered). */
export function filterRawSchemas(
  schemas: readonly RawOntologySchema[],
  opts: { query?: string; domain?: string | null } = {},
): RawOntologySchema[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const domain = opts.domain ?? null;
  return schemas.filter((s) => {
    if (domain && s.domain !== domain) return false;
    if (!q) return true;
    if (s.type.toLowerCase().includes(q)) return true;
    if (s.domain.toLowerCase().includes(q)) return true;
    if (s.description.toLowerCase().includes(q)) return true;
    if (s.parent && s.parent.toLowerCase().includes(q)) return true;
    for (const k of Object.keys(s.attributes)) if (k.toLowerCase().includes(q)) return true;
    for (const k of Object.keys(s.inheritedAttributes)) if (k.toLowerCase().includes(q)) return true;
    return false;
  });
}

/** Format any raw property value for display in the inspector table. */
export function formatRawValue(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(", ");
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export interface OntologyGraphNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  schema: RawOntologySchema | null;
  wildcard?: boolean;
}

export interface OntologyGraphEdge {
  id: string;
  source: string;
  target: string;
  edgeTypes: string[];
  label: string;
  inheritance: boolean;
}

export interface OntologyDomainBand {
  domain: string;
  x: number;
  y: number;
  width: number;
  height: number;
  count: number;
}

export const ONTOLOGY_NODE_W = 216;
export const ONTOLOGY_NODE_H = 74;
const GAP_X = 36;
const GAP_Y = 24;
const BAND_PAD_X = 24;
const BAND_PAD_TOP = 44;
const BAND_PAD_BOTTOM = 24;
const BAND_GAP_X = 48;

/** Compute inheritance depth within a set of schemas (0 = root, 1 = direct child, etc.; cycles stop safely). */
function inheritanceDepth(type: string, byType: ReadonlyMap<string, RawOntologySchema>): number {
  let depth = 0;
  let cur: string | null | undefined = byType.get(type)?.parent;
  const seen = new Set<string>([type]);
  while (cur && !seen.has(cur) && byType.has(cur)) {
    seen.add(cur);
    depth += 1;
    cur = byType.get(cur)?.parent;
  }
  return depth;
}

/** Deterministic domain-clustered layout for the unfiltered Ontology graph. */
export function layoutOntologyGraph(
  schemas: readonly RawOntologySchema[],
  edges: readonly RawOntologyEdge[],
  opts: {
    includeInheritance?: boolean;
    includeRelationships?: boolean;
    includeWildcards?: boolean;
  } = {},
): { nodes: OntologyGraphNode[]; edges: OntologyGraphEdge[]; bands: OntologyDomainBand[] } {
  const includeInheritance = opts.includeInheritance ?? true;
  const includeRelationships = opts.includeRelationships ?? true;
  const includeWildcards = opts.includeWildcards ?? false;

  const byType = new Map<string, RawOntologySchema>();
  const byDomain = new Map<string, RawOntologySchema[]>();
  for (const s of schemas) {
    byType.set(s.type, s);
    const list = byDomain.get(s.domain) ?? [];
    list.push(s);
    byDomain.set(s.domain, list);
  }

  const orderedDomains = sortDomains(byDomain.keys());
  const nodes: OntologyGraphNode[] = [];
  const bands: OntologyDomainBand[] = [];
  let cursorX = 0;

  for (const domain of orderedDomains) {
    const list = [...(byDomain.get(domain) ?? [])].sort((a, b) => {
      const da = inheritanceDepth(a.type, byType);
      const db = inheritanceDepth(b.type, byType);
      return da - db || b.count - a.count || a.type.localeCompare(b.type);
    });
    // Keep each domain cluster compact: 1 column for <= 6 types, 2 columns for <= 18, 3 columns for larger.
    const cols = list.length <= 6 ? 1 : list.length <= 18 ? 2 : 3;
    const rows = Math.ceil(list.length / cols);
    const bandW = BAND_PAD_X * 2 + cols * ONTOLOGY_NODE_W + Math.max(0, cols - 1) * GAP_X;
    const bandH = BAND_PAD_TOP + BAND_PAD_BOTTOM + rows * ONTOLOGY_NODE_H + Math.max(0, rows - 1) * GAP_Y;

    bands.push({ domain, x: cursorX, y: 0, width: bandW, height: bandH, count: list.length });

    list.forEach((s, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      nodes.push({
        id: s.type,
        x: cursorX + BAND_PAD_X + col * (ONTOLOGY_NODE_W + GAP_X),
        y: BAND_PAD_TOP + row * (ONTOLOGY_NODE_H + GAP_Y),
        width: ONTOLOGY_NODE_W,
        height: ONTOLOGY_NODE_H,
        schema: s,
      });
    });

    cursorX += bandW + BAND_GAP_X;
  }

  // Group parallel edges between the same (source, target, inheritance) so labels never stack on top of each other.
  const visibleIds = new Set(byType.keys());
  let needsWildcardNode = false;
  const edgeGroups = new Map<string, { source: string; target: string; inheritance: boolean; types: string[] }>();

  const addEdge = (source: string, target: string, edgeType: string) => {
    const inheritance = edgeType === "CHILD_OF";
    if (inheritance && !includeInheritance) return;
    if (!inheritance && !includeRelationships) return;
    const isWild = source === "*" || target === "*";
    if (isWild && !includeWildcards) return;
    if (source !== "*" && !visibleIds.has(source)) return;
    if (target !== "*" && !visibleIds.has(target)) return;
    if (isWild) needsWildcardNode = true;

    const key = `${source}|${target}|${inheritance ? "inh" : "rel"}`;
    const g = edgeGroups.get(key) ?? { source, target, inheritance, types: [] };
    if (!g.types.includes(edgeType)) g.types.push(edgeType);
    edgeGroups.set(key, g);
  };

  for (const e of edges) {
    addEdge(e.source_type, e.target_type, e.edge_type);
  }
  // Synthesize CHILD_OF edges from schema.parent if not already present in raw edges.
  if (includeInheritance) {
    for (const s of schemas) {
      if (s.parent && visibleIds.has(s.parent)) {
        addEdge(s.type, s.parent, "CHILD_OF");
      }
    }
  }

  if (needsWildcardNode) {
    nodes.push({
      id: "*",
      x: cursorX + BAND_PAD_X,
      y: BAND_PAD_TOP,
      width: ONTOLOGY_NODE_W,
      height: ONTOLOGY_NODE_H,
      schema: null,
      wildcard: true,
    });
  }

  const graphEdges: OntologyGraphEdge[] = [];
  for (const [key, g] of edgeGroups) {
    g.types.sort((a, b) => a.localeCompare(b));
    const label = g.types.length <= 2 ? g.types.join(" · ") : `${g.types[0]} +${g.types.length - 1}`;
    graphEdges.push({
      id: key,
      source: g.source,
      target: g.target,
      edgeTypes: g.types,
      label,
      inheritance: g.inheritance,
    });
  }

  return { nodes, edges: graphEdges, bands };
}
