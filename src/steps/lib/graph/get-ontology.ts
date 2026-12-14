import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphCtx, errText } from "./_shared.js";
import { THING_TYPE } from "../../../graph/strut-schemas.js";
import { untypedOut } from "../../../graph/search.js";
import { keptTypes, withoutPrivate } from "../../../graph/scope.js";
/** Same reduction as jarvis/get-ontology: filter "*"/deleted schemas, group
 *  node types by (lowercased) domain ("ungrouped" for null), derive the
 *  sorted domains list, and optionally append deduped compact edge triples
 *  sorted by edge_type. */
function buildOntologyPayload(
  schemaData: any,
  includeEdges: boolean,
  includeAttributes: boolean,
  kept: ReadonlyMap<string, string> = new Map(),
  includeRaw = false,
) {
  const schemas: any[] = schemaData?.schemas ?? [];
  const rawEdges: any[] = schemaData?.edges ?? [];
  // The types a search must name (or name the domain of) to find: their own
  // `untyped_search: false` or an ancestor's.
  const named = new Set(untypedOut(schemas.filter((s: any) => typeof s.type === "string" && !s.is_deleted))?.types ?? []);

  const nodeTypes = schemas
    // Thing is the hidden root, never a type to file a node under (shown when include_raw is set).
    .filter((s: any) => s.type && s.type !== "*" && (includeRaw || (s.type !== THING_TYPE && !s.is_deleted)))
    .map((s: any) => {
      const td = (s.type_description as string) ?? "";
      const desc = (s.description as string) ?? "";
      return {
        type: s.type as string,
        _domain: s.domain ? (s.domain as string).toLowerCase() : null,
        description: td.trim() !== "" ? td : desc,
        ...(named.has(s.type) ? { untyped_search: false } : {}),
        // Another package's private type this caller reads and may not write.
        ...(kept.has(s.type) ? { kept_by: kept.get(s.type) } : {}),
        ...(includeAttributes && {
          attributes: (s.attributes ?? {}) as Record<string, string>,
          inherited_attributes: (s.inherited_attributes ?? {}) as Record<string, string>,
        }),
        ...(includeRaw && {
          raw: s,
          ...(s.is_deleted ? { is_deleted: true } : {}),
        }),
      };
    });

  const domains = Array.from(new Set(nodeTypes.map((n) => n._domain).filter((d): d is string => d !== null))).sort();

  const grouped: Record<string, any[]> = {};
  for (const { _domain, ...entry } of nodeTypes) {
    const key = _domain ?? "ungrouped";
    (grouped[key] ??= []).push(entry);
  }

  if (!includeEdges) return { domains, node_types: grouped };

  const edgeSeen = new Set<string>();
  const edges: Array<{ edge_type: string; source_type: string; target_type: string }> = [];
  for (const e of rawEdges) {
    if (!includeRaw && (e.source_type === THING_TYPE || e.target_type === THING_TYPE)) continue;
    const triple = { edge_type: e.edge_type as string, source_type: e.source_type as string, target_type: e.target_type as string };
    const key = `${triple.edge_type}|${triple.source_type}|${triple.target_type}`;
    if (!edgeSeen.has(key)) {
      edgeSeen.add(key);
      edges.push(triple);
    }
  }
  edges.sort((a, b) => a.edge_type.localeCompare(b.edge_type));
  return { domains, node_types: grouped, edges };
}

export default defineStep({
  type: "graph/get-ontology",
  effect: "read",
  description:
    "Fetch the ontology of the knowledge graph: node types grouped by domain " +
    "and the canonical list of valid `domains`. " +
    "Call this once before graph_graph_search to discover valid values for both the `type` and `domains` parameters. " +
    "Node types are grouped by domain key in `node_types[<domain>]`; types with no domain land in the `ungrouped` bucket. " +
    "A type marked `untyped_search: false` is found only by a graph_graph_search that names it in `type` or its domain in `domains`. " +
    "Pass `domains` to filter results (comma-separated, e.g. 'Strut,Entity'); omit to receive all domains. " +
    "Relationship edges are omitted by default — graph_graph_neighbors returns edge types live as you traverse. " +
    "Set `include_edges` to also get the full relationship map (source_type -> target_type triples). " +
    "Set `include_attributes` to also get each node type's attribute schema (field names, types, required/optional status). " +
    "WILDCARD EDGES: when include_edges is true, an edge entry whose source_type and/or target_type is \"*\" " +
    "means that edge type applies to ANY node type on that side. \"*\" is intentionally absent from node_types — " +
    "it is a backend sentinel, not a real type.",
  input: z.object({
    domains: z
      .string()
      .optional()
      .describe(
        "Comma-separated list of domains to filter results to (e.g. 'Strut,Entity'). " +
        "Omit to receive node types from all domains. Matched case-insensitively.",
      ),
    include_edges: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Include the full list of relationship edges (source_type/edge_type/target_type triples). " +
        "Off by default — the edge list is large and graph_graph_neighbors surfaces edge types live.",
      ),
    include_attributes: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Include each node type's attribute schema maps (`attributes` and `inherited_attributes`). " +
        "Off by default to keep the payload lean. A `?` prefix on a value type (e.g. '?string') means optional.",
      ),
    include_raw: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Include the unfiltered raw schema envelope as stored in the graph (core properties, Thing root, deleted schemas). " +
        "Off by default to keep the payload lean.",
      ),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    try {
      const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
      const domains = cfg.domains?.split(",").map((d) => d.trim()).filter(Boolean);
      const includeRaw = cfg.include_raw ?? false;
      // Another package's private domains are not this caller's to see (src/graph/scope.ts).
      const data = withoutPrivate(
        b,
        await b.reader.listSchemas({
          ...(domains && domains.length ? { domains } : {}),
          ...(includeRaw ? { includeDeleted: true } : {}),
        }),
      );
      return buildOntologyPayload(data, cfg.include_edges ?? false, cfg.include_attributes ?? false, keptTypes(b, data.schemas), includeRaw);
    } catch (e) {
      return errText("graph/get-ontology", e);
    }
  },
});
