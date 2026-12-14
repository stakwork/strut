import type { GraphLink } from "./node-graph-filter";

export const DEFAULT_GROUP_LIMIT = 5;
export const DEFAULT_MAX_NODES = 50;
export const DEFAULT_MIN_LAYERS = 2;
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

export interface EdgeArrowBadge {
  x: number;
  y: number;
  /** Angle in degrees (0 = right, 90 = down, -90 = up, 180 = left) along source -> target. */
  angle: number;
}

const EDGE_BADGE_RADIUS = 10;
const EDGE_BADGE_GAP = 6;
const EDGE_PILL_HALF_HEIGHT = 11;

function pillHalfWidth(label: string): number {
  if (!label) return 0;
  return Math.min(120, Math.max(40, label.length * 6.5 + 16)) / 2;
}

function clearsLabelPill(x: number, y: number, lx: number, ly: number, halfW: number, halfH: number): boolean {
  if (halfW <= 0) return true;
  const qx = Math.max(0, Math.abs(x - lx) - halfW);
  const qy = Math.max(0, Math.abs(y - ly) - halfH);
  return Math.hypot(qx, qy) >= EDGE_BADGE_RADIUS + EDGE_BADGE_GAP;
}

/**
 * Sample a cubic Bezier SVG path (`M x0,y0 C cx1,cy1 cx2,cy2 x1,y1`) to place a
 * circular directional arrow badge on the curve above the word label pill, aligned
 * with the curve's tangent in the source -> target direction.
 */
export function edgeArrowBadgeOnCubicBezier(
  path: string,
  lx: number,
  ly: number,
  label = "",
): EdgeArrowBadge | null {
  const m = path.match(
    /^M\s*([-\d.eE]+)[,\s]+([-\d.eE]+)\s*C\s*([-\d.eE]+)[,\s]+([-\d.eE]+)[,\s]+([-\d.eE]+)[,\s]+([-\d.eE]+)[,\s]+([-\d.eE]+)[,\s]+([-\d.eE]+)/,
  );
  if (!m) return null;
  const [x0, y0, cx1, cy1, cx2, cy2, x1, y1] = m.slice(1, 9).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (![x0, y0, cx1, cy1, cx2, cy2, x1, y1].every(Number.isFinite)) return null;

  const evalAt = (t: number) => {
    const u = 1 - t;
    const x = u * u * u * x0 + 3 * u * u * t * cx1 + 3 * u * t * t * cx2 + t * t * t * x1;
    const y = u * u * u * y0 + 3 * u * u * t * cy1 + 3 * u * t * t * cy2 + t * t * t * y1;
    const dx = 3 * u * u * (cx1 - x0) + 6 * u * t * (cx2 - cx1) + 3 * t * t * (x1 - cx2);
    const dy = 3 * u * u * (cy1 - y0) + 6 * u * t * (cy2 - cy1) + 3 * t * t * (y1 - cy2);
    return { x, y, dx, dy };
  };

  const halfW = pillHalfWidth(label);
  if (halfW <= 0) {
    const mid = evalAt(0.5);
    return { x: mid.x, y: mid.y, angle: (Math.atan2(mid.dy, mid.dx) * 180) / Math.PI };
  }

  // Step toward whichever end lies above the label (smaller y); for nearly flat edges, step toward target.
  const dir = y0 < y1 - 4 ? -1 : 1;
  let chosen = evalAt(dir < 0 ? 0.16 : 0.84);
  for (let i = 1; i <= 34; i++) {
    const t = 0.5 + dir * i * 0.01;
    const pt = evalAt(t);
    if (clearsLabelPill(pt.x, pt.y, lx, ly, halfW, EDGE_PILL_HALF_HEIGHT)) {
      chosen = pt;
      break;
    }
  }
  return { x: chosen.x, y: chosen.y, angle: (Math.atan2(chosen.dy, chosen.dx) * 180) / Math.PI };
}

