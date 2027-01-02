import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { SeededConceptIcon } from "./SeededConceptIcon";
import {
  clearNodeEdgeTypes,
  edgeTypesForNode,
  hiddenEdgeCountsForNode,
  isLinkHiddenByNode,
  reachableFrom,
  toggleNodeEdgeType,
  type GraphLink,
  type HiddenEdgeCount,
} from "../lib/node-graph-filter";
import {
  computeCardToggleState,
  computeFocusHighlight,
  countCommittedDrawnEdges,
  createHoverController,
  DEFAULT_MAX_NODES,
  edgeArrowBadgeOnCubicBezier,
  expandNeighborhood,
  fetchAllEdgeTypeNeighbors,
  HIDDEN_EDGE_ROW_HEIGHT,
  LANE_HEADER_HEIGHT,
  layoutGraph,
  layoutHoverPreview,
  mergeNeighborExpansion,
  type HoverController,
  type LayoutNodeInput,
  type NeighborRecord,
} from "../lib/node-graph-layout";
import { EdgeDirectionCircle, FloatingEdge } from "./FloatingEdge";

interface TrunkEdgeData extends Record<string, unknown> {
  sourceOffsetY?: number;
  targetOffsetY?: number;
}

const LabeledTrunkEdge = memo(function LabeledTrunkEdge({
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
  const edgeOpacity = typeof style?.opacity === "number" ? style.opacity : undefined;
  return (
    <>
      <BaseEdge id={id} path={path} interactionWidth={0} {...(style ? { style } : {})} />
      {badge && <EdgeDirectionCircle badge={badge} color={color} edgeType={text} opacity={edgeOpacity} />}
      {text ? (
        <EdgeLabelRenderer>
          <span
            data-testid="trunk-edge-label"
            data-edge-type={text}
            title={text}
            className="nodrag nopan pointer-events-none absolute max-w-[120px] truncate rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium leading-tight tracking-tight shadow-xs"
            style={{
              transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)`,
              background: color ? `color-mix(in oklab, ${color} 14%, var(--background))` : "var(--background)",
              borderColor: color ? `color-mix(in oklab, ${color} 45%, var(--border))` : "var(--border)",
              color: color ? `color-mix(in oklab, ${color} 70%, var(--foreground))` : "var(--foreground)",
              opacity: typeof style?.opacity === "number" ? style.opacity : undefined,
            }}
          >
            {text}
          </span>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
});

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
  /** Walk the full chain of incoming ancestors up to the top root even when `defaultMultiLayer` is false. */
  expandAncestors?: boolean;
  /** A node was clicked. Its chip opens or folds its neighbours instead. */
  onSelect?: (node: { ref_id: string; node_type: string; name: string }) => void;
  /** The selected node was deselected (clicking the already-selected node or empty canvas). */
  onDeselect?: () => void;
  /** The node to mark as picked (beyond `refId`'s bold border). */
  selected?: string | null;
  /** Node types not drawn (the centre always is); toggling one refits, it reads nothing again. */
  hiddenTypes?: ReadonlySet<string>;
  /** Edge types whose connected nodes are hidden by default; each connected node shows a toggleable count indicator when present. */
  defaultHiddenEdgeTypes?: readonly string[];
  /** Maximum nodes loaded automatically across layers (default 50). */
  maxNodes?: number;
  /** The canvas's height in px. */
  height?: number;
  className?: string;
}

type Placed = LayoutNodeInput;
type Link = GraphLink;

const MENU_WIDTH = 240;
const HOVER_FETCH_DELAY_MS = 120;
const HOVER_LEAVE_DELAY_MS = 60;
const EMPTY_ID_SET = new Set<string>();

interface CardNodeData extends Record<string, unknown> {
  refId: string;
  name: string;
  nodeType: string;
  seeded?: boolean;
  seededRepo?: string;
  width: number;
  height: number;
  isCenter: boolean;
  isSelected: boolean;
  isHovered?: boolean;
  isPreview?: boolean;
  isPreviewLoading?: boolean;
  highlighted?: boolean;
  dimmed?: boolean;
  isProposed?: boolean;
  badge?: string;
  isLoading: boolean;
  canFold: boolean;
  more: number;
  showToggle: boolean;
  filterSummary: { shown: number; total: number } | null;
  hiddenEdgeCounts?: HiddenEdgeCount[];
  loadingHiddenEdgeType?: string | null;
  onToggleExpand: (refId: string, canFold: boolean) => void;
  onToggleHiddenEdge?: (refId: string, edgeType: string) => void;
  onOpenFilter: (refId: string, clientX: number, clientY: number) => void;
  onSelectNode?: (node: { ref_id: string; node_type: string; name: string }) => void;
  onHoverStart?: (refId: string) => void;
  onHoverEnd?: (refId: string) => void;
}

interface SwimlaneNodeData extends Record<string, unknown> {
  groupKey: string;
  edgeType: string;
  side: "incoming" | "outgoing";
  totalCount: number;
  collapsed: boolean;
  scrollable: boolean;
  isPreview?: boolean;
  highlighted?: boolean;
  dimmed?: boolean;
  width: number;
  height: number;
  items: CardNodeData[];
  onToggleCollapse: (groupKey: string) => void;
}

const NodeCardContent = memo(function NodeCardContent({ data, inLane }: { data: CardNodeData; inLane?: boolean }) {
  const color = data.isProposed ? "#10b981" : nodeColor(data.nodeType);
  const label = readableLabel(data.name) || data.refId.slice(0, 8);
  const ringShadow = data.isSelected
    ? `0 0 0 3px color-mix(in oklab, ${color} 28%, transparent)`
    : data.isHovered || data.highlighted
      ? `0 0 0 2px color-mix(in oklab, ${color} 22%, transparent)`
      : undefined;
  return (
    <div
      data-testid={data.isProposed ? "proposed-card" : inLane ? "swimlane-card" : data.isCenter ? "center-card" : "node-card"}
      data-node-id={data.refId}
      data-preview={data.isPreview ? "true" : undefined}
      data-highlighted={data.highlighted ? "true" : undefined}
      data-dimmed={data.dimmed ? "true" : undefined}
      style={{
        width: inLane ? "100%" : data.width,
        height: data.height,
        borderColor: data.isProposed
          ? "color-mix(in oklab, #10b981 65%, var(--border))"
          : data.isCenter || data.isHovered || data.highlighted
            ? color
            : `color-mix(in oklab, ${color} 35%, var(--border))`,
        borderWidth: data.isCenter || data.isProposed ? 2 : 1,
        borderStyle: data.isProposed || data.isPreview ? "dashed" : "solid",
        background: data.isProposed
          ? "color-mix(in oklab, #10b981 10%, var(--card))"
          : data.isCenter
            ? `color-mix(in oklab, ${color} 8%, var(--card))`
            : "var(--card)",
        color: "var(--card-foreground)",
        opacity: data.isLoading ? 0.6 : data.dimmed ? 0.35 : 1,
        ...(ringShadow ? { boxShadow: ringShadow } : {}),
      }}
      onMouseEnter={!data.isProposed && !data.isPreview && data.onHoverStart ? () => data.onHoverStart?.(data.refId) : undefined}
      onMouseLeave={!data.isProposed && !data.isPreview && data.onHoverEnd ? () => data.onHoverEnd?.(data.refId) : undefined}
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
        "relative flex shrink-0 flex-col justify-center rounded-lg px-3 py-1.5 shadow-xs transition-[opacity,box-shadow] duration-150 hover:shadow-sm",
        !data.isProposed && !data.isPreview && "cursor-pointer",
        data.isPreview && "pointer-events-none",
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
      <div className="flex w-full min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <span className={cn("truncate text-xs", data.isCenter || data.isProposed ? "font-semibold" : "font-medium")} title={label}>
            {label}
          </span>
          <span className="mt-0.5 flex items-center gap-1.5 text-[10px] text-muted-foreground">
            <span className="size-1.5 shrink-0 rounded-full" style={{ background: color }} />
            <span className="truncate">{data.nodeType}</span>
            {data.nodeType === "Concept" && <SeededConceptIcon seeded={data.seeded} repository={data.seededRepo} size={10} />}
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
      {data.hiddenEdgeCounts && data.hiddenEdgeCounts.length > 0 && (
        <div
          className="mt-1 flex w-full flex-wrap items-center gap-1"
          data-testid="node-hidden-edge-counts"
        >
          {data.hiddenEdgeCounts.map((item) => {
            const eColor = edgeColor(item.type);
            const busy = data.loadingHiddenEdgeType === item.type;
            return (
              <button
                key={item.type}
                type="button"
                aria-pressed={item.revealed}
                aria-label={`${item.revealed ? "Hide" : "Show"} ${item.count} ${item.label} ${item.count === 1 ? "node" : "nodes"} on ${label}`}
                title={item.revealed ? `Hide ${item.label} (${item.count})` : `Show ${item.label} (${item.count})`}
                data-testid={`hidden-edge-toggle-${item.type}`}
                disabled={busy}
                onClick={(e) => {
                  e.stopPropagation();
                  data.onToggleHiddenEdge?.(data.refId, item.type);
                }}
                style={
                  item.revealed
                    ? {
                        borderColor: `color-mix(in oklab, ${eColor} 55%, var(--border))`,
                        background: `color-mix(in oklab, ${eColor} 14%, var(--card))`,
                      }
                    : undefined
                }
                className={cn(
                  "nodrag nopan inline-flex h-[18px] items-center gap-1 rounded-full border px-1.5 text-[10px] leading-none transition-colors",
                  item.revealed
                    ? "font-medium text-foreground"
                    : "border-border/80 bg-background/80 text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {busy ? (
                  <Loader2 className="size-2.5 shrink-0 animate-spin" />
                ) : (
                  <span
                    className="size-1.5 shrink-0 rounded-full"
                    style={{ background: eColor, opacity: item.revealed ? 1 : 0.7 }}
                  />
                )}
                <span className="truncate">{item.label}</span>
                <span className="tabular-nums font-medium">{item.count.toLocaleString()}</span>
              </button>
            );
          })}
        </div>
      )}
      {data.isPreviewLoading && (
        <span
          aria-label="Loading linked nodes"
          data-testid="node-preview-loading"
          className="pointer-events-none absolute -right-1.5 -top-1.5 flex size-4 items-center justify-center rounded-full border bg-card text-muted-foreground shadow-xs"
        >
          <Loader2 className="size-2.5 animate-spin" />
        </span>
      )}
    </div>
  );
});

const SwimlaneNode = memo(function SwimlaneNode({ data }: NodeProps<Node<SwimlaneNodeData>>) {
  const color = edgeColor(data.edgeType);
  return (
    <div
      data-testid={`swimlane-${data.edgeType}`}
      data-scrollable={data.scrollable ? "true" : undefined}
      data-preview={data.isPreview ? "true" : undefined}
      data-highlighted={data.highlighted ? "true" : undefined}
      data-dimmed={data.dimmed ? "true" : undefined}
      style={{
        width: data.width,
        height: data.height,
        background: `color-mix(in oklab, ${color} 6%, var(--card))`,
        borderColor: `color-mix(in oklab, ${color} ${data.highlighted ? 55 : 32}%, var(--border))`,
        borderStyle: data.isPreview ? "dashed" : "solid",
        opacity: data.dimmed ? 0.35 : 1,
      }}
      className={cn(
        "relative flex flex-col rounded-xl border shadow-xs transition-opacity duration-150",
        data.isPreview && "pointer-events-none",
      )}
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
});

const CardNode = memo(function CardNode({ data }: NodeProps<Node<CardNodeData>>) {
  return <NodeCardContent data={data} />;
});

const NODE_TYPES: NodeTypes = {
  swimlane: SwimlaneNode,
  card: CardNode,
};

const degreeOf = (
  edges: Record<string, number> | undefined,
  only?: string[],
  exclude?: ReadonlySet<string>,
) =>
  Object.entries(edges ?? {}).reduce((n, [t, c]) => {
    const edgeType = t.replace(/^<-/, "");
    if (only?.length && !only.includes(edgeType)) return n;
    if (exclude?.has(edgeType)) return n;
    return n + c;
  }, 0);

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
function FitOnResize({ fit, onVisible }: { fit: () => void; onVisible?: () => void }) {
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);
  useEffect(() => {
    if (width && height) {
      onVisible?.();
      fit();
    }
  }, [width, height, fit, onVisible]);
  return null;
}

/** True while the user's pointer is still over `nodeId`'s committed card element. */
function isPointerOverNodeCard(
  container: HTMLElement | null,
  nodeId: string,
  pointer: { x: number; y: number } | null,
): boolean {
  if (!container) return false;
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(nodeId)
      : nodeId.replace(/["\\]/g, "\\$&");
  const el = container.querySelector<HTMLElement>(`[data-node-id="${escaped}"]:not([data-preview="true"])`);
  if (!el) return false;
  if (el.matches(":hover")) return true;
  if (!pointer) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (pointer.x < rect.left || pointer.x > rect.right || pointer.y < rect.top || pointer.y > rect.bottom) {
    return false;
  }
  const hit = typeof document !== "undefined" && typeof document.elementFromPoint === "function"
    ? document.elementFromPoint(pointer.x, pointer.y)
    : null;
  return !!hit && el.contains(hit);
}

/**
 * A node's neighbourhood in React Flow, arranged in left-to-right columns:
 * incoming/parents on the left, the selected node in the centre, and
 * outgoing/children on the right. Single nodes render directly as cards
 * without a wrapping box; groups of 2+ nodes sharing an edge type in a column
 * render inside a collapsible, scrollable group box.
 */
export function NodeGraph({
  refId,
  edgeTypes,
  proposed,
  centerBadge,
  compact = false,
  defaultMultiLayer = true,
  expandAncestors = false,
  hiddenTypes,
  defaultHiddenEdgeTypes,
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
  const [revealedDefaultHidden, setRevealedDefaultHidden] = useState<Map<string, Set<string>>>(new Map());
  const [loadingHiddenEdge, setLoadingHiddenEdge] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [manualPositions, setManualPositions] = useState<Map<string, { x: number; y: number }>>(new Map());
  const [measuredDimensions, setMeasuredDimensions] = useState<
    Map<string, { width: number; height: number; layoutWidth: number; layoutHeight: number }>
  >(new Map());
  const [multiLayer, setMultiLayer] = useState(defaultMultiLayer);
  const [limitReached, setLimitReached] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ nodeId: string; x: number; y: number } | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoverPreview, setHoverPreview] = useState<{ nodeId: string; around: NeighborRecord[] } | null>(null);
  const [previewLoading, setPreviewLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const edgeKey = useMemo(() => (edgeTypes ?? []).join(","), [edgeTypes]);
  const defaultHiddenKey = useMemo(() => (defaultHiddenEdgeTypes ?? []).join(","), [defaultHiddenEdgeTypes]);
  const defaultHiddenSet = useMemo(
    () => new Set(defaultHiddenEdgeTypes ?? []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [defaultHiddenKey],
  );
  const proposedId = proposed ? (proposed.id ?? "__proposed__") : undefined;
  const proposedKey = proposed ? `${proposedId}|${proposed.name}|${proposed.nodeType ?? "Concept"}|${proposed.edgeType ?? "PARENT_OF"}|${proposed.badge ?? "New"}` : "";
  const flow = useRef<ReactFlowInstance | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const placedRef = useRef(placed);
  placedRef.current = placed;
  const linksRef = useRef(links);
  linksRef.current = links;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const revealedDefaultHiddenRef = useRef(revealedDefaultHidden);
  revealedDefaultHiddenRef.current = revealedDefaultHidden;
  const fetchedDefaultHiddenRef = useRef<Set<string>>(new Set());
  const hoverPreviewRef = useRef(hoverPreview);
  hoverPreviewRef.current = hoverPreview;
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const hoverControllerRef = useRef<HoverController | null>(null);
  const neighborCacheRef = useRef<Map<string, NeighborRecord[]>>(new Map());
  const seededByRef = useRef<Map<string, { seeded: true; seededRepo?: string }>>(new Map());
  const inFlightRef = useRef<Map<string, Promise<NeighborRecord[]>>>(new Map());
  const layoutSizesRef = useRef<Map<string, { width: number; height: number }>>(new Map());
  /** Opening places nodes: fit them in once React Flow has measured them (`onNodesChange`). */
  const fitPending = useRef(false);
  const fit = useCallback(
    () => requestAnimationFrame(() => void flow.current?.fitView({ duration: 280, maxZoom: 1, padding: 0.14 })),
    [],
  );
  const clearFitPending = useCallback(() => {
    fitPending.current = false;
  }, []);

  useEffect(
    () => () => {
      hoverControllerRef.current?.reset();
    },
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

  /** Fetch all neighbours for `id` across every edge type, cached and deduplicated per graph load. */
  const fetchNodeNeighbors = useCallback(
    async (
      id: string,
      edges?: Record<string, number>,
      direction?: "forward" | "reverse",
    ): Promise<NeighborRecord[]> => {
      const cached = neighborCacheRef.current.get(id);
      if (cached) return direction ? cached.filter((r) => r.direction === direction) : cached;
      if (direction) {
        const rows = await getNeighbors(client, id, { edgeTypes, direction });
        for (const r of rows) {
          if (r.seeded) seededByRef.current.set(r.ref_id, { seeded: true, ...(r.seededRepo ? { seededRepo: r.seededRepo } : {}) });
        }
        return defaultHiddenSet.size ? rows.filter((r) => !defaultHiddenSet.has(r.edge_type)) : rows;
      }
      const inflight = inFlightRef.current.get(id);
      if (inflight) return inflight;
      const promise = fetchAllEdgeTypeNeighbors({
        edges,
        onlyEdgeTypes: edgeTypes,
        excludeEdgeTypes: defaultHiddenSet.size ? defaultHiddenSet : undefined,
        fetch: async (filter) => {
          const rows = await getNeighbors(client, id, filter);
          for (const r of rows) {
            if (r.seeded) seededByRef.current.set(r.ref_id, { seeded: true, ...(r.seededRepo ? { seededRepo: r.seededRepo } : {}) });
          }
          return rows;
        },
      }).then(
        (rows) => {
          neighborCacheRef.current.set(id, rows);
          inFlightRef.current.delete(id);
          return rows;
        },
        (err) => {
          inFlightRef.current.delete(id);
          throw err;
        },
      );
      inFlightRef.current.set(id, promise);
      return promise;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, edgeKey, defaultHiddenKey],
  );

  /** Permanently commit `id`'s neighbours into `placed`/`links`/`expanded` (e.g. on tap/click or expand). */
  const commitNodeNeighbors = useCallback(
    (id: string, around: readonly NeighborRecord[], opts: { refitIfEmpty?: boolean } = {}) => {
      if (!placedRef.current.has(id)) return;
      const merged = mergeNeighborExpansion({
        nodeId: id,
        around,
        placed: placedRef.current,
        links: linksRef.current,
        degreeOf: (e) => degreeOf(e, edgeTypes, defaultHiddenSet),
      });
      placedRef.current = merged.placed;
      linksRef.current = merged.links;
      setPlaced(merged.placed);
      setLinks(merged.links);
      setExpanded((prev) => {
        const next = new Set(prev).add(id);
        expandedRef.current = next;
        return next;
      });
      setHoverPreview((prev) => (prev?.nodeId === id ? null : prev));
      if (merged.addedNodeIds.size > 0) fitPending.current = true;
      else if (opts.refitIfEmpty) fit();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [edgeKey, defaultHiddenKey, fit],
  );

  /** Toggle a default-hidden edge type (e.g. ACCESSED / IN_RUN) on a single node, fetching on first reveal. */
  const handleToggleHiddenEdge = useCallback(
    async (nodeId: string, edgeType: string) => {
      const currentlyRevealed = revealedDefaultHiddenRef.current.get(nodeId)?.has(edgeType) ?? false;
      if (currentlyRevealed) {
        setRevealedDefaultHidden((prev) => {
          const next = toggleNodeEdgeType(prev, nodeId, edgeType);
          revealedDefaultHiddenRef.current = next;
          return next;
        });
        return;
      }

      // Clear any explicit hide for this edge type on this node so revealing always shows it.
      setHiddenEdgeTypes((prev) => {
        if (!prev.get(nodeId)?.has(edgeType)) return prev;
        return toggleNodeEdgeType(prev, nodeId, edgeType);
      });
      setRevealedDefaultHidden((prev) => {
        const next = toggleNodeEdgeType(prev, nodeId, edgeType);
        revealedDefaultHiddenRef.current = next;
        return next;
      });

      const fetchKey = `${nodeId}|${edgeType}`;
      if (fetchedDefaultHiddenRef.current.has(fetchKey)) {
        fitPending.current = true;
        return;
      }

      setLoadingHiddenEdge(fetchKey);
      try {
        const around = await fetchAllEdgeTypeNeighbors({
          edges: placedRef.current.get(nodeId)?.edges,
          onlyEdgeTypes: [edgeType],
          fetch: async (filter) => {
            const rows = await getNeighbors(client, nodeId, filter);
            for (const r of rows) {
              if (r.seeded) seededByRef.current.set(r.ref_id, { seeded: true, ...(r.seededRepo ? { seededRepo: r.seededRepo } : {}) });
            }
            return rows;
          },
        });
        fetchedDefaultHiddenRef.current.add(fetchKey);
        if (!placedRef.current.has(nodeId)) return;
        const merged = mergeNeighborExpansion({
          nodeId,
          around,
          placed: placedRef.current,
          links: linksRef.current,
          degreeOf: (e) => degreeOf(e, edgeTypes, defaultHiddenSet),
        });
        placedRef.current = merged.placed;
        linksRef.current = merged.links;
        setPlaced(merged.placed);
        setLinks(merged.links);
        setError(null);
        if (merged.addedNodeIds.size > 0) fitPending.current = true;
        else fit();
      } catch (e) {
        setRevealedDefaultHidden((prev) => {
          const next = toggleNodeEdgeType(prev, nodeId, edgeType);
          revealedDefaultHiddenRef.current = next;
          return next;
        });
        setError(errorText(e));
      } finally {
        setLoadingHiddenEdge((cur) => (cur === fetchKey ? null : cur));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, edgeKey, defaultHiddenKey, fit],
  );

  /** Read `id`'s neighbours and place new ones in the appropriate left/right column. */
  const expand = useCallback(
    async (id: string, at: Map<string, Placed>, opts: { refitIfEmpty?: boolean } = { refitIfEmpty: true }) => {
      setLoading(id);
      try {
        const around = await fetchNodeNeighbors(id, at.get(id)?.edges);
        commitNodeNeighbors(id, around, opts);
        setError(null);
      } catch (e) {
        setError(errorText(e));
      } finally {
        setLoading(null);
      }
    },
    [fetchNodeNeighbors, commitNodeNeighbors],
  );

  /** Fold `id`: what its opening placed goes, and so does what those openings placed. */
  const collapse = useCallback(
    (id: string) => {
      const gone = placedUnder(placed, id);
      const nextPlaced = new Map([...placed].filter(([k]) => !gone.has(k)));
      placedRef.current = nextPlaced;
      setPlaced(nextPlaced);
      setExpanded((prev) => {
        const next = new Set([...prev].filter((k) => k !== id && !gone.has(k)));
        expandedRef.current = next;
        return next;
      });
      setHoverPreview((prev) => (prev && (prev.nodeId === id || gone.has(prev.nodeId)) ? null : prev));
      setHiddenEdgeTypes((prev) => {
        if (!prev.size) return prev;
        const next = new Map<string, Set<string>>();
        for (const [k, v] of prev) {
          if (!gone.has(k)) next.set(k, v);
        }
        return next;
      });
      setRevealedDefaultHidden((prev) => {
        if (!prev.size) return prev;
        const next = new Map<string, Set<string>>();
        for (const [k, v] of prev) {
          if (!gone.has(k)) next.set(k, v);
        }
        revealedDefaultHiddenRef.current = next;
        return next;
      });
      setContextMenu((prev) => (prev && gone.has(prev.nodeId) ? null : prev));
      fit();
    },
    [placed, fit],
  );

  useEffect(() => {
    let alive = true;
    hoverControllerRef.current?.reset();
    neighborCacheRef.current = new Map();
    inFlightRef.current = new Map();
    fetchedDefaultHiddenRef.current = new Set();
    const emptyPlaced = new Map<string, Placed>();
    const emptyLinks = new Map<string, Link>();
    placedRef.current = emptyPlaced;
    linksRef.current = emptyLinks;
    expandedRef.current = new Set();
    revealedDefaultHiddenRef.current = new Map();
    setPlaced(emptyPlaced);
    setLinks(emptyLinks);
    setExpanded(new Set());
    setHiddenEdgeTypes(new Map());
    setRevealedDefaultHidden(new Map());
    setLoadingHiddenEdge(null);
    setCollapsedGroups(new Set());
    setManualPositions(new Map());
    setMeasuredDimensions(new Map());
    setLimitReached(false);
    setContextMenu(null);
    setHoveredNodeId(null);
    setHoverPreview(null);
    setPreviewLoading(null);
    setLoading(refId);
    (async () => {
      try {
        const n = (await getNodes(client, [refId])).get(refId);
        if (!alive) return;
        if (!n || "error" in n) throw new Error(n && "error" in n ? n.error : `no node ${refId}`);
        if (n.seeded) seededByRef.current.set(refId, { seeded: true, ...(n.seededRepo ? { seededRepo: n.seededRepo } : {}) });
        const root: Placed = {
          ref_id: refId,
          node_type: n.node_type,
          name: n.name,
          degree: degreeOf(n.edges, edgeTypes, defaultHiddenSet),
          edges: n.edges,
          col: 0,
        };
        const initialPlaced = new Map([[refId, root]]);
        placedRef.current = initialPlaced;
        setPlaced(initialPlaced);
        const result = await expandNeighborhood({
          root,
          fetchNeighbors: (id, edges, direction) => fetchNodeNeighbors(id, edges, direction),
          degreeOf: (e) => degreeOf(e, edgeTypes, defaultHiddenSet),
          maxNodes,
          maxLayers: multiLayer ? Infinity : 1,
          maxIncomingLayers: expandAncestors ? Infinity : undefined,
          isAlive: () => alive,
        });
        if (!alive) return;
        const nextPlaced = new Map(result.placed);
        const nextLinks = new Map(result.links);
        // Preserve any nodes/links revealed by the user (e.g. tapping a count indicator) while BFS was in flight.
        for (const [k, v] of placedRef.current) {
          if (!nextPlaced.has(k)) nextPlaced.set(k, v);
        }
        for (const [k, v] of linksRef.current) {
          if (!nextLinks.has(k)) nextLinks.set(k, v);
        }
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
        placedRef.current = nextPlaced;
        linksRef.current = nextLinks;
        expandedRef.current = result.expanded;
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
  }, [client, refId, edgeKey, defaultHiddenKey, proposedKey, maxNodes, multiLayer, expandAncestors, fit, fetchNodeNeighbors]);

  /** Merge any active hover preview over the committed `(placed, links)` state. */
  const effective = useMemo(() => {
    if (!hoverPreview || !placed.has(hoverPreview.nodeId)) {
      return { placed, links, addedNodeIds: EMPTY_ID_SET, addedLinkKeys: EMPTY_ID_SET };
    }
    return mergeNeighborExpansion({
      nodeId: hoverPreview.nodeId,
      around: hoverPreview.around,
      placed,
      links,
      degreeOf: (e) => degreeOf(e, edgeTypes, defaultHiddenSet),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hoverPreview, placed, links, edgeKey, defaultHiddenKey]);

  const nodeExtraHeight = useMemo(() => {
    if (!defaultHiddenSet.size) return undefined;
    return (node: Placed) => {
      const counts = hiddenEdgeCountsForNode({
        node,
        defaultHiddenEdgeTypes: defaultHiddenSet,
        links: links.values(),
        revealedTypes: revealedDefaultHidden.get(node.ref_id),
        onlyEdgeTypes: edgeTypes,
      });
      return counts.length > 0 ? HIDDEN_EDGE_ROW_HEIGHT : 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultHiddenKey, links, revealedDefaultHidden, edgeKey]);

  /** Committed (non-preview) graph visibility and layout — kept completely stable across hover previews. */
  const baseVisible = useMemo(
    () => new Map([...placed].filter(([id, p]) => id === refId || !hiddenTypes?.has(p.node_type))),
    [placed, hiddenTypes, refId],
  );
  const baseActiveLinks = useMemo(
    () =>
      [...links.entries()].filter(
        ([, e]) =>
          baseVisible.has(e.source) &&
          baseVisible.has(e.target) &&
          !isLinkHiddenByNode(e, hiddenEdgeTypes, placed, defaultHiddenSet, revealedDefaultHidden),
      ),
    [links, baseVisible, hiddenEdgeTypes, placed, defaultHiddenSet, revealedDefaultHidden],
  );
  const baseReachable = useMemo(() => reachableFrom(refId, baseActiveLinks.map(([, e]) => e)), [refId, baseActiveLinks]);
  const baseShown = useMemo(
    () => baseActiveLinks.filter(([, e]) => baseReachable.has(e.source) && baseReachable.has(e.target)),
    [baseActiveLinks, baseReachable],
  );
  const baseLayout = useMemo(() => {
    const reachableNodes = [...baseVisible.values()].filter((p) => baseReachable.has(p.ref_id));
    return layoutGraph({
      rootId: refId,
      nodes: reachableNodes,
      links: baseShown.map(([, e]) => e),
      collapsedGroups,
      expandedNodes: expanded,
      proposedId,
      nodeExtraHeight,
    });
  }, [refId, baseVisible, baseReachable, baseShown, collapsedGroups, expanded, proposedId, nodeExtraHeight]);

  const baseVisibleIds = useMemo(() => new Set(baseVisible.keys()), [baseVisible]);
  /** Incident edge counts strictly from committed `(placed, links)`, invariant during hover preview. */
  const committedDrawnCounts = useMemo(
    () => countCommittedDrawnEdges(placed, links, defaultHiddenSet.size ? defaultHiddenSet : undefined),
    [placed, links, defaultHiddenSet],
  );
  /** What is drawn (including any active hover preview): the centre, and every placed/previewed node of a type not hidden. */
  const visible = useMemo(
    () => new Map([...effective.placed].filter(([id, p]) => id === refId || !hiddenTypes?.has(p.node_type))),
    [effective.placed, hiddenTypes, refId],
  );
  const visibleIds = useMemo(() => new Set(visible.keys()), [visible]);
  /** Edges both of whose ends are visible and not hidden by a node's edge-type filter. */
  const activeLinks = useMemo(
    () =>
      [...effective.links.entries()].filter(
        ([, e]) =>
          visible.has(e.source) &&
          visible.has(e.target) &&
          !isLinkHiddenByNode(e, hiddenEdgeTypes, effective.placed, defaultHiddenSet, revealedDefaultHidden),
      ),
    [effective.links, visible, hiddenEdgeTypes, effective.placed, defaultHiddenSet, revealedDefaultHidden],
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

  // A filter or group toggle moves what is drawn: refit to it.
  useEffect(() => {
    fit();
  }, [hiddenTypes, hiddenEdgeTypes, revealedDefaultHidden, collapsedGroups, fit]);

  const openMenuAt = useCallback((nodeId: string, clientX: number, clientY: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    const x = rect ? clientX - rect.left : clientX;
    const y = rect ? clientY - rect.top : clientY;
    setContextMenu({ nodeId, x, y });
  }, []);

  const handleToggleExpand = useCallback(
    (nodeId: string, canFold: boolean) => {
      if (canFold) collapse(nodeId);
      else void expand(nodeId, placedRef.current);
    },
    [collapse, expand],
  );

  const fetchNodeNeighborsRef = useRef(fetchNodeNeighbors);
  fetchNodeNeighborsRef.current = fetchNodeNeighbors;

  if (!hoverControllerRef.current) {
    hoverControllerRef.current = createHoverController({
      fetchDelayMs: HOVER_FETCH_DELAY_MS,
      leaveDelayMs: HOVER_LEAVE_DELAY_MS,
      shouldPreview: (nodeId) => placedRef.current.has(nodeId) && !expandedRef.current.has(nodeId),
      isPreviewActive: (nodeId) => hoverPreviewRef.current?.nodeId === nodeId || inFlightRef.current.has(nodeId),
      isPointerOver: (nodeId) => isPointerOverNodeCard(containerRef.current, nodeId, lastPointerRef.current),
      onHoverChange: (nodeId) => {
        setHoveredNodeId((cur) => (cur === nodeId ? cur : nodeId));
      },
      onRequestPreview: (nodeId) => {
        const cached = neighborCacheRef.current.get(nodeId);
        if (cached) {
          setHoverPreview((cur) => (cur?.nodeId === nodeId && cur.around === cached ? cur : { nodeId, around: cached }));
          setPreviewLoading((cur) => (cur === null ? cur : null));
          return;
        }
        setPreviewLoading(nodeId);
        void fetchNodeNeighborsRef
          .current(nodeId, placedRef.current.get(nodeId)?.edges)
          .then((around) => {
            if (hoverControllerRef.current?.current() === nodeId && !expandedRef.current.has(nodeId)) {
              setHoverPreview({ nodeId, around });
            }
          })
          .catch(() => {
            // Hover preview is best-effort; clicking surfaces errors via `expand`.
          })
          .finally(() => {
            setPreviewLoading((cur) => (cur === nodeId ? null : cur));
          });
      },
      onClearPreview: (nodeId) => {
        setHoverPreview((prev) => (!nodeId || prev?.nodeId === nodeId ? null : prev));
        setPreviewLoading((cur) => (!nodeId || cur === nodeId ? null : cur));
      },
    });
  }

  const handleHoverStart = useCallback(
    (nodeId: string) => {
      if (compact) return;
      hoverControllerRef.current?.start(nodeId);
    },
    [compact],
  );

  const handleHoverEnd = useCallback((nodeId: string) => {
    hoverControllerRef.current?.end(nodeId);
  }, []);

  const handleSelectNode = useCallback(
    (node: { ref_id: string; node_type: string; name: string }) => {
      setContextMenu(null);
      // Tap/click keeps the node's linked nodes and edges on the view instead of
      // disappearing when the mouse leaves (or fetches them directly on touch/fast click).
      if (!compact && placedRef.current.has(node.ref_id) && !expandedRef.current.has(node.ref_id)) {
        const currentPreview = hoverPreviewRef.current;
        const cached =
          currentPreview?.nodeId === node.ref_id
            ? currentPreview.around
            : neighborCacheRef.current.get(node.ref_id);
        if (cached) {
          commitNodeNeighbors(node.ref_id, cached, { refitIfEmpty: false });
        } else {
          void expand(node.ref_id, placedRef.current, { refitIfEmpty: false });
        }
      }
      if (selected === node.ref_id && onDeselect) {
        onDeselect();
        return;
      }
      onSelect?.(node);
    },
    [compact, commitNodeNeighbors, expand, selected, onSelect, onDeselect],
  );

  const layout = useMemo(() => {
    if (!hoverPreview || !baseLayout.nodePositions.has(hoverPreview.nodeId)) return baseLayout;
    const previewNodes: Placed[] = [];
    for (const id of effective.addedNodeIds) {
      const p = visible.get(id);
      if (p && reachable.has(id)) previewNodes.push(p);
    }
    const previewLinks: Link[] = [];
    for (const [k, e] of shown) {
      if (effective.addedLinkKeys.has(k)) previewLinks.push(e);
    }
    return layoutHoverPreview(baseLayout, {
      focusNodeId: hoverPreview.nodeId,
      previewNodes,
      previewLinks,
      manualPositions,
    });
  }, [baseLayout, hoverPreview, effective.addedNodeIds, effective.addedLinkKeys, visible, reachable, shown, manualPositions]);

  const activeFocusId = !compact
    ? hoveredNodeId && effective.placed.has(hoveredNodeId)
      ? hoveredNodeId
      : selected && selected !== refId && effective.placed.has(selected)
        ? selected
        : null
    : null;

  const focusHighlight = useMemo(
    () => (activeFocusId ? computeFocusHighlight(activeFocusId, layout, shown.map(([, e]) => e)) : null),
    [activeFocusId, layout, shown],
  );

  const flowNodes = useMemo<Node[]>(() => {
    const toCardData = (p: { ref_id: string; name: string; node_type: string; width: number; height: number; degree: number; edges?: Record<string, number>; from?: string; edgeType?: string }): CardNodeData => {
      const isProposed = !!proposedId && p.ref_id === proposedId;
      const isCenter = p.ref_id === refId;
      const isPreview = effective.addedNodeIds.has(p.ref_id);
      const { more, canFold, showToggle } = computeCardToggleState({
        refId: p.ref_id,
        degree: p.degree,
        isProposed,
        isPreview,
        expanded,
        placed,
        drawnCounts: committedDrawnCounts,
      });
      const hiddenForNode = hiddenEdgeTypes.get(p.ref_id);
      const edgeCounts = hiddenForNode?.size ? edgeTypesForNode(p.ref_id, links.values(), baseVisibleIds, p.from) : null;
      const shownTypeCount = edgeCounts ? edgeCounts.filter((c) => !hiddenForNode!.has(c.type)).length : 0;
      const hiddenEdgeCounts =
        !isProposed && !isPreview && defaultHiddenSet.size
          ? hiddenEdgeCountsForNode({
              node: p,
              defaultHiddenEdgeTypes: defaultHiddenSet,
              links: links.values(),
              revealedTypes: revealedDefaultHidden.get(p.ref_id),
              onlyEdgeTypes: edgeTypes,
            })
          : undefined;
      const loadingHiddenEdgeType =
        loadingHiddenEdge && loadingHiddenEdge.startsWith(`${p.ref_id}|`)
          ? loadingHiddenEdge.slice(p.ref_id.length + 1)
          : null;
      const highlighted = !!focusHighlight && focusHighlight.linkedNodeIds.has(p.ref_id);
      const dimmed = !!focusHighlight && !focusHighlight.linkedNodeIds.has(p.ref_id);
      const sm = seededByRef.current.get(p.ref_id);
      return {
        refId: p.ref_id,
        name: p.name,
        nodeType: p.node_type,
        ...(sm ? { seeded: sm.seeded, seededRepo: sm.seededRepo } : {}),
        width: p.width,
        height: p.height,
        isCenter,
        isSelected: p.ref_id === selected,
        isHovered: p.ref_id === hoveredNodeId,
        isPreview,
        isPreviewLoading: previewLoading === p.ref_id,
        highlighted,
        dimmed,
        isProposed,
        badge: isProposed ? (proposed?.badge ?? "New") : isCenter ? centerBadge : undefined,
        isLoading: loading === p.ref_id,
        canFold,
        more,
        showToggle,
        filterSummary: edgeCounts && edgeCounts.length > 0 ? { shown: shownTypeCount, total: edgeCounts.length } : null,
        hiddenEdgeCounts: hiddenEdgeCounts && hiddenEdgeCounts.length > 0 ? hiddenEdgeCounts : undefined,
        loadingHiddenEdgeType,
        onToggleExpand: handleToggleExpand,
        onToggleHiddenEdge: handleToggleHiddenEdge,
        onOpenFilter: openMenuAt,
        onSelectNode: handleSelectNode,
        onHoverStart: compact ? undefined : handleHoverStart,
        onHoverEnd: compact ? undefined : handleHoverEnd,
      };
    };

    const out: Node[] = [];
    const sizes = new Map<string, { width: number; height: number }>();

    // 1. Multi-node group containers (cards render inside so >5-item groups scroll immediately)
    for (const lane of layout.lanes) {
      const items = lane.nodes.map(toCardData);
      if (proposedId) items.sort((a, b) => Number(!!b.isProposed) - Number(!!a.isProposed));
      const isPreviewLane = lane.nodes.length > 0 && lane.nodes.every((n) => effective.addedNodeIds.has(n.ref_id));
      const highlighted = !!focusHighlight && focusHighlight.linkedLaneIds.has(lane.id);
      const dimmed = !!focusHighlight && !focusHighlight.linkedLaneIds.has(lane.id);
      sizes.set(lane.id, { width: lane.width, height: lane.height });
      const m = measuredDimensions.get(lane.id);
      const measured =
        m && m.layoutWidth === lane.width && m.layoutHeight === lane.height
          ? { width: m.width, height: m.height }
          : undefined;
      out.push({
        id: lane.id,
        type: "swimlane",
        position: manualPositions.get(lane.id) ?? { x: lane.x, y: lane.y },
        width: lane.width,
        height: lane.height,
        initialWidth: lane.width,
        initialHeight: lane.height,
        ...(measured ? { measured } : {}),
        selectable: false,
        draggable: !isPreviewLane,
        focusable: !isPreviewLane,
        className: isPreviewLane ? "pointer-events-none" : undefined,
        zIndex: 0,
        data: {
          groupKey: lane.groupKey,
          edgeType: lane.edgeType,
          side: lane.side,
          totalCount: lane.totalCount,
          collapsed: lane.collapsed,
          scrollable: lane.scrollable,
          isPreview: isPreviewLane,
          highlighted,
          dimmed,
          width: lane.width,
          height: lane.height,
          items,
          onToggleCollapse: toggleGroupCollapse,
        } satisfies SwimlaneNodeData,
      });
    }

    const pushCardNode = (p: { ref_id: string; name: string; node_type: string; x: number; y: number; width: number; height: number; degree: number; edges?: Record<string, number>; from?: string; edgeType?: string }, zIndex: number) => {
      const isPreview = effective.addedNodeIds.has(p.ref_id);
      sizes.set(p.ref_id, { width: p.width, height: p.height });
      const m = measuredDimensions.get(p.ref_id);
      const measured =
        m && m.layoutWidth === p.width && m.layoutHeight === p.height
          ? { width: m.width, height: m.height }
          : undefined;
      out.push({
        id: p.ref_id,
        type: "card",
        position: manualPositions.get(p.ref_id) ?? { x: p.x, y: p.y },
        width: p.width,
        height: p.height,
        initialWidth: p.width,
        initialHeight: p.height,
        ...(measured ? { measured } : {}),
        draggable: !isPreview,
        focusable: !isPreview,
        className: isPreview ? "pointer-events-none" : undefined,
        zIndex,
        data: toCardData(p),
      });
    };

    // 2. Standalone single-node cards (groups of 1, rendered directly without a wrapping box)
    for (const p of layout.nodes) {
      pushCardNode(p, 5);
    }

    // 3. Centre node card
    if (layout.center) {
      pushCardNode(layout.center, 10);
    }

    layoutSizesRef.current = sizes;
    return out;
  }, [
    layout,
    committedDrawnCounts,
    expanded,
    placed,
    links,
    effective.addedNodeIds,
    hiddenEdgeTypes,
    baseVisibleIds,
    refId,
    selected,
    hoveredNodeId,
    previewLoading,
    focusHighlight,
    compact,
    proposedId,
    proposed?.badge,
    centerBadge,
    loading,
    manualPositions,
    measuredDimensions,
    toggleGroupCollapse,
    handleToggleExpand,
    handleToggleHiddenEdge,
    openMenuAt,
    handleSelectNode,
    handleHoverStart,
    handleHoverEnd,
  ]);

  // Flush a pending fitView once flowNodes has rendered into a visible container
  // (covers cases where nodes already carry computed dimensions or no new
  // ResizeObserver event fires; when hidden 0x0, fitPending stays true for FitOnResize).
  useEffect(() => {
    if (!fitPending.current || flowNodes.length === 0) return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    fitPending.current = false;
    fit();
  }, [flowNodes.length, layout, fit]);

  const flowEdges = useMemo<Edge[]>(() => {
    const out: Edge[] = [];

    // Map each visible node id to its React Flow node id (centre card, standalone card, or containing group box).
    const nodeToFlowId = new Map<string, string>();
    if (layout.center) nodeToFlowId.set(layout.center.ref_id, layout.center.ref_id);
    for (const n of layout.nodes) nodeToFlowId.set(n.ref_id, n.ref_id);
    for (const lane of layout.lanes) {
      for (const n of lane.nodes) nodeToFlowId.set(n.ref_id, lane.id);
    }

    const seenPrimaryFlow = new Set<string>();
    // Primary edges: smooth coloured cubic Beziers between connected cards and group boxes
    for (const t of layout.primaryEdges) {
      seenPrimaryFlow.add(`${t.source}|${t.edgeType}|${t.target}`);
      const color = edgeColor(t.edgeType);
      const isLinked = !focusHighlight || focusHighlight.linkedEdgeIds.has(t.id);
      const isEmphasized = !!focusHighlight && focusHighlight.linkedEdgeIds.has(t.id);
      out.push({
        id: t.id,
        type: "trunk",
        source: t.source,
        target: t.target,
        sourceHandle: t.sourceHandle,
        targetHandle: t.targetHandle,
        label: t.edgeType,
        interactionWidth: 0,
        focusable: false,
        selectable: false,
        className: "pointer-events-none",
        data: { sourceOffsetY: t.sourceOffsetY, targetOffsetY: t.targetOffsetY },
        style: {
          stroke: color,
          strokeWidth: isEmphasized ? 2.5 : 1.75,
          opacity: isLinked ? (isEmphasized ? 1 : 0.85) : 0.16,
        },
      });
    }

    // Secondary cross-links between already-placed nodes: subtle dashed floating edges
    const seenCross = new Set<string>(seenPrimaryFlow);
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
      const edgeId = `cross:${item.key}`;
      const isLinked = !focusHighlight || focusHighlight.linkedEdgeIds.has(edgeId);
      const isEmphasized = !!focusHighlight && focusHighlight.linkedEdgeIds.has(edgeId);
      out.push({
        id: edgeId,
        type: "floating",
        source: item.source,
        target: item.target,
        label: item.type,
        interactionWidth: 0,
        focusable: false,
        selectable: false,
        className: "pointer-events-none",
        data: offset ? { offset } : undefined,
        style: {
          stroke: color,
          strokeWidth: isEmphasized ? 2 : 1.2,
          strokeDasharray: "4 3",
          opacity: isLinked ? (isEmphasized ? 0.95 : 0.7) : 0.12,
        },
      });
    }

    return out;
  }, [layout, focusHighlight]);

  const menuNode = contextMenu ? effective.placed.get(contextMenu.nodeId) : undefined;
  const menuEdgeTypes = useMemo(
    () => (menuNode ? edgeTypesForNode(menuNode.ref_id, effective.links.values(), visibleIds, menuNode.from) : []),
    [menuNode, effective.links, visibleIds],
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
      const node = baseLayout.nodePositions.get(id);
      if (!node) return 0;
      seen.add(id);
      const d = node.from ? depthOf(node.from, seen) + 1 : Math.abs(node.col);
      depthCache.set(id, d);
      return d;
    };
    for (const p of baseLayout.nodePositions.values()) {
      const d = Math.max(Math.abs(p.col), depthOf(p.ref_id));
      if (d > max) max = d;
    }
    return max;
  }, [baseLayout, refId]);

  const placedCount = useMemo(
    () => [...baseVisible.values()].filter((p) => baseReachable.has(p.ref_id)).length,
    [baseVisible, baseReachable],
  );

  return (
    <div
      ref={containerRef}
      className={cn("relative rounded-lg border [&_[data-handlepos]]:invisible", className)}
      style={{ height }}
      data-testid="node-graph"
      onPointerMove={(e) => {
        lastPointerRef.current = { x: e.clientX, y: e.clientY };
      }}
      onPointerLeave={() => {
        lastPointerRef.current = null;
      }}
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
          const rect = containerRef.current?.getBoundingClientRect();
          if (fitPending.current && rect && rect.width > 0 && rect.height > 0) {
            fitPending.current = false;
            fit();
          }
        }}
        onNodesChange={(changes) => {
          const resized = changes.filter(
            (c): c is { id: string; type: "dimensions"; dimensions: { width: number; height: number } } =>
              c.type === "dimensions" &&
              !!c.dimensions &&
              c.dimensions.width > 0 &&
              c.dimensions.height > 0,
          );
          if (resized.length) {
            setMeasuredDimensions((prev) => {
              let next: Map<string, { width: number; height: number; layoutWidth: number; layoutHeight: number }> | null = null;
              for (const c of resized) {
                const expected = layoutSizesRef.current.get(c.id);
                const layoutWidth = expected?.width ?? c.dimensions.width;
                const layoutHeight = expected?.height ?? c.dimensions.height;
                const cur = prev.get(c.id);
                if (
                  !cur ||
                  cur.width !== c.dimensions.width ||
                  cur.height !== c.dimensions.height ||
                  cur.layoutWidth !== layoutWidth ||
                  cur.layoutHeight !== layoutHeight
                ) {
                  next ??= new Map(prev);
                  next.set(c.id, {
                    width: c.dimensions.width,
                    height: c.dimensions.height,
                    layoutWidth,
                    layoutHeight,
                  });
                }
              }
              return next ?? prev;
            });
            const rect = containerRef.current?.getBoundingClientRect();
            if (fitPending.current && rect && rect.width > 0 && rect.height > 0) {
              fitPending.current = false;
              fit();
            }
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
        <FitOnResize fit={fit} onVisible={clearFitPending} />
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
                  const isDefaultHidden = defaultHiddenSet.has(type);
                  const on = isDefaultHidden
                    ? (revealedDefaultHidden.get(menuNode.ref_id)?.has(type) ?? false) && !menuHidden?.has(type)
                    : !menuHidden?.has(type);
                  const color = edgeColor(type);
                  return (
                    <button
                      key={type}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={on}
                      data-testid={`edge-type-${type}`}
                      onClick={() => {
                        if (isDefaultHidden) void handleToggleHiddenEdge(menuNode.ref_id, type);
                        else setHiddenEdgeTypes((prev) => toggleNodeEdgeType(prev, menuNode.ref_id, type));
                      }}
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
