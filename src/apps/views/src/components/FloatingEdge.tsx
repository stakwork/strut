import { BaseEdge, EdgeLabelRenderer, getStraightPath, useInternalNode, type Edge, type EdgeProps, type InternalNode } from "@xyflow/react";

interface FloatingEdgeData extends Record<string, unknown> {
  offset?: number;
}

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

function directionArrow(from: { x: number; y: number }, to: { x: number; y: number }): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "→" : "←";
  return dy >= 0 ? "↓" : "↑";
}

/**
 * A straight edge between two nodes' borders, whichever side faces the
 * other — nodes placed round a ring never meet top-to-bottom, so a
 * handle-to-handle edge loops round them.
 */
export function FloatingEdge({ id, source, target, markerEnd, style, label, data }: EdgeProps<Edge<FloatingEdgeData>>) {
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
  const arrow = directionArrow(from, to);
  return (
    <>
      <BaseEdge id={id} path={path} {...(markerEnd ? { markerEnd } : {})} {...(style ? { style } : {})} />
      {label ? (
        <EdgeLabelRenderer>
          <span
            className="nodrag nopan absolute inline-flex items-center gap-0.5 rounded bg-background px-1 text-[10px] text-muted-foreground"
            style={{
              transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)`,
              opacity: typeof style?.opacity === "number" ? style.opacity : undefined,
            }}
          >
            <span>{label}</span>
            <span aria-hidden="true">{arrow}</span>
          </span>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}
