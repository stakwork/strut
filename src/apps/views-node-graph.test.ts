import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  clearNodeEdgeTypes,
  edgeTypesForNode,
  hiddenEdgeCountsForNode,
  hiddenEdgeLabel,
  isLinkHiddenByNode,
  reachableFrom,
  toggleNodeEdgeType,
  type GraphLink,
  type NodeParent,
} from "./views/src/lib/node-graph-filter.js";
import {
  CENTER_HEIGHT,
  columnForNeighbor,
  computeCardToggleState,
  computeFocusHighlight,
  countCommittedDrawnEdges,
  createHoverController,
  DEFAULT_GROUP_LIMIT,
  DEFAULT_MAX_NODES,
  DEFAULT_MIN_LAYERS,
  edgeArrowBadgeOnCubicBezier,
  edgeArrowBadgeOnLine,
  edgeGroupsFromCounts,
  expandNeighborhood,
  fetchAllEdgeTypeNeighbors,
  HIDDEN_EDGE_ROW_HEIGHT,
  LANE_GAP,
  LANE_HEADER_HEIGHT,
  LANE_PAD_BOTTOM,
  layoutGraph,
  layoutHoverPreview,
  mergeNeighborExpansion,
  NODE_GAP,
  NODE_HEIGHT,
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

describe("NodeGraph left-to-right column layout", () => {
  it("maps incoming (reverse) neighbours one column left and outgoing (forward) neighbours one column right", () => {
    assert.equal(columnForNeighbor(0, "reverse"), -1);
    assert.equal(columnForNeighbor(0, "forward"), 1);
    assert.equal(columnForNeighbor(-1, "reverse"), -2);
    assert.equal(columnForNeighbor(-1, "forward"), 0);
    assert.equal(columnForNeighbor(1, "forward"), 2);
    assert.equal(columnForNeighbor(1, "reverse"), 0);
  });

  it("wraps 2+ node groups in group boxes while rendering single nodes directly without a box", () => {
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

    const layout = layoutGraph({ rootId: "job", nodes, links });
    assert.ok(layout.center);
    assert.equal(layout.center.x, 0);

    // 2+ item groups become group boxes (ACCESSED on left, PARENT_OF on right).
    const incomingLanes = layout.lanes.filter((l) => l.side === "incoming");
    const outgoingLanes = layout.lanes.filter((l) => l.side === "outgoing");
    assert.equal(incomingLanes.length, 1);
    assert.equal(incomingLanes[0]!.edgeType, "ACCESSED");
    assert.equal(incomingLanes[0]!.totalCount, 2);
    assert.equal(outgoingLanes.length, 1);
    assert.equal(outgoingLanes[0]!.edgeType, "PARENT_OF");
    assert.equal(outgoingLanes[0]!.totalCount, 2);

    // Single-node group (DERIVED_FROM: note1) renders directly as a standalone card without a box.
    assert.equal(layout.nodes.length, 1);
    assert.equal(layout.nodes[0]!.ref_id, "note1");

    for (const lane of incomingLanes) assert.ok(lane.x + lane.width < layout.center.x);
    for (const lane of outgoingLanes) assert.ok(lane.x > layout.center.x + layout.center.width);
    assert.ok(layout.nodes[0]!.x + layout.nodes[0]!.width < layout.center.x);

    // ACCESSED group (2 items) orders above DERIVED_FROM standalone node (1 item) with LANE_GAP separation.
    assert.equal(layout.nodes[0]!.y, incomingLanes[0]!.y + incomingLanes[0]!.height + LANE_GAP);

    // Primary edges: 1 trunk for ACCESSED lane, 1 direct edge for note1, 1 trunk for PARENT_OF lane.
    assert.equal(layout.primaryEdges.length, 3);
    assert.ok(
      layout.primaryEdges.some((e) => e.source === incomingLanes[0]!.id && e.target === "job" && e.edgeType === "ACCESSED"),
    );
    assert.ok(layout.primaryEdges.some((e) => e.source === "note1" && e.target === "job" && e.edgeType === "DERIVED_FROM"));
    assert.ok(
      layout.primaryEdges.some((e) => e.source === "job" && e.target === outgoingLanes[0]!.id && e.edgeType === "PARENT_OF"),
    );
    assert.equal(layout.crossEdges.length, 0);
  });

  it("sizes dense group boxes to defaultLimit with immediate scrolling and supports collapsing", () => {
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

    const layout = layoutGraph({
      rootId: "job",
      nodes,
      links,
      expandedNodes: new Set(["child-9"]),
      defaultLimit: 4,
    });

    const col1Lane = layout.lanes.find((l) => l.col === 1)!;
    assert.equal(col1Lane.totalCount, 10);
    assert.equal(col1Lane.shownCount, 10);
    assert.equal(col1Lane.hiddenCount, 0);
    assert.equal(col1Lane.scrollable, true);
    assert.equal(
      col1Lane.height,
      LANE_HEADER_HEIGHT + 4 * NODE_HEIGHT + 3 * NODE_GAP + LANE_PAD_BOTTOM,
    );
    assert.ok(layout.nodePositions.has("child-9"), "expanded node stays present in scrollable group box");
    assert.ok(layout.nodePositions.has("grandchild"), "2nd-hop single child is placed directly in col +2");
    assert.equal(layout.nodes.length, 1);
    assert.equal(layout.nodes[0]!.ref_id, "grandchild");
    assert.ok(
      layout.primaryEdges.some((e) => e.source === col1Lane.id && e.target === "grandchild" && e.edgeType === "PARENT_OF"),
      "single child of a grouped parent connects from the parent's group box",
    );
    assert.equal(layout.crossEdges.length, 1);
    assert.equal(layout.crossEdges[0]!.type, "DERIVED_FROM");

    const collapsed = layoutGraph({
      rootId: "job",
      nodes,
      links,
      collapsedGroups: new Set([col1Lane.groupKey]),
      expandedNodes: new Set(["child-9"]),
      defaultLimit: 4,
    });
    assert.equal(collapsed.lanes.length, 1);
    assert.equal(collapsed.lanes[0]!.collapsed, true);
    assert.equal(collapsed.lanes[0]!.scrollable, false);
    assert.equal(collapsed.lanes[0]!.height, LANE_HEADER_HEIGHT);
    assert.ok(!collapsed.nodePositions.has("grandchild"));
  });

  it("assigns semantic and deterministic colours for edge types", () => {
    assert.equal(edgeColor("PARENT_OF"), "#f59e0b");
    assert.equal(edgeColor("ACCESSED"), "#3b82f6");
    assert.equal(edgeColor("CUSTOM_REL"), edgeColor("CUSTOM_REL"));
  });

  it("orders outer-column nodes by their parent's Y position to avoid edge crossings", () => {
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
    const layout = layoutGraph({ rootId: "root", nodes, links });
    const a1 = layout.nodePositions.get("a1")!;
    const z1 = layout.nodePositions.get("z1")!;
    assert.ok(a1.y < z1.y);
    // Single outer-column nodes render directly without group boxes.
    assert.deepEqual(
      layout.nodes.map((n) => n.ref_id),
      ["a1", "z1"],
    );
  });

  it("makes >5-item groups immediately scrollable at 5-item height and merges same-edge outer-column items", () => {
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

    const layout = layoutGraph({ rootId: "root", nodes, links });
    const col1 = layout.lanes.filter((l) => l.col === -1);
    const col2 = layout.lanes.filter((l) => l.col === -2);
    assert.equal(col1.length, 1);
    assert.equal(col1[0]!.totalCount, 12);
    assert.equal(col1[0]!.shownCount, 12);
    assert.equal(col1[0]!.hiddenCount, 0);
    assert.equal(col1[0]!.scrollable, true);

    // Sized to 5 items (same height as a 5-item non-scrollable group box).
    const fiveOnly = layoutGraph({
      rootId: "root",
      nodes: nodes.slice(0, 6),
      links: links.slice(0, 5),
    });
    const fiveLane = fiveOnly.lanes.find((l) => l.col === -1)!;
    assert.equal(fiveLane.scrollable, false);
    assert.equal(col1[0]!.height, fiveLane.height);

    // Outer column items sharing IN_SESSION merge into one scrollable group box (not 12 separate boxes).
    assert.equal(col2.length, 1);
    assert.equal(col2[0]!.edgeType, "IN_SESSION");
    assert.equal(col2[0]!.totalCount, 12);
    assert.equal(col2[0]!.shownCount, 12);
    assert.equal(col2[0]!.scrollable, true);
    assert.equal(col2[0]!.height, fiveLane.height);
    assert.equal(layout.nodes.length, 0);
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
    assert.equal(res.placed.get("trial")?.col, 0);
    assert.equal(res.placed.get("guide")?.col, 0);
    assert.ok(!fetched.includes("medicine"));
    assert.ok(!fetched.includes("guide"));
    assert.ok(res.links.has("trial|ABOUT|hypertension"));

    const layout = layoutGraph({
      rootId: "cardiology",
      nodes: res.placed.values(),
      links: res.links.values(),
    });
    const trialPos = layout.nodePositions.get("trial")!;
    const cardPos = layout.nodePositions.get("cardiology")!;
    const arrPos = layout.nodePositions.get("arrhythmia")!;
    assert.ok(trialPos.y >= cardPos.y + cardPos.height, "col 0 group box stacks below centre card without overlapping");
    assert.ok(trialPos.x < arrPos.x, "incoming ABOUT documents sit left of arrhythmia");
    // Single incoming parent (medicine) renders directly without a group box; 2-node groups (col 1 PARENT_OF, col 0 ABOUT) use group boxes.
    assert.deepEqual(
      layout.nodes.map((n) => n.ref_id),
      ["medicine"],
    );
    const arrLane = layout.lanes.find((l) => l.col === 1)!;
    const aboutLane = layout.lanes.find((l) => l.col === 0 && l.edgeType === "ABOUT")!;
    const aboutEdge = layout.primaryEdges.find((e) => e.source === aboutLane.id && e.edgeType === "ABOUT")!;
    assert.equal(aboutEdge.target, arrLane.id);
    assert.equal(aboutEdge.side, "incoming");
  });

  it("orders higher-level ancestors far left, immediate parents left, and immediate children right", async () => {
    const graph: Record<string, NeighborRecord[]> = {
      pod: [
        { ref_id: "job", node_type: "Concept", name: "Job", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 3 } },
        { ref_id: "pod-setup", node_type: "Concept", name: "Pod Setup", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1 } },
      ],
      job: [
        { ref_id: "orchestrator", node_type: "Concept", name: "Orchestrator", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 1 } },
        { ref_id: "pod", node_type: "Concept", name: "Pod", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 2 } },
        { ref_id: "browser", node_type: "Concept", name: "Browser", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1 } },
      ],
    };

    const res = await expandNeighborhood({
      root: { ref_id: "pod", node_type: "Concept", name: "Pod", degree: 2, col: 0 },
      fetchNeighbors: async (id) => graph[id] ?? [],
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
    });

    assert.equal(res.placed.get("orchestrator")?.col, -2);
    assert.equal(res.placed.get("job")?.col, -1);
    assert.equal(res.placed.get("pod")?.col, 0);
    assert.equal(res.placed.get("browser")?.col, 0);
    assert.equal(res.placed.get("pod-setup")?.col, 1);

    const layout = layoutGraph({
      rootId: "pod",
      nodes: res.placed.values(),
      links: res.links.values(),
    });
    const orch = layout.nodePositions.get("orchestrator")!;
    const job = layout.nodePositions.get("job")!;
    const pod = layout.nodePositions.get("pod")!;
    const browser = layout.nodePositions.get("browser")!;
    const podSetup = layout.nodePositions.get("pod-setup")!;

    assert.ok(orch.x < job.x, "Orchestrator is left of Job");
    assert.ok(job.x < pod.x, "Job (immediate parent) is left of Pod");
    assert.ok(pod.x < podSetup.x, "Pod Setup (immediate child) is right of Pod");
    assert.ok(browser.x > job.x, "Browser (child of Job) is right of Job");
    assert.ok(browser.y >= pod.y + pod.height, "col 0 sibling card does not overlap focused Pod card");

    // All primary edges flow left-to-right according to true edge direction.
    assert.equal(layout.primaryEdges.find((e) => e.source === "orchestrator")?.target, "job");
    assert.equal(layout.primaryEdges.find((e) => e.source === "job" && e.target === "pod")?.edgeType, "PARENT_OF");
    assert.equal(layout.primaryEdges.find((e) => e.target === "browser")?.source, "job");
    assert.equal(layout.primaryEdges.find((e) => e.target === "pod-setup")?.source, "pod");
  });

  it("places outgoing neighbours of incoming nodes to their right rather than further left", async () => {
    const graph: Record<string, NeighborRecord[]> = {
      job: [
        { ref_id: "call1", node_type: "StrutToolCall", name: "job/work/001", edge_type: "ACCESSED", direction: "reverse", edges: { ACCESSED: 1, IN_SESSION: 1 } },
      ],
      call1: [
        { ref_id: "job", node_type: "Concept", name: "Job", edge_type: "ACCESSED", direction: "forward", edges: { ACCESSED: 1 } },
        { ref_id: "sess1", node_type: "StrutAgentSession", name: "job/work", edge_type: "IN_SESSION", direction: "forward", edges: { IN_SESSION: 1 } },
      ],
    };

    const res = await expandNeighborhood({
      root: { ref_id: "job", node_type: "Concept", name: "Job", degree: 1, col: 0 },
      fetchNeighbors: async (id) => graph[id] ?? [],
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
    });

    assert.equal(res.placed.get("call1")?.col, -1);
    assert.equal(res.placed.get("sess1")?.col, 0);

    const layout = layoutGraph({
      rootId: "job",
      nodes: res.placed.values(),
      links: res.links.values(),
    });
    const call = layout.nodePositions.get("call1")!;
    const sess = layout.nodePositions.get("sess1")!;
    assert.ok(call.x < sess.x, "IN_SESSION target is to the right of StrutToolCall");
    const sessEdge = layout.primaryEdges.find((e) => e.edgeType === "IN_SESSION")!;
    assert.equal(sessEdge.source, "call1");
    assert.equal(sessEdge.target, "sess1");
    assert.equal(sessEdge.side, "outgoing");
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

  it("walks the full incoming ancestor chain with maxLayers: 1 and maxIncomingLayers: Infinity without pulling in uncles or grandchildren", async () => {
    // graph/graph-neighbors returns undirected edge counts (e.g. { PARENT_OF: 3 } without "<-").
    const graph: Record<string, NeighborRecord[]> = {
      ui: [
        { ref_id: "design", node_type: "Concept", name: "Product Design", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 3 } },
        { ref_id: "peer-1", node_type: "Concept", name: "Peer 1", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 2 } },
        { ref_id: "peer-2", node_type: "Concept", name: "Peer 2", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1 } },
      ],
      design: [
        { ref_id: "dev", node_type: "Concept", name: "Product Development", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 2 } },
        { ref_id: "ui", node_type: "Concept", name: "User Interface", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 3 } },
        { ref_id: "uncle", node_type: "Concept", name: "Brand Guidelines", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1 } },
      ],
      dev: [
        { ref_id: "org", node_type: "Concept", name: "Organization", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 1 } },
        { ref_id: "design", node_type: "Concept", name: "Product Design", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 3 } },
      ],
      org: [
        { ref_id: "dev", node_type: "Concept", name: "Product Development", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 2 } },
      ],
      "peer-1": [
        { ref_id: "grandchild", node_type: "Concept", name: "Grandchild", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1 } },
      ],
    };
    const calls: Array<{ id: string; direction?: "forward" | "reverse" }> = [];

    const res = await expandNeighborhood({
      root: { ref_id: "ui", node_type: "Concept", name: "User Interface", degree: 3, edges: { "<-PARENT_OF": 1, PARENT_OF: 2 }, col: 0 },
      fetchNeighbors: async (id, _edges, direction) => {
        calls.push({ id, direction });
        const rows = graph[id] ?? [];
        return direction ? rows.filter((r) => r.direction === direction) : rows;
      },
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
      maxLayers: 1,
      maxIncomingLayers: Infinity,
    });

    assert.equal(res.placed.get("ui")?.col, 0);
    assert.equal(res.placed.get("design")?.col, -1);
    assert.equal(res.placed.get("dev")?.col, -2);
    assert.equal(res.placed.get("org")?.col, -3);
    assert.equal(res.placed.get("peer-1")?.col, 1);
    assert.equal(res.placed.get("peer-2")?.col, 1);
    assert.ok(!res.placed.has("uncle"), "should not pull in uncles of the target");
    assert.ok(!res.placed.has("grandchild"), "should not expand grandchildren of peers");
    assert.deepEqual(
      calls.filter((c) => c.id !== "ui"),
      [
        { id: "design", direction: "reverse" },
        { id: "dev", direction: "reverse" },
      ],
    );
  });

  it("finishes walking the full ancestor chain even when direct outgoing peers exceed maxNodes", async () => {
    const peers: NeighborRecord[] = Array.from({ length: 30 }, (_, i) => ({
      ref_id: `peer-${i}`,
      node_type: "Concept",
      name: `Peer ${i}`,
      edge_type: "PARENT_OF",
      direction: "forward",
      edges: { "<-PARENT_OF": 1 },
    }));
    const graph: Record<string, NeighborRecord[]> = {
      ui: [
        { ref_id: "design", node_type: "Concept", name: "Product Design", edge_type: "PARENT_OF", direction: "reverse", edges: { "<-PARENT_OF": 1, PARENT_OF: 1 } },
        ...peers,
      ],
      design: [
        { ref_id: "dev", node_type: "Concept", name: "Product Development", edge_type: "PARENT_OF", direction: "reverse", edges: { "<-PARENT_OF": 1, PARENT_OF: 1 } },
      ],
      dev: [
        { ref_id: "org", node_type: "Concept", name: "Organization", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 1 } },
      ],
    };

    const res = await expandNeighborhood({
      root: { ref_id: "ui", node_type: "Concept", name: "User Interface", degree: 31, col: 0 },
      fetchNeighbors: async (id, _edges, direction) => {
        const rows = graph[id] ?? [];
        return direction ? rows.filter((r) => r.direction === direction) : rows;
      },
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
      maxNodes: 25,
      maxLayers: 1,
      maxIncomingLayers: Infinity,
    });

    assert.equal(res.placed.get("design")?.col, -1);
    assert.equal(res.placed.get("dev")?.col, -2);
    assert.equal(res.placed.get("org")?.col, -3);
  });

  it("keeps all direct neighbours of a hub root and still expands at least 2 layers by default", async () => {
    assert.equal(DEFAULT_MIN_LAYERS, 2);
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
    const layer2ByParent: Record<string, NeighborRecord[]> = {
      job: [
        { ref_id: "orchestrator", node_type: "Concept", name: "Orchestrator", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 3 } },
      ],
      "child-2": [
        { ref_id: "grandchild-1", node_type: "Concept", name: "Store Install", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 2 } },
      ],
    };

    const res = await expandNeighborhood({
      root: { ref_id: "packages", node_type: "Concept", name: "Packages", degree: rootNeighbors.length, col: 0 },
      fetchNeighbors: async (id) => (id === "packages" ? rootNeighbors : (layer2ByParent[id] ?? [])),
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
      maxNodes: 50,
    });

    assert.equal(res.placed.size, 57);
    assert.ok(res.expanded.has("packages"));
    assert.equal(res.placed.get("job")?.col, -1);
    assert.equal(res.placed.get("child-1")?.col, 1);
    assert.equal(res.placed.get("child-2")?.col, 1);
    assert.equal(res.placed.get("derived-1")?.col, -1);
    assert.equal(res.placed.get("orchestrator")?.col, -2, "layer 2 ancestor is loaded even when layer 1 exceeds maxNodes");
    assert.equal(res.placed.get("grandchild-1")?.col, 2, "layer 2 descendant is loaded even when layer 1 exceeds maxNodes");
    assert.equal(res.limitReached, true, "layer 3 stops once guaranteed 2 layers are loaded past maxNodes");

    const layout = layoutGraph({
      rootId: "packages",
      nodes: res.placed.values(),
      links: res.links.values(),
      expandedNodes: res.expanded,
    });
    // Single-node groups render directly (job, derived-1, orchestrator, grandchild-1);
    // multi-node groups render in group boxes (ACCESSED 50 scrollable, PARENT_OF 2 non-scrollable).
    assert.deepEqual(
      layout.nodes.map((n) => n.ref_id).sort(),
      ["derived-1", "grandchild-1", "job", "orchestrator"],
    );
    const colNeg1Items: Array<{ y: number; edgeType: string }> = [
      ...layout.nodes.filter((n) => n.col === -1).map((n) => ({ y: n.y, edgeType: n.edgeType ?? "" })),
      ...layout.lanes.filter((l) => l.col === -1).map((l) => ({ y: l.y, edgeType: l.edgeType })),
    ].sort((a, b) => a.y - b.y);
    assert.deepEqual(
      colNeg1Items.map((i) => i.edgeType),
      ["PARENT_OF", "ACCESSED", "DERIVED_FROM"],
    );

    const accessedLane = layout.lanes.find((l) => l.edgeType === "ACCESSED")!;
    assert.equal(accessedLane.totalCount, 50);
    assert.equal(accessedLane.shownCount, 50);
    assert.equal(accessedLane.hiddenCount, 0);
    assert.equal(accessedLane.scrollable, true);

    const childrenLane = layout.lanes.find((l) => l.col === 1 && l.edgeType === "PARENT_OF")!;
    assert.equal(childrenLane.totalCount, 2);
    assert.equal(childrenLane.scrollable, false);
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

