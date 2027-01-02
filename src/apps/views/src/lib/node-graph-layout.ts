import type { GraphLink } from "./node-graph-filter";

export const DEFAULT_GROUP_LIMIT = 5;
export const DEFAULT_MAX_NODES = 50;
export const DEFAULT_MIN_LAYERS = 2;
export const DEFAULT_MIN_LAYER_BUDGET = 25;
export const CENTER_WIDTH = 204;
export const CENTER_HEIGHT = 64;
export const LANE_WIDTH = 236;
export const NODE_WIDTH = 212;
export const NODE_HEIGHT = 50;
export const HIDDEN_EDGE_ROW_HEIGHT = 24;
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
  /** React Flow node id for the group container. */
  id: string;
  /** Stable key for collapse state. */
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
  /** True directed source React Flow id (node ref_id or group lane id). */
  source: string;
  /** True directed target React Flow id (node ref_id or group lane id). */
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

export interface NodeGraphLayout {
  center: PositionedNode | null;
  /** Multi-node group boxes (groups with 2+ nodes). */
  lanes: PositionedLane[];
  /** Standalone non-center single-node cards (groups of 1, rendered without a wrapping box). */
  nodes: PositionedNode[];
  nodePositions: Map<string, PositionedNode>;
  primaryEdges: TrunkEdge[];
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

/** Left X coordinate of a column's group boxes (standalone cards align at `columnX(col) + LANE_PAD_X`). */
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
 * Compute deterministic left-to-right column positions around `rootId`:
 * incoming/parents to the left (`col < 0`), selected node at centre (`col === 0`),
 * outgoing/children to the right (`col > 0`).
 *
 * Groups of 2+ nodes sharing `(col, side, edgeType)` are wrapped in a sized,
 * collapsible, scrollable group box (`lanes`); single-node groups render directly
 * as standalone cards (`nodes`) without a wrapping box.
 */
export function layoutGraph(opts: {
  rootId: string;
  nodes: Iterable<LayoutNodeInput>;
  links: Iterable<GraphLink>;
  collapsedGroups?: ReadonlySet<string>;
  expandedNodes?: ReadonlySet<string>;
  defaultLimit?: number;
  proposedId?: string;
  nodeExtraHeight?: (node: LayoutNodeInput) => number;
}): NodeGraphLayout {
  const {
    rootId,
    nodes,
    links,
    collapsedGroups = new Set<string>(),
    defaultLimit = DEFAULT_GROUP_LIMIT,
    proposedId,
    nodeExtraHeight,
  } = opts;
  const extraHeight = (node: LayoutNodeInput) => (nodeExtraHeight ? nodeExtraHeight(node) : 0);

  const nodePositions = new Map<string, PositionedNode>();
  const nodeToFlowId = new Map<string, string>();
  const lanes: PositionedLane[] = [];
  const positionedNodes: PositionedNode[] = [];
  const primaryEdges: TrunkEdge[] = [];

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

  interface ColumnSpec {
    isLane: boolean;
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
  // so collapsing a multi-node group also hides any descendants expanded from its nodes.
  const visibleNodeIds = new Set<string>(rootInput ? [rootId] : []);
  const specsByCol = new Map<number, ColumnSpec[]>();
  const usedGroupKeys = new Set<string>();
  const sortedDepths = [...byDepth.keys()].sort((a, b) => a - b);

  for (const d of sortedDepths) {
    const depthNodes = byDepth.get(d)!.filter((n) => visibleNodeIds.has(n.from ?? rootId));
    if (!depthNodes.length) continue;

    // Group by (col, side, edgeType) so 2+ items of the same edge type in a column
    // share one scrollable group box instead of stacking separate boxes per parent.
    const groups = new Map<
      string,
      { col: number; side: "incoming" | "outgoing"; parentIds: Set<string>; edgeType: string; items: LayoutNodeInput[] }
    >();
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

    for (const [baseKey, g] of groups) {
      const sortedItems = [...g.items].sort((a, b) => {
        if (proposedId) {
          const aProp = a.ref_id === proposedId ? 1 : 0;
          const bProp = b.ref_id === proposedId ? 1 : 0;
          if (aProp !== bProp) return bProp - aProp;
        }
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      });
      const parentIds = [...g.parentIds];
      const isLane = sortedItems.length > 1;
      let groupKey = baseKey;
      if (isLane) {
        if (usedGroupKeys.has(groupKey)) groupKey = `${baseKey}:d${d}`;
        usedGroupKeys.add(groupKey);
      }

      let collapsed = false;
      let visibleItems = sortedItems;
      let hiddenCount = 0;
      let scrollable = false;
      let height: number;

      if (isLane) {
        collapsed = collapsedGroups.has(groupKey);
        visibleItems = collapsed ? [] : sortedItems;
        for (const item of visibleItems) visibleNodeIds.add(item.ref_id);
        hiddenCount = collapsed ? sortedItems.length : 0;
        scrollable = !collapsed && sortedItems.length > defaultLimit;
        const visibleRows = Math.min(visibleItems.length, defaultLimit);
        const visibleRowsHeight = visibleItems
          .slice(0, visibleRows)
          .reduce((sum, item) => sum + NODE_HEIGHT + extraHeight(item), 0);
        height = collapsed
          ? LANE_HEADER_HEIGHT
          : LANE_HEADER_HEIGHT +
            visibleRowsHeight +
            Math.max(0, visibleRows - 1) * NODE_GAP +
            LANE_PAD_BOTTOM;
      } else {
        const single = sortedItems[0]!;
        visibleNodeIds.add(single.ref_id);
        height = NODE_HEIGHT + extraHeight(single);
      }

      let colSpecs = specsByCol.get(g.col);
      if (!colSpecs) specsByCol.set(g.col, (colSpecs = []));
      colSpecs.push({
        isLane,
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

  const primaryEdgeKeys = new Set<string>();

  // Phase 2: position the centre node and each column's group boxes and standalone cards.
  let center: PositionedNode | null = null;
  const col0Specs = specsByCol.get(0) ?? [];
  const centerHeight = rootInput ? CENTER_HEIGHT + extraHeight(rootInput) : CENTER_HEIGHT;
  if (rootInput) {
    const col0SpecsHeight =
      col0Specs.reduce((sum, s) => sum + s.height, 0) + Math.max(0, col0Specs.length - 1) * LANE_GAP;
    const totalCol0Height = col0Specs.length > 0 ? centerHeight + LANE_GAP + col0SpecsHeight : centerHeight;
    center = {
      ...rootInput,
      col: 0,
      x: 0,
      y: -totalCol0Height / 2,
      width: CENTER_WIDTH,
      height: centerHeight,
    };
    nodePositions.set(rootInput.ref_id, center);
    nodeToFlowId.set(rootInput.ref_id, rootInput.ref_id);
  }

  const negCols = [...specsByCol.keys()].filter((c) => c < 0).sort((a, b) => b - a);
  const posCols = [...specsByCol.keys()].filter((c) => c > 0).sort((a, b) => a - b);
  const sortedCols = [...negCols, ...posCols, ...(col0Specs.length > 0 ? [0] : [])];

  for (const col of sortedCols) {
    const specs = specsByCol.get(col);
    if (!specs?.length) continue;

    const orderedSpecs = [...specs].sort((a, b) => {
      // Order entries by their parent's Y position first when parents are positioned
      // so edges between adjacent columns do not cross.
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
      orderedSpecs.reduce((sum, s) => sum + s.height, 0) + Math.max(0, orderedSpecs.length - 1) * LANE_GAP;
    const x = columnX(col);
    let y = col === 0 && center ? center.y + center.height + LANE_GAP : -totalColHeight / 2;

    for (const spec of orderedSpecs) {
      if (spec.isLane) {
        const laneId = `lane:${spec.groupKey}`;
        const placedInLane: PositionedNode[] = [];
        let itemY = y + LANE_HEADER_HEIGHT;

        for (const item of spec.visibleItems) {
          const itemHeight = NODE_HEIGHT + extraHeight(item);
          const pos: PositionedNode = {
            ...item,
            x: x + LANE_PAD_X,
            y: itemY,
            width: NODE_WIDTH,
            height: itemHeight,
          };
          itemY += itemHeight + NODE_GAP;
          placedInLane.push(pos);
          nodePositions.set(item.ref_id, pos);
          nodeToFlowId.set(item.ref_id, laneId);
          const itemParent = item.from ?? rootId;
          primaryEdgeKeys.add(`${itemParent}|${spec.edgeType}|${item.ref_id}`);
          primaryEdgeKeys.add(`${item.ref_id}|${spec.edgeType}|${itemParent}`);
        }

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
      } else {
        const item = spec.visibleItems[0]!;
        const pos: PositionedNode = {
          ...item,
          x: x + LANE_PAD_X,
          y,
          width: NODE_WIDTH,
          height: spec.height,
        };
        positionedNodes.push(pos);
        nodePositions.set(item.ref_id, pos);
        nodeToFlowId.set(item.ref_id, item.ref_id);
        const itemParent = item.from ?? rootId;
        primaryEdgeKeys.add(`${itemParent}|${spec.edgeType}|${item.ref_id}`);
        primaryEdgeKeys.add(`${item.ref_id}|${spec.edgeType}|${itemParent}`);
      }

      y += spec.height + LANE_GAP;
    }
  }

  // Phase 3: primary edges connect each group box or standalone node to its parent anchor(s).
  for (const lane of lanes) {
    const anchors = new Set<string>();
    for (const pid of lane.parentIds) {
      const anchor = nodeToFlowId.get(pid);
      if (anchor) anchors.add(anchor);
    }
    for (const anchor of anchors) {
      if (anchor === lane.id) continue;
      const edgeId = anchors.size === 1 ? `trunk:${lane.id}` : `trunk:${lane.id}:${anchor}`;
      if (lane.side === "incoming") {
        primaryEdges.push({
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
        primaryEdges.push({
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

  for (const n of positionedNodes) {
    const parentId = n.from ?? rootId;
    const parent = nodePositions.get(parentId);
    const anchor = nodeToFlowId.get(parentId);
    if (!parent || !anchor || anchor === n.ref_id) continue;
    const edgeType = n.edgeType ?? "RELATED";
    const side: "incoming" | "outgoing" = n.col < parent.col ? "incoming" : "outgoing";
    const source = side === "incoming" ? n.ref_id : anchor;
    const target = side === "incoming" ? anchor : n.ref_id;
    primaryEdges.push({
      id: `trunk:${source}|${edgeType}|${target}`,
      source,
      target,
      sourceHandle: "right",
      targetHandle: "left",
      sourceOffsetY: 0,
      targetOffsetY: 0,
      edgeType,
      side,
      count: 1,
    });
  }

  // Spread vertical anchor offsets wherever multiple primary edges share a handle
  // so curves do not cross and each edge's arrowhead stays clearly visible.
  const flowBounds = new Map<string, { y: number; height: number }>();
  if (center) flowBounds.set(center.ref_id, { y: center.y, height: center.height });
  for (const lane of lanes) flowBounds.set(lane.id, { y: lane.y, height: lane.height });
  for (const n of positionedNodes) flowBounds.set(n.ref_id, { y: n.y, height: n.height });
  assignTrunkAnchorOffsets(primaryEdges, flowBounds);

  // Secondary/cross edges between two currently visible nodes that aren't already drawn by a primary edge.
  const crossEdges: GraphLink[] = [];
  for (const link of links) {
    if (!nodePositions.has(link.source) || !nodePositions.has(link.target)) continue;
    const key = `${link.source}|${link.type}|${link.target}`;
    if (primaryEdgeKeys.has(key)) continue;
    crossEdges.push(link);
  }

  return { center, lanes, nodes: positionedNodes, nodePositions, primaryEdges, crossEdges };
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
  excludeEdgeTypes?: ReadonlySet<string>,
): EdgeGroupCount[] {
  const only = onlyEdgeTypes?.length ? new Set(onlyEdgeTypes) : null;
  const groups: EdgeGroupCount[] = [];
  for (const [key, count] of Object.entries(edges ?? {})) {
    if (!count || count <= 0) continue;
    const reverse = key.startsWith("<-");
    const edgeType = reverse ? key.slice(2) : key;
    if (!edgeType || (only && !only.has(edgeType)) || excludeEdgeTypes?.has(edgeType)) continue;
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
  excludeEdgeTypes?: ReadonlySet<string>;
  fetch: (filter: { edgeTypes?: string[]; direction?: "forward" | "reverse" }) => Promise<NeighborRecord[]>;
  singleFetchCap?: number;
  concurrency?: number;
}): Promise<NeighborRecord[]> {
  const {
    edges,
    onlyEdgeTypes,
    excludeEdgeTypes,
    fetch,
    singleFetchCap = ROOT_NEIGHBOR_FETCH_CAP,
    concurrency = ROOT_EDGE_GROUP_CONCURRENCY,
  } = opts;
  const groups = edgeGroupsFromCounts(edges, onlyEdgeTypes, excludeEdgeTypes);
  if (excludeEdgeTypes?.size && edges && groups.length === 0) {
    return [];
  }
  const total = groups.reduce((sum, g) => sum + g.count, 0);
  if (groups.length <= 1 || total < singleFetchCap) {
    const filterEdgeTypes =
      excludeEdgeTypes?.size && groups.length > 0
        ? [...new Set(groups.map((g) => g.edgeType))]
        : onlyEdgeTypes;
    const rows = await fetch({ edgeTypes: filterEdgeTypes });
    return excludeEdgeTypes?.size ? rows.filter((r) => !excludeEdgeTypes.has(r.edge_type)) : rows;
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
        if (excludeEdgeTypes?.has(n.edge_type)) continue;
        const key = `${n.ref_id}|${n.edge_type}|${n.direction}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(n);
      }
    }
  }
  return out;
}

const MAX_ANCESTOR_HOPS = 20;

function hasReverseEdgeCounts(edges: Record<string, number> | undefined): boolean {
  if (!edges) return true;
  for (const [key, count] of Object.entries(edges)) {
    if (key.startsWith("<-") && count > 0) return true;
  }
  return false;
}

/**
 * Breadth-first multi-layer neighbourhood expansion around `root`, placing
 * layers outward (`col ± 1`) until either no more connected nodes remain,
 * `maxLayers` hops have been traversed, or `maxNodes` (default 50) nodes
 * are placed. All direct neighbours of `root` are always kept, and at least
 * `minLayers` (default 2, capped by `maxLayers`) are expanded even when a hub
 * root's direct neighbours already exceed `maxNodes`.
 *
 * When `maxIncomingLayers` exceeds `maxLayers` (e.g. `maxLayers: 1, maxIncomingLayers: Infinity`),
 * layers beyond `maxLayers` continue walking incoming (`reverse`) edges only up to the
 * top root(s) without pulling in outgoing siblings or descendants.
 */
export async function expandNeighborhood(opts: {
  root: LayoutNodeInput;
  fetchNeighbors: (
    id: string,
    edges?: Record<string, number>,
    direction?: "forward" | "reverse",
  ) => Promise<NeighborRecord[]>;
  degreeOf: (edges: Record<string, number> | undefined) => number;
  maxNodes?: number;
  maxLayers?: number;
  maxIncomingLayers?: number;
  minLayers?: number;
  hiddenTypes?: ReadonlySet<string>;
  isAlive?: () => boolean;
}): Promise<ExpandedNeighborhood> {
  const {
    root,
    fetchNeighbors,
    degreeOf,
    maxNodes = DEFAULT_MAX_NODES,
    maxLayers = Infinity,
    maxIncomingLayers = maxLayers,
    minLayers = Math.min(DEFAULT_MIN_LAYERS, maxLayers),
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

  const effectiveMaxLayers = Math.max(maxLayers, maxIncomingLayers);
  let frontier: string[] = [root.ref_id];
  let layer = 0;
  let layer1Size = 1;

  while (frontier.length > 0 && layer < effectiveMaxLayers && isAlive()) {
    layer++;
    const incomingOnly = layer > maxLayers;
    if (incomingOnly && layer > MAX_ANCESTOR_HOPS) break;

    const layerMaxNodes =
      layer <= minLayers
        ? Math.max(maxNodes, layer1Size + Math.min(maxNodes, DEFAULT_MIN_LAYER_BUDGET))
        : maxNodes;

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
      const results = await Promise.all(
        batch.map(async (id) => ({
          id,
          around: await fetchNeighbors(id, placed.get(id)?.edges, incomingOnly ? "reverse" : undefined),
        })),
      );
      if (!isAlive()) break;

      for (const { id, around } of results) {
        const from = placed.get(id);
        if (!from) continue;
        let droppedAny = false;

        for (const n of around) {
          if (incomingOnly && n.direction !== "reverse") {
            if (placed.has(n.ref_id)) {
              addLink(id, n.edge_type, n.ref_id);
            } else {
              droppedAny = true;
            }
            continue;
          }
          if (placed.has(n.ref_id)) {
            const [source, target] = n.direction === "forward" ? [id, n.ref_id] : [n.ref_id, id];
            addLink(source, n.edge_type, target);
            continue;
          }
          if (hiddenTypes?.has(n.node_type)) continue;
          if (!incomingOnly && id !== root.ref_id && placed.size >= layerMaxNodes) {
            droppedAny = true;
            limitReached = true;
            continue;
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
          const [source, target] = n.direction === "forward" ? [id, n.ref_id] : [n.ref_id, id];
          addLink(source, n.edge_type, target);
          if (layer < maxLayers || (n.direction === "reverse" && layer < maxIncomingLayers)) {
            nextFrontier.push(n.ref_id);
          }
        }

        if (!droppedAny && (!incomingOnly || from.degree <= (knownDegree.get(id) ?? 0))) {
          expanded.add(id);
        }
      }

      if (!incomingOnly && layer > 1 && placed.size >= layerMaxNodes) break;
    }

    if (layer === 1) layer1Size = placed.size;

    if (!incomingOnly && layer >= minLayers && placed.size >= maxNodes) {
      if (maxIncomingLayers > maxLayers && layer < maxIncomingLayers) {
        frontier = nextFrontier.filter((id) => (placed.get(id)?.col ?? 0) < 0);
        continue;
      }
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

export interface MergedExpansion {
  placed: Map<string, LayoutNodeInput>;
  links: Map<string, GraphLink>;
  addedNodeIds: Set<string>;
  addedLinkKeys: Set<string>;
}

/**
 * Merge `nodeId`'s fetched neighbours into a copy of `(placed, links)`,
 * placing newly discovered nodes one column left (incoming) or right (outgoing)
 * of `nodeId`. Used both for temporary hover previews and for committing
 * linked nodes and edges when a node is tapped/clicked or expanded.
 */
export function mergeNeighborExpansion(opts: {
  nodeId: string;
  around: readonly NeighborRecord[];
  placed: ReadonlyMap<string, LayoutNodeInput>;
  links: ReadonlyMap<string, GraphLink>;
  degreeOf: (edges: Record<string, number> | undefined) => number;
}): MergedExpansion {
  const { nodeId, around, placed, links, degreeOf } = opts;
  const nextPlaced = new Map(placed);
  const nextLinks = new Map(links);
  const addedNodeIds = new Set<string>();
  const addedLinkKeys = new Set<string>();
  const from = nextPlaced.get(nodeId);
  if (!from) return { placed: nextPlaced, links: nextLinks, addedNodeIds, addedLinkKeys };

  for (const n of around) {
    if (!nextPlaced.has(n.ref_id)) {
      nextPlaced.set(n.ref_id, {
        ref_id: n.ref_id,
        node_type: n.node_type,
        name: n.name,
        degree: degreeOf(n.edges),
        edges: n.edges,
        from: nodeId,
        col: columnForNeighbor(from.col, n.direction),
        edgeType: n.edge_type,
      });
      addedNodeIds.add(n.ref_id);
    }
    const [source, target] = n.direction === "forward" ? [nodeId, n.ref_id] : [n.ref_id, nodeId];
    const key = `${source}|${n.edge_type}|${target}`;
    if (!nextLinks.has(key)) {
      nextLinks.set(key, { source, target, type: n.edge_type });
      addedLinkKeys.add(key);
    }
  }

  return { placed: nextPlaced, links: nextLinks, addedNodeIds, addedLinkKeys };
}

/**
 * Overlay temporary hover-preview nodes and links onto an existing committed
 * `NodeGraphLayout` without moving, resizing, or mutating any committed node,
 * group box, or primary edge. Multi-node preview groups (2+ nodes) become
 * dedicated preview group boxes with the same sizing and scrolling behavior;
 * single-node preview groups render directly as standalone preview cards.
 */
export function layoutHoverPreview(
  base: NodeGraphLayout,
  opts: {
    focusNodeId: string;
    previewNodes: Iterable<LayoutNodeInput>;
    previewLinks: Iterable<GraphLink>;
    manualPositions?: ReadonlyMap<string, { x: number; y: number }>;
    defaultLimit?: number;
    nodeExtraHeight?: (node: LayoutNodeInput) => number;
  },
): NodeGraphLayout {
  const {
    focusNodeId,
    previewNodes,
    previewLinks,
    manualPositions,
    defaultLimit = DEFAULT_GROUP_LIMIT,
    nodeExtraHeight,
  } = opts;
  const extraHeight = (node: LayoutNodeInput) => (nodeExtraHeight ? nodeExtraHeight(node) : 0);
  const focusPos = base.nodePositions.get(focusNodeId);
  if (!focusPos) return base;

  const addedNodes: LayoutNodeInput[] = [];
  for (const n of previewNodes) {
    if (!base.nodePositions.has(n.ref_id)) addedNodes.push(n);
  }

  const baseNodeToFlowId = new Map<string, string>();
  const colBottomY = new Map<number, number>();
  const recordColBottom = (col: number, bottom: number) => {
    const cur = colBottomY.get(col);
    if (cur === undefined || bottom > cur) colBottomY.set(col, bottom);
  };
  const committedRects: Array<{ x: number; y: number; width: number; height: number }> = [];
  const baseFlowBounds = new Map<string, { y: number; height: number }>();

  if (base.center) {
    const pos = manualPositions?.get(base.center.ref_id);
    const cx = pos ? pos.x : base.center.x;
    const cy = pos ? pos.y : base.center.y;
    recordColBottom(0, cy + base.center.height);
    committedRects.push({ x: cx, y: cy, width: base.center.width, height: base.center.height });
    baseFlowBounds.set(base.center.ref_id, { y: cy, height: base.center.height });
    baseNodeToFlowId.set(base.center.ref_id, base.center.ref_id);
  }
  for (const lane of base.lanes) {
    const pos = manualPositions?.get(lane.id);
    const lx = pos ? pos.x : lane.x;
    const ly = pos ? pos.y : lane.y;
    baseFlowBounds.set(lane.id, { y: ly, height: lane.height });
    recordColBottom(lane.col, ly + lane.height);
    committedRects.push({ x: lx, y: ly, width: lane.width, height: lane.height });
    for (const n of lane.nodes) baseNodeToFlowId.set(n.ref_id, lane.id);
  }
  for (const n of base.nodes) {
    const pos = manualPositions?.get(n.ref_id);
    const nx = pos ? pos.x : n.x;
    const ny = pos ? pos.y : n.y;
    baseFlowBounds.set(n.ref_id, { y: ny, height: n.height });
    recordColBottom(n.col, ny + n.height);
    committedRects.push({ x: nx, y: ny, width: n.width, height: n.height });
    baseNodeToFlowId.set(n.ref_id, n.ref_id);
  }

  const focusAnchor = baseNodeToFlowId.get(focusNodeId) ?? focusNodeId;
  const focusBounds = baseFlowBounds.get(focusAnchor);
  const focusCenterY = focusBounds ? focusBounds.y + focusBounds.height / 2 : focusPos.y + focusPos.height / 2;

  const nodePositions = new Map(base.nodePositions);
  const previewLanes: PositionedLane[] = [];
  const previewNodesOut: PositionedNode[] = [];
  const previewPrimaryEdges: TrunkEdge[] = [];
  const primaryPreviewKeys = new Set<string>();

  const groups = new Map<
    string,
    { col: number; side: "incoming" | "outgoing"; edgeType: string; items: LayoutNodeInput[] }
  >();
  for (const n of addedNodes) {
    const side: "incoming" | "outgoing" = n.col < focusPos.col ? "incoming" : "outgoing";
    const edgeType = n.edgeType ?? "RELATED";
    const groupKey = `preview:${n.col}:${side}:${edgeType}`;
    let g = groups.get(groupKey);
    if (!g) groups.set(groupKey, (g = { col: n.col, side, edgeType, items: [] }));
    g.items.push(n);
  }

  const specsByCol = new Map<
    number,
    Array<{
      isLane: boolean;
      groupKey: string;
      col: number;
      side: "incoming" | "outgoing";
      edgeType: string;
      items: LayoutNodeInput[];
      scrollable: boolean;
      height: number;
    }>
  >();
  for (const [groupKey, g] of groups) {
    const items = [...g.items].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    const isLane = items.length > 1;
    let scrollable = false;
    let height: number;
    if (isLane) {
      scrollable = items.length > defaultLimit;
      const visibleRows = Math.min(items.length, defaultLimit);
      const visibleRowsHeight = items
        .slice(0, visibleRows)
        .reduce((sum, item) => sum + NODE_HEIGHT + extraHeight(item), 0);
      height =
        LANE_HEADER_HEIGHT +
        visibleRowsHeight +
        Math.max(0, visibleRows - 1) * NODE_GAP +
        LANE_PAD_BOTTOM;
    } else {
      height = NODE_HEIGHT + extraHeight(items[0]!);
    }
    let list = specsByCol.get(g.col);
    if (!list) specsByCol.set(g.col, (list = []));
    list.push({ isLane, groupKey, col: g.col, side: g.side, edgeType: g.edgeType, items, scrollable, height });
  }

  const flowBounds = new Map(baseFlowBounds);
  for (const [col, specs] of specsByCol) {
    specs.sort((a, b) => compareEdgeTypes(a.edgeType, b.edgeType, a.items.length, b.items.length));
    const totalHeight =
      specs.reduce((sum, s) => sum + s.height, 0) + Math.max(0, specs.length - 1) * LANE_GAP;
    const x = columnX(col);
    let existingBottom = colBottomY.get(col);
    for (const r of committedRects) {
      if (r.x < x + LANE_WIDTH && r.x + r.width > x) {
        const bottom = r.y + r.height;
        if (existingBottom === undefined || bottom > existingBottom) existingBottom = bottom;
      }
    }
    let y = existingBottom !== undefined ? existingBottom + LANE_GAP : focusCenterY - totalHeight / 2;

    for (const spec of specs) {
      if (spec.isLane) {
        const laneId = `lane:${spec.groupKey}`;
        const placedInLane: PositionedNode[] = [];
        let itemY = y + LANE_HEADER_HEIGHT;
        for (const item of spec.items) {
          const itemHeight = NODE_HEIGHT + extraHeight(item);
          const pos: PositionedNode = {
            ...item,
            x: x + LANE_PAD_X,
            y: itemY,
            width: NODE_WIDTH,
            height: itemHeight,
          };
          itemY += itemHeight + NODE_GAP;
          placedInLane.push(pos);
          nodePositions.set(item.ref_id, pos);
          primaryPreviewKeys.add(`${focusNodeId}|${spec.edgeType}|${item.ref_id}`);
          primaryPreviewKeys.add(`${item.ref_id}|${spec.edgeType}|${focusNodeId}`);
        }

        const lane: PositionedLane = {
          id: laneId,
          groupKey: spec.groupKey,
          col,
          parentId: focusNodeId,
          parentIds: [focusNodeId],
          edgeType: spec.edgeType,
          side: spec.side,
          x,
          y,
          width: LANE_WIDTH,
          height: spec.height,
          totalCount: spec.items.length,
          shownCount: placedInLane.length,
          hiddenCount: 0,
          collapsed: false,
          scrollable: spec.scrollable,
          nodes: placedInLane,
        };
        previewLanes.push(lane);
        flowBounds.set(laneId, { y: lane.y, height: lane.height });

        if (focusAnchor !== laneId) {
          if (spec.side === "incoming") {
            previewPrimaryEdges.push({
              id: `trunk:${laneId}`,
              source: laneId,
              target: focusAnchor,
              sourceHandle: "right",
              targetHandle: "left",
              sourceOffsetY: 0,
              targetOffsetY: 0,
              edgeType: spec.edgeType,
              side: spec.side,
              count: spec.items.length,
            });
          } else {
            previewPrimaryEdges.push({
              id: `trunk:${laneId}`,
              source: focusAnchor,
              target: laneId,
              sourceHandle: "right",
              targetHandle: "left",
              sourceOffsetY: 0,
              targetOffsetY: 0,
              edgeType: spec.edgeType,
              side: spec.side,
              count: spec.items.length,
            });
          }
        }
      } else {
        const item = spec.items[0]!;
        const pos: PositionedNode = {
          ...item,
          x: x + LANE_PAD_X,
          y,
          width: NODE_WIDTH,
          height: spec.height,
        };
        previewNodesOut.push(pos);
        nodePositions.set(item.ref_id, pos);
        flowBounds.set(item.ref_id, { y: pos.y, height: pos.height });
        primaryPreviewKeys.add(`${focusNodeId}|${spec.edgeType}|${item.ref_id}`);
        primaryPreviewKeys.add(`${item.ref_id}|${spec.edgeType}|${focusNodeId}`);

        if (focusAnchor !== item.ref_id) {
          const source = spec.side === "incoming" ? item.ref_id : focusAnchor;
          const target = spec.side === "incoming" ? focusAnchor : item.ref_id;
          previewPrimaryEdges.push({
            id: `trunk:${source}|${spec.edgeType}|${target}`,
            source,
            target,
            sourceHandle: "right",
            targetHandle: "left",
            sourceOffsetY: 0,
            targetOffsetY: 0,
            edgeType: spec.edgeType,
            side: spec.side,
            count: 1,
          });
        }
      }

      y += spec.height + LANE_GAP;
    }
  }

  if (previewPrimaryEdges.length > 0) {
    assignTrunkAnchorOffsets(previewPrimaryEdges, flowBounds);
  }

  const existingCross = new Set(base.crossEdges.map((e) => `${e.source}|${e.type}|${e.target}`));
  const extraCrossEdges: GraphLink[] = [];
  for (const link of previewLinks) {
    if (!nodePositions.has(link.source) || !nodePositions.has(link.target)) continue;
    const key = `${link.source}|${link.type}|${link.target}`;
    if (primaryPreviewKeys.has(key) || existingCross.has(key)) continue;
    existingCross.add(key);
    extraCrossEdges.push(link);
  }

  if (previewLanes.length === 0 && previewNodesOut.length === 0 && extraCrossEdges.length === 0) return base;

  return {
    center: base.center,
    lanes: [...base.lanes, ...previewLanes],
    nodes: [...base.nodes, ...previewNodesOut],
    nodePositions,
    primaryEdges: [...base.primaryEdges, ...previewPrimaryEdges],
    crossEdges: [...base.crossEdges, ...extraCrossEdges],
  };
}

export interface FocusHighlight {
  focusId: string;
  linkedNodeIds: Set<string>;
  linkedLaneIds: Set<string>;
  linkedEdgeIds: Set<string>;
}

/**
 * Compute the nodes, group boxes, primary edges, and cross edges directly linked
 * to `focusId` in the current layout so hover previews and pinned selections
 * clearly emphasize a node's connected neighbourhood.
 */
export function computeFocusHighlight(
  focusId: string,
  layout: NodeGraphLayout,
  links: Iterable<GraphLink>,
): FocusHighlight {
  const linkedNodeIds = new Set<string>([focusId]);
  const incidentLinks: GraphLink[] = [];
  for (const link of links) {
    if (link.source === focusId) {
      linkedNodeIds.add(link.target);
      incidentLinks.push(link);
    } else if (link.target === focusId) {
      linkedNodeIds.add(link.source);
      incidentLinks.push(link);
    }
  }

  const nodeToFlowId = new Map<string, string>();
  if (layout.center) nodeToFlowId.set(layout.center.ref_id, layout.center.ref_id);
  for (const n of layout.nodes) nodeToFlowId.set(n.ref_id, n.ref_id);
  const linkedLaneIds = new Set<string>();
  for (const lane of layout.lanes) {
    let hasLinked = false;
    for (const n of lane.nodes) {
      nodeToFlowId.set(n.ref_id, lane.id);
      if (linkedNodeIds.has(n.ref_id)) hasLinked = true;
    }
    if (hasLinked) linkedLaneIds.add(lane.id);
  }

  const incidentFlowPairs = new Set<string>();
  for (const link of incidentLinks) {
    const s = nodeToFlowId.get(link.source);
    const t = nodeToFlowId.get(link.target);
    if (s && t) incidentFlowPairs.add(`${s}|${link.type}|${t}`);
  }

  const linkedEdgeIds = new Set<string>();
  for (const edge of layout.primaryEdges) {
    if (incidentFlowPairs.has(`${edge.source}|${edge.edgeType}|${edge.target}`)) {
      linkedEdgeIds.add(edge.id);
    }
  }
  for (const e of layout.crossEdges) {
    if (e.source !== focusId && e.target !== focusId) continue;
    const s = nodeToFlowId.get(e.source);
    const t = nodeToFlowId.get(e.target);
    if (s && t && s !== t) linkedEdgeIds.add(`cross:${s}|${e.type}|${t}`);
  }

  return { focusId, linkedNodeIds, linkedLaneIds, linkedEdgeIds };
}

/**
 * Count incident edges per node strictly from committed `(placed, links)` state
 * so temporary hover previews never change a committed card's `↕ N` count.
 */
export function countCommittedDrawnEdges(
  placed: ReadonlyMap<string, LayoutNodeInput>,
  links: ReadonlyMap<string, GraphLink>,
  excludeEdgeTypes?: ReadonlySet<string>,
): Map<string, number> {
  const drawn = new Map<string, number>();
  for (const e of links.values()) {
    if (excludeEdgeTypes?.has(e.type)) continue;
    if (!placed.has(e.source) || !placed.has(e.target)) continue;
    drawn.set(e.source, (drawn.get(e.source) ?? 0) + 1);
    drawn.set(e.target, (drawn.get(e.target) ?? 0) + 1);
  }
  return drawn;
}

/**
 * Compute a card's expand/fold toggle state strictly from committed graph state
 * (`placed`, `expanded`, and `drawnCounts`), keeping the toggle button DOM
 * invariant while a hover preview is active.
 */
export function computeCardToggleState(opts: {
  refId: string;
  degree: number;
  isProposed: boolean;
  isPreview: boolean;
  expanded: ReadonlySet<string>;
  placed: ReadonlyMap<string, LayoutNodeInput>;
  drawnCounts: ReadonlyMap<string, number>;
}): { more: number; canFold: boolean; showToggle: boolean } {
  const { refId, degree, isProposed, isPreview, expanded, placed, drawnCounts } = opts;
  const open = expanded.has(refId);
  const more = isProposed ? 0 : degree - (drawnCounts.get(refId) ?? 0);
  let hasCommittedChildren = false;
  if (!isProposed && !isPreview && open) {
    for (const q of placed.values()) {
      if (q.from === refId) {
        hasCommittedChildren = true;
        break;
      }
    }
  }
  const canFold = !isProposed && !isPreview && open && hasCommittedChildren;
  const showToggle = !isProposed && !isPreview && (canFold || (!open && more > 0));
  return { more, canFold, showToggle };
}

export interface HoverController {
  current(): string | null;
  start(nodeId: string): void;
  end(nodeId: string): void;
  reset(): void;
}

/**
 * Idempotent, pointer-verified hover state machine for `NodeGraph`.
 * - Re-entering the already-hovered node is a no-op (never cancels or restarts
 *   the preview timer).
 * - Leaving waits `leaveDelayMs` and checks `isPointerOver(nodeId)` before
 *   clearing hover or cancelling a pending preview fetch, ignoring synthetic
 *   `mouseleave` events fired while the pointer is still over the card.
 */
export function createHoverController(opts: {
  fetchDelayMs: number;
  leaveDelayMs: number;
  shouldPreview: (nodeId: string) => boolean;
  isPreviewActive: (nodeId: string) => boolean;
  isPointerOver: (nodeId: string) => boolean;
  onHoverChange: (nodeId: string | null) => void;
  onRequestPreview: (nodeId: string) => void;
  onClearPreview: (nodeId?: string) => void;
}): HoverController {
  let hovered: string | null = null;
  let fetchTimer: ReturnType<typeof setTimeout> | null = null;
  let leaveTimer: ReturnType<typeof setTimeout> | null = null;

  const clearFetchTimer = () => {
    if (fetchTimer !== null) {
      clearTimeout(fetchTimer);
      fetchTimer = null;
    }
  };
  const clearLeaveTimer = () => {
    if (leaveTimer !== null) {
      clearTimeout(leaveTimer);
      leaveTimer = null;
    }
  };

  return {
    current: () => hovered,
    start(nodeId: string) {
      clearLeaveTimer();
      const canPreview = opts.shouldPreview(nodeId);
      if (hovered === nodeId) {
        if (!canPreview || fetchTimer !== null || opts.isPreviewActive(nodeId)) {
          return;
        }
      }
      clearFetchTimer();
      hovered = nodeId;
      opts.onHoverChange(nodeId);
      if (!canPreview) {
        opts.onClearPreview();
        return;
      }
      fetchTimer = setTimeout(() => {
        fetchTimer = null;
        if (hovered !== nodeId || !opts.shouldPreview(nodeId)) return;
        opts.onRequestPreview(nodeId);
      }, opts.fetchDelayMs);
    },
    end(nodeId: string) {
      if (hovered !== nodeId) return;
      clearLeaveTimer();
      leaveTimer = setTimeout(() => {
        leaveTimer = null;
        if (hovered !== nodeId) return;
        if (opts.isPointerOver(nodeId)) return;
        clearFetchTimer();
        hovered = null;
        opts.onHoverChange(null);
        opts.onClearPreview(nodeId);
      }, opts.leaveDelayMs);
    },
    reset() {
      clearFetchTimer();
      clearLeaveTimer();
      hovered = null;
    },
  };
}
