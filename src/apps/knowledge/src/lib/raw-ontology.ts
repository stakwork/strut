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

  // If schemas reference a root parent (e.g. Thing on LadybugDB) that the backend
  // omitted from node_types, synthesize it in ungrouped so the root hierarchy is shown.
  for (const s of [...schemas]) {
    if (s.parent && !seen.has(s.parent)) {
      seen.add(s.parent);
      domainSet.add("ungrouped");
      schemas.push({
        type: s.parent,
        domain: "ungrouped",
        description: s.parent === "Thing" ? "The highest-level root type in the ontology hierarchy." : "",
        parent: null,
        count: counts.get(s.parent) ?? 0,
        system: isSystemType(s.parent),
        deleted: false,
        untypedSearch: false,
        attributes: {},
        inheritedAttributes: {},
        raw: { type: s.parent, domain: null, attributes: {}, inherited_attributes: {} },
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
  depth: number;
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
const DEPTH_GAP_X = 140;
const DEPTH_STEP_X = ONTOLOGY_NODE_W + DEPTH_GAP_X;
const GAP_Y = 24;
const BAND_PAD_X = 24;
const BAND_PAD_TOP = 44;
const BAND_PAD_BOTTOM = 24;
const BAND_GAP_X = 48;
const BAND_GAP_Y = 36;

/** Compute inheritance depth within a set of schemas (0 = root, 1 = direct child, etc.; cycles stop safely). */
function inheritanceDepth(type: string, parentOf: ReadonlyMap<string, string>): number {
  let depth = 0;
  let cur = parentOf.get(type);
  const seen = new Set<string>([type]);
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    depth += 1;
    cur = parentOf.get(cur);
  }
  return depth;
}

/** Assign horizontal sub-columns (0 = leftmost) within a same-depth domain bucket
 *  using topological layering over directed relationship edges (with deterministic
 *  cycle-breaking), so related schemas flow left-to-right instead of stacking vertically. */
function assignSubColumns(
  bucket: readonly RawOntologySchema[],
  edges: readonly RawOntologyEdge[],
): Map<string, number> {
  const result = new Map<string, number>();
  if (bucket.length <= 1) {
    for (const s of bucket) result.set(s.type, 0);
    return result;
  }

  const byId = new Map(bucket.map((s) => [s.type, s]));
  const outEdges = new Map<string, Set<string>>();
  const inEdges = new Map<string, Set<string>>();
  for (const s of bucket) {
    outEdges.set(s.type, new Set());
    inEdges.set(s.type, new Set());
  }

  let edgeCount = 0;
  for (const e of edges) {
    if (e.edge_type === "CHILD_OF") continue;
    if (e.source_type === e.target_type) continue;
    if (!byId.has(e.source_type) || !byId.has(e.target_type)) continue;
    const outs = outEdges.get(e.source_type)!;
    if (!outs.has(e.target_type)) {
      outs.add(e.target_type);
      inEdges.get(e.target_type)!.add(e.source_type);
      edgeCount += 1;
    }
  }

  if (edgeCount === 0) {
    // No internal relationships: keep small buckets in 1 column, wrap large ones compactly.
    const cols = bucket.length <= 8 ? 1 : bucket.length <= 20 ? 2 : 3;
    bucket.forEach((s, idx) => result.set(s.type, idx % cols));
    return result;
  }

  // Break mutual 2-cycles (e.g. A -> B and B -> A) by orienting from the higher-level
  // (shorter/more general) name to the more specific one before topological layering.
  for (const u of byId.keys()) {
    for (const v of [...outEdges.get(u)!]) {
      if (outEdges.get(v)?.has(u)) {
        const keepUV = u.length !== v.length ? u.length < v.length : u.localeCompare(v) < 0;
        if (!keepUV) {
          outEdges.get(u)!.delete(v);
          inEdges.get(v)!.delete(u);
        }
      }
    }
  }

  // Kahn's topological ordering with deterministic cycle-breaking (prefers higher-level sources first).
  const remaining = new Set(bucket.map((s) => s.type));
  const inDeg = new Map<string, number>();
  for (const id of remaining) inDeg.set(id, inEdges.get(id)!.size);

  const pickBest = (candidates: string[]) =>
    candidates.sort((a, b) => {
      const da = inDeg.get(a) ?? 0;
      const db = inDeg.get(b) ?? 0;
      if (da !== db) return da - db;
      const oa = outEdges.get(a)!.size;
      const ob = outEdges.get(b)!.size;
      if (oa !== ob) return ob - oa;
      const ca = byId.get(a)!.count;
      const cb = byId.get(b)!.count;
      if (ca !== cb) return cb - ca;
      if (a.length !== b.length) return a.length - b.length;
      return a.localeCompare(b);
    });

  const order: string[] = [];
  while (remaining.size > 0) {
    const zeros = [...remaining].filter((id) => (inDeg.get(id) ?? 0) === 0);
    const chosen = zeros.length > 0 ? pickBest(zeros) : [pickBest([...remaining])[0]!];
    for (const id of chosen) {
      if (!remaining.has(id)) continue;
      remaining.delete(id);
      order.push(id);
      for (const nxt of outEdges.get(id)!) {
        if (remaining.has(nxt)) {
          inDeg.set(nxt, Math.max(0, (inDeg.get(nxt) ?? 0) - 1));
        }
      }
    }
  }

  const pos = new Map<string, number>();
  order.forEach((id, idx) => pos.set(id, idx));

  const rank = new Map<string, number>();
  for (const id of order) rank.set(id, 0);
  for (const u of order) {
    const ru = rank.get(u) ?? 0;
    const pu = pos.get(u) ?? 0;
    for (const v of outEdges.get(u)!) {
      if ((pos.get(v) ?? 0) > pu) {
        const nextRank = ru + 1;
        if (nextRank > (rank.get(v) ?? 0)) rank.set(v, nextRank);
      }
    }
  }

  for (const s of bucket) result.set(s.type, rank.get(s.type) ?? 0);
  return result;
}

/** Deterministic left-to-right hierarchy layout for the unfiltered Ontology graph.
 *  Highest-level roots (e.g. Thing, depth 0) sit on the far left and deeper subtypes
 *  progress rightward by inheritance depth, with same-depth schemas layered left-to-right
 *  along directed relationships inside non-overlapping domain bands. */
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

  // Resolve parent links from both schema.parent and raw CHILD_OF edges among visible types.
  const parentOf = new Map<string, string>();
  for (const s of schemas) {
    if (s.parent && s.parent !== s.type && byType.has(s.parent)) {
      parentOf.set(s.type, s.parent);
    }
  }
  for (const e of edges) {
    if (
      e.edge_type === "CHILD_OF" &&
      e.source_type !== e.target_type &&
      byType.has(e.source_type) &&
      byType.has(e.target_type) &&
      !parentOf.has(e.source_type)
    ) {
      parentOf.set(e.source_type, e.target_type);
    }
  }

  const depthOf = new Map<string, number>();
  const childCount = new Map<string, number>();
  let maxInheritanceDepth = 0;
  for (const s of schemas) {
    const d = inheritanceDepth(s.type, parentOf);
    depthOf.set(s.type, d);
    if (d > maxInheritanceDepth) maxInheritanceDepth = d;
    const p = parentOf.get(s.type);
    if (p) childCount.set(p, (childCount.get(p) ?? 0) + 1);
  }

  // Compute sub-columns per (domain, inheritanceDepth) so related schemas flow left-to-right
  // while preserving strict global column separation between inheritance depths.
  const orderedDomains = sortDomains(byDomain.keys());
  const subColOf = new Map<string, number>();
  const depthColSpan = new Map<number, number>();
  for (const domain of orderedDomains) {
    const list = byDomain.get(domain) ?? [];
    const byD = new Map<number, RawOntologySchema[]>();
    for (const s of list) {
      const d = depthOf.get(s.type) ?? 0;
      const bucket = byD.get(d) ?? [];
      bucket.push(s);
      byD.set(d, bucket);
    }
    for (const [d, bucket] of byD) {
      bucket.sort(
        (a, b) =>
          (childCount.get(b.type) ?? 0) - (childCount.get(a.type) ?? 0) ||
          b.count - a.count ||
          a.type.localeCompare(b.type),
      );
      const subCols = assignSubColumns(bucket, edges);
      let maxSub = 0;
      for (const [type, sc] of subCols) {
        subColOf.set(type, sc);
        if (sc > maxSub) maxSub = sc;
      }
      const prev = depthColSpan.get(d) ?? 1;
      if (maxSub + 1 > prev) depthColSpan.set(d, maxSub + 1);
    }
  }

  const depthBaseCol = new Map<number, number>();
  let runningCol = 0;
  for (let d = 0; d <= maxInheritanceDepth; d++) {
    depthBaseCol.set(d, runningCol);
    runningCol += depthColSpan.get(d) ?? 1;
  }

  const colX = (col: number) => BAND_PAD_X + col * DEPTH_STEP_X;

  interface DomainPlan {
    domain: string;
    minCol: number;
    maxCol: number;
    maxDepth: number;
    x: number;
    y: number;
    width: number;
    height: number;
    count: number;
    byCol: Map<number, RawOntologySchema[]>;
  }

  const plans: DomainPlan[] = [];

  for (const domain of orderedDomains) {
    const list = byDomain.get(domain) ?? [];
    if (list.length === 0) continue;

    const domainByCol = new Map<number, RawOntologySchema[]>();
    let minCol = Infinity;
    let maxCol = -Infinity;
    let maxDepth = 0;
    for (const s of list) {
      const d = depthOf.get(s.type) ?? 0;
      const col = (depthBaseCol.get(d) ?? 0) + (subColOf.get(s.type) ?? 0);
      if (col < minCol) minCol = col;
      if (col > maxCol) maxCol = col;
      if (d > maxDepth) maxDepth = d;
      const bucket = domainByCol.get(col) ?? [];
      bucket.push(s);
      domainByCol.set(col, bucket);
    }

    let maxRows = 0;
    for (const bucket of domainByCol.values()) {
      bucket.sort(
        (a, b) =>
          (childCount.get(b.type) ?? 0) - (childCount.get(a.type) ?? 0) ||
          b.count - a.count ||
          a.type.localeCompare(b.type),
      );
      if (bucket.length > maxRows) maxRows = bucket.length;
    }

    const x = colX(minCol) - BAND_PAD_X;
    const width = colX(maxCol) + ONTOLOGY_NODE_W + BAND_PAD_X - x;
    const height =
      BAND_PAD_TOP + BAND_PAD_BOTTOM + maxRows * ONTOLOGY_NODE_H + Math.max(0, maxRows - 1) * GAP_Y;

    plans.push({
      domain,
      minCol,
      maxCol,
      maxDepth,
      x,
      y: 0,
      width,
      height,
      count: list.length,
      byCol: domainByCol,
    });
  }

  // Pack domain bands top-to-bottom without overlap: bands whose X intervals intersect stack vertically.
  const placedPlans: DomainPlan[] = [];
  const overlapsX = (a: DomainPlan, b: DomainPlan) =>
    a.x < b.x + b.width + BAND_GAP_X && b.x < a.x + a.width + BAND_GAP_X;

  for (const plan of plans) {
    let y = 0;
    for (const other of placedPlans) {
      if (overlapsX(plan, other)) {
        const below = other.y + other.height + BAND_GAP_Y;
        if (below > y) y = below;
      }
    }
    plan.y = y;
    placedPlans.push(plan);
  }

  // Vertically centre pure root-level bands (depth 0 only) when all deeper bands sit cleanly to their right.
  const deeperPlans = placedPlans.filter((p) => p.maxDepth > 0);
  const rootOnlyPlans = placedPlans.filter((p) => p.maxDepth === 0 && !deeperPlans.some((d) => overlapsX(p, d)));
  if (rootOnlyPlans.length > 0 && deeperPlans.length > 0) {
    const leftHeight = Math.max(...rootOnlyPlans.map((p) => p.y + p.height));
    const rightHeight = Math.max(...deeperPlans.map((p) => p.y + p.height));
    if (rightHeight > leftHeight) {
      const shiftY = Math.round((rightHeight - leftHeight) / 2);
      for (const p of rootOnlyPlans) p.y += shiftY;
    }
  }

  const nodes: OntologyGraphNode[] = [];
  const bands: OntologyDomainBand[] = [];
  let maxBandRight = 0;
  let maxBandBottom = 0;

  for (const plan of placedPlans) {
    bands.push({
      domain: plan.domain,
      x: plan.x,
      y: plan.y,
      width: plan.width,
      height: plan.height,
      count: plan.count,
    });
    if (plan.x + plan.width > maxBandRight) maxBandRight = plan.x + plan.width;
    if (plan.y + plan.height > maxBandBottom) maxBandBottom = plan.y + plan.height;

    const innerH = plan.height - BAND_PAD_TOP - BAND_PAD_BOTTOM;
    for (const [col, bucket] of plan.byCol) {
      const colH = bucket.length * ONTOLOGY_NODE_H + Math.max(0, bucket.length - 1) * GAP_Y;
      const startY = plan.y + BAND_PAD_TOP + Math.round((innerH - colH) / 2);
      const x = colX(col);
      bucket.forEach((s, idx) => {
        nodes.push({
          id: s.type,
          x,
          y: startY + idx * (ONTOLOGY_NODE_H + GAP_Y),
          width: ONTOLOGY_NODE_W,
          height: ONTOLOGY_NODE_H,
          depth: depthOf.get(s.type) ?? 0,
          schema: s,
        });
      });
    }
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
      x: maxBandRight + BAND_GAP_X,
      y: Math.max(BAND_PAD_TOP, Math.round((maxBandBottom - ONTOLOGY_NODE_H) / 2)),
      width: ONTOLOGY_NODE_W,
      height: ONTOLOGY_NODE_H,
      depth: maxInheritanceDepth + 1,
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