describe("NodeGraph trunk edge anchor offsets", () => {
  it("separates targetOffsetY when multiple incoming edge groups converge on the same node", () => {
    const nodes: LayoutNodeInput[] = [
      { ref_id: "ws", node_type: "Concept", name: "stadeum workspace", degree: 4, col: 0 },
      { ref_id: "codebase", node_type: "Concept", name: "Codebase", degree: 1, from: "ws", col: -1, edgeType: "PARENT_OF" },
      { ref_id: "pod", node_type: "Concept", name: "Pod", degree: 1, from: "ws", col: -1, edgeType: "PARENT_OF" },
      { ref_id: "call1", node_type: "StrutToolCall", name: "job/work/001", degree: 1, from: "ws", col: -1, edgeType: "ACCESSED" },
      { ref_id: "call2", node_type: "StrutToolCall", name: "job/work/002", degree: 1, from: "ws", col: -1, edgeType: "ACCESSED" },
    ];
    const links: GraphLink[] = [
      { source: "codebase", target: "ws", type: "PARENT_OF" },
      { source: "pod", target: "ws", type: "PARENT_OF" },
      { source: "call1", target: "ws", type: "ACCESSED" },
      { source: "call2", target: "ws", type: "ACCESSED" },
    ];

    const layout = layoutGraph({ rootId: "ws", nodes, links });
    const parentEdge = layout.primaryEdges.find((e) => e.edgeType === "PARENT_OF")!;
    const accessedEdge = layout.primaryEdges.find((e) => e.edgeType === "ACCESSED")!;

    assert.equal(layout.lanes.length, 2);
    assert.equal(parentEdge.target, "ws");
    assert.equal(accessedEdge.target, "ws");
    assert.equal(parentEdge.sourceOffsetY, 0, "single outgoing edge from PARENT_OF group box stays centred");
    assert.equal(accessedEdge.sourceOffsetY, 0, "single outgoing edge from ACCESSED group box stays centred");
    assert.ok(parentEdge.targetOffsetY < 0, "upper PARENT_OF group box anchors above centre on target");
    assert.ok(accessedEdge.targetOffsetY > 0, "lower ACCESSED group box anchors below centre on target");
    assert.ok(
      accessedEdge.targetOffsetY - parentEdge.targetOffsetY >= 16,
      "incoming arrowheads have distinct vertical separation",
    );
  });

  it("separates sourceOffsetY for multiple outgoing edges and keeps offsets within node bounds", () => {
    const edgeTypes = ["PARENT_OF", "ACCESSED", "DERIVED_FROM", "ABOUT", "MENTIONS"];
    const nodes: LayoutNodeInput[] = [
      { ref_id: "root", node_type: "Concept", name: "Root", degree: edgeTypes.length, col: 0 },
      ...edgeTypes.map((edgeType, i) => ({
        ref_id: `out-${i}`,
        node_type: "Concept",
        name: `Target ${i}`,
        degree: 1,
        from: "root",
        col: 1,
        edgeType,
      })),
    ];
    const links: GraphLink[] = edgeTypes.map((type, i) => ({
      source: "root",
      target: `out-${i}`,
      type,
    }));

    const layout = layoutGraph({ rootId: "root", nodes, links });
    assert.ok(layout.center);
    const outgoing = layout.primaryEdges.filter((e) => e.source === "root");
    assert.equal(outgoing.length, edgeTypes.length);

    // Order by target node Y and verify sourceOffsetY strictly increases within centre card height.
    const byTargetY = [...outgoing].sort(
      (a, b) => layout.nodePositions.get(a.target)!.y - layout.nodePositions.get(b.target)!.y,
    );
    for (let i = 0; i < byTargetY.length; i++) {
      const edge = byTargetY[i]!;
      assert.equal(edge.targetOffsetY, 0, "each target node has a single incoming primary edge");
      assert.ok(Math.abs(edge.sourceOffsetY) < layout.center.height / 2, "offset stays inside node height");
      if (i > 0) {
        assert.ok(
          edge.sourceOffsetY > byTargetY[i - 1]!.sourceOffsetY,
          "offsets are strictly increasing in top-to-bottom order",
        );
      }
    }
  });
});

