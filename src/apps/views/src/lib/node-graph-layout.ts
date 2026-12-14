import type { GraphLink } from "./node-graph-filter";

export const DEFAULT_GROUP_LIMIT = 5;
export const DEFAULT_MAX_NODES = 50;
export const CENTER_WIDTH = 204;
export const CENTER_HEIGHT = 64;
export const LANE_WIDTH = 236;
export const NODE_WIDTH = 212;
export const NODE_HEIGHT = 50;
export const LANE_PAD_X = 12;
export const LANE_HEADER_HEIGHT = 36;
export const LANE_PAD_BOTTOM = 10;
export const NODE_GAP = 8;
export const LANE_GAP = 16;
export const COL_GAP = 152;
export const EDGE_ANCHOR_INSET = 12;
export const EDGE_ANCHOR_STEP = 22;

export interface LayoutNodeInput {
  ref_id: string;
  node_type: string;
  name: string;
  degree: number;
  from?: string;
  col: number;
  edgeType?: string;
}

export interface PositionedNode {
  ref_id: string;
  node_type: string;
  name: string;
  degree: number;
  from?: string;
  col: number;
  edgeType?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PositionedLane {
  /** React Flow node id for the swimlane container. */
  id: string;
  /** Stable key for collapse/pagination state. */
  groupKey: string;
  col: number;
  parentId: string;
  parentIds: string[];
  edgeType: string;
  side: "incoming" | "outgoing";
  x: number;
  y: number;
  width: number;
  height: number;
  totalCount: number;
  shownCount: number;
  hiddenCount: number;
  collapsed: boolean;
  scrollable: boolean;
  nodes: PositionedNode[];
}

export interface TrunkEdge {
  id: string;
  /** True directed source (swimlane id for incoming, parent node id for outgoing). */
  source: string;
  /** True directed target (parent node id for incoming, swimlane id for outgoing). */
  target: string;
  /** React Flow handle on source side. */
  sourceHandle: "left" | "right";
  /** React Flow handle on target side. */
  targetHandle: "left" | "right";
  /** Vertical offset (px) from the source handle centre so parallel edges stay distinct. */
  sourceOffsetY: number;
  /** Vertical offset (px) from the target handle centre so arrowheads never overlap. */
  targetOffsetY: number;
  edgeType: string;
  side: "incoming" | "outgoing";
  count: number;
}

export interface SwimlaneLayout {
  center: PositionedNode | null;
  lanes: PositionedLane[];
  nodePositions: Map<string, PositionedNode>;
  trunkEdges: TrunkEdge[];
  crossEdges: GraphLink[];
}

/**
 * Column index for a newly discovered neighbor of a node at `fromCol`.
 * Incoming (`reverse`, e.g. parent -> node) always moves one column left (`fromCol - 1`);
 * outgoing (`forward`, e.g. node -> child) always moves one column right (`fromCol + 1`).
 */
export function columnForNeighbor(fromCol: number, direction: "forward" | "reverse"): number {
  return direction === "reverse" ? fromCol - 1 : fromCol + 1;
}

/** Left X coordinate of a column's swimlanes. */
export function columnX(col: number): number {
  if (col === 0) return (CENTER_WIDTH - LANE_WIDTH) / 2;
  if (col > 0) return CENTER_WIDTH + COL_GAP + (col - 1) * (LANE_WIDTH + COL_GAP);
  return -(COL_GAP + LANE_WIDTH) + (col + 1) * (LANE_WIDTH + COL_GAP);
}

function compareEdgeTypes(a: string, b: string, countA: number, countB: number): number {
  if (a === "PARENT_OF" && b !== "PARENT_OF") return -1;
  if (b === "PARENT_OF" && a !== "PARENT_OF") return 1;
  if (countB !== countA) return countB - countA;
  return a.localeCompare(b);
}

/**
 * Distribute vertical anchor offsets on each `(nodeId, handle)` endpoint shared by
 * multiple trunk edges, ordered top-to-bottom by the opposite endpoint's vertical
 * centre so curves do not cross and arrowheads at the target border stay distinct.
 */
function assignTrunkAnchorOffsets(
  trunkEdges: TrunkEdge[],
  bounds: ReadonlyMap<string, { y: number; height: number }>,
): void {
  const spread = (side: "source" | "target") => {
    const groups = new Map<string, TrunkEdge[]>();
    for (const edge of trunkEdges) {
      const nodeId = side === "source" ? edge.source : edge.target;
      const handle = side === "source" ? edge.sourceHandle : edge.targetHandle;
      const key = `${nodeId}:${handle}`;
      let list = groups.get(key);
      if (!list) groups.set(key, (list = []));
      list.push(edge);
    }

    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      const nodeId = side === "source" ? group[0]!.source : group[0]!.target;
      const box = bounds.get(nodeId);
      const height = box?.height ?? CENTER_HEIGHT;
      const inset = Math.min(EDGE_ANCHOR_INSET, height * 0.22);
      const maxSpan = Math.max(0, height - inset * 2);
      const span = Math.min(maxSpan, (group.length - 1) * EDGE_ANCHOR_STEP);

      const ordered = [...group].sort((a, b) => {
        const otherA = bounds.get(side === "source" ? a.target : a.source);
        const otherB = bounds.get(side === "source" ? b.target : b.source);
        const cyA = otherA ? otherA.y + otherA.height / 2 : 0;
        const cyB = otherB ? otherB.y + otherB.height / 2 : 0;
        if (cyA !== cyB) return cyA - cyB;
        return a.id.localeCompare(b.id);
      });

      ordered.forEach((edge, idx) => {
        const offset = -span / 2 + (idx * span) / (ordered.length - 1);
        if (side === "source") edge.sourceOffsetY = offset;
        else edge.targetOffsetY = offset;
      });
    }
  };

