import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  getBezierPath,
  Handle,
  Position,
  ReactFlow,
  useStore,
  type Edge,
  type EdgeProps,
  type EdgeTypes,
  type Node,
  type NodeProps,
  type NodeTypes,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Check, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Filter, Layers, Loader2 } from "lucide-react";
import { useHost, useStrutClient } from "@strut/kit";
import { cn } from "@/lib/utils";
import { edgeColor, nodeColor } from "../lib/colors";
import { errorText } from "../lib/format";
import { readableLabel } from "../lib/readable";
import { getNeighbors, getNodes } from "../lib/graph";
import {
  clearNodeEdgeTypes,
  edgeTypesForNode,
  isLinkHiddenByNode,
  reachableFrom,
  toggleNodeEdgeType,
  type GraphLink,
} from "../lib/node-graph-filter";
import {
  columnForNeighbor,
  DEFAULT_MAX_NODES,
  DEFAULT_MIN_LAYERS,
  edgeArrowBadgeOnCubicBezier,
  expandNeighborhood,
  fetchAllEdgeTypeNeighbors,
  LANE_HEADER_HEIGHT,
  layoutSwimlanes,
  type LayoutNodeInput,
} from "../lib/node-graph-layout";
import { EdgeDirectionCircle, FloatingEdge } from "./FloatingEdge";

interface TrunkEdgeData extends Record<string, unknown> {
  sourceOffsetY?: number;
  targetOffsetY?: number;
}

function LabeledTrunkEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  label,
  data,
}: EdgeProps<Edge<TrunkEdgeData>>) {
  const sy = sourceY + (typeof data?.sourceOffsetY === "number" ? data.sourceOffsetY : 0);
  const ty = targetY + (typeof data?.targetOffsetY === "number" ? data.targetOffsetY : 0);
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY: sy, sourcePosition, targetX, targetY: ty, targetPosition });
  const color = typeof style?.stroke === "string" ? style.stroke : undefined;
  const text = typeof label === "string" ? label : "";
  const badge = edgeArrowBadgeOnCubicBezier(path, lx, ly, text);
  return (
    <>
      <BaseEdge id={id} path={path} {...(style ? { style } : {})} />
      {badge && <EdgeDirectionCircle badge={badge} color={color} edgeType={text} />}
      {text ? (
        <EdgeLabelRenderer>
          <span
            data-testid="trunk-edge-label"
            data-edge-type={text}
            title={text}
            className="nodrag nopan pointer-events-auto absolute max-w-[120px] truncate rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium leading-tight tracking-tight shadow-xs"
            style={{
              transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)`,
              background: color ? `color-mix(in oklab, ${color} 14%, var(--background))` : "var(--background)",
              borderColor: color ? `color-mix(in oklab, ${color} 45%, var(--border))` : "var(--border)",
              color: color ? `color-mix(in oklab, ${color} 70%, var(--foreground))` : "var(--foreground)",
            }}
          >
            {text}
          </span>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}

const EDGE_TYPES: EdgeTypes = { floating: FloatingEdge, trunk: LabeledTrunkEdge };

/** A not-yet-created node to preview in the graph as an outgoing child of `refId`. */
export interface ProposedNode {
  /** Virtual ref_id (default "__proposed__"). */
  id?: string;
  name: string;
  nodeType?: string;
  /** Edge type from `refId` to this proposed node (default "PARENT_OF"). */
  edgeType?: string;
  /** Short badge label shown on the card (default "New"). */
  badge?: string;
}

export interface NodeGraphProps {
  /** The node to draw the neighbourhood of. */
  refId: string;
  /** Only these edge types (`["PARENT_OF"]`). */
  edgeTypes?: string[];
  /** Optional not-yet-created child node to preview outgoing from `refId`. */
  proposed?: ProposedNode;
  /** Optional short badge shown on the centre node (e.g. "Editing"). */
  centerBadge?: string;
  /** Compact embedded preview mode (hides the top-right layer pill). */
  compact?: boolean;
  /** Whether to expand multiple layers initially (default true). */
  defaultMultiLayer?: boolean;
  /** A node was clicked. Its chip opens or folds its neighbours instead. */
  onSelect?: (node: { ref_id: string; node_type: string; name: string }) => void;
  /** The selected node was deselected (clicking the already-selected node or empty canvas). */
  onDeselect?: () => void;
  /** The node to mark as picked (beyond `refId`'s bold border). */
  selected?: string | null;
  /** Node types not drawn (the centre always is); toggling one refits, it reads nothing again. */
  hiddenTypes?: ReadonlySet<string>;
  /** Maximum nodes loaded automatically across layers (default 50). */
  maxNodes?: number;
  /** The canvas's height in px. */
  height?: number;
  className?: string;
}

type Placed = LayoutNodeInput;
type Link = GraphLink;

const MENU_WIDTH = 240;

interface CardNodeData extends Record<string, unknown> {
  refId: string;
  name: string;
  nodeType: string;
  width: number;
  height: number;
  isCenter: boolean;
  isSelected: boolean;
  isProposed?: boolean;
  badge?: string;
  isLoading: boolean;
  canFold: boolean;
  more: number;
  showToggle: boolean;
  filterSummary: { shown: number; total: number } | null;
  onToggleExpand: (refId: string, canFold: boolean) => void;
  onOpenFilter: (refId: string, clientX: number, clientY: number) => void;
  onSelectNode?: (node: { ref_id: string; node_type: string; name: string }) => void;
}

interface SwimlaneNodeData extends Record<string, unknown> {
  groupKey: string;
  edgeType: string;
  side: "incoming" | "outgoing";
  totalCount: number;
  collapsed: boolean;
  scrollable: boolean;
  width: number;
  height: number;
  items: CardNodeData[];
  onToggleCollapse: (groupKey: string) => void;
}

function NodeCardContent({ data, inLane }: { data: CardNodeData; inLane?: boolean }) {
  const color = data.isProposed ? "#10b981" : nodeColor(data.nodeType);
  const label = readableLabel(data.name) || data.refId.slice(0, 8);
  return (
    <div
      data-testid={data.isProposed ? "proposed-card" : inLane ? "swimlane-card" : "center-card"}
      data-node-id={data.refId}
      style={{
        width: inLane ? "100%" : data.width,
        height: data.height,
        borderColor: data.isProposed
          ? "color-mix(in oklab, #10b981 65%, var(--border))"
          : data.isCenter
            ? color
            : `color-mix(in oklab, ${color} 35%, var(--border))`,
        borderWidth: data.isCenter || data.isProposed ? 2 : 1,
        borderStyle: data.isProposed ? "dashed" : "solid",
        background: data.isProposed
          ? "color-mix(in oklab, #10b981 10%, var(--card))"
          : data.isCenter
            ? `color-mix(in oklab, ${color} 8%, var(--card))`
            : "var(--card)",
        color: "var(--card-foreground)",
        opacity: data.isLoading ? 0.6 : 1,
        ...(data.isSelected ? { boxShadow: `0 0 0 3px color-mix(in oklab, ${color} 28%, transparent)` } : {}),
      }}
      onClick={
        inLane && !data.isProposed
          ? (e) => {
              e.stopPropagation();
              data.onSelectNode?.({ ref_id: data.refId, node_type: data.nodeType, name: data.name });
            }
          : undefined
      }
      onContextMenu={
        inLane && !data.isProposed
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              data.onOpenFilter(data.refId, e.clientX, e.clientY);
            }
          : undefined
      }
      className={cn(
        "relative flex shrink-0 items-center justify-between gap-2 rounded-lg px-3 py-1.5 shadow-xs transition-shadow hover:shadow-sm",
        inLane && !data.isProposed && "cursor-pointer",
      )}
    >
      {!inLane && (
        <>
          <Handle type="target" position={Position.Left} id="left" className="!border-0 !bg-transparent" />
          <Handle type="source" position={Position.Right} id="right" className="!border-0 !bg-transparent" />
        </>
      )}
      {data.filterSummary && (
        <button
          type="button"
          className="nodrag absolute -right-2 -top-2.5 flex h-5 items-center gap-0.5 rounded-full border border-primary/50 bg-card px-1.5 text-[10px] tabular-nums text-foreground shadow-sm hover:bg-muted"
          aria-label={`Filtered edges on ${label}: ${data.filterSummary.shown} of ${data.filterSummary.total} edge types shown`}
          title={`Showing ${data.filterSummary.shown} of ${data.filterSummary.total} edge types`}
          data-testid="node-edge-filter-badge"
          onClick={(e) => {
            e.stopPropagation();
            data.onOpenFilter(data.refId, e.clientX, e.clientY);
          }}
        >
          <Filter className="size-2.5" />
          {data.filterSummary.shown}/{data.filterSummary.total}
        </button>
      )}
      <div className="flex min-w-0 flex-1 flex-col justify-center">
        <span className={cn("truncate text-xs", data.isCenter || data.isProposed ? "font-semibold" : "font-medium")} title={label}>
          {label}
        </span>
        <span className="mt-0.5 flex items-center gap-1.5 text-[10px] text-muted-foreground">
          <span className="size-1.5 shrink-0 rounded-full" style={{ background: color }} />
          <span className="truncate">{data.nodeType}</span>
        </span>
      </div>
      {data.badge && (
        <span
          className={cn(
            "shrink-0 rounded-full px-1.5 text-[10px] font-medium leading-4",
            data.isProposed
              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
              : "bg-primary/15 text-primary",
          )}
          data-testid="node-card-badge"
        >
          {data.badge}
        </span>
      )}
      {data.showToggle && (
        <button
          type="button"
          className="nodrag flex h-5 shrink-0 items-center justify-center gap-0.5 rounded-full border bg-background/80 px-1.5 text-[10px] tabular-nums text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          aria-label={data.canFold ? `Fold ${label}` : `Open ${label}'s ${data.more} more`}
          title={data.canFold ? "Fold" : `Open ${data.more} more`}
          data-testid="node-toggle"
          disabled={data.isLoading}
          onClick={(e) => {
            e.stopPropagation();
            data.onToggleExpand(data.refId, data.canFold);
          }}
        >
          {data.canFold ? (
            <ChevronsDownUp className="size-3" />
          ) : (
            <>
              <ChevronsUpDown className="size-3" />
              {data.more}
            </>
          )}
        </button>
      )}
    </div>
  );
}

