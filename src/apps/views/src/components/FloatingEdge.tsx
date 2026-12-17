import { memo } from "react";
import { BaseEdge, EdgeLabelRenderer, getStraightPath, useInternalNode, type Edge, type EdgeProps, type InternalNode } from "@xyflow/react";
import { edgeArrowBadgeOnLine, type EdgeArrowBadge } from "../lib/node-graph-layout";

interface FloatingEdgeData extends Record<string, unknown> {
  offset?: number;
}

/** Circular directional chevron badge placed along an edge line and rotated to its tangent. */
export const EdgeDirectionCircle = memo(function EdgeDirectionCircle({
  badge,
  color,
  edgeType,
  radius = 9.5,
  opacity,
}: {
  badge: EdgeArrowBadge;
  color?: string;
  edgeType?: string;
  radius?: number;
  opacity?: number;
}) {
  const fill = color ? `color-mix(in oklab, ${color} 14%, var(--background))` : "var(--background)";
  const border = color ? `color-mix(in oklab, ${color} 55%, var(--border))` : "var(--border)";
  const chevron = color ? `color-mix(in oklab, ${color} 80%, var(--foreground))` : "var(--foreground)";
  return (
    <g
      data-testid="edge-direction-badge"
      data-edge-type={edgeType || undefined}
      data-angle={Math.round(badge.angle)}
      transform={`translate(${badge.x}, ${badge.y}) rotate(${badge.angle})`}
      opacity={opacity}
      className="pointer-events-none"
    >
      <circle r={radius} fill={fill} stroke={border} strokeWidth={1.5} />
      <path
        d="M -2.2 -3.8 L 2.6 0 L -2.2 3.8"
        fill="none"
        stroke={chevron}
        strokeWidth={1.9}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </g>
  );
});

/** Where the line from `a`'s centre towards `b`'s centre leaves `a`'s box. */
function border(a: InternalNode, b: InternalNode): { x: number; y: number } {
  const w = (a.measured.width ?? 0) / 2;
  const h = (a.measured.height ?? 0) / 2;
  const ax = a.internals.positionAbsolute.x + w;
  const ay = a.internals.positionAbsolute.y + h;
  const bx = b.internals.positionAbsolute.x + (b.measured.width ?? 0) / 2;
  const by = b.internals.positionAbsolute.y + (b.measured.height ?? 0) / 2;
  const dx = bx - ax;
  const dy = by - ay;
  if (!dx && !dy) return { x: ax, y: ay };
  // Scale the direction until it meets the nearer side.
  const t = Math.min(w ? Math.abs(w / dx || Infinity) : Infinity, h ? Math.abs(h / dy || Infinity) : Infinity);
  return { x: ax + dx * t, y: ay + dy * t };
}

/**
 * A straight edge between two nodes' borders, whichever side faces the
 * other — nodes placed round a ring never meet top-to-bottom, so a
 * handle-to-handle edge loops round them.
 */
export const FloatingEdge = memo(function FloatingEdge({ id, source, target, style, label, data }: EdgeProps<Edge<FloatingEdgeData>>) {
  const s = useInternalNode(source);
  const t = useInternalNode(target);
  if (!s || !t) return null;
  let from = border(s, t);
  let to = border(t, s);
  const offset = typeof data?.offset === "number" ? data.offset : 0;
  if (offset) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len = Math.hypot(dx, dy);
    if (len > 0) {
      const sign = from.x < to.x || (from.x === to.x && from.y <= to.y) ? 1 : -1;
      const nx = (-dy / len) * offset * sign;
      const ny = (dx / len) * offset * sign;
      from = { x: from.x + nx, y: from.y + ny };
      to = { x: to.x + nx, y: to.y + ny };
    }
  }
  const [path, lx, ly] = getStraightPath({ sourceX: from.x, sourceY: from.y, targetX: to.x, targetY: to.y });
  const color = typeof style?.stroke === "string" ? style.stroke : undefined;
  const text = typeof label === "string" ? label : "";
  const badge = edgeArrowBadgeOnLine(from, to, lx, ly, text);
  const edgeOpacity = typeof style?.opacity === "number" ? style.opacity : undefined;
  return (
    <>
      <BaseEdge id={id} path={path} interactionWidth={0} {...(style ? { style } : {})} />
      <EdgeDirectionCircle badge={badge} color={color} edgeType={text} radius={8} opacity={edgeOpacity} />
      {text ? (
        <EdgeLabelRenderer>
          <span
            className="nodrag nopan pointer-events-none absolute rounded bg-background px-1 text-[10px] text-muted-foreground"
            style={{
              transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)`,
              opacity: edgeOpacity,
            }}
          >
            {text}
          </span>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
});