describe("NodeGraph hover preview and focus highlighting", () => {
  it("merges hovered node neighbours into left-to-right columns without mutating committed state", () => {
    const basePlaced = new Map<string, LayoutNodeInput>([
      ["job", { ref_id: "job", node_type: "Concept", name: "Job", degree: 2, col: 0 }],
      ["browser", { ref_id: "browser", node_type: "Concept", name: "Browser", degree: 3, from: "job", col: 1, edgeType: "PARENT_OF" }],
      ["plan", { ref_id: "plan", node_type: "Concept", name: "Plan", degree: 1, from: "job", col: 1, edgeType: "PARENT_OF" }],
    ]);
    const baseLinks = new Map<string, GraphLink>([
      ["job|PARENT_OF|browser", { source: "job", target: "browser", type: "PARENT_OF" }],
      ["job|PARENT_OF|plan", { source: "job", target: "plan", type: "PARENT_OF" }],
    ]);

    const around: NeighborRecord[] = [
      { ref_id: "job", node_type: "Concept", name: "Job", edge_type: "PARENT_OF", direction: "reverse", edges: { PARENT_OF: 2 } },
      { ref_id: "captcha", node_type: "Concept", name: "Captcha", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1 } },
      { ref_id: "run-1", node_type: "StrutRun", name: "Run 1", edge_type: "ACCESSED", direction: "reverse", edges: { ACCESSED: 1 } },
      { ref_id: "plan", node_type: "Concept", name: "Plan", edge_type: "RELATED_TO", direction: "forward", edges: { PARENT_OF: 1, RELATED_TO: 1 } },
    ];

    const preview = mergeNeighborExpansion({
      nodeId: "browser",
      around,
      placed: basePlaced,
      links: baseLinks,
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
    });

    // Base maps remain untouched (reverting on mouse leave drops preview nodes).
    assert.equal(basePlaced.size, 3);
    assert.equal(baseLinks.size, 2);

    // Preview adds new nodes in col ± 1 and cross-link to existing node.
    assert.equal(preview.placed.size, 5);
    assert.deepEqual([...preview.addedNodeIds].sort(), ["captcha", "run-1"]);
    assert.equal(preview.placed.get("captcha")?.col, 2);
    assert.equal(preview.placed.get("run-1")?.col, 0);
    assert.ok(preview.links.has("browser|PARENT_OF|captcha"));
    assert.ok(preview.links.has("run-1|ACCESSED|browser"));
    assert.ok(preview.links.has("browser|RELATED_TO|plan"));

    // Layout places 2+ node groups in group boxes and 1-node groups directly as standalone cards.
    const layout = layoutGraph({
      rootId: "job",
      nodes: preview.placed.values(),
      links: preview.links.values(),
    });
    const col1Lane = layout.lanes.find((l) => l.col === 1 && l.edgeType === "PARENT_OF")!;
    assert.ok(col1Lane);
    assert.equal(col1Lane.totalCount, 2);
    assert.equal(layout.nodePositions.get("captcha")?.col, 2);
    assert.equal(layout.nodePositions.get("run-1")?.col, 0);
    assert.deepEqual(
      layout.nodes.map((n) => n.ref_id).sort(),
      ["captcha", "run-1"],
    );
    assert.ok(layout.primaryEdges.some((e) => e.source === col1Lane.id && e.target === "captcha" && e.edgeType === "PARENT_OF"));
    assert.ok(layout.primaryEdges.some((e) => e.source === "run-1" && e.target === col1Lane.id && e.edgeType === "ACCESSED"));
  });

  it("highlights only nodes, group boxes, primary edges, and cross edges directly linked to the focused node", () => {
    const nodes: LayoutNodeInput[] = [
      { ref_id: "job", node_type: "Concept", name: "Job", degree: 2, col: 0 },
      { ref_id: "browser", node_type: "Concept", name: "Browser", degree: 3, from: "job", col: 1, edgeType: "PARENT_OF" },
      { ref_id: "builder", node_type: "Concept", name: "Workflow Builder", degree: 2, from: "job", col: 1, edgeType: "PARENT_OF" },
      { ref_id: "app", node_type: "Concept", name: "App", degree: 1, from: "builder", col: 2, edgeType: "PARENT_OF" },
      { ref_id: "claim1", node_type: "Claim", name: "Opens browser", degree: 1, from: "browser", col: 0, edgeType: "ABOUT" },
    ];
    const links: GraphLink[] = [
      { source: "job", target: "browser", type: "PARENT_OF" },
      { source: "job", target: "builder", type: "PARENT_OF" },
      { source: "builder", target: "app", type: "PARENT_OF" },
      { source: "claim1", target: "browser", type: "ABOUT" },
    ];

    const layout = layoutGraph({ rootId: "job", nodes, links });
    const hl = computeFocusHighlight("browser", layout, links);

    assert.equal(hl.focusId, "browser");
    assert.deepEqual([...hl.linkedNodeIds].sort(), ["browser", "claim1", "job"]);
    assert.ok(!hl.linkedNodeIds.has("builder"), "sibling in same group box is not linked");
    assert.ok(!hl.linkedNodeIds.has("app"), "unrelated layer-2 node is not linked");

    const col1Lane = layout.lanes.find((l) => l.col === 1)!;
    assert.equal(layout.lanes.length, 1, "only the 2-node col 1 group is wrapped in a box");
    assert.ok(hl.linkedLaneIds.has(col1Lane.id));

    const jobToCol1 = layout.primaryEdges.find((e) => e.source === "job" && e.target === col1Lane.id)!;
    const claimToCol1 = layout.primaryEdges.find((e) => e.source === "claim1" && e.target === col1Lane.id)!;
    const col1ToApp = layout.primaryEdges.find((e) => e.source === col1Lane.id && e.target === "app")!;

    assert.ok(hl.linkedEdgeIds.has(jobToCol1.id));
    assert.ok(hl.linkedEdgeIds.has(claimToCol1.id));
    assert.ok(!hl.linkedEdgeIds.has(col1ToApp.id), "edge belonging only to Workflow Builder is not highlighted");
  });

  it("overlays hover preview nodes and multi-node preview boxes without shifting any committed item", () => {
    const basePlaced = new Map<string, LayoutNodeInput>([
      ["naming", { ref_id: "naming", node_type: "Concept", name: "Naming Concepts", degree: 4, col: 0 }],
      ["job", { ref_id: "job", node_type: "Concept", name: "Job", degree: 3, from: "naming", col: -1, edgeType: "PARENT_OF" }],
      ["call-1", { ref_id: "call-1", node_type: "StrutToolCall", name: "Call 1", degree: 2, from: "naming", col: -1, edgeType: "ACCESSED" }],
      ["arch", { ref_id: "arch", node_type: "Concept", name: "Architecture Principles", degree: 5, from: "job", col: 0, edgeType: "PARENT_OF" }],
      ["browser", { ref_id: "browser", node_type: "Concept", name: "Browser", degree: 2, from: "job", col: 0, edgeType: "PARENT_OF" }],
    ]);
    const baseLinks = new Map<string, GraphLink>([
      ["job|PARENT_OF|naming", { source: "job", target: "naming", type: "PARENT_OF" }],
      ["call-1|ACCESSED|naming", { source: "call-1", target: "naming", type: "ACCESSED" }],
      ["job|PARENT_OF|arch", { source: "job", target: "arch", type: "PARENT_OF" }],
      ["job|PARENT_OF|browser", { source: "job", target: "browser", type: "PARENT_OF" }],
    ]);

    const baseLayout = layoutGraph({
      rootId: "naming",
      nodes: basePlaced.values(),
      links: baseLinks.values(),
    });

    // Hovering "arch" (col 0, inside col-0 PARENT_OF group box) previews 2 incoming ACCESSED nodes
    // (forming a preview group box in occupied col -1), 1 incoming ABOUT node (standalone card in col -1),
    // 1 outgoing PARENT_OF node (standalone card in empty col 1), plus a cross-link to already-placed "call-1".
    const around: NeighborRecord[] = [
      { ref_id: "call-2", node_type: "StrutToolCall", name: "Call 2", edge_type: "ACCESSED", direction: "reverse", edges: { ACCESSED: 1 } },
      { ref_id: "call-3", node_type: "StrutToolCall", name: "Call 3", edge_type: "ACCESSED", direction: "reverse", edges: { ACCESSED: 1 } },
      { ref_id: "claim-1", node_type: "Claim", name: "Claim 1", edge_type: "ABOUT", direction: "reverse", edges: { ABOUT: 1 } },
      { ref_id: "child-1", node_type: "Concept", name: "Sub Principle", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1 } },
      { ref_id: "call-1", node_type: "StrutToolCall", name: "Call 1", edge_type: "ACCESSED", direction: "reverse", edges: { ACCESSED: 2 } },
    ];

    const merged = mergeNeighborExpansion({
      nodeId: "arch",
      around,
      placed: basePlaced,
      links: baseLinks,
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
    });

    const previewNodes = [...merged.addedNodeIds].map((id) => merged.placed.get(id)!);
    const previewLinks = [...merged.addedLinkKeys].map((k) => merged.links.get(k)!);
    const overlay = layoutHoverPreview(baseLayout, {
      focusNodeId: "arch",
      previewNodes,
      previewLinks,
    });

    // Center card, every committed lane, every committed node position, and every committed primary edge stay identical.
    assert.deepEqual(overlay.center, baseLayout.center);
    for (const lane of baseLayout.lanes) {
      const same = overlay.lanes.find((l) => l.id === lane.id);
      assert.deepEqual(same, lane, `committed group box ${lane.id} must not move or resize during hover preview`);
    }
    for (const [id, pos] of baseLayout.nodePositions) {
      assert.deepEqual(overlay.nodePositions.get(id), pos, `committed node ${id} must not move during hover preview`);
    }
    for (const edge of baseLayout.primaryEdges) {
      const same = overlay.primaryEdges.find((e) => e.id === edge.id);
      assert.deepEqual(same, edge, `committed primary edge ${edge.id} must not change during hover preview`);
    }

    // Preview items in occupied col -1 sit below the bottom-most committed item in col -1 with no overlap.
    const committedColNeg1Bottom = Math.max(
      ...baseLayout.nodes.filter((n) => n.col === -1).map((n) => n.y + n.height),
    );
    const previewAccessedLane = overlay.lanes.find((l) => l.id.includes("preview:") && l.edgeType === "ACCESSED");
    assert.ok(previewAccessedLane, "2+ preview items of the same edge type render in a preview group box");
    assert.equal(previewAccessedLane.totalCount, 2);
    assert.equal(previewAccessedLane.y, committedColNeg1Bottom + LANE_GAP);

    // Single-node preview groups (claim-1 in col -1, child-1 in col 1) render directly without preview boxes.
    const previewClaim = overlay.nodes.find((n) => n.ref_id === "claim-1");
    const previewChild = overlay.nodes.find((n) => n.ref_id === "child-1");
    assert.ok(previewClaim);
    assert.ok(previewChild);
    assert.equal(previewClaim.y, previewAccessedLane.y + previewAccessedLane.height + LANE_GAP);
    assert.ok(overlay.crossEdges.some((e) => e.source === "call-1" && e.target === "arch" && e.type === "ACCESSED"));

    const col0Lane = baseLayout.lanes.find((l) => l.col === 0)!;
    const hl = computeFocusHighlight("arch", overlay, merged.links.values());
    assert.ok(hl.linkedNodeIds.has("call-2"));
    assert.ok(hl.linkedNodeIds.has("child-1"));
    assert.ok(hl.linkedLaneIds.has(previewAccessedLane.id));
    assert.ok(hl.linkedEdgeIds.has(`trunk:${col0Lane.id}|PARENT_OF|child-1`));
  });

  it("keeps card toggle counts strictly committed-only during hover preview", () => {
    const basePlaced = new Map<string, LayoutNodeInput>([
      ["job", { ref_id: "job", node_type: "Concept", name: "Job", degree: 1, col: 0 }],
      ["step", { ref_id: "step", node_type: "StrutWorkflowStep", name: "job", degree: 3, from: "job", col: 1, edgeType: "FIRST_STEP" }],
    ]);
    const baseLinks = new Map<string, GraphLink>([
      ["job|FIRST_STEP|step", { source: "job", target: "step", type: "FIRST_STEP" }],
    ]);
    const expanded = new Set<string>(["job"]);

    // Before hover preview: step has degree 3, 1 committed edge -> more = 2, showToggle = true.
    const committedDrawn = countCommittedDrawnEdges(basePlaced, baseLinks);
    const before = computeCardToggleState({
      refId: "step",
      degree: 3,
      isProposed: false,
      isPreview: false,
      expanded,
      placed: basePlaced,
      drawnCounts: committedDrawn,
    });
    assert.deepEqual(before, { more: 2, canFold: false, showToggle: true });

    // During hover preview: mergeNeighborExpansion adds 2 temporary links for step.
    const around: NeighborRecord[] = [
      { ref_id: "next-1", node_type: "StrutWorkflowStep", name: "next-1", edge_type: "NEXT_STEP", direction: "forward", edges: { NEXT_STEP: 1 } },
      { ref_id: "next-2", node_type: "StrutWorkflowStep", name: "next-2", edge_type: "NEXT_STEP", direction: "forward", edges: { NEXT_STEP: 1 } },
    ];
    const effective = mergeNeighborExpansion({
      nodeId: "step",
      around,
      placed: basePlaced,
      links: baseLinks,
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
    });
    assert.equal(effective.links.size, 3);

    // Computing toggle state from committed `(basePlaced, baseLinks)` keeps the toggle button stable.
    const duringPreview = computeCardToggleState({
      refId: "step",
      degree: 3,
      isProposed: false,
      isPreview: false,
      expanded,
      placed: basePlaced,
      drawnCounts: countCommittedDrawnEdges(basePlaced, baseLinks),
    });
    assert.deepEqual(duringPreview, { more: 2, canFold: false, showToggle: true });

    // Preview cards themselves never render a toggle button.
    const previewCard = computeCardToggleState({
      refId: "next-1",
      degree: 1,
      isProposed: false,
      isPreview: true,
      expanded,
      placed: basePlaced,
      drawnCounts: committedDrawn,
    });
    assert.equal(previewCard.showToggle, false);
  });

  it("places hover preview nodes clear of manually dragged nodes", () => {
    const basePlaced = new Map<string, LayoutNodeInput>([
      ["root", { ref_id: "root", node_type: "Concept", name: "Root", degree: 2, col: 0 }],
      ["parent", { ref_id: "parent", node_type: "Concept", name: "Parent", degree: 2, from: "root", col: -1, edgeType: "PARENT_OF" }],
      ["child", { ref_id: "child", node_type: "Concept", name: "Child", degree: 3, from: "root", col: 1, edgeType: "PARENT_OF" }],
    ]);
    const baseLinks = new Map<string, GraphLink>([
      ["parent|PARENT_OF|root", { source: "parent", target: "root", type: "PARENT_OF" }],
      ["root|PARENT_OF|child", { source: "root", target: "child", type: "PARENT_OF" }],
    ]);
    const baseLayout = layoutGraph({
      rootId: "root",
      nodes: basePlaced.values(),
      links: baseLinks.values(),
    });

    const parentPos = baseLayout.nodePositions.get("parent")!;
    const childPos = baseLayout.nodePositions.get("child")!;

    // Previewing "child" (col 1) adds an incoming preview in col 0 and an outgoing preview in col 2.
    const around: NeighborRecord[] = [
      { ref_id: "inc-1", node_type: "Claim", name: "Claim 1", edge_type: "ABOUT", direction: "reverse", edges: { ABOUT: 1 } },
      { ref_id: "out-1", node_type: "Concept", name: "Grandchild", edge_type: "PARENT_OF", direction: "forward", edges: { PARENT_OF: 1 } },
    ];
    const merged = mergeNeighborExpansion({
      nodeId: "child",
      around,
      placed: basePlaced,
      links: baseLinks,
      degreeOf: (e) => Object.values(e ?? {}).reduce((a, b) => a + b, 0),
    });
    const previewNodes = [...merged.addedNodeIds].map((id) => merged.placed.get(id)!);
    const previewLinks = [...merged.addedLinkKeys].map((k) => merged.links.get(k)!);

    // Drag root far down (col 0) and drag parent horizontally into col 2 where out-1 wants to spawn.
    const col2Preview = layoutHoverPreview(baseLayout, { focusNodeId: "child", previewNodes, previewLinks });
    const defaultCol2Node = col2Preview.nodePositions.get("out-1")!;

    const manualPositions = new Map<string, { x: number; y: number }>([
      ["root", { x: baseLayout.center!.x, y: 500 }],
      ["parent", { x: defaultCol2Node.x, y: 400 }],
      ["child", { x: childPos.x, y: 120 }],
    ]);

    const overlay = layoutHoverPreview(baseLayout, {
      focusNodeId: "child",
      previewNodes,
      previewLinks,
      manualPositions,
    });

    const previewCol0 = overlay.nodePositions.get("inc-1")!;
    const previewCol2 = overlay.nodePositions.get("out-1")!;

    assert.ok(
      previewCol0.y >= 500 + baseLayout.center!.height + LANE_GAP,
      `col 0 preview node (y=${previewCol0.y}) must sit below dragged root (bottom=${500 + baseLayout.center!.height})`,
    );
    assert.ok(
      previewCol2.y >= 400 + parentPos.height + LANE_GAP,
      `col 2 preview node (y=${previewCol2.y}) must sit below node dragged into col 2 (bottom=${400 + parentPos.height})`,
    );
  });

  it("hover controller is idempotent on re-entry and verifies pointer leave before clearing", async () => {
    const hoverChanges: Array<string | null> = [];
    const previewRequests: string[] = [];
    const previewClears: Array<string | undefined> = [];
    let pointerOver: string | null = "node-a";
    let activePreview: string | null = null;
    const expanded = new Set<string>(["node-b"]);

    const ctrl = createHoverController({
      fetchDelayMs: 20,
      leaveDelayMs: 15,
      shouldPreview: (id) => !expanded.has(id),
      isPreviewActive: (id) => activePreview === id,
      isPointerOver: (id) => pointerOver === id,
      onHoverChange: (id) => hoverChanges.push(id),
      onRequestPreview: (id) => {
        previewRequests.push(id);
        activePreview = id;
      },
      onClearPreview: (id) => {
        previewClears.push(id);
        if (!id || activePreview === id) activePreview = null;
      },
    });

    // Entering node-a twice while timer is pending is idempotent.
    ctrl.start("node-a");
    ctrl.start("node-a");
    assert.deepEqual(hoverChanges, ["node-a"]);

    // A synthetic mouseleave while pointer is still over node-a does not cancel the pending preview or clear hover.
    ctrl.end("node-a");
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(ctrl.current(), "node-a");
    assert.deepEqual(previewRequests, ["node-a"]);
    assert.deepEqual(previewClears, []);

    // Re-entering node-a once preview is active is also a no-op.
    ctrl.start("node-a");
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(previewRequests, ["node-a"]);

    // Moving directly to already-expanded node-b clears node-a's preview and switches hover to node-b.
    pointerOver = "node-b";
    ctrl.start("node-b");
    assert.equal(ctrl.current(), "node-b");
    assert.equal(activePreview, null);

    // A stale end("node-a") does not disturb node-b.
    ctrl.end("node-a");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ctrl.current(), "node-b");

    // Actually leaving node-b (pointerOver = null) clears hover after leaveDelayMs.
    pointerOver = null;
    ctrl.end("node-b");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ctrl.current(), null);
    assert.equal(hoverChanges.at(-1), null);

    ctrl.reset();
  });
});