function SwimlaneNode({ data }: NodeProps<Node<SwimlaneNodeData>>) {
  const color = edgeColor(data.edgeType);
  return (
    <div
      data-testid={`swimlane-${data.edgeType}`}
      data-scrollable={data.scrollable ? "true" : undefined}
      style={{
        width: data.width,
        height: data.height,
        background: `color-mix(in oklab, ${color} 6%, var(--card))`,
        borderColor: `color-mix(in oklab, ${color} 32%, var(--border))`,
      }}
      className="relative flex flex-col rounded-xl border shadow-xs"
    >
      <Handle type="target" position={Position.Left} id="left" className="!border-0 !bg-transparent" />
      <Handle type="source" position={Position.Right} id="right" className="!border-0 !bg-transparent" />
      <div
        data-testid="swimlane-header"
        style={{ height: LANE_HEADER_HEIGHT }}
        className="flex w-full shrink-0 cursor-grab items-center gap-1.5 rounded-t-xl px-2.5 text-left active:cursor-grabbing"
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            data.onToggleCollapse(data.groupKey);
          }}
          title={data.collapsed ? `Expand ${data.edgeType} (${data.totalCount})` : `Collapse ${data.edgeType}`}
          aria-label={data.collapsed ? `Expand ${data.edgeType}` : `Collapse ${data.edgeType}`}
          className="nodrag nopan -ml-1 rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
        >
          {data.collapsed ? (
            <ChevronRight className="size-3.5 shrink-0" />
          ) : (
            <ChevronDown className="size-3.5 shrink-0" />
          )}
        </button>
        <span className="size-2 shrink-0 rounded-full" style={{ background: color }} />
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] font-semibold tracking-tight text-foreground">
          {data.edgeType}
        </span>
        <span
          className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular-nums"
          style={{
            background: `color-mix(in oklab, ${color} 15%, transparent)`,
            color,
          }}
        >
          {data.totalCount}
        </span>
      </div>
      {!data.collapsed && (
        <div
          data-testid="swimlane-items"
          className={cn(
            "flex min-h-0 flex-1 flex-col gap-2 px-3 pb-2.5",
            data.scrollable && "nowheel nodrag nopan overflow-y-auto",
          )}
        >
          {data.items.map((item) => (
            <NodeCardContent key={item.refId} data={item} inLane />
          ))}
        </div>
      )}
    </div>
  );
}

function CardNode({ data }: NodeProps<Node<CardNodeData>>) {
  return <NodeCardContent data={data} />;
}

const NODE_TYPES: NodeTypes = {
  swimlane: SwimlaneNode,
  card: CardNode,
};

const degreeOf = (edges: Record<string, number> | undefined, only?: string[]) =>
  Object.entries(edges ?? {}).reduce(
    (n, [t, c]) => (!only?.length || only.includes(t.replace(/^<-/, "")) ? n + c : n),
    0,
  );

/** `id` and every node its openings placed, down the `from` chain. */
function placedUnder(placed: Map<string, Placed>, id: string): Set<string> {
  const out = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of placed.values()) {
      if (p.from && (p.from === id || out.has(p.from)) && !out.has(p.ref_id)) {
        out.add(p.ref_id);
        grew = true;
      }
    }
  }
  return out;
}

/** Refit whenever the canvas changes size: a page drawn while hidden (a frame shown once it loads,
 *  a panel opened) is fitted to nothing until then. Inside <ReactFlow>, where its size is known. */
function FitOnResize({ fit }: { fit: () => void }) {
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);
  useEffect(() => {
    if (width && height) fit();
  }, [width, height, fit]);
  return null;
}

/**
 * A node's neighbourhood in React Flow, arranged in left-to-right edge-grouped
 * swimlane columns: incoming/parents on the left, the selected node in the
 * centre, outgoing/children on the right. Each swimlane is coloured by edge
 * type, collapsible, and paginated; each node card is accented by node type.
 */
