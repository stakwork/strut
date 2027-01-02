// The ontology and a node's links as the page shows them — pure, no React
// (tested in src/apps/knowledge.test.ts). Which types a reader browses (the
// domain's, not strut's own bookkeeping), and how a link reads from the node
// it is on: `OWNS` forward is "Owns", backward "Owned by".

/** Graph plumbing and strut's own records: never listed, searched or drawn as knowledge. */
const SYSTEM = new Set(["Claim", "EdgeText", "Merge", "Mishearing", "Check", "Evidence", "Schema", "Usage"]);
export const isSystemType = (type: string) => type.startsWith("Strut") || SYSTEM.has(type);

export interface OntologyType {
  type: string;
  /** What the type is for, when the schema says something a reader can use. */
  description: string;
  count: number;
}

export interface OntologyEdgeTriple {
  source_type: string;
  target_type: string;
}

export interface OntologyEdgeType {
  edge_type: string;
  triples: OntologyEdgeTriple[];
}

/** Deduplicate and group ontology edge triples by edge_type, sorted alphabetically. */
export function groupEdgeTypes(
  edges: ReadonlyArray<{ edge_type?: string; source_type?: string; target_type?: string }>,
): OntologyEdgeType[] {
  const byType = new Map<string, Map<string, OntologyEdgeTriple>>();
  for (const e of edges) {
    if (!e?.edge_type || !e.source_type || !e.target_type) continue;
    let triples = byType.get(e.edge_type);
    if (!triples) {
      triples = new Map();
      byType.set(e.edge_type, triples);
    }
    const key = `${e.source_type}->${e.target_type}`;
    if (!triples.has(key)) triples.set(key, { source_type: e.source_type, target_type: e.target_type });
  }
  return [...byType.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([edge_type, triples]) => ({
      edge_type,
      triples: [...triples.values()].sort(
        (a, b) => a.source_type.localeCompare(b.source_type) || a.target_type.localeCompare(b.target_type),
      ),
    }));
}

/** Split CamelCase and underscores into lowercase space-separated words for matching. */
function spacedName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase();
}

function rankMatch(candidates: string[], q: string): number {
  let best = Infinity;
  for (const c of candidates) {
    if (!c) continue;
    if (c === q) return 0;
    if (c.startsWith(q)) best = Math.min(best, 1);
    else if (c.includes(q)) best = Math.min(best, 2);
  }
  return best;
}

/** Node types whose name, plural, or description match `query`, best match first (preserving `types` order on ties). */
export function matchNodeTypes(types: readonly OntologyType[], query: string): OntologyType[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const scored: Array<{ item: OntologyType; rank: number; index: number }> = [];
  for (let i = 0; i < types.length; i++) {
    const t = types[i]!;
    const plural = typePlural(t.type);
    let rank = rankMatch([t.type.toLowerCase(), plural.toLowerCase(), spacedName(t.type), spacedName(plural)], q);
    if (rank === Infinity && t.description && t.description.toLowerCase().includes(q)) rank = 3;
    if (rank < Infinity) scored.push({ item: t, rank, index: i });
  }
  return scored.sort((a, b) => a.rank - b.rank || a.index - b.index).map((s) => s.item);
}

/** Edge types whose name (raw or space-separated) matches `query`, best match first then alphabetical. */
export function matchEdgeTypes(edgeTypes: readonly OntologyEdgeType[], query: string): OntologyEdgeType[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const scored: Array<{ item: OntologyEdgeType; rank: number }> = [];
  for (const e of edgeTypes) {
    const rank = rankMatch([e.edge_type.toLowerCase(), e.edge_type.toLowerCase().replace(/_/g, " ")], q);
    if (rank < Infinity) scored.push({ item: e, rank });
  }
  return scored
    .sort((a, b) => a.rank - b.rank || a.item.edge_type.localeCompare(b.item.edge_type))
    .map((s) => s.item);
}

