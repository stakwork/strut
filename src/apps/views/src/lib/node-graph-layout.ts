import type { GraphLink } from "./node-graph-filter";

export const DEFAULT_GROUP_LIMIT = 5;
export const DEFAULT_MAX_LANE_HEIGHT = 520;
export const DEFAULT_MAX_NODES = 50;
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
export const COL_GAP = 152;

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
  expandedAll: boolean;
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
  maxExpandedHeight?: number;
}): SwimlaneLayout {
  const {
    rootId,
    nodes,
    links,
    collapsedGroups = new Set<string>(),
    expandedGroups = new Set<string>(),
    expandedNodes = new Set<string>(),
    defaultLimit = DEFAULT_GROUP_LIMIT,
    maxExpandedHeight = DEFAULT_MAX_LANE_HEIGHT,
  } = opts;

  const nodePositions = new Map<string, PositionedNode>();
  const nodeLane = new Map<string, string>();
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

    // Group within this column by edgeType so items of the same type share one
    // swimlane box (capped at defaultLimit with "View more") instead of stacking
    // separate 1-item boxes per parent.
    const groups = new Map<string, { parentIds: Set<string>; edgeType: string; items: LayoutNodeInput[] }>();
    for (const n of colNodes) {
      const parentId = n.from ?? rootId;
      const edgeType = n.edgeType ?? "RELATED";
      const key = `${col}:${edgeType}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { parentIds: new Set(), edgeType, items: [] }));
      g.parentIds.add(parentId);
      g.items.push(n);
    }

    const minParentY = (parentIds: ReadonlySet<string>): number => {
      let min = Infinity;
      for (const pid of parentIds) {
        const py = nodePositions.get(pid)?.y ?? 0;
        if (py < min) min = py;
      }
      return Number.isFinite(min) ? min : 0;
    };

    const orderedGroups = [...groups.entries()].sort(([, a], [, b]) => {
      // In outer columns (|col| >= 2), order swimlanes by their earliest parent's Y position first
      // so trunk wires between adjacent columns don't cross.
      if (Math.abs(col) >= 2) {
        const ay = minParentY(a.parentIds);
        const by = minParentY(b.parentIds);
        if (ay !== by) return ay - by;
      }
      return compareEdgeTypes(a.edgeType, b.edgeType, a.items.length, b.items.length);
    });

    const minExpandedHeight =
      LANE_HEADER_HEIGHT +
      defaultLimit * NODE_HEIGHT +
      Math.max(0, defaultLimit - 1) * NODE_GAP +
      LANE_FOOTER_HEIGHT +
      LANE_PAD_BOTTOM;

    const laneSpecs = orderedGroups.map(([groupKey, g]) => {
      const sortedItems = [...g.items].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
      const parentIds = [...g.parentIds].sort((a, b) => (nodePositions.get(a)?.y ?? 0) - (nodePositions.get(b)?.y ?? 0));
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
      const naturalHeight = collapsed
        ? LANE_HEADER_HEIGHT
        : LANE_HEADER_HEIGHT +
          visibleItems.length * NODE_HEIGHT +
          Math.max(0, visibleItems.length - 1) * NODE_GAP +
          (hasFooter ? LANE_FOOTER_HEIGHT : 0) +
          LANE_PAD_BOTTOM;
      const cap = expandedAll && Number.isFinite(maxExpandedHeight) ? Math.max(minExpandedHeight, maxExpandedHeight) : Infinity;
      const height = Math.min(naturalHeight, cap);
      const scrollable = expandedAll && naturalHeight > height;

      return {
        groupKey,
        parentId: parentIds[0] ?? rootId,
        parentIds,
        edgeType: g.edgeType,
        totalCount: sortedItems.length,
        visibleItems,
        hiddenCount,
        collapsed,
        expandedAll,
        scrollable,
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
        scrollable: spec.scrollable,
        nodes: placedInLane,
      });

      // Trunk wire connects the swimlane to each distinct parent anchor (centre node or parent lane).
      const anchors = new Set<string>();
      for (const pid of spec.parentIds) {
        anchors.add(nodeLane.get(pid) ?? pid);
      }
      for (const anchor of anchors) {
        const edgeId = anchors.size === 1 ? `trunk:${laneId}` : `trunk:${laneId}:${anchor}`;
        if (side === "incoming") {
          trunkEdges.push({
            id: edgeId,
            source: laneId,
            target: anchor,
            sourceHandle: "right",
            targetHandle: "left",
            edgeType: spec.edgeType,
            side,
            count: spec.totalCount,
          });
        } else {
          trunkEdges.push({
            id: edgeId,
            source: anchor,
            target: laneId,
            sourceHandle: "right",
            targetHandle: "left",
            edgeType: spec.edgeType,
            side,
            count: spec.totalCount,
          });
        }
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

    frontier = nextFrontier;
  }

  return { placed, links, expanded, limitReached };
}
