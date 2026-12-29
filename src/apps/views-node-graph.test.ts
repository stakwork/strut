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
  layoutHoverPreview,
  layoutSwimlanes,
  mergeNeighborExpansion,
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

describe("NodeGraph edge-grouped swimlane layout", () => {
  it("maps incoming (reverse) neighbours one column left and outgoing (forward) neighbours one column right", () => {
    assert.equal(columnForNeighbor(0, "reverse"), -1);
    assert.equal(columnForNeighbor(0, "forward"), 1);
    assert.equal(columnForNeighbor(-1, "reverse"), -2);
    assert.equal(columnForNeighbor(-1, "forward"), 0);
    assert.equal(columnForNeighbor(1, "forward"), 2);
    assert.equal(columnForNeighbor(1, "reverse"), 0);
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

  it("sizes dense swimlanes to defaultLimit with immediate scrolling and supports collapsing", () => {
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
    assert.equal(col1Lane.shownCount, 10);
    assert.equal(col1Lane.hiddenCount, 0);
    assert.equal(col1Lane.scrollable, true);
    assert.ok(layout.nodePositions.has("child-9"), "expanded node stays present in scrollable lane");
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
    assert.equal(collapsed.lanes[0]!.scrollable, false);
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

    const layout = layoutSwimlanes({ rootId: "root", nodes, links });
    const col1 = layout.lanes.filter((l) => l.col === -1);
    const col2 = layout.lanes.filter((l) => l.col === -2);
    assert.equal(col1.length, 1);
    assert.equal(col1[0]!.totalCount, 12);
    assert.equal(col1[0]!.shownCount, 12);
    assert.equal(col1[0]!.hiddenCount, 0);
    assert.equal(col1[0]!.scrollable, true);

    // Sized to 5 items (same height as a 5-item non-scrollable lane).
    const fiveOnly = layoutSwimlanes({
      rootId: "root",
      nodes: nodes.slice(0, 6),
      links: links.slice(0, 5),
    });
    const fiveLane = fiveOnly.lanes.find((l) => l.col === -1)!;
    assert.equal(fiveLane.scrollable, false);
    assert.equal(col1[0]!.height, fiveLane.height);

    // Outer column items sharing IN_SESSION merge into one scrollable swimlane (not 12 separate 1-item boxes).
    assert.equal(col2.length, 1);
    assert.equal(col2[0]!.edgeType, "IN_SESSION");
    assert.equal(col2[0]!.totalCount, 12);
    assert.equal(col2[0]!.shownCount, 12);
    assert.equal(col2[0]!.scrollable, true);
    assert.equal(col2[0]!.height, fiveLane.height);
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

    const layout = layoutSwimlanes({
      rootId: "cardiology",
      nodes: res.placed.values(),
      links: res.links.values(),
    });
    const trialPos = layout.nodePositions.get("trial")!;
    const cardPos = layout.nodePositions.get("cardiology")!;
    const arrPos = layout.nodePositions.get("arrhythmia")!;
    assert.ok(trialPos.y >= cardPos.y + cardPos.height, "col 0 swimlane stacks below centre card without overlapping");
    assert.ok(trialPos.x < arrPos.x, "incoming ABOUT documents sit left of arrhythmia");
    const arrLane = layout.lanes.find((l) => l.col === 1)!;
    const aboutTrunk = layout.trunkEdges.find((e) => e.edgeType === "ABOUT")!;
    assert.equal(aboutTrunk.target, arrLane.id);
    assert.equal(aboutTrunk.side, "incoming");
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

    const layout = layoutSwimlanes({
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
    assert.ok(browser.y >= pod.y + pod.height, "col 0 sibling lane does not overlap focused Pod card");

    // All trunk edges flow left-to-right according to true edge direction.
    const orchLane = layout.lanes.find((l) => l.col === -2)!;
    const jobLane = layout.lanes.find((l) => l.col === -1)!;
    const browserLane = layout.lanes.find((l) => l.col === 0)!;
    const childLane = layout.lanes.find((l) => l.col === 1)!;

    assert.equal(layout.trunkEdges.find((e) => e.source === orchLane.id)?.target, jobLane.id);
    assert.equal(layout.trunkEdges.find((e) => e.source === jobLane.id)?.target, "pod");
    assert.equal(layout.trunkEdges.find((e) => e.target === browserLane.id)?.source, jobLane.id);
    assert.equal(layout.trunkEdges.find((e) => e.target === childLane.id)?.source, "pod");

    // Collapsing Job's lane hides both Orchestrator (col -2) and Browser (col 0), while keeping Pod and Pod Setup.
    const collapsed = layoutSwimlanes({
      rootId: "pod",
      nodes: res.placed.values(),
      links: res.links.values(),
      collapsedGroups: new Set([jobLane.groupKey]),
    });
    assert.ok(collapsed.nodePositions.has("pod"));
    assert.ok(collapsed.nodePositions.has("pod-setup"));
    assert.ok(!collapsed.nodePositions.has("orchestrator"));
    assert.ok(!collapsed.nodePositions.has("browser"));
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

    const layout = layoutSwimlanes({
      rootId: "job",
      nodes: res.placed.values(),
      links: res.links.values(),
    });
    const call = layout.nodePositions.get("call1")!;
    const sess = layout.nodePositions.get("sess1")!;
    assert.ok(call.x < sess.x, "IN_SESSION target is to the right of StrutToolCall");
    const callLane = layout.lanes.find((l) => l.col === -1)!;
    const sessTrunk = layout.trunkEdges.find((e) => e.edgeType === "IN_SESSION")!;
    assert.equal(sessTrunk.source, callLane.id);
    assert.equal(sessTrunk.side, "outgoing");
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

    const layout = layoutSwimlanes({
      rootId: "packages",
      nodes: res.placed.values(),
      links: res.links.values(),
      expandedNodes: res.expanded,
    });
    const leftEdgeTypes = layout.lanes.filter((l) => l.col === -1 && l.side === "incoming").map((l) => l.edgeType);
    const rightEdgeTypes = layout.lanes.filter((l) => l.col === 1 && l.side === "outgoing").map((l) => l.edgeType);
    assert.deepEqual(leftEdgeTypes, ["PARENT_OF", "ACCESSED", "DERIVED_FROM"]);
    assert.deepEqual(rightEdgeTypes, ["PARENT_OF"]);
    const accessedLane = layout.lanes.find((l) => l.edgeType === "ACCESSED")!;
    assert.equal(accessedLane.totalCount, 50);
    assert.equal(accessedLane.shownCount, 50);
    assert.equal(accessedLane.hiddenCount, 0);
    assert.equal(accessedLane.scrollable, true);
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

    const layout = layoutSwimlanes({ rootId: "ws", nodes, links });
    const parentEdge = layout.trunkEdges.find((e) => e.edgeType === "PARENT_OF")!;
    const accessedEdge = layout.trunkEdges.find((e) => e.edgeType === "ACCESSED")!;

    assert.equal(parentEdge.target, "ws");
    assert.equal(accessedEdge.target, "ws");
    assert.equal(parentEdge.sourceOffsetY, 0, "single outgoing edge from PARENT_OF lane stays centred");
    assert.equal(accessedEdge.sourceOffsetY, 0, "single outgoing edge from ACCESSED lane stays centred");
    assert.ok(parentEdge.targetOffsetY < 0, "upper PARENT_OF lane anchors above centre on target");
    assert.ok(accessedEdge.targetOffsetY > 0, "lower ACCESSED lane anchors below centre on target");
    assert.ok(
      accessedEdge.targetOffsetY - parentEdge.targetOffsetY >= 16,
      "incoming arrowheads have distinct vertical separation",
    );
  });

  it("separates sourceOffsetY for multiple outgoing edge groups and keeps offsets within node bounds", () => {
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

    const layout = layoutSwimlanes({ rootId: "root", nodes, links });
    assert.ok(layout.center);
    const outgoing = layout.trunkEdges.filter((e) => e.source === "root");
    assert.equal(outgoing.length, edgeTypes.length);

    // Order by target lane Y and verify sourceOffsetY strictly increases within centre card height.
    const laneById = new Map(layout.lanes.map((l) => [l.id, l]));
    const byTargetY = [...outgoing].sort((a, b) => laneById.get(a.target)!.y - laneById.get(b.target)!.y);
    for (let i = 0; i < byTargetY.length; i++) {
      const edge = byTargetY[i]!;
      assert.equal(edge.targetOffsetY, 0, "each target lane has a single incoming trunk");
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
  it("merges hovered node neighbours into grouped lanes without mutating committed state", () => {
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

    // Preview adds new nodes grouped in col ± 1 and cross-link to existing node.
    assert.equal(preview.placed.size, 5);
    assert.deepEqual([...preview.addedNodeIds].sort(), ["captcha", "run-1"]);
    assert.equal(preview.placed.get("captcha")?.col, 2);
    assert.equal(preview.placed.get("run-1")?.col, 0);
    assert.ok(preview.links.has("browser|PARENT_OF|captcha"));
    assert.ok(preview.links.has("run-1|ACCESSED|browser"));
    assert.ok(preview.links.has("browser|RELATED_TO|plan"));

    // Layout groups the previewed nodes into edge-grouped swimlanes.
    const layout = layoutSwimlanes({
      rootId: "job",
      nodes: preview.placed.values(),
      links: preview.links.values(),
    });
    assert.ok(layout.lanes.some((l) => l.col === 2 && l.edgeType === "PARENT_OF" && l.nodes.some((n) => n.ref_id === "captcha")));
    assert.ok(layout.lanes.some((l) => l.col === 0 && l.edgeType === "ACCESSED" && l.nodes.some((n) => n.ref_id === "run-1")));
  });

  it("highlights only nodes, swimlanes, trunk edges, and cross edges directly linked to the focused node", () => {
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

    const layout = layoutSwimlanes({ rootId: "job", nodes, links });
    const hl = computeFocusHighlight("browser", layout, links);

    assert.equal(hl.focusId, "browser");
    assert.deepEqual([...hl.linkedNodeIds].sort(), ["browser", "claim1", "job"]);
    assert.ok(!hl.linkedNodeIds.has("builder"), "sibling in same swimlane is not linked");
    assert.ok(!hl.linkedNodeIds.has("app"), "unrelated layer-2 node is not linked");

    const col1Lane = layout.lanes.find((l) => l.col === 1)!;
    const col2Lane = layout.lanes.find((l) => l.col === 2)!;
    const aboutLane = layout.lanes.find((l) => l.edgeType === "ABOUT")!;

    assert.ok(hl.linkedLaneIds.has(col1Lane.id));
    assert.ok(hl.linkedLaneIds.has(aboutLane.id));
    assert.ok(!hl.linkedLaneIds.has(col2Lane.id), "unrelated layer-2 swimlane is dimmed");

    const jobToCol1 = layout.trunkEdges.find((e) => e.source === "job" && e.target === col1Lane.id)!;
    const aboutToCol1 = layout.trunkEdges.find((e) => e.source === aboutLane.id && e.target === col1Lane.id)!;
    const col1ToCol2 = layout.trunkEdges.find((e) => e.source === col1Lane.id && e.target === col2Lane.id)!;

    assert.ok(hl.linkedEdgeIds.has(jobToCol1.id));
    assert.ok(hl.linkedEdgeIds.has(aboutToCol1.id));
    assert.ok(!hl.linkedEdgeIds.has(col1ToCol2.id), "trunk edge belonging only to Workflow Builder is not highlighted");
  });

  it("overlays hover preview swimlanes without shifting any committed node, swimlane, or trunk edge", () => {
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

    const baseLayout = layoutSwimlanes({
      rootId: "naming",
      nodes: basePlaced.values(),
      links: baseLinks.values(),
    });

    // Hovering "arch" (col 0) previews incoming nodes in occupied col -1 and outgoing nodes in empty col 1,
    // plus a cross-link to already-placed "call-1".
    const around: NeighborRecord[] = [
      { ref_id: "call-2", node_type: "StrutToolCall", name: "Call 2", edge_type: "ACCESSED", direction: "reverse", edges: { ACCESSED: 1 } },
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

    // Center card, every committed swimlane, every committed node position, and every committed trunk edge stay identical.
    assert.deepEqual(overlay.center, baseLayout.center);
    for (const lane of baseLayout.lanes) {
      const same = overlay.lanes.find((l) => l.id === lane.id);
      assert.deepEqual(same, lane, `committed lane ${lane.id} must not move or resize during hover preview`);
    }
    for (const [id, pos] of baseLayout.nodePositions) {
      assert.deepEqual(overlay.nodePositions.get(id), pos, `committed node ${id} must not move during hover preview`);
    }
    for (const edge of baseLayout.trunkEdges) {
      const same = overlay.trunkEdges.find((e) => e.id === edge.id);
      assert.deepEqual(same, edge, `committed trunk edge ${edge.id} must not change during hover preview`);
    }

    // Preview lanes in occupied col -1 sit below the bottom-most committed lane in col -1 with no overlap.
    const committedColNeg1Bottom = Math.max(
      ...baseLayout.lanes.filter((l) => l.col === -1).map((l) => l.y + l.height),
    );
    const previewColNeg1 = overlay.lanes.filter((l) => l.groupKey.startsWith("preview:") && l.col === -1);
    assert.equal(previewColNeg1.length, 2);
    assert.equal(previewColNeg1[0]!.y, committedColNeg1Bottom + LANE_GAP);

    // Preview lane in empty col 1 is created and highlighted along with the revealed cross-link.
    const previewCol1 = overlay.lanes.find((l) => l.groupKey.startsWith("preview:") && l.col === 1);
    assert.ok(previewCol1);
    assert.ok(overlay.crossEdges.some((e) => e.source === "call-1" && e.target === "arch" && e.type === "ACCESSED"));

    const hl = computeFocusHighlight("arch", overlay, merged.links.values());
    assert.ok(hl.linkedLaneIds.has(previewCol1.id));
    assert.ok(hl.linkedLaneIds.has(previewColNeg1[0]!.id));
    assert.ok(hl.linkedNodeIds.has("call-2"));
    assert.ok(hl.linkedNodeIds.has("child-1"));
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

  it("places hover preview lanes clear of manually dragged lanes", () => {
    const basePlaced = new Map<string, LayoutNodeInput>([
      ["root", { ref_id: "root", node_type: "Concept", name: "Root", degree: 2, col: 0 }],
      ["parent", { ref_id: "parent", node_type: "Concept", name: "Parent", degree: 2, from: "root", col: -1, edgeType: "PARENT_OF" }],
      ["child", { ref_id: "child", node_type: "Concept", name: "Child", degree: 3, from: "root", col: 1, edgeType: "PARENT_OF" }],
    ]);
    const baseLinks = new Map<string, GraphLink>([
      ["parent|PARENT_OF|root", { source: "parent", target: "root", type: "PARENT_OF" }],
      ["root|PARENT_OF|child", { source: "root", target: "child", type: "PARENT_OF" }],
    ]);
    const baseLayout = layoutSwimlanes({
      rootId: "root",
      nodes: basePlaced.values(),
      links: baseLinks.values(),
    });

    const parentLane = baseLayout.lanes.find((l) => l.col === -1)!;
    const childLane = baseLayout.lanes.find((l) => l.col === 1)!;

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

    // Drag root far down (col 0) and drag parentLane horizontally into col 2 where out-1 wants to spawn.
    const col2Preview = layoutHoverPreview(baseLayout, { focusNodeId: "child", previewNodes, previewLinks });
    const defaultCol2Lane = col2Preview.lanes.find((l) => l.groupKey.startsWith("preview:") && l.col === 2)!;

    const manualPositions = new Map<string, { x: number; y: number }>([
      ["root", { x: baseLayout.center!.x, y: 500 }],
      [parentLane.id, { x: defaultCol2Lane.x, y: 400 }],
      [childLane.id, { x: childLane.x, y: 120 }],
    ]);

    const overlay = layoutHoverPreview(baseLayout, {
      focusNodeId: "child",
      previewNodes,
      previewLinks,
      manualPositions,
    });

    const previewCol0 = overlay.lanes.find((l) => l.groupKey.startsWith("preview:") && l.col === 0)!;
    const previewCol2 = overlay.lanes.find((l) => l.groupKey.startsWith("preview:") && l.col === 2)!;

    assert.ok(
      previewCol0.y >= 500 + baseLayout.center!.height + LANE_GAP,
      `col 0 preview lane (y=${previewCol0.y}) must sit below dragged root (bottom=${500 + baseLayout.center!.height})`,
    );
    assert.ok(
      previewCol2.y >= 400 + parentLane.height + LANE_GAP,
      `col 2 preview lane (y=${previewCol2.y}) must sit below lane dragged into col 2 (bottom=${400 + parentLane.height})`,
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

  it("expands node and swimlane heights when nodeExtraHeight reserves room for count indicators", () => {
    const layout = layoutSwimlanes({
      rootId: "root",
      nodes: [
        { ref_id: "root", node_type: "Concept", name: "Root", degree: 1, col: 0, edges: { "<-ACCESSED": 5 } },
        { ref_id: "child", node_type: "Concept", name: "Child", degree: 1, from: "root", col: 1, edgeType: "PARENT_OF", edges: { "<-ACCESSED": 2 } },
      ],
      links: [{ source: "root", target: "child", type: "PARENT_OF" }],
      nodeExtraHeight: (n) => (n.edges?.["<-ACCESSED"] ? HIDDEN_EDGE_ROW_HEIGHT : 0),
    });
    assert.equal(layout.center?.height, CENTER_HEIGHT + HIDDEN_EDGE_ROW_HEIGHT);
    assert.equal(layout.lanes[0]?.nodes[0]?.height, NODE_HEIGHT + HIDDEN_EDGE_ROW_HEIGHT);
  });
});