export function NodeGraph({
  refId,
  edgeTypes,
  proposed,
  centerBadge,
  compact = false,
  defaultMultiLayer = true,
  hiddenTypes,
  maxNodes = DEFAULT_MAX_NODES,
  onSelect,
  onDeselect,
  selected,
  height = 480,
  className,
}: NodeGraphProps) {
  const client = useStrutClient();
  const { theme } = useHost();
  const [placed, setPlaced] = useState<Map<string, Placed>>(new Map());
  const [links, setLinks] = useState<Map<string, Link>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [hiddenEdgeTypes, setHiddenEdgeTypes] = useState<Map<string, Set<string>>>(new Map());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [manualPositions, setManualPositions] = useState<Map<string, { x: number; y: number }>>(new Map());
  const [multiLayer, setMultiLayer] = useState(defaultMultiLayer);
  const [limitReached, setLimitReached] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ nodeId: string; x: number; y: number } | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const edgeKey = useMemo(() => (edgeTypes ?? []).join(","), [edgeTypes]);
  const proposedId = proposed ? (proposed.id ?? "__proposed__") : undefined;
  const proposedKey = proposed ? `${proposedId}|${proposed.name}|${proposed.nodeType ?? "Concept"}|${proposed.edgeType ?? "PARENT_OF"}|${proposed.badge ?? "New"}` : "";
  const flow = useRef<ReactFlowInstance | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  /** Opening places nodes: fit them in once React Flow has measured them (`onNodesChange`). */
  const fitPending = useRef(false);
  /** Incremented on every root reload so an in-flight tap expansion never writes to a new root. */
  const rootSeq = useRef(0);
  const fit = useCallback(
    () => requestAnimationFrame(() => void flow.current?.fitView({ duration: 280, maxZoom: 1, padding: 0.14 })),
    [],
  );

  useEffect(() => {
    if (!contextMenu) return;
    const away = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as globalThis.Node)) setContextMenu(null);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [contextMenu]);

  /** Read `id`'s neighbours and place new ones in the appropriate left/right column. */
  const expand = useCallback(
    async (id: string, at: Map<string, Placed>) => {
      const from = at.get(id);
      if (!from) return;
      setLoading(id);
      try {
        const around = await fetchAllEdgeTypeNeighbors({
          edges: from.edges,
          onlyEdgeTypes: edgeTypes,
          priorityNodeType: from.node_type,
          fetch: (filter) => getNeighbors(client, id, filter),
        });
        const next = new Map(at);
        let added = 0;
        for (const n of around) {
          if (next.has(n.ref_id)) continue;
          next.set(n.ref_id, {
            ref_id: n.ref_id,
            node_type: n.node_type,
            name: n.name,
            degree: degreeOf(n.edges, edgeTypes),
            edges: n.edges,
            from: id,
            col: columnForNeighbor(from.col, n.direction),
            edgeType: n.edge_type,
          });
          added++;
        }
        setPlaced(next);
        setLinks((prev) => {
          const e = new Map(prev);
          for (const n of around) {
            const [source, target] = n.direction === "forward" ? [id, n.ref_id] : [n.ref_id, id];
            e.set(`${source}|${n.edge_type}|${target}`, { source, target, type: n.edge_type });
          }
          return e;
        });
        setExpanded((prev) => new Set(prev).add(id));
        if (added > 0) fitPending.current = true;
        else fit();
        setError(null);
      } catch (e) {
        setError(errorText(e));
      } finally {
        setLoading(null);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, edgeKey],
  );

  /** Fold `id`: what its opening placed goes, and so does what those openings placed. */
  const collapse = useCallback(
    (id: string) => {
      const gone = placedUnder(placed, id);
      setPlaced(new Map([...placed].filter(([k]) => !gone.has(k))));
      setExpanded((prev) => new Set([...prev].filter((k) => k !== id && !gone.has(k))));
      setHiddenEdgeTypes((prev) => {
        if (!prev.size) return prev;
        const next = new Map<string, Set<string>>();
        for (const [k, v] of prev) {
          if (!gone.has(k)) next.set(k, v);
        }
        return next;
      });
      setContextMenu((prev) => (prev && gone.has(prev.nodeId) ? null : prev));
      fit();
    },
    [placed, fit],
  );

  useEffect(() => {
    let alive = true;
    rootSeq.current++;
    setPlaced(new Map());
    setLinks(new Map());
    setExpanded(new Set());
    setHiddenEdgeTypes(new Map());
    setCollapsedGroups(new Set());
    setManualPositions(new Map());
    setLimitReached(false);
    setContextMenu(null);
    setLoading(refId);
    (async () => {
      try {
        const n = (await getNodes(client, [refId])).get(refId);
        if (!alive) return;
        if (!n || "error" in n) throw new Error(n && "error" in n ? n.error : `no node ${refId}`);
        const root: Placed = {
          ref_id: refId,
          node_type: n.node_type,
          name: n.name,
          degree: degreeOf(n.edges, edgeTypes),
          edges: n.edges,
          col: 0,
        };
        setPlaced(new Map([[refId, root]]));
        const result = await expandNeighborhood({
          root,
          fetchNeighbors: (id, edges) =>
            fetchAllEdgeTypeNeighbors({
              edges,
              onlyEdgeTypes: edgeTypes,
              priorityNodeType: root.node_type,
              fetch: (filter) => getNeighbors(client, id, filter),
            }),
          degreeOf: (e) => degreeOf(e, edgeTypes),
          maxNodes,
          maxLayers: multiLayer ? Infinity : 1,
          minLayers: multiLayer ? DEFAULT_MIN_LAYERS : 1,
          priorityNodeType: root.node_type,
          isAlive: () => alive,
        });
        if (!alive) return;
        const nextPlaced = new Map(result.placed);
        const nextLinks = new Map(result.links);
        if (proposed && proposedId && !nextPlaced.has(proposedId)) {
          const edgeType = proposed.edgeType ?? "PARENT_OF";
          nextPlaced.set(proposedId, {
            ref_id: proposedId,
            node_type: proposed.nodeType ?? "Concept",
            name: proposed.name,
            degree: 1,
            from: refId,
            col: 1,
            edgeType,
          });
          nextLinks.set(`${refId}|${edgeType}|${proposedId}`, { source: refId, target: proposedId, type: edgeType });
        }
        setPlaced(nextPlaced);
        setLinks(nextLinks);
        setExpanded(result.expanded);
        setLimitReached(result.limitReached);
        setError(null);
        if (nextPlaced.size > 1) fitPending.current = true;
        else fit();
      } catch (e) {
        if (alive) setError(errorText(e));
      } finally {
        if (alive) setLoading(null);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, refId, edgeKey, proposedKey, maxNodes, multiLayer, fit]);

  /** What is drawn: the centre, and every placed node of a type not hidden. */
  const visible = useMemo(
    () => new Map([...placed].filter(([id, p]) => id === refId || !hiddenTypes?.has(p.node_type))),
    [placed, hiddenTypes, refId],
  );
  const visibleIds = useMemo(() => new Set(visible.keys()), [visible]);
  /** Edges among placed nodes, drawn or not: what an opening would add is counted against these. */
  const known = useMemo(() => [...links.values()].filter((e) => placed.has(e.source) && placed.has(e.target)), [links, placed]);
  /** Edges both of whose ends are visible and not hidden by a node's edge-type filter. */
  const activeLinks = useMemo(
    () =>
      [...links.entries()].filter(
        ([, e]) => visible.has(e.source) && visible.has(e.target) && !isLinkHiddenByNode(e, hiddenEdgeTypes, placed),
      ),
    [links, visible, hiddenEdgeTypes, placed],
  );
  /** Nodes reachable from the centre over `activeLinks`. */
  const reachable = useMemo(() => reachableFrom(refId, activeLinks.map(([, e]) => e)), [refId, activeLinks]);
  /** The edges both of whose ends are drawn. */
  const shown = useMemo(() => activeLinks.filter(([, e]) => reachable.has(e.source) && reachable.has(e.target)), [activeLinks, reachable]);

  const toggleGroupCollapse = useCallback((groupKey: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
    fitPending.current = true;
  }, []);

  // A filter or swimlane toggle moves what is drawn: refit to it.
  useEffect(() => {
    fit();
  }, [hiddenTypes, hiddenEdgeTypes, collapsedGroups, fit]);

  const openMenuAt = useCallback((nodeId: string, clientX: number, clientY: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    const x = rect ? clientX - rect.left : clientX;
    const y = rect ? clientY - rect.top : clientY;
    setContextMenu({ nodeId, x, y });
  }, []);

  const handleToggleExpand = useCallback(
    (nodeId: string, canFold: boolean) => {
      if (canFold) collapse(nodeId);
      else void expand(nodeId, placed);
    },
    [collapse, expand, placed],
  );

  /** Expand a tapped node in-place, prioritizing same-type neighbours up to at least 2 layers. */
  const expandTapped = useCallback(
    async (tapped: Placed) => {
      const seq = rootSeq.current;
      setLoading(tapped.ref_id);
      try {
        const result = await expandNeighborhood({
          root: tapped,
          fetchNeighbors: (id, edges) =>
            fetchAllEdgeTypeNeighbors({
              edges,
              onlyEdgeTypes: edgeTypes,
              priorityNodeType: tapped.node_type,
              fetch: (filter) => getNeighbors(client, id, filter),
            }),
          degreeOf: (e) => degreeOf(e, edgeTypes),
          maxNodes,
          maxLayers: DEFAULT_MIN_LAYERS,
          minLayers: DEFAULT_MIN_LAYERS,
          priorityNodeType: tapped.node_type,
          hiddenTypes,
          initial: { placed, links, expanded },
          isAlive: () => rootSeq.current === seq,
        });
        if (rootSeq.current !== seq) return;
        const grew = result.placed.size > placed.size || result.links.size > links.size;
        if (grew || result.expanded.size > expanded.size) {
          setPlaced(result.placed);
          setLinks(result.links);
          setExpanded(result.expanded);
          if (grew) fitPending.current = true;
        }
        setError(null);
      } catch (e) {
        if (rootSeq.current === seq) setError(errorText(e));
      } finally {
        if (rootSeq.current === seq) setLoading(null);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, edgeKey, maxNodes, hiddenTypes, placed, links, expanded],
  );

  const handleSelectNode = useCallback(
    (node: { ref_id: string; node_type: string; name: string }) => {
      setContextMenu(null);
      if (selected === node.ref_id && onDeselect) {
        onDeselect();
        return;
      }
      onSelect?.(node);
      const tapped = placed.get(node.ref_id);
      if (tapped && (!proposedId || tapped.ref_id !== proposedId)) {
        void expandTapped(tapped);
      }
    },
    [selected, onSelect, onDeselect, placed, proposedId, expandTapped],
  );

  const priorityNodeType = (selected ? placed.get(selected)?.node_type : undefined) ?? placed.get(refId)?.node_type;

  const layout = useMemo(() => {
    const reachableNodes = [...visible.values()].filter((p) => reachable.has(p.ref_id));
    return layoutSwimlanes({
      rootId: refId,
      nodes: reachableNodes,
      links: shown.map(([, e]) => e),
      collapsedGroups,
      expandedNodes: expanded,
      priorityNodeType,
    });
  }, [refId, visible, reachable, shown, collapsedGroups, expanded, priorityNodeType]);

  const flowNodes = useMemo<Node[]>(() => {
    const drawn = new Map<string, number>();
    for (const e of known) {
      drawn.set(e.source, (drawn.get(e.source) ?? 0) + 1);
      drawn.set(e.target, (drawn.get(e.target) ?? 0) + 1);
    }

    const toCardData = (p: { ref_id: string; name: string; node_type: string; width: number; height: number; degree: number; from?: string }): CardNodeData => {
      const isProposed = !!proposedId && p.ref_id === proposedId;
      const isCenter = p.ref_id === refId;
      const open = expanded.has(p.ref_id);
      const more = isProposed ? 0 : p.degree - (drawn.get(p.ref_id) ?? 0);
      const canFold = !isProposed && open && [...placed.values()].some((q) => q.from === p.ref_id);
      const showToggle = !isProposed && (canFold || (!open && more > 0));
      const hiddenForNode = hiddenEdgeTypes.get(p.ref_id);
      const edgeCounts = hiddenForNode?.size ? edgeTypesForNode(p.ref_id, links.values(), visibleIds, p.from) : null;
      const shownTypeCount = edgeCounts ? edgeCounts.filter((c) => !hiddenForNode!.has(c.type)).length : 0;
      return {
        refId: p.ref_id,
        name: p.name,
        nodeType: p.node_type,
        width: p.width,
        height: p.height,
        isCenter,
        isSelected: p.ref_id === selected,
        isProposed,
        badge: isProposed ? (proposed?.badge ?? "New") : isCenter ? centerBadge : undefined,
        isLoading: loading === p.ref_id,
        canFold,
        more,
        showToggle,
        filterSummary: edgeCounts && edgeCounts.length > 0 ? { shown: shownTypeCount, total: edgeCounts.length } : null,
        onToggleExpand: handleToggleExpand,
        onOpenFilter: openMenuAt,
        onSelectNode: handleSelectNode,
      };
    };

    const out: Node[] = [];

    // 1. Swimlane containers (cards render inside so >5-item lanes scroll immediately)
    for (const lane of layout.lanes) {
      const items = lane.nodes.map(toCardData);
      if (proposedId) items.sort((a, b) => Number(!!b.isProposed) - Number(!!a.isProposed));
      out.push({
        id: lane.id,
        type: "swimlane",
        position: manualPositions.get(lane.id) ?? { x: lane.x, y: lane.y },
        selectable: false,
        zIndex: 0,
        data: {
          groupKey: lane.groupKey,
          edgeType: lane.edgeType,
          side: lane.side,
          totalCount: lane.totalCount,
          collapsed: lane.collapsed,
          scrollable: lane.scrollable,
          width: lane.width,
          height: lane.height,
          items,
          onToggleCollapse: toggleGroupCollapse,
        } satisfies SwimlaneNodeData,
      });
    }

    // 2. Centre node card
    if (layout.center) {
      const p = layout.center;
      out.push({
        id: p.ref_id,
        type: "card",
        position: manualPositions.get(p.ref_id) ?? { x: p.x, y: p.y },
        zIndex: 10,
        data: toCardData(p),
      });
    }

    return out;
  }, [
    layout,
    known,
    expanded,
    placed,
    hiddenEdgeTypes,
    links,
    visibleIds,
    refId,
    selected,
    proposedId,
    proposed?.badge,
    centerBadge,
    loading,
    manualPositions,
    toggleGroupCollapse,
    handleToggleExpand,
    openMenuAt,
    handleSelectNode,
  ]);

  const flowEdges = useMemo<Edge[]>(() => {
    const out: Edge[] = [];

    // Map each visible node id to its React Flow node id (the centre card or its containing swimlane).
    const nodeToFlowId = new Map<string, string>();
    if (layout.center) nodeToFlowId.set(layout.center.ref_id, layout.center.ref_id);
    for (const lane of layout.lanes) {
      for (const n of lane.nodes) nodeToFlowId.set(n.ref_id, lane.id);
    }

    // Trunk edges: smooth coloured cubic Beziers from centre/parent to each swimlane
    for (const t of layout.trunkEdges) {
      const color = edgeColor(t.edgeType);
      out.push({
        id: t.id,
        type: "trunk",
        source: t.source,
        target: t.target,
        sourceHandle: t.sourceHandle,
        targetHandle: t.targetHandle,
        label: t.edgeType,
        data: { sourceOffsetY: t.sourceOffsetY, targetOffsetY: t.targetOffsetY },
        style: {
          stroke: color,
          strokeWidth: 1.75,
          opacity: 0.85,
        },
      });
    }

    // Secondary cross-links between already-placed nodes: subtle dashed floating edges
    const seenCross = new Set<string>();
    const crossList: Array<{ key: string; pairKey: string; source: string; target: string; type: string }> = [];
    const pairCounts = new Map<string, number>();
    for (const e of layout.crossEdges) {
      const source = nodeToFlowId.get(e.source);
      const target = nodeToFlowId.get(e.target);
      if (!source || !target || source === target) continue;
      const key = `${source}|${e.type}|${target}`;
      if (seenCross.has(key)) continue;
      seenCross.add(key);
      const pairKey = source < target ? `${source}|${target}` : `${target}|${source}`;
      pairCounts.set(pairKey, (pairCounts.get(pairKey) ?? 0) + 1);
      crossList.push({ key, pairKey, source, target, type: e.type });
    }
    const pairIndex = new Map<string, number>();
    for (const item of crossList) {
      const count = pairCounts.get(item.pairKey) ?? 1;
      const idx = pairIndex.get(item.pairKey) ?? 0;
      pairIndex.set(item.pairKey, idx + 1);
      const offset = count > 1 ? (idx - (count - 1) / 2) * 18 : 0;
      const color = edgeColor(item.type);
      out.push({
        id: `cross:${item.key}`,
        type: "floating",
        source: item.source,
        target: item.target,
        label: item.type,
        data: offset ? { offset } : undefined,
        style: {
          stroke: color,
          strokeWidth: 1.2,
          strokeDasharray: "4 3",
          opacity: 0.7,
        },
      });
    }

    return out;
  }, [layout]);

  const menuNode = contextMenu ? placed.get(contextMenu.nodeId) : undefined;
  const menuEdgeTypes = useMemo(
    () => (menuNode ? edgeTypesForNode(menuNode.ref_id, links.values(), visibleIds, menuNode.from) : []),
    [menuNode, links, visibleIds],
  );
  const menuHidden = menuNode ? hiddenEdgeTypes.get(menuNode.ref_id) : undefined;
  const menuPos = useMemo(() => {
    if (!contextMenu) return null;
    const rect = containerRef.current?.getBoundingClientRect();
    const estHeight = Math.min(320, 76 + Math.max(1, menuEdgeTypes.length) * 32);
    const maxLeft = rect ? Math.max(8, rect.width - MENU_WIDTH - 8) : contextMenu.x;
    const maxTop = rect ? Math.max(8, rect.height - estHeight - 8) : contextMenu.y;
    return {
      left: Math.max(8, Math.min(contextMenu.x, maxLeft)),
      top: Math.max(8, Math.min(contextMenu.y, maxTop)),
    };
  }, [contextMenu, menuEdgeTypes.length]);

  const layerDepth = useMemo(() => {
    let max = 0;
    const depthCache = new Map<string, number>([[refId, 0]]);
    const depthOf = (id: string, seen = new Set<string>()): number => {
      const cached = depthCache.get(id);
      if (cached !== undefined) return cached;
      if (seen.has(id)) return 0;
      const node = layout.nodePositions.get(id);
      if (!node) return 0;
      seen.add(id);
      const d = node.from ? depthOf(node.from, seen) + 1 : Math.abs(node.col);
      depthCache.set(id, d);
      return d;
    };
    for (const p of layout.nodePositions.values()) {
      const d = Math.max(Math.abs(p.col), depthOf(p.ref_id));
      if (d > max) max = d;
    }
    return max;
  }, [layout, refId]);

  const placedCount = useMemo(
    () => [...visible.values()].filter((p) => reachable.has(p.ref_id)).length,
    [visible, reachable],
  );

  return (
    <div
      ref={containerRef}
      className={cn("relative rounded-lg border [&_[data-handlepos]]:invisible", className)}
      style={{ height }}
      data-testid="node-graph"
    >
      {error && <p className="absolute left-3 top-3 z-10 rounded bg-card px-2 py-1 text-sm text-warning shadow">{error}</p>}
      {!compact && (
        <div
          data-testid="node-graph-layers"
          className="absolute right-3 top-3 z-10 flex items-center gap-2 rounded-full border bg-card/95 px-2.5 py-1 text-[11px] text-muted-foreground shadow-sm backdrop-blur"
        >
          {loading ? (
            <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
          ) : (
            <Layers className="size-3.5 text-muted-foreground" />
          )}
          <span className="tabular-nums">
            {placedCount} {placedCount === 1 ? "node" : "nodes"}
            {limitReached && multiLayer ? ` (limit ${maxNodes})` : ""}
            {layerDepth > 0 ? ` · ${layerDepth} ${layerDepth === 1 ? "layer" : "layers"}` : ""}
          </span>
          <button
            type="button"
            data-testid="node-graph-layer-toggle"
            onClick={() => setMultiLayer((v) => !v)}
            disabled={!!loading}
            className="rounded-full border bg-background/80 px-2 py-0.5 text-[10px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            title={multiLayer ? "Show only immediate neighbours (1 layer)" : `Show connected layers (up to ${maxNodes} nodes)`}
          >
            {multiLayer ? "1 layer" : `All layers (max ${maxNodes})`}
          </button>
        </div>
      )}
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        fitView
        colorMode={theme === "dark" ? "dark" : "light"}
        fitViewOptions={{ maxZoom: 1, padding: 0.14 }}
        onInit={(i) => {
          flow.current = i;
        }}
        onNodesChange={(changes) => {
          if (fitPending.current && changes.some((c) => c.type === "dimensions")) {
            fitPending.current = false;
            fit();
          }
          const moved = changes.filter(
            (c): c is { id: string; type: "position"; position: { x: number; y: number } } =>
              c.type === "position" && !!c.position,
          );
          if (moved.length) {
            setManualPositions((prev) => {
              const next = new Map(prev);
              for (const c of moved) next.set(c.id, c.position);
              return next;
            });
          }
        }}
        nodesConnectable={false}
        nodesDraggable={true}
        proOptions={{ hideAttribution: true }}
        onPaneClick={() => {
          setContextMenu(null);
          onDeselect?.();
        }}
        onMoveStart={(e) => {
          if (e) setContextMenu(null);
        }}
        onNodeClick={(_e, n) => {
          if (proposedId && n.id === proposedId) return;
          const p = placed.get(n.id);
          if (p) handleSelectNode({ ref_id: p.ref_id, node_type: p.node_type, name: p.name });
        }}
        onNodeContextMenu={(e, n) => {
          if (proposedId && n.id === proposedId) return;
          const p = placed.get(n.id);
          if (!p) return;
          e.preventDefault();
          openMenuAt(n.id, e.clientX, e.clientY);
        }}
      >
        <Background />
        <Controls showInteractive={false} />
        <FitOnResize fit={fit} />
      </ReactFlow>
      {menuNode && menuPos && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={`Edge types for ${readableLabel(menuNode.name) || menuNode.ref_id}`}
          data-testid="node-edge-menu"
          style={{ left: menuPos.left, top: menuPos.top }}
          className="absolute z-30 w-60 rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg"
          onContextMenu={(e) => e.preventDefault()}
        >
          <p className="truncate px-2 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Edge types
          </p>
          {menuEdgeTypes.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">No linked edges shown</p>
          ) : (
            <>
              <div className="max-h-60 overflow-y-auto">
                {menuEdgeTypes.map(({ type, count }) => {
                  const on = !menuHidden?.has(type);
                  const color = edgeColor(type);
                  return (
                    <button
                      key={type}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={on}
                      data-testid={`edge-type-${type}`}
                      onClick={() => setHiddenEdgeTypes((prev) => toggleNodeEdgeType(prev, menuNode.ref_id, type))}
                      className={cn(
                        "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-muted",
                        !on && "text-muted-foreground",
                      )}
                    >
                      <Check className={cn("size-3.5 shrink-0", on ? "opacity-100" : "opacity-0")} />
                      <span className="size-2 shrink-0 rounded-full" style={{ background: color, opacity: on ? 1 : 0.35 }} />
                      <span className="flex-1 truncate font-mono text-xs">{type}</span>
                      <span className="text-xs tabular-nums text-muted-foreground">{count.toLocaleString()}</span>
                    </button>
                  );
                })}
              </div>
              <div className="mt-1 border-t px-1 pt-1">
                <button
                  type="button"
                  role="menuitem"
                  data-testid="edge-type-show-all"
                  onClick={() => setHiddenEdgeTypes((prev) => clearNodeEdgeTypes(prev, menuNode.ref_id))}
                  className={cn(
                    "flex w-full items-center rounded-md px-2 py-1 text-left text-xs hover:bg-muted",
                    menuHidden?.size ? "font-medium text-foreground" : "text-muted-foreground",
                  )}
                >
                  Show all
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