/**
 * Place a circular directional arrow badge along a straight edge segment (`from` -> `to`)
 * above the word label pill (or toward target on flat edges), aligned with the edge direction.
 */
export function edgeArrowBadgeOnLine(
  from: { x: number; y: number },
  to: { x: number; y: number },
  lx: number,
  ly: number,
  label = "",
): EdgeArrowBadge {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  const halfW = pillHalfWidth(label);
  if (halfW <= 0) return { x: lx, y: ly, angle };

  const dir = from.y < to.y - 4 ? -1 : 1;
  let chosenX = from.x + dx * (dir < 0 ? 0.18 : 0.82);
  let chosenY = from.y + dy * (dir < 0 ? 0.18 : 0.82);
  for (let i = 1; i <= 32; i++) {
    const t = 0.5 + dir * i * 0.01;
    const x = from.x + dx * t;
    const y = from.y + dy * t;
    if (clearsLabelPill(x, y, lx, ly, halfW, EDGE_PILL_HALF_HEIGHT)) {
      chosenX = x;
      chosenY = y;
      break;
    }
  }
  return { x: chosenX, y: chosenY, angle };
}

export interface LayoutNodeInput {
  ref_id: string;
  node_type: string;
  name: string;
  degree: number;
  edges?: Record<string, number>;
  from?: string;
  col: number;
  edgeType?: string;
}

