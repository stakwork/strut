// A plan's items as a small chart, left to right (plans/plan-nodes.md, on a
// plan job's card): each item its title and a mark — done, running, started,
// not started, dropped (struck through) — the items it comes after its
// arrows, laid out by the kit's `planChart`. Wider than its place, it
// scrolls sideways, opened at the first item not done. An item that has a
// job is a button: `onOpen` gets it. The plan's `later` items are one muted
// line under it. Nothing else: no ids, counts or help.
import { useLayoutEffect, useMemo, useRef } from "react";
import { Circle, CircleCheck, CircleDot, Loader2, type LucideIcon } from "lucide-react";
import { planChart, type PlanChartItem, type PlanChartNode, type PlanMark } from "@strut/kit";
import { cn } from "@/lib/utils";

export interface PlanChartProps {
  /** The plan's items, as `job/plan` returns them. */
  items: readonly PlanChartItem[];
  /** The jobs running now: their items are marked running. */
  running?: ReadonlySet<string>;
  /** The item whose job is open, drawn picked. */
  selected?: string;
  /** A tap on an item that has a job. */
  onOpen?: (item: PlanChartNode) => void;
  className?: string;
}

/** A node's size and the room between them (px). */
const W = 132;
const H = 58;
const GAP_X = 22;
const GAP_Y = 8;

const MARKS: Record<PlanMark, { icon: LucideIcon; word: string; tint: string; node: string }> = {
  done: { icon: CircleCheck, word: "Done", tint: "text-success", node: "border-success/30 bg-success/10" },
  running: { icon: Loader2, word: "Running", tint: "animate-spin text-warning", node: "border-warning/40" },
  started: { icon: CircleDot, word: "Started", tint: "text-warning", node: "border-warning/40" },
  planned: { icon: Circle, word: "Not started", tint: "text-muted-foreground", node: "" },
  dropped: { icon: Circle, word: "Dropped", tint: "text-muted-foreground", node: "border-dashed opacity-60" },
};

const x = (col: number) => col * (W + GAP_X);
const y = (row: number) => row * (H + GAP_Y);

export function PlanChart({ items, running, selected, onOpen, className }: PlanChartProps) {
  const chart = useMemo(() => planChart(items, running), [items, running]);
  const scroller = useRef<HTMLDivElement>(null);
  // Opened at the first item not done, with the one before it in sight.
  const first = chart.nodes.filter((n) => n.mark !== "done" && n.mark !== "dropped").reduce((c, n) => Math.min(c, n.col), Infinity);
  useLayoutEffect(() => {
    if (scroller.current && Number.isFinite(first)) scroller.current.scrollLeft = x(Math.max(0, first - 1));
  }, [first]);
  if (!chart.nodes.length && !chart.later.length) return null;
  const at = new Map(chart.nodes.map((n) => [n.id, n]));
  const width = x(chart.cols) - GAP_X;
  const height = y(chart.rows) - GAP_Y;

  return (
    <div className={cn("flex flex-col gap-1.5", className)} data-testid="plan-chart">
      {chart.nodes.length > 0 && (
        <div ref={scroller} className="overflow-x-auto pb-1">
          <div className="relative" style={{ width, height }}>
            <svg width={width} height={height} className="absolute inset-0 text-muted-foreground/60" aria-hidden>
              {chart.edges.map(({ from, to }) => {
                const a = at.get(from)!;
                const b = at.get(to)!;
                const [x1, y1, x2, y2] = [x(a.col) + W, y(a.row) + H / 2, x(b.col), y(b.row) + H / 2];
                const bend = Math.min(GAP_X, (x2 - x1) / 2);
                return (
                  <g key={`${from}>${to}`} fill="none" stroke="currentColor" strokeWidth={1.25} strokeLinecap="round" strokeLinejoin="round">
                    <path d={y1 === y2 ? `M${x1} ${y1}H${x2}` : `M${x1} ${y1}C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`} />
                    <path d={`M${x2 - 5} ${y2 - 3.5}L${x2} ${y2}L${x2 - 5} ${y2 + 3.5}`} />
                  </g>
                );
              })}
            </svg>
            {chart.nodes.map((n) => {
              const m = MARKS[n.mark];
              const Icon = m.icon;
              const open = n.job && onOpen ? () => onOpen(n) : undefined;
              const Tag = open ? "button" : "div";
              return (
                <Tag
                  key={n.id}
                  {...(open ? { type: "button" as const, onClick: open, "aria-pressed": selected === n.id } : {})}
                  title={n.title}
                  aria-label={`${n.title}: ${m.word}`}
                  data-testid="plan-item"
                  data-item={n.id}
                  data-mark={n.mark}
                  className={cn(
                    "absolute flex items-center gap-1.5 rounded-md border bg-card px-2 text-left text-card-foreground",
                    m.node,
                    open && "cursor-pointer transition-colors hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected === n.id && "ring-2 ring-ring",
                  )}
                  style={{ left: x(n.col), top: y(n.row), width: W, height: H }}
                >
                  <Icon className={cn("size-3.5 shrink-0", m.tint)} />
                  <span className={cn("line-clamp-3 min-w-0 text-xs leading-4", n.mark === "dropped" && "text-muted-foreground line-through")}>{n.title}</span>
                </Tag>
              );
            })}
          </div>
        </div>
      )}
      {chart.later.length > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="plan-later">
          Not yet: {chart.later.join(", ")}
        </p>
      )}
    </div>
  );
}
