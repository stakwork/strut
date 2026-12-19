import { z } from "zod";
import { defineStep, type StepContext, withAccessedNodes } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphCtx, errText, deriveNodeName, edgeCountMap, seededMapFor, type GraphBackend } from "./_shared.js";
import { getMishearingRecord, mishearingAsNode, mishearingCountsForEntities, MISHEARING_EDGE } from "./_mishearings.js";
import { MISHEARING_TYPE } from "../../../graph/seed-types.js";
const BATCH_MAX = 50;
const CONCURRENCY = 8;

export default defineStep({
  type: "graph/graph-get-batched",
  effect: "read",
  description:
    `Resolve up to ${BATCH_MAX} nodes in one call by ref_id — the batched form of graph_graph_get. ` +
    "ALWAYS prefer this over calling graph_graph_get in a loop: it fetches them concurrently in a single call. " +
    "Returns `{ requested, returned, truncated, omitted_ref_ids, nodes }`, where each entry in " +
    "`nodes` is either the full node (ref_id, node_type, name, properties, edges — incoming edge types prefixed `<-`, as in graph_graph_get) or " +
    "`{ ref_id, error }` if that one could not be resolved — one bad ref_id never fails the rest. " +
    `If you pass more than ${BATCH_MAX} ref_ids, the excess comes back in ` +
    "`omitted_ref_ids` and `truncated` is true; call again with those to finish the job.",
  input: z.object({
    ref_ids: z
      .array(z.string())
      .min(1)
      .describe(`The ref_ids to resolve, in the order you want them back. Up to ${BATCH_MAX} per call.`),
    namespace: z
      .string()
      .optional()
      .describe("Scope edge-count computation to a namespace (data partition). Only affects each node's `edges` map."),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    let b: GraphBackend;
    try {
      b = await graphCtx(ctx as StepContext<StrutCapabilities>);
    } catch (e) {
      return errText("graph/graph-get-batched", e);
    }

    async function fetchNode(ref_id: string): Promise<Record<string, any>> {
      try {
        const raw = await b.reader.getNode(ref_id);
        if (!raw) {
          const mishearing = await getMishearingRecord(b, ref_id);
          if (mishearing) return mishearingAsNode(mishearing);
          return { ref_id, error: `node not found: ${ref_id}` };
        }
        const properties = (raw.properties ?? {}) as Record<string, any>;
        let edges: Record<string, number> = {};
        try {
          edges = edgeCountMap(await b.reader.connectionCounts(ref_id, cfg.namespace));
        } catch {
          // best effort — edges stays {}
        }
        return {
          ref_id: raw.ref_id,
          node_type: raw.node_type,
          name: deriveNodeName(raw, properties),
          ...(raw.created_at ? { created_at: raw.created_at } : {}),
          ...(raw.updated_at ? { updated_at: raw.updated_at } : {}),
          ...(raw.created_by ? { created_by: raw.created_by } : {}),
          properties: raw.properties,
          edges,
        };
      } catch (err: any) {
        return { ref_id, error: `graph-get failed: ${err?.message ?? String(err)}` };
      }
    }

    // Dedupe while preserving the caller's ordering.
    const unique = Array.from(new Set(cfg.ref_ids.filter((r) => r && r.trim())));
    if (unique.length === 0) {
      return { requested: cfg.ref_ids.length, returned: 0, truncated: false, omitted_ref_ids: [], nodes: [], note: "no usable ref_ids supplied" };
    }
    const selected = unique.slice(0, BATCH_MAX);
    const omitted = unique.slice(BATCH_MAX);

    const nodes: Record<string, any>[] = [];
    for (let i = 0; i < selected.length; i += CONCURRENCY) {
      const wave = selected.slice(i, i + CONCURRENCY);
      nodes.push(...(await Promise.all(wave.map(fetchNode))));
    }

    const entityRefs = nodes
      .filter((n) => !n["error"] && n["node_type"] !== MISHEARING_TYPE)
      .map((n) => n["ref_id"] as string);
    if (entityRefs.length) {
      const counts = await mishearingCountsForEntities(b, entityRefs);
      for (const n of nodes) {
        const count = !n["error"] ? counts.get(n["ref_id"] as string) : undefined;
        if (count) {
          const edges = ((n["edges"] ?? {}) as Record<string, number>);
          edges[`<-${MISHEARING_EDGE}`] = (edges[`<-${MISHEARING_EDGE}`] ?? 0) + count;
          n["edges"] = edges;
        }
      }
    }

    const conceptRefs = nodes.filter((n) => !n["error"] && n["node_type"] === "Concept").map((n) => n["ref_id"] as string);
    if (conceptRefs.length) {
      const seeded = await seededMapFor(ctx as StepContext<StrutCapabilities> | undefined, conceptRefs);
      for (const n of nodes) {
        const meta = !n["error"] ? seeded.get(n["ref_id"] as string) : undefined;
        if (meta) Object.assign(n, meta);
      }
    }

    return withAccessedNodes(
      {
        requested: cfg.ref_ids.length,
        returned: nodes.length,
        truncated: omitted.length > 0,
        omitted_ref_ids: omitted,
        nodes,
      },
      // Provenance: the nodes that resolved (an `error` entry touched nothing).
      nodes
        .filter((n) => !n["error"])
        .map((n) => ({
          ref_id: n["ref_id"] as string,
          node_type: n["node_type"] as string,
          name: n["name"] as string,
          ...(n["seeded"] ? { seeded: true as const } : {}),
          ...(typeof n["seededRepo"] === "string" ? { seededRepo: n["seededRepo"] } : {}),
        })),
    );
  },
});