export interface PositionedNode {
  ref_id: string;
  node_type: string;
  name: string;
  degree: number;
  edges?: Record<string, number>;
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
  /** Optional node type to prioritize first in lane ordering and inside scrollable boxes. */
  priorityNodeType?: string;
}): SwimlaneLayout {
  const {
    rootId,
    nodes,
    links,
    collapsedGroups = new Set<string>(),
    defaultLimit = DEFAULT_GROUP_LIMIT,
    priorityNodeType,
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
    hasPriority: boolean;
    height: number;
  }

  // Phase 1: resolve visibility (collapse / scrolling) in from-tree depth order
  // so hiding a swimlane also hides any lanes expanded from its nodes, regardless of column.
  // Group by (col, side, edgeType) across depths so items of the same edge type in a column
  // always share one scrollable swimlane box instead of colliding or stacking per parent.
  const visibleNodeIds = new Set<string>(rootInput ? [rootId] : []);
  const groupsByKey = new Map<
    string,
    { col: number; side: "incoming" | "outgoing"; parentIds: Set<string>; edgeType: string; items: LayoutNodeInput[] }
  >();
  const sortedDepths = [...byDepth.keys()].sort((a, b) => a - b);

  for (const d of sortedDepths) {
    const depthNodes = byDepth.get(d)!.filter((n) => visibleNodeIds.has(n.from ?? rootId));
    if (!depthNodes.length) continue;

    for (const n of depthNodes) {
      const parentId = n.from ?? rootId;
      const parentCol = parentId === rootId ? 0 : (nodeById.get(parentId)?.col ?? 0);
      const side: "incoming" | "outgoing" = n.col < parentCol ? "incoming" : "outgoing";
      const edgeType = n.edgeType ?? "RELATED";
      const key = `${n.col}:${side}:${edgeType}`;
      let g = groupsByKey.get(key);
      if (!g) groupsByKey.set(key, (g = { col: n.col, side, parentIds: new Set(), edgeType, items: [] }));
      g.parentIds.add(parentId);
      g.items.push(n);
      if (!collapsedGroups.has(key)) visibleNodeIds.add(n.ref_id);
    }
  }

  const specsByCol = new Map<number, LaneSpec[]>();
  for (const [groupKey, g] of groupsByKey) {
    const sortedItems = [...g.items].sort((a, b) => {
      if (priorityNodeType) {
        const aPrio = a.node_type === priorityNodeType ? 0 : 1;
        const bPrio = b.node_type === priorityNodeType ? 0 : 1;
        if (aPrio !== bPrio) return aPrio - bPrio;
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    const parentIds = [...g.parentIds];
    const collapsed = collapsedGroups.has(groupKey);
    const visibleItems = collapsed ? [] : sortedItems;

    const hiddenCount = collapsed ? sortedItems.length : 0;
    const scrollable = !collapsed && sortedItems.length > defaultLimit;
    const hasPriority = !!priorityNodeType && sortedItems.some((item) => item.node_type === priorityNodeType);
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
      hasPriority,
      height,
    });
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
      if (a.hasPriority !== b.hasPriority) return a.hasPriority ? -1 : 1;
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

function compareNeighbors(a: NeighborRecord, b: NeighborRecord, priorityNodeType?: string): number {
  if (priorityNodeType) {
    const aSame = a.node_type === priorityNodeType ? 0 : 1;
    const bSame = b.node_type === priorityNodeType ? 0 : 1;
    if (aSame !== bSame) return aSame - bSame;
  }
  const aParent = a.edge_type === "PARENT_OF" ? 0 : 1;
  const bParent = b.edge_type === "PARENT_OF" ? 0 : 1;
  if (aParent !== bParent) return aParent - bParent;
  return 0;
}

/**
 * Fetch a node's direct neighbours across all of its edge types and directions.
 * Small nodes use a single call; hub nodes whose total degree reaches the backend's
 * per-call cap fetch each `(edgeType, direction)` group separately (and, when
 * `priorityNodeType` is set on a group at or above the cap, also fetch same-type
 * neighbours first) so same-type, parent, child, and lower-volume edge types are
 * never crowded out behind high-volume edges.
 */
export async function fetchAllEdgeTypeNeighbors(opts: {
  edges: Record<string, number> | undefined;
  onlyEdgeTypes?: string[];
  priorityNodeType?: string;
  fetch: (filter: { edgeTypes?: string[]; nodeTypes?: string[]; direction?: "forward" | "reverse" }) => Promise<NeighborRecord[]>;
  singleFetchCap?: number;
  concurrency?: number;
}): Promise<NeighborRecord[]> {
  const {
    edges,
    onlyEdgeTypes,
    priorityNodeType,
    fetch,
    singleFetchCap = ROOT_NEIGHBOR_FETCH_CAP,
    concurrency = ROOT_EDGE_GROUP_CONCURRENCY,
  } = opts;
  const groups = edgeGroupsFromCounts(edges, onlyEdgeTypes);
  const total = groups.reduce((sum, g) => sum + g.count, 0);

  const dedupe = (batches: NeighborRecord[][]): NeighborRecord[] => {
    const out: NeighborRecord[] = [];
    const seen = new Set<string>();
    for (const rows of batches) {
      for (const n of rows) {
        const key = `${n.ref_id}|${n.edge_type}|${n.direction}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(n);
      }
    }
    return out;
  };

  if (groups.length <= 1 || total < singleFetchCap) {
    if (priorityNodeType && (!edges || total >= singleFetchCap)) {
      const [sameType, all] = await Promise.all([
        fetch({ edgeTypes: onlyEdgeTypes, nodeTypes: [priorityNodeType] }),
        fetch({ edgeTypes: onlyEdgeTypes }),
      ]);
      return dedupe([sameType, all]);
    }
    return fetch({ edgeTypes: onlyEdgeTypes });
  }

  const tasks: Array<{ edgeTypes?: string[]; nodeTypes?: string[]; direction?: "forward" | "reverse" }> = [];
  for (const g of groups) {
    if (priorityNodeType && g.count >= singleFetchCap) {
      tasks.push({ edgeTypes: [g.edgeType], direction: g.direction, nodeTypes: [priorityNodeType] });
    }
    tasks.push({ edgeTypes: [g.edgeType], direction: g.direction });
  }

  const batches: NeighborRecord[][] = [];
  for (let i = 0; i < tasks.length; i += concurrency) {
    const batch = tasks.slice(i, i + concurrency);
    const results = await Promise.all(batch.map((filter) => fetch(filter)));
    batches.push(...results);
  }
  return dedupe(batches);
}

/**
 * Breadth-first multi-layer neighbourhood expansion around `root`, placing
 * layers outward (`col ± 1`) until either no more connected nodes remain,
 * `maxLayers` hops have been traversed, or `maxNodes` (default 50) nodes
 * are placed. All direct neighbours of `root` are always kept, and within
 * `minLayers` (default 2, capped by `maxLayers`), neighbours of
 * `priorityNodeType` (default `root.node_type`) are prioritized and expanded
 * even when high-volume edges of other types already exceed `maxNodes`.
 *
 * Pass `initial` to expand in-place from a tapped node inside an existing graph
 * without moving already-placed nodes.
 */
export async function expandNeighborhood(opts: {
  root: LayoutNodeInput;
  fetchNeighbors: (id: string, edges?: Record<string, number>) => Promise<NeighborRecord[]>;
  degreeOf: (edges: Record<string, number> | undefined) => number;
  maxNodes?: number;
  maxLayers?: number;
  minLayers?: number;
  priorityNodeType?: string;
  hiddenTypes?: ReadonlySet<string>;
  initial?: {
    placed: ReadonlyMap<string, LayoutNodeInput>;
    links: ReadonlyMap<string, GraphLink>;
    expanded: ReadonlySet<string>;
  };
  isAlive?: () => boolean;
}): Promise<ExpandedNeighborhood> {
  const {
    root,
    fetchNeighbors,
    degreeOf,
    maxNodes = DEFAULT_MAX_NODES,
    maxLayers = Infinity,
    minLayers = Math.min(DEFAULT_MIN_LAYERS, maxLayers),
    priorityNodeType = root.node_type,
    hiddenTypes,
    initial,
    isAlive = () => true,
  } = opts;

  const placed = new Map<string, LayoutNodeInput>(initial ? initial.placed : [[root.ref_id, { ...root, col: 0 }]]);
  if (!placed.has(root.ref_id)) placed.set(root.ref_id, { ...root });
  const links = new Map<string, GraphLink>(initial ? initial.links : undefined);
  const expanded = new Set<string>(initial ? initial.expanded : undefined);
  const knownDegree = new Map<string, number>();
  let sameTypeCount = 0;
  for (const p of placed.values()) {
    if (priorityNodeType && p.node_type === priorityNodeType) sameTypeCount++;
  }
  for (const e of links.values()) {
    knownDegree.set(e.source, (knownDegree.get(e.source) ?? 0) + 1);
    knownDegree.set(e.target, (knownDegree.get(e.target) ?? 0) + 1);
  }

  const nodeBudget = initial ? placed.size + maxNodes : maxNodes;
  const sameTypeBudget = initial ? sameTypeCount + maxNodes : maxNodes;
  let limitReached = false;

  const addLink = (source: string, type: string, target: string) => {
    const key = `${source}|${type}|${target}`;
    if (links.has(key)) return;
    links.set(key, { source, target, type });
    knownDegree.set(source, (knownDegree.get(source) ?? 0) + 1);
    knownDegree.set(target, (knownDegree.get(target) ?? 0) + 1);
  };

  const canExpandSameType = (currentLayer: number) =>
    currentLayer <= minLayers && !!priorityNodeType && sameTypeCount < sameTypeBudget;

  const visitedFrontier = new Set<string>([root.ref_id]);
  let frontier: string[] = [root.ref_id];
  let layer = 0;

  while (frontier.length > 0 && layer < maxLayers && isAlive()) {
    layer++;
    const allowSameTypeOverflow = canExpandSameType(layer);
    const toFetch = frontier.filter((id) => {
      const p = placed.get(id);
      if (!p) return false;
      if (id !== root.ref_id && hiddenTypes?.has(p.node_type)) return false;
      if (id !== root.ref_id && expanded.has(id)) return false;
      if (id !== root.ref_id && p.degree <= (knownDegree.get(id) ?? 0)) return false;
      if (id !== root.ref_id && placed.size >= nodeBudget) {
        if (!allowSameTypeOverflow || p.node_type !== priorityNodeType) return false;
      }
      return true;
    });
    if (!toFetch.length) break;

    const nextFrontier: string[] = [];

    for (let i = 0; i < toFetch.length; i += BFS_CONCURRENCY) {
      if (!isAlive()) break;
      const batch = toFetch.slice(i, i + BFS_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (id) => ({ id, around: await fetchNeighbors(id, placed.get(id)?.edges) })),
      );
      if (!isAlive()) break;

      for (const { id, around } of results) {
        const from = placed.get(id);
        if (!from) continue;
        let droppedAny = false;
        const orderedAround = [...around].sort((a, b) => compareNeighbors(a, b, priorityNodeType));

        for (const n of orderedAround) {
          const [source, target] = n.direction === "forward" ? [id, n.ref_id] : [n.ref_id, id];
          if (placed.has(n.ref_id)) {
            addLink(source, n.edge_type, target);
            if (!visitedFrontier.has(n.ref_id) && !expanded.has(n.ref_id)) {
              visitedFrontier.add(n.ref_id);
              nextFrontier.push(n.ref_id);
            }
            continue;
          }
          if (hiddenTypes?.has(n.node_type)) continue;
          const isPriority = !!priorityNodeType && n.node_type === priorityNodeType;
          if (id !== root.ref_id && placed.size >= nodeBudget) {
            if (!canExpandSameType(layer) || !isPriority) {
              droppedAny = true;
              limitReached = true;
              continue;
            }
          }
          placed.set(n.ref_id, {
            ref_id: n.ref_id,
            node_type: n.node_type,
            name: n.name,
            degree: degreeOf(n.edges),
            edges: n.edges,
            from: id,
            col: columnForNeighbor(from.col, n.direction),
            edgeType: n.edge_type,
          });
          if (isPriority) sameTypeCount++;
          addLink(source, n.edge_type, target);
          if (!visitedFrontier.has(n.ref_id)) {
            visitedFrontier.add(n.ref_id);
            nextFrontier.push(n.ref_id);
          }
        }

        if (!droppedAny) expanded.add(id);
      }

      if (placed.size >= nodeBudget && !canExpandSameType(layer)) break;
    }

    if (placed.size >= nodeBudget) {
      const hasMoreUnexpanded = nextFrontier.some((id) => (placed.get(id)?.degree ?? 0) > (knownDegree.get(id) ?? 0));
      if (canExpandSameType(layer + 1)) {
        const priorityNext = nextFrontier.filter((id) => placed.get(id)?.node_type === priorityNodeType);
        if (
          nextFrontier.some(
            (id) =>
              placed.get(id)?.node_type !== priorityNodeType &&
              (placed.get(id)?.degree ?? 0) > (knownDegree.get(id) ?? 0),
          )
        ) {
          limitReached = true;
        }
        if (priorityNext.length > 0) {
          priorityNext.sort((a, b) => {
            const aParent = placed.get(a)?.edgeType === "PARENT_OF" ? 0 : 1;
            const bParent = placed.get(b)?.edgeType === "PARENT_OF" ? 0 : 1;
            return aParent - bParent;
          });
          frontier = priorityNext;
          continue;
        }
      }
      if (hasMoreUnexpanded) limitReached = true;
      break;
    }

    nextFrontier.sort((a, b) => {
      if (priorityNodeType) {
        const aSame = placed.get(a)?.node_type === priorityNodeType ? 0 : 1;
        const bSame = placed.get(b)?.node_type === priorityNodeType ? 0 : 1;
        if (aSame !== bSame) return aSame - bSame;
      }
      const aParent = placed.get(a)?.edgeType === "PARENT_OF" ? 0 : 1;
      const bParent = placed.get(b)?.edgeType === "PARENT_OF" ? 0 : 1;
      return aParent - bParent;
    });
    frontier = nextFrontier;
  }

  return { placed, links, expanded, limitReached };
}
