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
import { columnForNeighbor, layoutSwimlanes, type LayoutNodeInput } from "./views/src/lib/node-graph-layout.js";
import { edgeColor } from "./views/src/lib/colors.js";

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

describe("NodeGraph edge-grouped swimlane layout", () => {
  it("maps incoming centre neighbours to -1, outgoing to +1, and expands outer columns outward", () => {
    assert.equal(columnForNeighbor(0, "reverse"), -1);
    assert.equal(columnForNeighbor(0, "forward"), 1);
    assert.equal(columnForNeighbor(-1, "forward"), -2);
    assert.equal(columnForNeighbor(-1, "reverse"), -2);
    assert.equal(columnForNeighbor(1, "forward"), 2);
    assert.equal(columnForNeighbor(1, "reverse"), 2);
  });

  it("places incoming swimlanes left of centre and outgoing swimlanes right of centre, grouped by edge type", () => {
    const nodes: LayoutNodeInput[] = [
      { ref_id: "job", node_type: "Concept", name: "Job", degree: 5, col: 0 },
      { ref_id: "call1", node_type: "Run", name: "Run A", degree: 1, from: "job", col: -1, edgeType: "ACCESSED" },
      { ref_id: "call2", node_type: "Run", name: "Run B", degree: 1, from: "job", col: -1, edgeType: "ACCESSED" },
      { ref_id: "note1", node_type: "Note", name: "Summary", degree: 1, from: "job", col: -1, edgeType: "DERIVED_FROM" },
      { ref_id: "pod", node_type: "Concept", name: "Pod", degree: 2, from: "job", col: 1, edgeType: "PARENT_OF" },
      { ref_id: "plan", node_type: "Concept", name: "Plan", degree: 1, from: "job", col: 1, edgeType: "PARENT_OF" },
    ];
    const links: GraphLink[] = [
      { source: "call1", target: "job", type: "ACCESSED" },
      { source: "call2", target: "job", type: "ACCESSED" },
      { source: "note1", target: "job", type: "DERIVED_FROM" },
      { source: "job", target: "pod", type: "PARENT_OF" },
      { source: "job", target: "plan", type: "PARENT_OF" },
    ];

    const layout = layoutSwimlanes({ rootId: "job", nodes, links });
    assert.ok(layout.center);
    assert.equal(layout.center.x, 0);

    const incoming = layout.lanes.filter((l) => l.side === "incoming");
    const outgoing = layout.lanes.filter((l) => l.side === "outgoing");
    assert.equal(incoming.length, 2);
    assert.equal(outgoing.length, 1);

    for (const lane of incoming) assert.ok(lane.x + lane.width < layout.center.x);
    for (const lane of outgoing) assert.ok(lane.x > layout.center.x + layout.center.width);

    assert.equal(incoming[0]!.edgeType, "ACCESSED");
    assert.equal(incoming[1]!.edgeType, "DERIVED_FROM");
    assert.ok(incoming[0]!.y < incoming[1]!.y);

    const accTrunk = layout.trunkEdges.find((e) => e.edgeType === "ACCESSED");
    const parTrunk = layout.trunkEdges.find((e) => e.edgeType === "PARENT_OF");
    assert.equal(accTrunk?.target, "job");
    assert.equal(parTrunk?.source, "job");
    assert.equal(layout.crossEdges.length, 0);
  });

  it("paginates dense swimlanes at defaultLimit, keeps expanded nodes visible, and supports collapsing", () => {
    const nodes: LayoutNodeInput[] = [
      { ref_id: "job", node_type: "Concept", name: "Job", degree: 10, col: 0 },
      ...Array.from({ length: 10 }, (_, i) => ({
        ref_id: `child-${i}`,
        node_type: "Concept",
        name: `Child ${String(i).padStart(2, "0")}`,
        degree: 2,
        from: "job",
        col: 1,
        edgeType: "PARENT_OF",
      })),
      { ref_id: "grandchild", node_type: "Concept", name: "Grandchild", degree: 1, from: "child-9", col: 2, edgeType: "PARENT_OF" },
    ];
    const links: GraphLink[] = [
      ...Array.from({ length: 10 }, (_, i) => ({ source: "job", target: `child-${i}`, type: "PARENT_OF" })),
      { source: "child-9", target: "grandchild", type: "PARENT_OF" },
      { source: "child-0", target: "child-1", type: "DERIVED_FROM" },
    ];

    const layout = layoutSwimlanes({
      rootId: "job",
      nodes,
      links,
      expandedNodes: new Set(["child-9"]),
      defaultLimit: 4,
    });

    const col1Lane = layout.lanes.find((l) => l.col === 1)!;
    assert.equal(col1Lane.totalCount, 10);
    assert.equal(col1Lane.shownCount, 4);
    assert.equal(col1Lane.hiddenCount, 6);
    assert.ok(layout.nodePositions.has("child-9"), "expanded node stays visible despite pagination");
    assert.ok(layout.nodePositions.has("grandchild"), "2nd-hop child is placed in col +2");
    assert.equal(layout.crossEdges.length, 1);
    assert.equal(layout.crossEdges[0]!.type, "DERIVED_FROM");

    const collapsed = layoutSwimlanes({
      rootId: "job",
      nodes,
      links,
      collapsedGroups: new Set([col1Lane.groupKey]),
      expandedNodes: new Set(["child-9"]),
      defaultLimit: 4,
    });
    assert.equal(collapsed.lanes.length, 1);
    assert.equal(collapsed.lanes[0]!.collapsed, true);
    assert.ok(!collapsed.nodePositions.has("grandchild"));
  });

  it("assigns semantic and deterministic colours for edge types", () => {
    assert.equal(edgeColor("PARENT_OF"), "#f59e0b");
    assert.equal(edgeColor("ACCESSED"), "#3b82f6");
    assert.equal(edgeColor("CUSTOM_REL"), edgeColor("CUSTOM_REL"));
  });
});
