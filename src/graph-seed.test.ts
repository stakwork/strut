/** Starting data (src/graph-seed.ts): one shape for a fresh case's `start.graph` and a journey's `seed.graph`. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { graphSeedSchema, seedGraph } from "./graph-seed.js";
import { parseJourney } from "./journeys/journey.js";

describe("starting data", () => {
  it("reads nodes and the edges between them by the seed's own ids, and refuses an edge to a node it doesn't hold or an id used twice", () => {
    const ok = graphSeedSchema.safeParse({ nodes: [{ id: "a", type: "Boat", data: { name: "Kestrel" } }, { id: "b", type: "Harbor", data: { name: "North" } }], edges: [{ from: "a", to: "b", type: "MOORED_AT" }] });
    assert.equal(ok.success, true);
    assert.deepEqual(graphSeedSchema.parse({ nodes: [] }), { nodes: [], edges: [] });
    const lost = graphSeedSchema.safeParse({ nodes: [{ id: "a", type: "Boat", data: {} }], edges: [{ from: "a", to: "z", type: "MOORED_AT" }] });
    assert.match(JSON.stringify(lost.error?.issues), /no node \\"z\\"/);
    const twice = graphSeedSchema.safeParse({ nodes: [{ id: "a", type: "Boat", data: {} }, { id: "a", type: "Harbor", data: {} }] });
    assert.match(JSON.stringify(twice.error?.issues), /names two nodes/);
    assert.equal(graphSeedSchema.safeParse({ nodes: [{ id: "a", type: "Boat", data: {}, ref_id: "x" }] }).success, false, "no field it does not know");
  });

  it("writes each node through graph/create-node, then the edges by the ref_ids they got, and says which part was not written", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const step = async (type: string, config: Record<string, unknown>) => {
      calls.push([type, config]);
      if (type === "graph/create-node") return { status: "Success", ref_id: `ref-${(config["node_data"] as { name: string }).name}` };
      return { results: [{ edge_ref_id: "e1" }] };
    };
    const seed = graphSeedSchema.parse({ nodes: [{ id: "a", type: "Boat", data: { name: "Kestrel" } }, { id: "b", type: "Harbor", data: { name: "North" } }], edges: [{ from: "a", to: "b", type: "MOORED_AT" }] });
    const refs = await seedGraph(step, seed);
    assert.deepEqual([...refs], [["a", "ref-Kestrel"], ["b", "ref-North"]]);
    assert.deepEqual(calls.at(-1), ["graph/create-batch-triplet", { triplets: [{ source_ref_id: "ref-Kestrel", target_ref_id: "ref-North", edge_type: "MOORED_AT" }] }]);
    await assert.rejects(seedGraph(async () => ({ error: "Boat is not a type here" }), seed), /node "a" \(Boat\) was not written: "Boat is not a type here"/);
    await assert.rejects(
      seedGraph(async (type) => (type === "graph/create-node" ? { ref_id: "r" } : { results: [{ error: "no such edge type" }] }), seed),
      /edge a -MOORED_AT-> b was not written: no such edge type/,
    );
  });

  it("is a journey's seed.graph too", () => {
    const steps = ["- open: .", "- expect: { text: [Kestrel] }"];
    const j = parseJourney(["claim: The boat shows", "seed:", "  graph:", "    nodes: [{ id: k, type: Boat, data: { name: Kestrel } }]", "steps:", ...steps.map((l) => `  ${l}`)].join("\n"), "boat");
    assert.deepEqual(j.seed?.graph, { nodes: [{ id: "k", type: "Boat", data: { name: "Kestrel" } }], edges: [] });
    assert.throws(() => parseJourney(["claim: x", "seed:", "  graph: [{ type: Boat }]", "steps:", "  - open: ."].join("\n"), "old"), /seed/);
  });
});
