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
import {
  columnForNeighbor,
  DEFAULT_GROUP_LIMIT,
  DEFAULT_MAX_NODES,
  edgeGroupsFromCounts,
  expandNeighborhood,
  fetchAllEdgeTypeNeighbors,
  layoutSwimlanes,
  type LayoutNodeInput,
  type NeighborRecord,
} from "./views/src/lib/node-graph-layout.js";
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

  it("orders outer-column swimlanes by their parent's Y position to avoid trunk crossings", () => {
    const nodes: LayoutNodeInput[] = [
      { ref_id: "root", node_type: "Concept", name: "Root", degree: 2, col: 0 },
      { ref_id: "a", node_type: "Concept", name: "Alpha", degree: 2, from: "root", col: 1, edgeType: "PARENT_OF" },
      { ref_id: "z", node_type: "Concept", name: "Zeta", degree: 2, from: "root", col: 1, edgeType: "PARENT_OF" },
      { ref_id: "a1", node_type: "Document", name: "Doc A", degree: 1, from: "a", col: 2, edgeType: "ABOUT" },
      { ref_id: "z1", node_type: "Concept", name: "Sub Z", degree: 1, from: "z", col: 2, edgeType: "PARENT_OF" },
    ];
    const links: GraphLink[] = [
      { source: "root", target: "a", type: "PARENT_OF" },
      { source: "root", target: "z", type: "PARENT_OF" },
      { source: "a", target: "a1", type: "ABOUT" },
      { source: "z", target: "z1", type: "PARENT_OF" },
    ];
    const layout = layoutSwimlanes({ rootId: "root", nodes, links });
    const col2 = layout.lanes.filter((l) => l.col === 2);
    assert.equal(col2.length, 2);
    assert.equal(col2[0]!.parentId, "a");
    assert.equal(col2[1]!.parentId, "z");
    assert.ok(col2[0]!.y < col2[1]!.y);
  });

  it("caps groups at 5 items by default, merges same-edge outer-column items, and marks tall expanded lanes scrollable", () => {
    assert.equal(DEFAULT_GROUP_LIMIT, 5);
    const nodes: LayoutNodeInput[] = [
      { ref_id: "root", node_type: "Concept", name: "Root", degree: 12, col: 0 },
      ...Array.from({ length: 12 }, (_, i) => ({
        ref_id: `run-${i}`,
        node_type: "StrutRun",
        name: `Run ${String(i).padStart(2, "0")}`,
        degree: 2,
        from: "root",
        col: -1,
        edgeType: "ACCESSED",
      })),
      ...Array.from({ length: 12 }, (_, i) => ({
        ref_id: `sess-${i}`,
        node_type: "StrutAgentSession",
        name: `Session ${String(i).padStart(2, "0")}`,
        degree: 1,
        from: `run-${i}`,
        col: -2,
        edgeType: "IN_SESSION",
      })),
    ];
    const links: GraphLink[] = [
      ...Array.from({ length: 12 }, (_, i) => ({ source: `run-${i}`, target: "root", type: "ACCESSED" })),
      ...Array.from({ length: 12 }, (_, i) => ({ source: `sess-${i}`, target: `run-${i}`, type: "IN_SESSION" })),
    ];

    const collapsedView = layoutSwimlanes({ rootId: "root", nodes, links, maxExpandedHeight: 460 });
    const col1 = collapsedView.lanes.filter((l) => l.col === -1);
    const col2 = collapsedView.lanes.filter((l) => l.col === -2);
    assert.equal(col1.length, 1);
    assert.equal(col1[0]!.shownCount, 5);
    assert.equal(col1[0]!.hiddenCount, 7);
    assert.equal(col1[0]!.scrollable, false);

    // Outer column items sharing IN_SESSION merge into one swimlane (not 5 separate 1-item boxes).
    assert.equal(col2.length, 1);
    assert.equal(col2[0]!.edgeType, "IN_SESSION");
    assert.equal(col2[0]!.totalCount, 5);
    assert.equal(col2[0]!.shownCount, 5);

    // Expanding col1 with maxExpandedHeight=460 caps height and enables scrolling.
    const expandedScroll = layoutSwimlanes({
      rootId: "root",
      nodes,
      links,
      expandedGroups: new Set([col1[0]!.groupKey]),
      maxExpandedHeight: 460,
    });
    const expLane = expandedScroll.lanes.find((l) => l.col === -1)!;
    assert.equal(expLane.shownCount, 12);
    assert.equal(expLane.hiddenCount, 0);
    assert.equal(expLane.height, 460);
    assert.equal(expLane.scrollable, true);

    // With plenty of vertical space, expanded lane fits all 12 items without a scrollbar.
    const expandedFit = layoutSwimlanes({
      rootId: "root",
      nodes,
      links,
      expandedGroups: new Set([col1[0]!.groupKey]),
      maxExpandedHeight: 1200,
    });
    const fitLane = expandedFit.lanes.find((l) => l.col === -1)!;
    assert.equal(fitLane.shownCount, 12);
    assert.equal(fitLane.scrollable, false);
    assert.ok(fitLane.height > 460);

    // Outer column now has all 12 IN_SESSION items merged into one lane, capped at 5.
    const expCol2 = expandedFit.lanes.filter((l) => l.col === -2);
    assert.equal(expCol2.length, 1);
    assert.equal(expCol2[0]!.totalCount, 12);
    assert.equal(expCol2[0]!.shownCount, 5);
    assert.equal(expCol2[0]!.hiddenCount, 7);
  });
});