  spread("source");
  spread("target");
}

/**
 * Compute deterministic edge-grouped swimlane columns around `rootId`:
 * incoming/parents to the left (`col < 0`), selected node at centre (`col === 0`),
 * outgoing/children to the right (`col > 0`).
 */
export function layoutSwimlanes(opts: {
  rootId: string;
  nodes: Iterable<LayoutNodeInput>;
  links: Iterable<GraphLink>;
  collapsedGroups?: ReadonlySet<string>;
  expandedNodes?: ReadonlySet<string>;
  defaultLimit?: number;
}): SwimlaneLayout {
  const {
    rootId,
    nodes,
    links,
    collapsedGroups = new Set<string>(),
    defaultLimit = DEFAULT_GROUP_LIMIT,
  } = opts;

  const nodePositions = new Map<string, PositionedNode>();
  const nodeLane = new Map<string, string>();
  const lanes: PositionedLane[] = [];
  const trunkEdges: TrunkEdge[] = [];

  const nodeById = new Map<string, LayoutNodeInput>();
  for (const n of nodes) nodeById.set(n.ref_id, n);

  const rootInput = nodeById.get(rootId);
  const depthById = new Map<string, number>();
  if (rootInput) depthById.set(rootId, 0);

  const depthOf = (id: string, visiting = new Set<string>()): number => {
    const cached = depthById.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return Infinity;
    const n = nodeById.get(id);
    if (!n) return Infinity;
    visiting.add(id);
    const parentId = n.from ?? rootId;
    const pd = parentId === id ? Infinity : depthOf(parentId, visiting);
    const d = Number.isFinite(pd) ? pd + 1 : Infinity;
    depthById.set(id, d);
    return d;
  };

  const byDepth = new Map<number, LayoutNodeInput[]>();
  for (const n of nodeById.values()) {
    if (n.ref_id === rootId) continue;
    const d = depthOf(n.ref_id);
    if (!Number.isFinite(d)) continue;
    let bucket = byDepth.get(d);
    if (!bucket) byDepth.set(d, (bucket = []));
    bucket.push(n);
  }

  interface LaneSpec {
    groupKey: string;
    col: number;
    parentId: string;
    parentIds: string[];
    edgeType: string;
    side: "incoming" | "outgoing";
    totalCount: number;
    visibleItems: LayoutNodeInput[];
    hiddenCount: number;
    collapsed: boolean;
    scrollable: boolean;
    height: number;
  }

  // Phase 1: resolve visibility (collapse / scrolling) in from-tree depth order
  // so hiding a swimlane also hides any lanes expanded from its nodes, regardless of column.
  const visibleNodeIds = new Set<string>(rootInput ? [rootId] : []);
  const specsByCol = new Map<number, LaneSpec[]>();
  const sortedDepths = [...byDepth.keys()].sort((a, b) => a - b);

  for (const d of sortedDepths) {
    const depthNodes = byDepth.get(d)!.filter((n) => visibleNodeIds.has(n.from ?? rootId));
    if (!depthNodes.length) continue;

    // Group by (col, side, edgeType) so items of the same edge type in a column
    // share one scrollable swimlane box instead of stacking separate 1-item boxes per parent.
    const groups = new Map<string, { col: number; side: "incoming" | "outgoing"; parentIds: Set<string>; edgeType: string; items: LayoutNodeInput[] }>();
    for (const n of depthNodes) {
      const parentId = n.from ?? rootId;
      const parentCol = parentId === rootId ? 0 : (nodeById.get(parentId)?.col ?? 0);
      const side: "incoming" | "outgoing" = n.col < parentCol ? "incoming" : "outgoing";
      const edgeType = n.edgeType ?? "RELATED";
      const key = `${n.col}:${side}:${edgeType}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { col: n.col, side, parentIds: new Set(), edgeType, items: [] }));
      g.parentIds.add(parentId);
      g.items.push(n);
    }

    for (const [groupKey, g] of groups) {
      const sortedItems = [...g.items].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
      const parentIds = [...g.parentIds];
      const collapsed = collapsedGroups.has(groupKey);
      const visibleItems = collapsed ? [] : sortedItems;
      for (const item of visibleItems) visibleNodeIds.add(item.ref_id);

      const hiddenCount = collapsed ? sortedItems.length : 0;
      const scrollable = !collapsed && sortedItems.length > defaultLimit;
      const visibleRows = Math.min(visibleItems.length, defaultLimit);
      const height = collapsed
        ? LANE_HEADER_HEIGHT
        : LANE_HEADER_HEIGHT +
          visibleRows * NODE_HEIGHT +
          Math.max(0, visibleRows - 1) * NODE_GAP +
          LANE_PAD_BOTTOM;

      let colSpecs = specsByCol.get(g.col);
      if (!colSpecs) specsByCol.set(g.col, (colSpecs = []));
      colSpecs.push({
        groupKey,
        col: g.col,
        parentId: parentIds[0] ?? rootId,
        parentIds,
        edgeType: g.edgeType,
        side: g.side,
        totalCount: sortedItems.length,
        visibleItems,
        hiddenCount,
        collapsed,
        scrollable,
        height,
      });
    }
  }

  // Primary edges already represented by a swimlane trunk (so we don't duplicate them as cross-edges).
  const primaryEdges = new Set<string>();

  // Phase 2: position the centre node and each column's swimlanes.
  let center: PositionedNode | null = null;
  const col0Specs = specsByCol.get(0) ?? [];
  if (rootInput) {
    const col0LanesHeight =
      col0Specs.reduce((sum, l) => sum + l.height, 0) + Math.max(0, col0Specs.length - 1) * LANE_GAP;
    const totalCol0Height = col0Specs.length > 0 ? CENTER_HEIGHT + LANE_GAP + col0LanesHeight : CENTER_HEIGHT;
    center = {
      ...rootInput,
      col: 0,
      x: 0,
      y: -totalCol0Height / 2,
      width: CENTER_WIDTH,
      height: CENTER_HEIGHT,
    };
    nodePositions.set(rootInput.ref_id, center);
  }

  const negCols = [...specsByCol.keys()].filter((c) => c < 0).sort((a, b) => b - a);
  const posCols = [...specsByCol.keys()].filter((c) => c > 0).sort((a, b) => a - b);
  const sortedCols = [...negCols, ...posCols, ...(col0Specs.length > 0 ? [0] : [])];

  for (const col of sortedCols) {
    const specs = specsByCol.get(col);
    if (!specs?.length) continue;

    const orderedSpecs = [...specs].sort((a, b) => {
      // Order swimlanes by their parent's Y position first when parents are positioned
      // so trunk wires between adjacent columns don't cross.
      if (a.parentId !== b.parentId) {
        const aParent = nodePositions.get(a.parentId);
        const bParent = nodePositions.get(b.parentId);
        if (aParent && bParent && aParent.y !== bParent.y) return aParent.y - bParent.y;
      }
      const byEdge = compareEdgeTypes(a.edgeType, b.edgeType, a.totalCount, b.totalCount);
      if (byEdge !== 0) return byEdge;
      return a.parentId.localeCompare(b.parentId);
    });

    const totalColHeight =
      orderedSpecs.reduce((sum, l) => sum + l.height, 0) + Math.max(0, orderedSpecs.length - 1) * LANE_GAP;
    const x = columnX(col);
    let y = col === 0 && center ? center.y + CENTER_HEIGHT + LANE_GAP : -totalColHeight / 2;

    for (const spec of orderedSpecs) {
      const laneId = `lane:${spec.groupKey}`;
      const placedInLane: PositionedNode[] = [];

      spec.visibleItems.forEach((item, idx) => {
        const ny = y + LANE_HEADER_HEIGHT + idx * (NODE_HEIGHT + NODE_GAP);
        const pos: PositionedNode = {
          ...item,
          x: x + LANE_PAD_X,
          y: ny,
          width: NODE_WIDTH,
          height: NODE_HEIGHT,
        };
        placedInLane.push(pos);
        nodePositions.set(item.ref_id, pos);
        nodeLane.set(item.ref_id, laneId);
        const itemParent = item.from ?? rootId;
        primaryEdges.add(`${itemParent}|${spec.edgeType}|${item.ref_id}`);
        primaryEdges.add(`${item.ref_id}|${spec.edgeType}|${itemParent}`);
      });

      lanes.push({
        id: laneId,
        groupKey: spec.groupKey,
        col,
        parentId: spec.parentId,
        parentIds: spec.parentIds,
        edgeType: spec.edgeType,
        side: spec.side,
        x,
        y,
        width: LANE_WIDTH,
        height: spec.height,
        totalCount: spec.totalCount,
        shownCount: placedInLane.length,
        hiddenCount: spec.hiddenCount,
        collapsed: spec.collapsed,
        scrollable: spec.scrollable,
        nodes: placedInLane,
      });

      y += spec.height + LANE_GAP;
    }
  }

  // Trunk wires connect each swimlane to each distinct parent anchor (centre node or parent lane).
  for (const lane of lanes) {
    const anchors = new Set<string>();
    for (const pid of lane.parentIds) {
      anchors.add(nodeLane.get(pid) ?? pid);
    }
    for (const anchor of anchors) {
      if (anchor === lane.id) continue;
      const edgeId = anchors.size === 1 ? `trunk:${lane.id}` : `trunk:${lane.id}:${anchor}`;
      if (lane.side === "incoming") {
        trunkEdges.push({
          id: edgeId,
          source: lane.id,
          target: anchor,
          sourceHandle: "right",
          targetHandle: "left",
          sourceOffsetY: 0,
          targetOffsetY: 0,
          edgeType: lane.edgeType,
          side: lane.side,
          count: lane.totalCount,
        });
      } else {
        trunkEdges.push({
          id: edgeId,
          source: anchor,
          target: lane.id,
          sourceHandle: "right",
          targetHandle: "left",
          sourceOffsetY: 0,
          targetOffsetY: 0,
          edgeType: lane.edgeType,
          side: lane.side,
          count: lane.totalCount,
        });
      }
    }
  }

  // Spread vertical anchor offsets wherever multiple trunk edges share a node handle
  // so curves do not cross and each edge's arrowhead stays clearly visible.
  const flowBounds = new Map<string, { y: number; height: number }>();
  if (center) flowBounds.set(center.ref_id, { y: center.y, height: center.height });
  for (const lane of lanes) flowBounds.set(lane.id, { y: lane.y, height: lane.height });
  assignTrunkAnchorOffsets(trunkEdges, flowBounds);

  // Secondary/cross edges between two currently visible nodes that aren't already drawn by a trunk wire.
  const crossEdges: GraphLink[] = [];
  for (const link of links) {
    if (!nodePositions.has(link.source) || !nodePositions.has(link.target)) continue;
    const key = `${link.source}|${link.type}|${link.target}`;
    if (primaryEdges.has(key)) continue;
    crossEdges.push(link);
  }

  return { center, lanes, nodePositions, trunkEdges, crossEdges };
}

export interface NeighborRecord {
  ref_id: string;
  node_type: string;
  name: string;
  edge_type: string;
  direction: "forward" | "reverse";
  edges?: Record<string, number>;
}

export interface ExpandedNeighborhood {
  placed: Map<string, LayoutNodeInput>;
  links: Map<string, GraphLink>;
  expanded: Set<string>;
  /** True when the BFS stopped because `maxNodes` was reached with more neighbours left. */
  limitReached: boolean;
}

const BFS_CONCURRENCY = 4;
export const ROOT_NEIGHBOR_FETCH_CAP = 50;
const ROOT_EDGE_GROUP_CONCURRENCY = 6;

export interface EdgeGroupCount {
  edgeType: string;
  direction: "forward" | "reverse";
  count: number;
}

/**
 * Parse a node's `edges` count map (`{ TYPE: n, "<-TYPE": m }`) into directional
 * edge groups, ordered with `PARENT_OF` first so parent and child links are never
 * crowded out by high-volume edge types.
 */
export function edgeGroupsFromCounts(
  edges: Record<string, number> | undefined,
  onlyEdgeTypes?: string[],
): EdgeGroupCount[] {
  const only = onlyEdgeTypes?.length ? new Set(onlyEdgeTypes) : null;
  const groups: EdgeGroupCount[] = [];
  for (const [key, count] of Object.entries(edges ?? {})) {
    if (!count || count <= 0) continue;
    const reverse = key.startsWith("<-");
    const edgeType = reverse ? key.slice(2) : key;
    if (!edgeType || (only && !only.has(edgeType))) continue;
    groups.push({ edgeType, direction: reverse ? "reverse" : "forward", count });
  }
  groups.sort((a, b) => {
    const byEdge = compareEdgeTypes(a.edgeType, b.edgeType, a.count, b.count);
    if (byEdge !== 0) return byEdge;
    if (a.direction !== b.direction) return a.direction === "reverse" ? -1 : 1;
    return 0;
  });
  return groups;
}

/**
 * Fetch the focused (root) node's direct neighbours across all of its edge types
 * and directions. Small nodes use a single call; hub nodes whose total degree
 * reaches the backend's per-call cap fetch each `(edgeType, direction)` group
 * separately so parent, child, and lower-volume edge types are always shown.
 */
export async function fetchAllEdgeTypeNeighbors(opts: {
  edges: Record<string, number> | undefined;
  onlyEdgeTypes?: string[];
  fetch: (filter: { edgeTypes?: string[]; direction?: "forward" | "reverse" }) => Promise<NeighborRecord[]>;
  singleFetchCap?: number;
  concurrency?: number;
}): Promise<NeighborRecord[]> {
  const { edges, onlyEdgeTypes, fetch, singleFetchCap = ROOT_NEIGHBOR_FETCH_CAP, concurrency = ROOT_EDGE_GROUP_CONCURRENCY } = opts;
  const groups = edgeGroupsFromCounts(edges, onlyEdgeTypes);
  const total = groups.reduce((sum, g) => sum + g.count, 0);
  if (groups.length <= 1 || total < singleFetchCap) {
    return fetch({ edgeTypes: onlyEdgeTypes });
  }

  const out: NeighborRecord[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < groups.length; i += concurrency) {
    const batch = groups.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map((g) => fetch({ edgeTypes: [g.edgeType], direction: g.direction })),
    );
    for (const rows of results) {
      for (const n of rows) {
        const key = `${n.ref_id}|${n.edge_type}|${n.direction}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(n);
      }
    }
  }
  return out;
}

