import { z } from "zod";
import { defineStep, type StepContext, withAccessedNodes } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphCtx, errText, deriveNodeName, describeNodes, edgeCountMap, isoDates, timeInputs, deletedOut, trustOut, seededMapFor, TRUST_NOTE, excludedNodeTypes } from "./_shared.js";
import { getMishearingRecord, mishearingsForEntity, MISHEARING_EDGE } from "./_mishearings.js";
import { MISHEARING_TYPE } from "../../../graph/seed-types.js";
const NEIGHBOR_CAP = 50;

export default defineStep({
  type: "graph/graph-neighbors",
  effect: "read",
  description:
    "Return all nodes adjacent (one hop) to a node in the knowledge graph, " +
    "with edge_type and direction. Use the ref_id from graph_graph_search or graph_graph_get. " +
    "Each neighbor also includes an `edges` map ({EDGE_TYPE: count}) showing how " +
    "connected that neighbor is and which relationship types you can hop along next. " +
    "Optionally filter by edge_type and/or node_type. " +
    "Use this to traverse relationships between workflows, versions, steps, runs, sessions, tool calls, chats, and concepts. " +
    "A fact's edge (a sentence on an edge, \"Tom works at Stakwork\") carries its `text` and dates, and only current facts are shown unless `include_ended` or `as_of` says otherwise.",
  graphNotes: { ladybugInputs: ["include_deleted"], ladybug: TRUST_NOTE },
  input: z.object({
    ref_id: z.string().describe("The ref_id of the node to expand."),
    edge_type: z
      .array(z.string())
      .optional()
      .describe('Filter edges by type, e.g. ["VERSION_OF", "USES_STEP"].'),
    node_type: z
      .array(z.string())
      .optional()
      .describe('Filter neighbor nodes by type, e.g. ["StrutStep", "Concept"]. An app\'s or a workflow\'s daily use (`Usage`) is left out unless named here.'),
    direction: z
      .enum(["forward", "reverse"])
      .optional()
      .describe('Filter edges by direction: "forward" (outgoing from this node) or "reverse" (incoming to this node).'),
    namespace: z
      .string()
      .optional()
      .describe("Scope neighbor edge-count computation to a namespace (data partition). Only affects each neighbor's `edges` map."),
    ...timeInputs,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    try {
      const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
      // `limit` bounds the traversal so a hub node doesn't OOM Neo4j;
      // edges are importance-sorted before the cap keeps the top ones.
      const data = await b.reader.neighbors(cfg.ref_id, {
        edge_types: cfg.edge_type && cfg.edge_type.length > 0 ? cfg.edge_type : undefined,
        node_types: cfg.node_type && cfg.node_type.length > 0 ? cfg.node_type : undefined,
        direction: cfg.direction,
        exclude_node_types: excludedNodeTypes(cfg.node_type),
        limit: NEIGHBOR_CAP,
        namespace: cfg.namespace,
        include_edge_counts: true,
        include_ended: cfg.include_ended,
        as_of: cfg.as_of,
        include_deleted: cfg.include_deleted,
        trust: true,
      });

      // Node details by ref_id (excluding the queried node) so each neighbor
      // carries a label and its own connectivity map alongside its ref_id.
      const nodeMap = new Map<string, { node_type: string; name: string; edges: Record<string, number>; deleted_at?: unknown }>();
      for (const node of data.nodes ?? []) {
        if (node.ref_id !== cfg.ref_id) {
          nodeMap.set(node.ref_id, {
            node_type: node.node_type ?? "unknown",
            name: deriveNodeName(node, (node.properties ?? {}) as Record<string, any>),
            edges: (node.edges ?? {}) as Record<string, number>,
            deleted_at: (node.properties ?? {})["deleted_at"],
          });
        }
      }

      const neighbors: any[] = [];
      const seen = new Set<string>();
      for (const edge of data.edges ?? []) {
        const direction = edge.source === cfg.ref_id ? "forward" : "reverse";
        const neighborRefId = direction === "forward" ? edge.target : edge.source;
        if (neighborRefId === cfg.ref_id) continue; // self-loop guard
        if (seen.has(neighborRefId)) continue; // parallel-edge dedup: keep the first
        seen.add(neighborRefId);

        const detail = nodeMap.get(neighborRefId);
        const props = (edge.properties ?? {}) as Record<string, unknown>;
        const importance = props["importance"] as number | undefined;
        neighbors.push({
          ref_id: neighborRefId,
          node_type: detail?.node_type ?? "unknown",
          name: detail?.name ?? "",
          edge_type: edge.edge_type,
          direction,
          edges: detail?.edges ?? {},
          ...(importance !== undefined ? { importance } : {}),
          // A temporal edge's sentence and dates (a Ladybug file's facts).
          ...(typeof props["text"] === "string" ? { text: props["text"], ...isoDates(props), ...trustOut(edge.trust) } : {}),
          ...(typeof props["superseded_by"] === "string" ? { superseded_by: props["superseded_by"] } : {}),
          // Deleted (an `include_deleted` read): the edge, or the node.
          ...deletedOut(props["deleted_at"]),
          ...(detail && deletedOut(detail.deleted_at).deleted_at ? { node_deleted_at: deletedOut(detail.deleted_at).deleted_at } : {}),
        });
        if (neighbors.length >= NEIGHBOR_CAP) break;
      }

      // Dictation mishearings reference their target entity via `entity_ref_id`
      // rather than a graph edge. Expose that link as `MISHEARING_OF` so both
      // the graph view and links panel show it in either direction.
      const wantMishearingEdge = !cfg.edge_type?.length || cfg.edge_type.includes(MISHEARING_EDGE);
      if (wantMishearingEdge && neighbors.length < NEIGHBOR_CAP) {
        if ((!cfg.direction || cfg.direction === "reverse") && (!cfg.node_type?.length || cfg.node_type.includes(MISHEARING_TYPE))) {
          const mishearings = await mishearingsForEntity(b, cfg.ref_id, { include_deleted: cfg.include_deleted });
          for (const h of mishearings) {
            if (h.ref_id === cfg.ref_id || seen.has(h.ref_id)) continue;
            seen.add(h.ref_id);
            neighbors.push({
              ref_id: h.ref_id,
              node_type: MISHEARING_TYPE,
              name: h.value || h.ref_id.slice(0, 8),
              edge_type: MISHEARING_EDGE,
              direction: "reverse",
              edges: { [MISHEARING_EDGE]: 1 },
              ...deletedOut(h.deleted_at),
            });
            if (neighbors.length >= NEIGHBOR_CAP) break;
          }
        }
        const hasRegularSelf = (data.nodes ?? []).some((n) => n.ref_id === cfg.ref_id);
        if (!hasRegularSelf && (!cfg.direction || cfg.direction === "forward") && neighbors.length < NEIGHBOR_CAP) {
          const selfMishearing = await getMishearingRecord(b, cfg.ref_id, { include_deleted: cfg.include_deleted });
          if (selfMishearing && selfMishearing.entity_ref_id !== cfg.ref_id && !seen.has(selfMishearing.entity_ref_id)) {
            const target = await b.reader.getNode(selfMishearing.entity_ref_id);
            const targetType = target?.node_type ?? "unknown";
            if (target && (!cfg.node_type?.length || cfg.node_type.includes(targetType))) {
              seen.add(target.ref_id);
              let targetEdges: Record<string, number> = {};
              try {
                targetEdges = edgeCountMap(await b.reader.connectionCounts(target.ref_id, cfg.namespace));
              } catch {
                // best effort
              }
              targetEdges[`<-${MISHEARING_EDGE}`] = (targetEdges[`<-${MISHEARING_EDGE}`] ?? 0) + 1;
              neighbors.push({
                ref_id: target.ref_id,
                node_type: targetType,
                name: deriveNodeName(target, (target.properties ?? {}) as Record<string, any>),
                edge_type: MISHEARING_EDGE,
                direction: "forward",
                edges: targetEdges,
              });
            }
          }
        }
      }

      const stepCtx = ctx as StepContext<StrutCapabilities> | undefined;
      const conceptNeighborRefs = neighbors.filter((n) => n.node_type === "Concept").map((n) => n.ref_id as string);
      if (conceptNeighborRefs.length) {
        const seeded = await seededMapFor(stepCtx, conceptNeighborRefs);
        for (const n of neighbors) {
          const meta = seeded.get(n.ref_id as string);
          if (meta) Object.assign(n, meta);
        }
      }

      // Provenance: the node the caller expanded. Its neighbors were shown,
      // not chosen.
      return withAccessedNodes(neighbors, await describeNodes(b, [cfg.ref_id], stepCtx));
    } catch (e) {
      return errText("graph/graph-neighbors", e);
    }
  },
});