describe("NodeGraph multi-layer BFS expansion", () => {
  it("expands multiple layers outward, records cross-links, and skips fetching leaf nodes", async () => {
    const graph: Record<string, NeighborRecord[]> = {
      cardiology: [
        { ref_id: "medicine", node_type: "Concept", name: "Medicine", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 1 } },
        { ref_id: "arrhythmia", node_type: "Concept", name: "Arrhythmia", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1, ABOUT: 2 } },
        { ref_id: "hypertension", node_type: "Concept", name: "Hypertension", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1, ABOUT: 1 } },
      ],
      arrhythmia: [
        { ref_id: "cardiology", node_type: "Concept", name: "Cardiology", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 3 } },
        { ref_id: "trial", node_type: "Document", name: "SPRINT-AF", edge_type: "ABOUT", direction: "reverse", edges: { ABOUT: 2 } },
        { ref_id: "guide", node_type: "Document", name: "ESC 2026", edge_type: "ABOUT", direction: "reverse", edges: { ABOUT: 1 } },
      ],
      hypertension: [
        { ref_id: "cardiology", node_type: "Concept", name: "Cardiology", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 3 } },
        { ref_id: "trial", node_type: "Document", name: "SPRINT-AF", edge_type: "ABOUT", direction: "reverse", edges: { ABOUT: 2 } },
      ],
      trial: [
        { ref_id: "arrhythmia", node_type: "Concept", name: "Arrhythmia", edge_type: "ABOUT", direction: "forward", edges: { PARENT_OF: 1, ABOUT: 2 } },
        { ref_id: "hypertension", node_type: "Concept", name: "Hypertension", edge_type: "ABOUT", direction: "forward", edges: { PARENT_OF: 1, ABOUT: 1 } },
      ],
    };

    const fetched: string[] = [];
    const res = await expandNeighborhood({
      root: { ref_id: "cardiology", node_type: "Concept", name: "Cardiology", degree: 3, col: 0 },
      fetchNeighbors: async (id) => {
        fetched.push(id);
        return graph[id] ?? [];
      },
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
    });

    assert.equal(res.placed.size, 6);
    assert.equal(res.limitReached, false);
    assert.equal(res.placed.get("medicine")?.col, -1);
    assert.equal(res.placed.get("arrhythmia")?.col, 1);
    assert.equal(res.placed.get("trial")?.col, 2);
    assert.equal(res.placed.get("guide")?.col, 2);
    assert.ok(!fetched.includes("medicine"));
    assert.ok(!fetched.includes("guide"));
    assert.ok(res.links.has("trial|ABOUT|hypertension"));
  });

  it("caps expansion at 50 nodes by default and marks limitReached while leaving truncated parents expandable", async () => {
    assert.equal(DEFAULT_MAX_NODES, 50);
    const res = await expandNeighborhood({
      root: { ref_id: "root", node_type: "Concept", name: "Root", degree: 10, col: 0 },
      fetchNeighbors: async (id) => {
        if (id === "root") {
          return Array.from({ length: 10 }, (_, i) => ({
            ref_id: `c-${i}`,
            node_type: "Concept",
            name: `Child ${i}`,
            edge_type: "PARENT_OF",
            direction: "forward" as const,
            edges: { PARENT_OF: 11 },
          }));
        }
        if (id.startsWith("c-")) {
          return Array.from({ length: 10 }, (_, j) => ({
            ref_id: `${id}-g-${j}`,
            node_type: "Concept",
            name: `Grand ${id}-${j}`,
            edge_type: "PARENT_OF",
            direction: "forward" as const,
            edges: { PARENT_OF: 1 },
          }));
        }
        return [];
      },
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
    });

    assert.equal(res.placed.size, 50);
    assert.equal(res.limitReached, true);
    assert.ok(res.expanded.has("root"));
    const unexpandedChildren = Array.from({ length: 10 }, (_, i) => `c-${i}`).filter((id) => !res.expanded.has(id));
    assert.ok(unexpandedChildren.length > 0);
  });

  it("respects maxLayers: 1 for single-layer mode", async () => {
    const res = await expandNeighborhood({
      root: { ref_id: "root", node_type: "Concept", name: "Root", degree: 1, col: 0 },
      fetchNeighbors: async (id) =>
        id === "root"
          ? [{ ref_id: "c1", node_type: "Concept", name: "Child 1", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 2 } }]
          : [{ ref_id: "g1", node_type: "Concept", name: "Grand 1", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1 } }],
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
      maxLayers: 1,
    });
    assert.equal(res.placed.size, 2);
    assert.ok(!res.placed.has("g1"));
  });

  it("keeps all direct neighbours of the focused root node across every edge type even past maxNodes", async () => {
    const accessed: NeighborRecord[] = Array.from({ length: 50 }, (_, i) => ({
      ref_id: `call-${i}`,
      node_type: "StrutToolCall",
      name: `job/work/${i}`,
      edge_type: "ACCESSED",
      direction: "reverse",
      edges: { ACCESSED: 1 },
    }));
    const rootNeighbors: NeighborRecord[] = [
      ...accessed,
      { ref_id: "derived-1", node_type: "StrutArtifact", name: "How Packages Work", edge_type: "DERIVED_FROM", direction: "reverse", edges: { DERIVED_FROM: 1 } },
      { ref_id: "job", node_type: "Concept", name: "Job", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 5 } },
      { ref_id: "child-1", node_type: "Concept", name: "Publishing", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1 } },
      { ref_id: "child-2", node_type: "Concept", name: "Installing", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 2 } },
    ];

    const res = await expandNeighborhood({
      root: { ref_id: "packages", node_type: "Concept", name: "Packages", degree: rootNeighbors.length, col: 0 },
      fetchNeighbors: async (id) => (id === "packages" ? rootNeighbors : []),
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
      maxNodes: 50,
    });

    assert.equal(res.placed.size, 55);
    assert.ok(res.expanded.has("packages"));
    assert.equal(res.placed.get("job")?.col, -1);
    assert.equal(res.placed.get("child-1")?.col, 1);
    assert.equal(res.placed.get("child-2")?.col, 1);
    assert.equal(res.placed.get("derived-1")?.col, -1);
    assert.equal(res.limitReached, true, "outer layers stop once layer 1 already exceeds maxNodes");

    const layout = layoutSwimlanes({
      rootId: "packages",
      nodes: res.placed.values(),
      links: res.links.values(),
      expandedNodes: res.expanded,
    });
    const leftEdgeTypes = layout.lanes.filter((l) => l.side === "incoming").map((l) => l.edgeType);
    const rightEdgeTypes = layout.lanes.filter((l) => l.side === "outgoing").map((l) => l.edgeType);
    assert.deepEqual(leftEdgeTypes, ["PARENT_OF", "ACCESSED", "DERIVED_FROM"]);
    assert.deepEqual(rightEdgeTypes, ["PARENT_OF"]);
    const accessedLane = layout.lanes.find((l) => l.edgeType === "ACCESSED")!;
    assert.equal(accessedLane.totalCount, 50);
    assert.equal(accessedLane.shownCount, DEFAULT_GROUP_LIMIT);
    assert.equal(accessedLane.hiddenCount, 50 - DEFAULT_GROUP_LIMIT);
  });
});

