/**
 * Starting data for a strut that is made to be tried (specs/EVAL_SPEC.md §3):
 * nodes and the edges between them, written into its graph before anything
 * runs. A fresh case's `start.graph` and a journey's `seed.graph` take this
 * one shape. Each node names its graph type, as a package declares it, and
 * its values; an edge names two nodes by the seed's own `id`s.
 *
 * It is written through the graph steps every run uses (`graph/create-node`,
 * `graph/create-batch-triplet`), so a type the strut doesn't hold, or values
 * its schema refuses, fail as they would in a run.
 */
import { z } from "zod";

export const graphSeedSchema = z
  .object({
    nodes: z
      .array(
        z
          .object({
            id: z.string().min(1).describe("This seed's name for the node, for its edges."),
            type: z.string().min(1).describe("Its graph type, as a package declares it."),
            data: z.record(z.string(), z.unknown()).describe("Its values, its key among them."),
          })
          .strict(),
      )
      .max(500)
      .default([]),
    edges: z
      .array(
        z
          .object({
            from: z.string().min(1),
            to: z.string().min(1),
            type: z.string().min(1).describe("The edge's type, as the graph declares it."),
            data: z.record(z.string(), z.unknown()).optional(),
          })
          .strict(),
      )
      .max(2000)
      .default([]),
  })
  .strict()
  .superRefine((seed, ctx) => {
    const ids = new Set<string>();
    for (const [i, n] of seed.nodes.entries()) {
      if (ids.has(n.id)) ctx.addIssue({ code: "custom", path: ["nodes", i, "id"], message: `"${n.id}" names two nodes` });
      ids.add(n.id);
    }
    for (const [i, e] of seed.edges.entries()) {
      for (const end of ["from", "to"] as const) if (!ids.has(e[end])) ctx.addIssue({ code: "custom", path: ["edges", i, end], message: `no node "${e[end]}" in the seed` });
    }
  });
export type GraphSeed = z.infer<typeof graphSeedSchema>;

/** A step run where the seed goes: its output, or a throw. */
export type SeedStep = (type: string, config: Record<string, unknown>) => Promise<unknown>;

/** Write `seed` through `step`; the ref_id each node got, by its seed id. */
export async function seedGraph(step: SeedStep, seed: GraphSeed): Promise<Map<string, string>> {
  const refs = new Map<string, string>();
  for (const n of seed.nodes) {
    const out = (await step("graph/create-node", { node_type: n.type, node_data: n.data })) as { ref_id?: unknown; status?: unknown; error?: unknown };
    if (typeof out?.ref_id !== "string") throw new Error(`the seed's node "${n.id}" (${n.type}) was not written: ${JSON.stringify(out?.error ?? out).slice(0, 300)}`);
    refs.set(n.id, out.ref_id);
  }
  if (seed.edges.length) {
    const out = (await step("graph/create-batch-triplet", {
      triplets: seed.edges.map((e) => ({ source_ref_id: refs.get(e.from), target_ref_id: refs.get(e.to), edge_type: e.type, ...(e.data ? { edge_data: e.data } : {}) })),
    })) as { results?: unknown[] } | unknown[];
    const results = Array.isArray(out) ? out : Array.isArray((out as { results?: unknown[] })?.results) ? (out as { results: unknown[] }).results : [];
    for (const [i, r] of results.entries()) {
      const error = (r as { error?: unknown } | null)?.error;
      if (error) throw new Error(`the seed's edge ${seed.edges[i]!.from} -${seed.edges[i]!.type}-> ${seed.edges[i]!.to} was not written: ${String(error).slice(0, 300)}`);
    }
  }
  return refs;
}
