import type { GraphLink } from "./node-graph-filter";

export const DEFAULT_GROUP_LIMIT = 6;
export const CENTER_WIDTH = 204;
export const CENTER_HEIGHT = 64;
export const LANE_WIDTH = 236;
export const NODE_WIDTH = 212;
export const NODE_HEIGHT = 50;
export const LANE_PAD_X = 12;
export const LANE_HEADER_HEIGHT = 36;
export const LANE_FOOTER_HEIGHT = 30;
export const LANE_PAD_BOTTOM = 10;
export const NODE_GAP = 8;
export const LANE_GAP = 16;
export const COL_GAP = 92;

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
  expandedAll: boolean;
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
 * Centre (0) splits incoming (`reverse`) to -1 and outgoing (`forward`) to +1;
 * outer columns always expand outward away from the centre.
 */
export function columnForNeighbor(fromCol: number, direction: "forward" | "reverse"): number {
  if (fromCol === 0) return direction === "reverse" ? -1 : 1;
  return fromCol < 0 ? fromCol - 1 : fromCol + 1;
}

/** Left X coordinate of a column. */
export function columnX(col: number): number {
  if (col === 0) return 0;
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
 * Compute deterministic edge-grouped swimlane columns around `rootId`:
 * incoming/parents to the left (`col < 0`), selected node at centre (`col === 0`),
 * outgoing/children to the right (`col > 0`).
 */
export function layoutSwimlanes(opts: {
  rootId: string;
  nodes: Iterable<LayoutNodeInput>;
  links: Iterable<GraphLink>;
  collapsedGroups?: ReadonlySet<string>;
  expandedGroups?: ReadonlySet<string>;
  expandedNodes?: ReadonlySet<string>;
  defaultLimit?: number;
}): SwimlaneLayout {
  const {
    rootId,
    nodes,
    links,
    collapsedGroups = new Set<string>(),
    expandedGroups = new Set<string>(),
    expandedNodes = new Set<string>(),
    defaultLimit = DEFAULT_GROUP_LIMIT,
  } = opts;

  const nodePositions = new Map<string, PositionedNode>();
  const lanes: PositionedLane[] = [];
  const trunkEdges: TrunkEdge[] = [];
  const byCol = new Map<number, LayoutNodeInput[]>();

  let center: PositionedNode | null = null;
  for (const n of nodes) {
    if (n.ref_id === rootId) {
      center = {
        ...n,
        col: 0,
        x: 0,
        y: -CENTER_HEIGHT / 2,
        width: CENTER_WIDTH,
        height: CENTER_HEIGHT,
      };
      nodePositions.set(n.ref_id, center);
    } else {
      let bucket = byCol.get(n.col);
      if (!bucket) byCol.set(n.col, (bucket = []));
      bucket.push(n);
    }
  }

  // Primary edges already represented by a swimlane trunk (so we don't duplicate them as cross-edges).
  const primaryEdges = new Set<string>();

  // Process columns outward from centre: -1, -2, ... then +1, +2, ...
  // so a collapsed inner swimlane also hides lanes expanded from its nodes.
  const negCols = [...byCol.keys()].filter((c) => c < 0).sort((a, b) => b - a);
  const posCols = [...byCol.keys()].filter((c) => c > 0).sort((a, b) => a - b);
  const sortedCols = [...negCols, ...posCols];
  for (const col of sortedCols) {
    const colNodes = byCol.get(col)!.filter((n) => nodePositions.has(n.from ?? rootId));
    if (!colNodes.length) continue;
    const side: "incoming" | "outgoing" = col < 0 ? "incoming" : "outgoing";

    // Group within this column by (parentId, edgeType) so multi-hop expansions
    // keep a clear trunk wire to the specific node that expanded them.
    const groups = new Map<string, { parentId: string; edgeType: string; items: LayoutNodeInput[] }>();
    for (const n of colNodes) {
      const parentId = n.from ?? rootId;
      const edgeType = n.edgeType ?? "RELATED";
      const key = `${col}:${parentId}:${edgeType}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { parentId, edgeType, items: [] }));
      g.items.push(n);
    }

    const orderedGroups = [...groups.entries()].sort(([, a], [, b]) => {
      const byEdge = compareEdgeTypes(a.edgeType, b.edgeType, a.items.length, b.items.length);
      if (byEdge !== 0) return byEdge;
      return a.parentId.localeCompare(b.parentId);
    });

    const laneSpecs = orderedGroups.map(([groupKey, g]) => {
      const sortedItems = [...g.items].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
      const collapsed = collapsedGroups.has(groupKey);
      const expandedAll = expandedGroups.has(groupKey);

      let visibleItems: LayoutNodeInput[];
      if (collapsed) {
        visibleItems = [];
      } else if (expandedAll || sortedItems.length <= defaultLimit) {
        visibleItems = sortedItems;
      } else {
        // Always keep any expanded node visible so its downstream column stays anchored.
        const picked: LayoutNodeInput[] = [];
        const pickedIds = new Set<string>();
        for (const item of sortedItems) {
          if (expandedNodes.has(item.ref_id)) {
            picked.push(item);
            pickedIds.add(item.ref_id);
          }
        }
        for (const item of sortedItems) {
          if (picked.length >= defaultLimit) break;
          if (!pickedIds.has(item.ref_id)) {
            picked.push(item);
            pickedIds.add(item.ref_id);
          }
        }
        visibleItems = picked;
      }

      const hiddenCount = collapsed ? sortedItems.length : Math.max(0, sortedItems.length - visibleItems.length);
      const hasFooter = !collapsed && (hiddenCount > 0 || (expandedAll && sortedItems.length > defaultLimit));
      const height = collapsed
        ? LANE_HEADER_HEIGHT
        : LANE_HEADER_HEIGHT +
          visibleItems.length * NODE_HEIGHT +
          Math.max(0, visibleItems.length - 1) * NODE_GAP +
          (hasFooter ? LANE_FOOTER_HEIGHT : 0) +
          LANE_PAD_BOTTOM;

      return {
        groupKey,
        parentId: g.parentId,
        edgeType: g.edgeType,
        totalCount: sortedItems.length,
        visibleItems,
        hiddenCount,
        collapsed,
        expandedAll,
        height,
      };
    });

    const totalColHeight =
      laneSpecs.reduce((sum, l) => sum + l.height, 0) + Math.max(0, laneSpecs.length - 1) * LANE_GAP;
    const x = columnX(col);
    let y = -totalColHeight / 2;

    for (const spec of laneSpecs) {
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
        primaryEdges.add(`${spec.parentId}|${spec.edgeType}|${item.ref_id}`);
        primaryEdges.add(`${item.ref_id}|${spec.edgeType}|${spec.parentId}`);
      });

      lanes.push({
        id: laneId,
        groupKey: spec.groupKey,
        col,
        parentId: spec.parentId,
        edgeType: spec.edgeType,
        side,
        x,
        y,
        width: LANE_WIDTH,
        height: spec.height,
        totalCount: spec.totalCount,
        shownCount: placedInLane.length,
        hiddenCount: spec.hiddenCount,
        collapsed: spec.collapsed,
        expandedAll: spec.expandedAll,
        nodes: placedInLane,
      });

      // Trunk wire connects the swimlane to its parent node in the adjacent inner column.
      if (side === "incoming") {
        trunkEdges.push({
          id: `trunk:${laneId}`,
          source: laneId,
          target: spec.parentId,
          sourceHandle: "right",
          targetHandle: "left",
          edgeType: spec.edgeType,
          side,
          count: spec.totalCount,
        });
      } else {
        trunkEdges.push({
          id: `trunk:${laneId}`,
          source: spec.parentId,
          target: laneId,
          sourceHandle: "right",
          targetHandle: "left",
          edgeType: spec.edgeType,
          side,
          count: spec.totalCount,
        });
      }

      y += spec.height + LANE_GAP;
    }
  }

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