describe("NodeGraph focused-node per-edge-type fetching", () => {
  it("parses edge counts with PARENT_OF first and respects onlyEdgeTypes", () => {
    const groups = edgeGroupsFromCounts({
      "<-ACCESSED": 60,
      "<-DERIVED_FROM": 2,
      "<-PARENT_OF": 1,
      PARENT_OF: 3,
      ABOUT: 4,
    });
    assert.deepEqual(groups, [
      { edgeType: "PARENT_OF", direction: "forward", count: 3 },
      { edgeType: "PARENT_OF", direction: "reverse", count: 1 },
      { edgeType: "ACCESSED", direction: "reverse", count: 60 },
      { edgeType: "ABOUT", direction: "forward", count: 4 },
      { edgeType: "DERIVED_FROM", direction: "reverse", count: 2 },
    ]);

    assert.deepEqual(
      edgeGroupsFromCounts({ "<-PARENT_OF": 1, "<-ACCESSED": 10 }, ["PARENT_OF"]),
      [{ edgeType: "PARENT_OF", direction: "reverse", count: 1 }],
    );
  });

  it("uses a single fetch for small nodes under the cap", async () => {
    const calls: Array<{ edgeTypes?: string[]; direction?: "forward" | "reverse" }> = [];
    const out = await fetchAllEdgeTypeNeighbors({
      edges: { "<-PARENT_OF": 1, PARENT_OF: 2, "<-ACCESSED": 5 },
      fetch: async (filter) => {
        calls.push(filter);
        return [{ ref_id: "job", node_type: "Concept", name: "Job", edge_type: "PARENT_OF", direction: "reverse" }];
      },
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { edgeTypes: undefined });
    assert.equal(out.length, 1);
  });

  it("fetches each (edgeType, direction) group for hub nodes so parent, child, and other edges are all returned", async () => {
    const calls: Array<{ edgeTypes?: string[]; direction?: "forward" | "reverse" }> = [];
    const byGroup: Record<string, NeighborRecord[]> = {
      "PARENT_OF:reverse": [{ ref_id: "job", node_type: "Concept", name: "Job", edge_type: "PARENT_OF", direction: "reverse" }],
      "PARENT_OF:forward": [{ ref_id: "sub", node_type: "Concept", name: "Sub", edge_type: "PARENT_OF", direction: "forward" }],
      "ACCESSED:reverse": Array.from({ length: 50 }, (_, i) => ({
        ref_id: `call-${i}`,
        node_type: "StrutToolCall",
        name: `call-${i}`,
        edge_type: "ACCESSED",
        direction: "reverse",
      })),
      "DERIVED_FROM:reverse": [{ ref_id: "art", node_type: "StrutArtifact", name: "Doc", edge_type: "DERIVED_FROM", direction: "reverse" }],
    };

    const out = await fetchAllEdgeTypeNeighbors({
      edges: { "<-ACCESSED": 80, "<-DERIVED_FROM": 1, "<-PARENT_OF": 1, PARENT_OF: 1 },
      fetch: async (filter) => {
        calls.push(filter);
        const key = `${filter.edgeTypes?.[0]}:${filter.direction}`;
        return byGroup[key] ?? [];
      },
    });

    assert.equal(calls.length, 4);
    assert.equal(out.length, 53);
    assert.ok(out.some((n) => n.ref_id === "job" && n.edge_type === "PARENT_OF" && n.direction === "reverse"));
    assert.ok(out.some((n) => n.ref_id === "sub" && n.edge_type === "PARENT_OF" && n.direction === "forward"));
    assert.ok(out.some((n) => n.ref_id === "art" && n.edge_type === "DERIVED_FROM" && n.direction === "reverse"));
  });
});
