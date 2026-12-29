// The graph read hooks strut/views' components share — react-query over the
// three steps in ./graph-steps.ts.
import { useQuery } from "@tanstack/react-query";
import { useStrutClient } from "@strut/kit";
import { answer, getNeighbors, getNodes, SEARCH, GET_BATCHED, NEIGHBORS, type GraphHit } from "./graph-steps";

export * from "./graph-steps";

export function useNode(refId: string | undefined) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["strut", GET_BATCHED, refId],
    queryFn: async () => {
      const n = (await getNodes(client, [refId!])).get(refId!);
      if (!n) throw new Error(`no node ${refId}`);
      if ("error" in n) throw new Error(n.error);
      return n;
    },
    enabled: !!refId,
    staleTime: 60_000,
  });
}

export function useNeighbors(refId: string | undefined, opts: { edgeTypes?: string[]; nodeTypes?: string[]; direction?: "forward" | "reverse" } = {}) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["strut", NEIGHBORS, refId, opts.edgeTypes ?? [], opts.nodeTypes ?? [], opts.direction ?? ""],
    queryFn: () => getNeighbors(client, refId!, opts),
    enabled: !!refId,
    staleTime: 60_000,
  });
}

export function useGraphSearch(q: string, opts: { type?: string; limit?: number } = {}) {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["strut", SEARCH, q, opts.type ?? "", opts.limit ?? 10],
    queryFn: async () => answer<GraphHit[]>(SEARCH, await client.run(SEARCH, { q, limit: opts.limit ?? 10, ...(opts.type ? { type: opts.type } : {}) })),
    enabled: q.trim().length > 1,
    staleTime: 30_000,
  });
}

/** Batch-resolve `{ seeded, seededRepo? }` for local Concept `ref_id`s that
 *  were not already stamped on a historical run's event log. Never throws. */
export function useSeededConcepts(refIds: readonly string[]) {
  const client = useStrutClient();
  const unique = Array.from(new Set(refIds.filter(Boolean))).sort();
  return useQuery({
    queryKey: ["strut", GET_BATCHED, "seeded-concepts", unique],
    queryFn: async () => {
      const out = new Map<string, { seeded: true; seededRepo?: string }>();
      try {
        const res = await getNodes(client, unique);
        for (const [id, n] of res) {
          if (n && !("error" in n) && n.seeded) {
            out.set(id, { seeded: true, ...(n.seededRepo ? { seededRepo: n.seededRepo } : {}) });
          }
        }
      } catch {
        // Best effort: never break a trace if graph/graph-get-batched is unavailable.
      }
      return out;
    },
    enabled: unique.length > 0,
    staleTime: 60_000,
    retry: false,
  });
}