/** Extract an optional inline `type:<NodeType>` filter from a sidebar search query when it matches a known type. */
export function parseSearchQuery(
  raw: string,
  types: readonly OntologyType[],
): { keyword: string; type: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { keyword: "", type: null };
  const byName = new Map<string, string>();
  for (const t of types) {
    byName.set(t.type.toLowerCase(), t.type);
    byName.set(typePlural(t.type).toLowerCase(), t.type);
  }
  const tokens = trimmed.split(/\s+/);
  let matchedType: string | null = null;
  const rest: string[] = [];
  for (const tok of tokens) {
    if (!matchedType && tok.toLowerCase().startsWith("type:") && tok.length > 5) {
      const candidate = byName.get(tok.slice(5).toLowerCase());
      if (candidate) {
        matchedType = candidate;
        continue;
      }
    }
    rest.push(tok);
  }
  return { keyword: rest.join(" "), type: matchedType };
}

/** A schema's description as a reader should see it: an attribute spec (`?string`) or a seeder's note is none. */
export function typeDescription(d: string | undefined): string {
  const t = (d ?? "").trim();
  return !t || t.startsWith("?") || t.startsWith("Declared by") ? "" : t;
}

/** The types to list: every type in the ontology (including built-in and empty types), Concept first, then the biggest, then alphabetical. */
export function orderTypes(types: OntologyType[]): OntologyType[] {
  return [...types].sort((a, b) => (a.type === "Concept" ? -1 : b.type === "Concept" ? 1 : b.count - a.count || a.type.localeCompare(b.type)));
}

/** A type as the sidebar names it: "Concepts", "People", "Documents". */
export function typePlural(type: string): string {
  if (type === "Person") return "People";
  if (/(s|x|ch|sh)$/.test(type)) return `${type}es`;
  if (/[^aeiou]y$/.test(type)) return `${type.slice(0, -1)}ies`;
  return `${type}s`;
}

const READS: Record<string, [forward: string, reverse: string]> = {
  PARENT_OF: ["Children", "Parents"],
  OWNS: ["Owns", "Owned by"],
  IMPLEMENTS: ["Implements", "Implemented by"],
  ABOUT: ["About", "Decisions"],
  DECIDED: ["Decided", "Decided by"],
  AUTHORED: ["Wrote", "Written by"],
  DESCRIBES: ["Describes", "Described in"],
  BUILT_BY: ["Built by", "Built"],
  MISHEARING_OF: ["Mishearing of", "Mishearings"],
  USES_WORKFLOW: ["Uses workflow", "Used by"],
};
const words = (edge: string) => edge.toLowerCase().replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** How a link reads from the node it is on. An edge with no wording of its own reads as its name, "(from)" when it points here. */
export function linkLabel(edge: string, direction: "forward" | "reverse"): string {
  const r = READS[edge];
  if (r) return direction === "forward" ? r[0] : r[1];
  return direction === "forward" ? words(edge) : `${words(edge)} (from)`;
}

export interface Neighbor {
  ref_id: string;
  node_type: string;
  name: string;
  edge_type: string;
  direction: "forward" | "reverse";
}

export interface LinkGroup {
  key: string;
  label: string;
  edge: string;
  nodes: Neighbor[];
}

/** System-type edges intentionally surfaced in the Knowledge links list. */
const VISIBLE_SYSTEM_EDGES = new Set(["MISHEARING_OF", "USES_WORKFLOW"]);

/** A node's neighbours grouped by how they are linked (strut's own nodes left out, except dictation mishearings and linked workflows), the biggest group first. */
export function groupLinks(neighbors: Neighbor[]): LinkGroup[] {
  const groups = new Map<string, LinkGroup>();
  for (const n of neighbors) {
    if (isSystemType(n.node_type) && !VISIBLE_SYSTEM_EDGES.has(n.edge_type)) continue;
    const key = `${n.edge_type}:${n.direction}`;
    const g = groups.get(key) ?? { key, label: linkLabel(n.edge_type, n.direction), edge: n.edge_type, nodes: [] };
    if (!g.nodes.some((x) => x.ref_id === n.ref_id)) g.nodes.push(n);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.nodes.length - a.nodes.length || a.label.localeCompare(b.label));
}

/** What a reader wants from a node's properties: its text. */
export function textOf(p: Record<string, unknown> | undefined): { description: string | null; docs: string | null } {
  const s = (k: string) => (typeof p?.[k] === "string" && (p[k] as string).trim() ? (p[k] as string) : null);
  return { description: s("description") ?? s("summary"), docs: s("docs") ?? s("body") ?? s("content") };
}
