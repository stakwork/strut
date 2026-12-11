import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  clearNodeEdgeTypes,
  edgeTypesForNode,
  isLinkHiddenByNode,
  reachableFrom,
  toggleNodeEdgeType,
  type GraphLink,
  type NodeParent,
} from "./views/src/lib/node-graph-filter.js";

describe("NodeGraph per-node edge-type filter", () => {
  const links: GraphLink[] = [
    { source: "job", target: "pod", type: "PARENT_OF" },
    { source: "job", target: "browser", type: "PARENT_OF" },
    { source: "job", target: "plan", type: "PARENT_OF" },
    { source: "call1", target: "job", type: "ACCESSED" },
    { source: "call2", target: "job", type: "ACCESSED" },
    { source: "artifact1", target: "job", type: "DERIVED_FROM" },
    { source: "pod", target: "pod-setup", type: "PARENT_OF" },
    { source: "pod", target: "run1", type: "ACCESSED" },
  ];
  const allVisible = new Set(["job", "pod", "browser", "plan", "call1", "call2", "artifact1", "pod-setup", "run1"]);
  const parents = new Map<string, NodeParent>([
    ["job", {}],
    ["pod", { from: "job" }],
    ["browser", { from: "job" }],
    ["plan", { from: "job" }],
    ["call1", { from: "job" }],
    ["call2", { from: "job" }],
    ["artifact1", { from: "job" }],
    ["pod-setup", { from: "pod" }],
    ["run1", { from: "pod" }],
  ]);

  it("counts and sorts edge types for the centre node by count descending then name", () => {
    assert.deepEqual(edgeTypesForNode("job", links, allVisible), [
      { type: "PARENT_OF", count: 3 },
      { type: "ACCESSED", count: 2 },
      { type: "DERIVED_FROM", count: 1 },
    ]);
  });

  it("excludes a non-centre node's own parent edge from its filterable edge types", () => {
    assert.deepEqual(edgeTypesForNode("pod", links, allVisible, "job"), [
      { type: "ACCESSED", count: 1 },
      { type: "PARENT_OF", count: 1 },
    ]);
    // Leaf node whose only edge is its parent edge has nothing to filter.
    assert.deepEqual(edgeTypesForNode("browser", links, allVisible, "job"), []);
  });

  it("ignores edges to nodes hidden by node-type filter", () => {
    const withoutCalls = new Set([...allVisible].filter((id) => id !== "call1" && id !== "call2"));
    assert.deepEqual(edgeTypesForNode("job", links, withoutCalls), [
      { type: "PARENT_OF", count: 3 },
      { type: "DERIVED_FROM", count: 1 },
    ]);
  });

  it("hides edges matching a node's deselected edge types and drops unreachable subtrees", () => {
    let hidden = toggleNodeEdgeType(new Map(), "job", "ACCESSED");
    hidden = toggleNodeEdgeType(hidden, "job", "DERIVED_FROM");

    const active = links.filter((e) => !isLinkHiddenByNode(e, hidden, parents));
    const reached = reachableFrom("job", active);

    assert.ok(reached.has("job"));
    assert.ok(reached.has("pod"));
    assert.ok(reached.has("browser"));
    assert.ok(reached.has("plan"));
    assert.ok(reached.has("pod-setup"));
    assert.ok(reached.has("run1"));
    assert.ok(!reached.has("call1"));
    assert.ok(!reached.has("call2"));
    assert.ok(!reached.has("artifact1"));
  });

  it("hiding PARENT_OF on a non-centre node hides its children without severing it from its parent", () => {
    const hidden = toggleNodeEdgeType(new Map(), "pod", "PARENT_OF");
    const active = links.filter((e) => !isLinkHiddenByNode(e, hidden, parents));
    const reached = reachableFrom("job", active);

    assert.ok(reached.has("pod"), "pod stays connected to job");
    assert.ok(reached.has("run1"), "pod's ACCESSED child stays");
    assert.ok(!reached.has("pod-setup"), "pod's PARENT_OF child is hidden");
  });

  it("hiding PARENT_OF on the centre node also hides expanded descendants of hidden children", () => {
    const hidden = toggleNodeEdgeType(new Map(), "job", "PARENT_OF");
    const active = links.filter((e) => !isLinkHiddenByNode(e, hidden, parents));
    const reached = reachableFrom("job", active);

    assert.ok(!reached.has("pod"));
    assert.ok(!reached.has("pod-setup"), "descendant of hidden child is unreachable");
    assert.ok(!reached.has("run1"), "descendant of hidden child is unreachable");
    assert.ok(reached.has("call1"));
    assert.ok(reached.has("artifact1"));
  });

  it("toggles an edge type back on and clears all with Show all", () => {
    let hidden = toggleNodeEdgeType(new Map(), "job", "ACCESSED");
    assert.deepEqual([...(hidden.get("job") ?? [])], ["ACCESSED"]);

    hidden = toggleNodeEdgeType(hidden, "job", "DERIVED_FROM");
    assert.equal(hidden.get("job")?.size, 2);

    hidden = toggleNodeEdgeType(hidden, "job", "ACCESSED");
    assert.deepEqual([...(hidden.get("job") ?? [])], ["DERIVED_FROM"]);

    hidden = clearNodeEdgeTypes(hidden, "job");
    assert.equal(hidden.size, 0);
  });
});