/**
 * Breadth-first multi-layer neighbourhood expansion around `root`, placing
 * layers outward (`col ± 1`) until either no more connected nodes remain,
 * `maxLayers` hops have been traversed, or `maxNodes` (default 50) nodes
 * are placed. All direct neighbours of `root` are always kept so parent,
 * child, and other edge types are never dropped behind a high-volume edge type.
 */
export async function expandNeighborhood(opts: {
  root: LayoutNodeInput;
  fetchNeighbors: (id: string) => Promise<NeighborRecord[]>;
  degreeOf: (edges: Record<string, number> | undefined) => number;
  maxNodes?: number;
  maxLayers?: number;
  hiddenTypes?: ReadonlySet<string>;
  isAlive?: () => boolean;
}): Promise<ExpandedNeighborhood> {
  const {
    root,
    fetchNeighbors,
    degreeOf,
    maxNodes = DEFAULT_MAX_NODES,
    maxLayers = Infinity,
    hiddenTypes,
    isAlive = () => true,
  } = opts;

  const placed = new Map<string, LayoutNodeInput>([[root.ref_id, { ...root, col: 0 }]]);
  const links = new Map<string, GraphLink>();
  const expanded = new Set<string>();
  const knownDegree = new Map<string, number>();
  let limitReached = false;

  const addLink = (source: string, type: string, target: string) => {
    const key = `${source}|${type}|${target}`;
    if (links.has(key)) return;
    links.set(key, { source, target, type });
    knownDegree.set(source, (knownDegree.get(source) ?? 0) + 1);
    knownDegree.set(target, (knownDegree.get(target) ?? 0) + 1);
  };

  let frontier: string[] = [root.ref_id];
  let layer = 0;

  while (frontier.length > 0 && layer < maxLayers && isAlive()) {
    layer++;
    const toFetch = frontier.filter((id) => {
      const p = placed.get(id);
      if (!p) return false;
      if (id !== root.ref_id && hiddenTypes?.has(p.node_type)) return false;
      if (id !== root.ref_id && p.degree <= (knownDegree.get(id) ?? 0)) return false;
      return true;
    });
    if (!toFetch.length) break;

    const nextFrontier: string[] = [];

    for (let i = 0; i < toFetch.length; i += BFS_CONCURRENCY) {
      if (!isAlive()) break;
      const batch = toFetch.slice(i, i + BFS_CONCURRENCY);
      const results = await Promise.all(batch.map(async (id) => ({ id, around: await fetchNeighbors(id) })));
      if (!isAlive()) break;

      for (const { id, around } of results) {
        const from = placed.get(id);
        if (!from) continue;
        let droppedAny = false;

        for (const n of around) {
          if (placed.has(n.ref_id)) {
            const [source, target] = n.direction === "forward" ? [id, n.ref_id] : [n.ref_id, id];
            addLink(source, n.edge_type, target);
            continue;
          }
          if (hiddenTypes?.has(n.node_type)) continue;
          if (id !== root.ref_id && placed.size >= maxNodes) {
            droppedAny = true;
            limitReached = true;
            continue;
          }
          placed.set(n.ref_id, {
            ref_id: n.ref_id,
            node_type: n.node_type,
            name: n.name,
            degree: degreeOf(n.edges),
            from: id,
            col: columnForNeighbor(from.col, n.direction),
            edgeType: n.edge_type,
          });
          const [source, target] = n.direction === "forward" ? [id, n.ref_id] : [n.ref_id, id];
          addLink(source, n.edge_type, target);
          nextFrontier.push(n.ref_id);
        }

        if (!droppedAny) expanded.add(id);
      }

      if (placed.size >= maxNodes) break;
    }

    if (placed.size >= maxNodes) {
      if (nextFrontier.some((id) => (placed.get(id)?.degree ?? 0) > (knownDegree.get(id) ?? 0))) {
        limitReached = true;
      }
      break;
    }

    nextFrontier.sort((a, b) => {
      const aParent = placed.get(a)?.edgeType === "PARENT_OF" ? 0 : 1;
      const bParent = placed.get(b)?.edgeType === "PARENT_OF" ? 0 : 1;
      return aParent - bParent;
    });
    frontier = nextFrontier;
  }

  return { placed, links, expanded, limitReached };
}