describe("NodeGraph circular directional arrow badge placement", () => {
  it("places the badge above the word label along a downward-sloping cubic Bezier curve", () => {
    // Curve going from (0, 0) down-right to (152, 160); midpoint label at (76, 80).
    const path = "M0,0 C76,0 76,160 152,160";
    const badge = edgeArrowBadgeOnCubicBezier(path, 76, 80, "PARENT_OF");
    assert.ok(badge);
    assert.ok(badge.y < 80 - 20, `expected badge above label (got y=${badge.y})`);
    assert.ok(badge.angle > 0 && badge.angle < 90, `expected down-right tangent (got ${badge.angle}deg)`);
  });

  it("places the badge above the word label along an upward-sloping cubic Bezier curve", () => {
    // Curve going from (0, 160) up-right to (152, 0); midpoint label at (76, 80).
    const path = "M0,160 C76,160 76,0 152,0";
    const badge = edgeArrowBadgeOnCubicBezier(path, 76, 80, "ACCESSED");
    assert.ok(badge);
    assert.ok(badge.y < 80 - 20, `expected badge above label (got y=${badge.y})`);
    assert.ok(badge.angle < 0 && badge.angle > -90, `expected up-right tangent (got ${badge.angle}deg)`);
  });

  it("places the badge along a horizontal edge clear of the label and pointing right", () => {
    const path = "M0,50 C76,50 76,50 152,50";
    const badge = edgeArrowBadgeOnCubicBezier(path, 76, 50, "PARENT_OF");
    assert.ok(badge);
    assert.equal(badge.y, 50);
    assert.ok(badge.x > 76 + 35, `expected badge clear of label pill (got x=${badge.x})`);
    assert.equal(Math.round(badge.angle), 0);
  });

  it("places the badge along a straight floating edge above the label and aligned with direction", () => {
    const badge = edgeArrowBadgeOnLine({ x: 0, y: 0 }, { x: 120, y: 120 }, 60, 60, "RELATED");
    assert.ok(badge.y < 60 - 20, `expected badge above label (got y=${badge.y})`);
    assert.equal(Math.round(badge.angle), 45);
  });
});

