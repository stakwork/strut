import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { RunEvent } from "./core.js";
import { conceptUse, enrichRunConcepts, runConcepts, stepUnderWay } from "./run-concepts.js";

const end = (ts: string, stepType: string, nodes: Array<Record<string, unknown>>) =>
  ({ type: "step.end", path: `o/${stepType}`, stepType, ts, nodes }) as unknown as RunEvent;
const concept = (ref_id: string, name: string, more: Record<string, unknown> = {}) => ({ ref_id, node_type: "Concept", name, ...more });

describe("runConcepts: the Concepts a run read, off its log", () => {
  it("conceptUse: edited, given, neighbours, search, else opened — a workflow step and an agent's tool alike", () => {
    assert.deepEqual(
      ["tool:knowledge_edit_page", "tool:knowledge_add_page", "graph/edit-node", "context/concept", "context/memory", "context/pages", "tool:graph_graph_neighbors", "graph/graph-edges", "tool:graph_graph_search", "graph/find", "tool:graph_graph_get", "graph/graph-get-batched"].map(conceptUse),
      ["proposed", "proposed", "proposed", "injected", "injected", "injected", "neighbors", "neighbors", "searched", "searched", "opened", "opened"],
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

  it("each read names the plan step under way then (job/status items): none before the first plan", () => {
    const status = (ts: string, items: Array<{ text: string; state: string }>) =>
      ({ type: "step.start", path: "job/work/002-job_status", stepType: "tool:job_status", ts, input: { title: "t", items } }) as unknown as RunEvent;
    const events = [
      end("t1", "tool:graph_graph_get", [concept("c-code", "Code Change")]),
      status("t2", [{ text: "Find it", state: "doing" }, { text: "Fix it", state: "todo" }]),
      end("t3", "tool:graph_graph_get", [concept("c-pod", "Pod"), concept("c-code", "Code Change")]),
      status("t4", [{ text: "Find it", state: "done" }, { text: "Fix it", state: "doing" }]),
      end("t5", "context/concept", [concept("c-job", "Job")]),
      end("t6", "tool:graph_graph_neighbors", [concept("c-ws", "strut workspace")]),
    ];
    assert.deepEqual(
      runConcepts(events).map((c) => [c.name, c.step]),
      [["Code Change", undefined], ["Pod", "Find it"], ["Job", undefined], ["strut workspace", "Fix it"]],
    );
    assert.equal(stepUnderWay([{ text: "A", state: "done" }, { text: "B", state: "todo" }]), "B");
    assert.equal(stepUnderWay([{ text: "A", state: "done" }, { text: "B", state: "done" }]), "B");
    assert.equal(stepUnderWay("nope"), undefined);
  });

  it("preserves seeded and seededRepo from run logs and enriches historical runs via conceptSources", async () => {
    const events = [
      end("t1", "context/concept", [concept("c-job", "Job", { seeded: true, seededRepo: "github.com/stakwork/strut" })]),
      end("t2", "tool:graph_graph_get", [concept("c-old", "Orchestrator")]),
      end("t3", "tool:graph_graph_get", [concept("c-custom", "My Note")]),
      end("t4", "strut/run-workflow", [concept("c-peer", "Peer Page", { peer: "acme" })]),
    ];
    const folded = runConcepts(events);
    assert.equal(folded[0]!.seeded, true);
    assert.equal(folded[0]!.seededRepo, "github.com/stakwork/strut");
    assert.equal(folded[1]!.seeded, undefined);

    const enriched = await enrichRunConcepts(folded, {
      async fromGitByRefs(refs) {
        const list = [...refs];
        assert.deepEqual(list, ["c-old", "c-custom"]);
        return new Map([
          ["c-old", { name: "Orchestrator", set: "strut/concepts/", file: "Orchestrator.md", repository: "github.com/stakwork/strut" }],
        ]);
      },
    });
    assert.equal(enriched[0]!.seeded, true);
    assert.equal(enriched[0]!.seededRepo, "github.com/stakwork/strut");
    assert.equal(enriched[1]!.seeded, true);
    assert.equal(enriched[1]!.seededRepo, "github.com/stakwork/strut");
    assert.equal(enriched[2]!.seeded, undefined);
    assert.equal(enriched[3]!.seeded, undefined);
  });
});
