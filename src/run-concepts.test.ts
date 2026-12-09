import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { RunEvent } from "./core.js";
import { conceptUse, runConcepts } from "./run-concepts.js";

const end = (ts: string, stepType: string, nodes: Array<Record<string, unknown>>) =>
  ({ type: "step.end", path: `o/${stepType}`, stepType, ts, nodes }) as unknown as RunEvent;
const concept = (ref_id: string, name: string, more: Record<string, unknown> = {}) => ({ ref_id, node_type: "Concept", name, ...more });

describe("runConcepts: the Concepts a run read, off its log", () => {
  it("conceptUse: edited, given, neighbours, search, else opened — a workflow step and an agent's tool alike", () => {
    assert.deepEqual(
      ["tool:knowledge_edit_page", "tool:knowledge_add_page", "graph/edit-node", "context/concept", "tool:graph_graph_neighbors", "graph/graph-edges", "tool:graph_graph_search", "graph/find", "tool:graph_graph_get", "graph/graph-get-batched"].map(conceptUse),
      ["proposed", "proposed", "proposed", "injected", "neighbors", "neighbors", "searched", "searched", "opened", "opened"],
    );
  });

  it("in the order first read, every use strongest first; only Concepts; a search hit alone and another strut's ref kept apart", () => {
    const events = [
      { type: "run.start", ts: "t0" } as RunEvent,
      end("t1", "context/concept", [concept("c-orch", "Orchestrator"), concept("c-app", "App")]),
      end("t2", "tool:graph_graph_search", [concept("c-email", "Email"), concept("c-plan", "Plan")]),
      end("t3", "tool:graph_graph_get", [concept("c-plan", "Plan, revised"), { ref_id: "f-1", node_type: "File", name: "a.ts" }]),
      end("t4", "tool:graph_graph_get", [concept("c-app", "App")]),
      end("t5", "strut/run-workflow", [concept("c-plan", "Plan", { peer: "acme" })]),
      { type: "run.end", ts: "t6" } as RunEvent,
    ];
    assert.deepEqual(runConcepts(events), [
      { ref_id: "c-orch", name: "Orchestrator", uses: ["injected"], at: "t1" },
      // Read after it was searched for: the read is when.
      { ref_id: "c-plan", name: "Plan, revised", uses: ["opened", "searched"], at: "t3" },
      // Given, then opened: it counts from the read.
      { ref_id: "c-app", name: "App", uses: ["opened", "injected"], at: "t4" },
      { ref_id: "c-plan", name: "Plan", peer: "acme", uses: ["opened"], at: "t5" },
    ]);
    assert.deepEqual(runConcepts([]), []);
  });
});