describe("NodeGraph default-hidden edge types and count indicators", () => {
  const DEFAULT_HIDDEN = new Set(["ACCESSED", "ACCESSED_BY", "IN_RUN"]);

  it("formats readable labels for ACCESSED, ACCESSED_BY, IN_RUN, and generic edge types", () => {
    assert.equal(hiddenEdgeLabel("ACCESSED", { reverse: 5, forward: 0 }), "accessed by");
    assert.equal(hiddenEdgeLabel("ACCESSED", { reverse: 0, forward: 3 }), "accessed");
    assert.equal(hiddenEdgeLabel("ACCESSED_BY", { forward: 2 }), "accessed by");
    assert.equal(hiddenEdgeLabel("IN_RUN", { reverse: 4 }), "in run");
    assert.equal(hiddenEdgeLabel("DERIVED_FROM"), "derived from");
  });

  it("computes counts only for present default-hidden edge types and excludes a revealed node's parent link", () => {
    const counts = hiddenEdgeCountsForNode({
      node: {
        ref_id: "concept-a",
        edges: { PARENT_OF: 2, "<-ACCESSED": 14, "<-IN_RUN": 0 },
      },
      defaultHiddenEdgeTypes: DEFAULT_HIDDEN,
    });
    assert.deepEqual(counts, [
      { type: "ACCESSED", count: 14, label: "accessed by", revealed: false },
    ]);

    // A run revealed via ACCESSED with only 1 ACCESSED edge (its parent) and 3 IN_RUN edges
    // shows only IN_RUN, not a redundant ACCESSED indicator back to its parent.
    const leafRunCounts = hiddenEdgeCountsForNode({
      node: {
        ref_id: "run-1",
        from: "concept-a",
        edgeType: "ACCESSED",
        edges: { ACCESSED: 1, "<-IN_RUN": 3 },
      },
      defaultHiddenEdgeTypes: DEFAULT_HIDDEN,
      revealedTypes: new Set(["IN_RUN"]),
    });
    assert.deepEqual(leafRunCounts, [
      { type: "IN_RUN", count: 3, label: "in run", revealed: true },
    ]);

    // When a node has no edges map, falls back to incident links (excluding from).
    const fallbackCounts = hiddenEdgeCountsForNode({
      node: { ref_id: "run-2" },
      defaultHiddenEdgeTypes: DEFAULT_HIDDEN,
      links: [
        { source: "session-1", target: "run-2", type: "IN_RUN" },
        { source: "prop-1", target: "run-2", type: "IN_RUN" },
        { source: "run-2", target: "concept-a", type: "ACCESSED" },
      ],
    });
    assert.deepEqual(fallbackCounts, [
      { type: "ACCESSED", count: 1, label: "accessed", revealed: false },
      { type: "IN_RUN", count: 2, label: "in run", revealed: false },
    ]);
  });

  it("hides default-hidden edges until revealed on a connected node, then hides them again on retap", () => {
    const parents = new Map<string, NodeParent>([
      ["concept-a", {}],
      ["concept-b", { from: "concept-a" }],
      ["run-1", { from: "concept-a" }],
      ["session-1", { from: "run-1" }],
    ]);
    const links: GraphLink[] = [
      { source: "concept-a", target: "concept-b", type: "PARENT_OF" },
      { source: "run-1", target: "concept-a", type: "ACCESSED" },
      { source: "session-1", target: "run-1", type: "IN_RUN" },
    ];

    // Default: ACCESSED and IN_RUN hidden -> only concept-a and concept-b reachable.
    let revealed = new Map<string, Set<string>>();
    const activeDefault = links.filter((e) => !isLinkHiddenByNode(e, new Map(), parents, DEFAULT_HIDDEN, revealed));
    assert.deepEqual([...reachableFrom("concept-a", activeDefault)].sort(), ["concept-a", "concept-b"]);

    // Tap ACCESSED count indicator on concept-a -> run-1 appears, session-1 (IN_RUN) stays hidden.
    revealed = toggleNodeEdgeType(revealed, "concept-a", "ACCESSED");
    const activeAfterAccessed = links.filter((e) => !isLinkHiddenByNode(e, new Map(), parents, DEFAULT_HIDDEN, revealed));
    assert.deepEqual([...reachableFrom("concept-a", activeAfterAccessed)].sort(), ["concept-a", "concept-b", "run-1"]);

    // Tap IN_RUN count indicator on run-1 -> session-1 appears too.
    revealed = toggleNodeEdgeType(revealed, "run-1", "IN_RUN");
    const activeAfterInRun = links.filter((e) => !isLinkHiddenByNode(e, new Map(), parents, DEFAULT_HIDDEN, revealed));
    assert.deepEqual(
      [...reachableFrom("concept-a", activeAfterInRun)].sort(),
      ["concept-a", "concept-b", "run-1", "session-1"],
    );

    // Retap IN_RUN on run-1 -> session-1 hides again, run-1 stays.
    revealed = toggleNodeEdgeType(revealed, "run-1", "IN_RUN");
    const activeAfterRetapInRun = links.filter((e) => !isLinkHiddenByNode(e, new Map(), parents, DEFAULT_HIDDEN, revealed));
    assert.deepEqual([...reachableFrom("concept-a", activeAfterRetapInRun)].sort(), ["concept-a", "concept-b", "run-1"]);

    // Retap ACCESSED on concept-a -> run-1 hides again.
    revealed = toggleNodeEdgeType(revealed, "concept-a", "ACCESSED");
    const activeAfterRetapAccessed = links.filter((e) => !isLinkHiddenByNode(e, new Map(), parents, DEFAULT_HIDDEN, revealed));
    assert.deepEqual([...reachableFrom("concept-a", activeAfterRetapAccessed)].sort(), ["concept-a", "concept-b"]);
  });

  it("skips default-hidden edge types in fetchAllEdgeTypeNeighbors and countCommittedDrawnEdges", async () => {
    const calls: Array<{ edgeTypes?: string[]; direction?: "forward" | "reverse" }> = [];
    // Node with ONLY default-hidden edges makes zero fetches.
    const none = await fetchAllEdgeTypeNeighbors({
      edges: { "<-ACCESSED": 20, "<-IN_RUN": 5 },
      excludeEdgeTypes: DEFAULT_HIDDEN,
      fetch: async (f) => {
        calls.push(f);
        return [];
      },
    });
    assert.deepEqual(none, []);
    assert.equal(calls.length, 0);

    // Hub node skips ACCESSED and only fetches non-hidden edge types.
    const rows = await fetchAllEdgeTypeNeighbors({
      edges: { "<-ACCESSED": 80, PARENT_OF: 2, "<-PARENT_OF": 1 },
      excludeEdgeTypes: DEFAULT_HIDDEN,
      fetch: async (f) => {
        calls.push(f);
        return [
          { ref_id: "child-1", node_type: "Concept", name: "Child 1", edge_type: "PARENT_OF", direction: "forward" },
          { ref_id: "run-x", node_type: "StrutRun", name: "Run X", edge_type: "ACCESSED", direction: "reverse" },
        ];
      },
    });
    assert.deepEqual(calls, [{ edgeTypes: ["PARENT_OF"] }]);
    assert.deepEqual(rows.map((r) => r.ref_id), ["child-1"]);

    // countCommittedDrawnEdges ignores default-hidden links so regular degree math stays accurate.
    const placed = new Map<string, LayoutNodeInput>([
      ["a", { ref_id: "a", node_type: "Concept", name: "A", degree: 1, col: 0 }],
      ["b", { ref_id: "b", node_type: "Concept", name: "B", degree: 1, col: 1 }],
      ["r", { ref_id: "r", node_type: "StrutRun", name: "R", degree: 0, col: -1 }],
    ]);
    const links = new Map<string, GraphLink>([
      ["a|PARENT_OF|b", { source: "a", target: "b", type: "PARENT_OF" }],
      ["r|ACCESSED|a", { source: "r", target: "a", type: "ACCESSED" }],
    ]);
    const drawn = countCommittedDrawnEdges(placed, links, DEFAULT_HIDDEN);
    assert.equal(drawn.get("a"), 1);
    assert.equal(drawn.get("r"), undefined);
  });

  it("expands node heights when nodeExtraHeight reserves room for count indicators", () => {
    const layout = layoutGraph({
      rootId: "root",
      nodes: [
        { ref_id: "root", node_type: "Concept", name: "Root", degree: 1, col: 0, edges: { "<-ACCESSED": 5 } },
        { ref_id: "child", node_type: "Concept", name: "Child", degree: 1, from: "root", col: 1, edgeType: "PARENT_OF", edges: { "<-ACCESSED": 2 } },
      ],
      links: [{ source: "root", target: "child", type: "PARENT_OF" }],
      nodeExtraHeight: (n) => (n.edges?.["<-ACCESSED"] ? HIDDEN_EDGE_ROW_HEIGHT : 0),
    });
    assert.equal(layout.center?.height, CENTER_HEIGHT + HIDDEN_EDGE_ROW_HEIGHT);
    assert.equal(layout.nodePositions.get("child")?.height, NODE_HEIGHT + HIDDEN_EDGE_ROW_HEIGHT);
  });
});


