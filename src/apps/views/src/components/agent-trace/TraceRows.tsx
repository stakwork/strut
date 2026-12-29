// The cascade's rows and geometry, ported from hive's Traces view
// (src/components/legal/CascadeRow.tsx, CascadeTrace.tsx): 34px rows set
// absolutely over one SVG per agent that draws the lane spines and the
// sub-agents' fork and merge curves. A `TraceGeometry` is the layout: WIDE
// keeps a time gutter on the left and the nodes on a rail on the right;
// COMPACT, for a narrow container (a sidebar, a phone), packs the lanes to
// the left and puts a node in its row, so nothing scrolls sideways.
import type { CSSProperties, ReactNode } from "react";
import type { AccessedNode, TraceRow, TraceTurn } from "@strut/kit";
import { cn } from "@/lib/utils";
import { fmtTokens, toolLabel } from "../../lib/format";
import { ConceptNodeIcon } from "../ConceptNodeIcon";
import { SeededConceptIcon, seededConceptTooltip } from "../SeededConceptIcon";

export const ROW_H = 34;
export const TOP_PAD = 10;

/** Where a trace draws its rows. */
export interface TraceGeometry {
  /** Each lane's x: an agent's, then each sub-agent nesting's. */
  laneX: readonly number[];
  /** The time gutter's width, left of the lanes; 0: none. */
  gutter: number;
  /** A node chip's width on the right rail; 0: no rail, the chip sits in its row after the lane. */
  rail: number;
  /** How far right of its lane a row's content starts, and an open pill's turns. */
  indent: number;
  turnIndent: number;
}

export const WIDE: TraceGeometry = { laneX: [96, 176, 248], gutter: 52, rail: 268, indent: 26, turnIndent: 40 };
export const COMPACT: TraceGeometry = { laneX: [12, 30, 48], gutter: 0, rail: 0, indent: 16, turnIndent: 26 };
/** Below this width (CSS px) a trace lays out COMPACT. */
export const COMPACT_BELOW = 640;
/** The layout for a container this wide; unmeasured (0), WIDE. */
export const geometryFor = (width: number): TraceGeometry => (width > 0 && width < COMPACT_BELOW ? COMPACT : WIDE);

const RAIL_RIGHT = 8;
/** Where a row's text stops: before the rail, or by the edge. */
const textRight = (g: TraceGeometry) => (g.rail ? RAIL_RIGHT + g.rail + 18 : RAIL_RIGHT);

export const LANE_TEXT = ["text-cyan-700 dark:text-cyan-400", "text-violet-700 dark:text-violet-400", "text-indigo-700 dark:text-indigo-400"];
export const LANE_STROKE = ["stroke-cyan-600 dark:stroke-cyan-400", "stroke-violet-600 dark:stroke-violet-400", "stroke-indigo-600 dark:stroke-indigo-400"];
const LANE_FILL = ["fill-cyan-600 dark:fill-cyan-400", "fill-violet-600 dark:fill-violet-400", "fill-indigo-600 dark:fill-indigo-400"];

export const laneOf = (depth: number) => Math.min(Math.max(depth, 0), LANE_TEXT.length - 1);

type Pill = Extract<TraceRow, { kind: "pill" }>;
type AgentRow = Extract<TraceRow, { kind: "agent" }>;
type NodeRow = Extract<TraceRow, { kind: "node" }>;

/** What renders: the model's rows, an open agent row's prompt, an open pill's turns, and a run of nodes other than Concepts folded into one row (open: the row, then them). */
export type ViewRow =
  | { type: "row"; row: TraceRow; key: string }
  | { type: "prompt"; row: AgentRow; key: string }
  | { type: "turn"; pill: Pill; turn: TraceTurn; key: string }
  | { type: "nodes"; rows: NodeRow[]; depth: number; open: boolean; key: string };

/** The nodes a trace keeps a row each for, folded or not; the rest fold, two or more in a row, into one. */
const KEPT_TYPES: ReadonlySet<string> = new Set(["Concept"]);
const folds = (row: TraceRow | undefined): row is NodeRow => row?.kind === "node" && !KEPT_TYPES.has(row.node.node_type ?? "");

/** A pill by its first call, so the reasoning a transcript adds before it keeps the pill open. */
export function pillKey(row: Pill): string {
  return `${row.session}:${row.turns.find((t) => t.kind !== "reasoning")?.order ?? row.from}`;
}

export function buildViewRows(rows: TraceRow[], open: ReadonlySet<string>): ViewRow[] {
  const out: ViewRow[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (folds(row)) {
      let j = i;
      while (folds(rows[j + 1]) && rows[j + 1]!.session === row.session) j++;
      if (j > i) {
        const key = `nodes:${row.session}:${i}`;
        const group = rows.slice(i, j + 1) as NodeRow[];
        out.push({ type: "nodes", rows: group, depth: row.depth, open: open.has(key), key });
        if (open.has(key)) group.forEach((r, k) => out.push({ type: "row", row: r, key: `node:${r.session}:${i + k}` }));
        i = j;
        continue;
      }
    }
    const key = row.kind === "pill" ? `pill:${pillKey(row)}` : row.kind === "agent" ? `agent:${row.session}` : `${row.kind}:${row.session}:${i}`;
    out.push({ type: "row", row, key });
    if (row.kind === "agent" && row.prompt && open.has(key)) out.push({ type: "prompt", row, key: `prompt:${row.session}` });
    if (row.kind === "pill" && open.has(key)) for (const turn of row.turns) out.push({ type: "turn", pill: row, turn, key: `turn:${row.session}:${turn.order}` });
  }
  return out;
}

/** What "expand all" opens: every pill and every folded run of nodes. */
export function foldKeys(rows: TraceRow[]): string[] {
  return buildViewRows(rows, new Set()).flatMap((vr) => (vr.type === "nodes" || (vr.type === "row" && vr.row.kind === "pill") ? [vr.key] : []));
}

export const viewLane = (vr: ViewRow) => laneOf(vr.type === "turn" ? vr.pill.depth : vr.type === "nodes" ? vr.depth : vr.row.depth);

/** When the row happened (epoch ms), or null. */
export const atOf = (vr: ViewRow): number | null =>
  vr.type === "turn" ? vr.turn.at : vr.type === "prompt" ? null : vr.type === "nodes" ? vr.rows[0]!.at : vr.row.at;

/** `m:ss` from the run's first agent; blank when either time is unknown. */
function clock(at: number | null, start: number | null): string {
  if (at === null || start === null) return "";
  const s = Math.max(0, Math.round((at - start) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function fmtSpan(ms: number | null): string | null {
  if (ms === null) return null;
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${(ms / 60_000).toFixed(1)}m`;
}

const cut = (text: string, n: number) => (text.length > n ? `${text.slice(0, n)}…` : text);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** A call's step as a row names it, and as its tooltip does: the step a step runner ran says which tool ran it. */
export const callName = (t: Pick<TraceTurn, "tool" | "via">) => (t.tool ? toolLabel(t.tool) : "");
export const callTitle = (t: Pick<TraceTurn, "tool" | "via">) => (t.via ? `${t.tool} (via ${t.via})` : (t.tool ?? ""));

/** A chip of the header strips: a long value is cut, whole in its tooltip. */
export function Chip({ label, value }: { label: string; value: ReactNode }) {
  return (
    <span className="inline-flex max-w-full min-w-0 items-baseline gap-1 rounded-md border px-2 py-0.5 font-mono text-[10.5px] text-muted-foreground" title={typeof value === "string" ? `${label} ${value}` : undefined}>
      <span className="shrink-0">{label}</span>
      <b className="min-w-0 truncate font-semibold text-foreground">{value}</b>
    </span>
  );
}

export const tokensOf = (u: { totalTokens: number } | undefined) => (u?.totalTokens ? fmtTokens(u.totalTokens) : null);

// ── The lanes ────────────────────────────────────────────────────────────────

const y = (i: number) => TOP_PAD + i * ROW_H + ROW_H / 2;

/** The spines, a dashed hand-off between one lane's segments, and the fork and merge curves. */
export function LanesSvg({ rows, height, live, geo }: { rows: ViewRow[]; height: number; live: boolean; geo: TraceGeometry }) {
  const X = geo.laneX;
  const lanes = rows.map(viewLane);
  const segments: { lane: number; start: number; end: number }[] = [];
  lanes.forEach((lane, i) => {
    const last = segments[segments.length - 1];
    if (last && last.lane === lane && last.end === i - 1) last.end = i;
    else segments.push({ lane, start: i, end: i });
  });
  const out: ReactNode[] = [];
  segments.forEach((seg, gi) => {
    const x = X[seg.lane]!;
    out.push(<line key={`seg-${gi}`} x1={x} y1={y(seg.start)} x2={x} y2={y(seg.end)} strokeWidth={2} className={LANE_STROKE[seg.lane]} />);
    const next = segments.slice(gi + 1).find((s) => s.lane === seg.lane);
    if (next) out.push(<line key={`dash-${gi}`} x1={x} y1={y(seg.end)} x2={x} y2={y(next.start)} strokeWidth={1.5} strokeDasharray="2 5" opacity={0.45} className={LANE_STROKE[seg.lane]} />);
  });
  rows.forEach((vr, i) => {
    if (vr.type !== "row") return;
    const curve = (from: number, to: number, a: number, b: number) =>
      `M${X[from]} ${y(a)} C ${X[from]} ${y(a) + ROW_H * 0.7}, ${X[to]} ${y(b) - ROW_H * 0.7}, ${X[to]} ${y(b)}`;
    if (vr.row.kind === "agent" && i > 0) out.push(<path key={`fork-${i}`} d={curve(lanes[i - 1]!, lanes[i]!, i - 1, i)} fill="none" strokeWidth={2} className={LANE_STROKE[lanes[i]!]} />);
    if (vr.row.kind === "response" && vr.row.merge && i + 1 < rows.length) out.push(<path key={`merge-${i}`} d={curve(lanes[i]!, lanes[i + 1]!, i, i + 1)} fill="none" strokeWidth={2} className={LANE_STROKE[lanes[i]!]} />);
  });
  if (live && rows.length) {
    const last = y(rows.length - 1);
    out.push(<line key="head" x1={X[0]} y1={last} x2={X[0]} y2={last + ROW_H * 0.8} strokeWidth={2} opacity={0.6} className={LANE_STROKE[0]} />);
  }
  return (
    <svg width="100%" height={height} className="pointer-events-none absolute inset-0 overflow-visible" aria-hidden>
      {out}
    </svg>
  );
}

// ── One row ──────────────────────────────────────────────────────────────────

function Marker({ x, children }: { x: number; children: ReactNode }) {
  return (
    <svg width={18} height={18} viewBox="0 0 18 18" className="pointer-events-none absolute top-1/2 -translate-y-1/2" style={{ left: x - 9 }} aria-hidden>
      {children}
    </svg>
  );
}

function marker(vr: ViewRow, lane: number): ReactNode {
  const fill = LANE_FILL[lane];
  const stroke = LANE_STROKE[lane];
  if (vr.type === "prompt") return <rect x={5} y={5} width={8} height={8} rx={2} className="fill-foreground" />;
  if (vr.type === "nodes") return <rect x={4.5} y={4.5} width={9} height={9} transform="rotate(45 9 9)" strokeWidth={1.5} strokeDasharray="2 2" className="fill-card stroke-amber-600 dark:stroke-amber-400" />;
  if (vr.type === "turn") {
    const t = vr.turn;
    if (t.kind === "reasoning") return <circle cx={9} cy={9} r={4} className={cn("fill-card", stroke)} strokeWidth={2} />;
    if (t.error) return <circle cx={9} cy={9} r={3.5} className="fill-warning" />;
    return <circle cx={9} cy={9} r={t.kind === "call" ? 4 : 2.5} className={fill} opacity={t.kind === "call" ? 1 : 0.7} />;
  }
  const row = vr.row;
  switch (row.kind) {
    case "prompt":
      return <rect x={4.5} y={4.5} width={9} height={9} rx={2} className="fill-foreground" />;
    case "agent":
      return <circle cx={9} cy={9} r={5.5} className={cn("fill-card", stroke)} strokeWidth={2.5} />;
    case "pill":
      return <circle cx={9} cy={9} r={4.5} className={fill} />;
    case "node":
      return (
        <rect x={4.5} y={4.5} width={9} height={9} transform="rotate(45 9 9)" strokeWidth={2}
          className={row.verb === "read" ? "fill-card stroke-amber-600 dark:stroke-amber-400" : "fill-amber-600 stroke-amber-600 dark:fill-amber-400 dark:stroke-amber-400"} />
      );
    case "response":
      return (
        <>
          <circle cx={9} cy={9} r={6} fill="none" strokeWidth={1.5} className={row.error ? "stroke-warning" : stroke} />
          <circle cx={9} cy={9} r={2.8} className={row.error ? "fill-warning" : fill} />
        </>
      );
  }
}

const LABEL = "absolute top-1/2 -translate-y-1/2 overflow-hidden text-ellipsis whitespace-nowrap";

export interface RowProps {
  vr: ViewRow;
  index: number;
  geo: TraceGeometry;
  /** The run's first agent's start: the time gutter's zero. */
  startMs: number | null;
  open: ReadonlySet<string>;
  onToggle: (key: string) => void;
  /** Show a text whole. */
  onRead: (title: string, text: string) => void;
  /** Open a call: its input, its output and the nodes it named. */
  onCall: (session: string, order: number) => void;
  /** Open a node the trace named. */
  onPeek: (node: AccessedNode) => void;
  /** A node being read, by ref. */
  peeking: string | null;
  /** A replay elsewhere is on this row. */
  current?: boolean;
  /** Optional fallback map of seeded Concept metadata for historical logs. */
  seededMap?: ReadonlyMap<string, { seeded: true; seededRepo?: string }>;
}

const isConceptNode = (node: AccessedNode) => node.node_type === "Concept";

/** One 34px row: the time gutter, its marker on the lane, and its content. */
export function TraceRowItem(p: RowProps) {
  const { vr, index, geo } = p;
  const lane = viewLane(vr);
  const gutter = geo.gutter ? clock(atOf(vr), p.startMs) : "";
  const conceptRow = vr.type === "row" && vr.row.kind === "node" && isConceptNode(vr.row.node) ? vr.row : null;
  return (
    <div
      className={cn("absolute right-0 left-0 flex items-center rounded-md transition-colors duration-300 hover:bg-muted/40", p.current && "bg-primary/10")}
      style={{ top: TOP_PAD + index * ROW_H, height: ROW_H }}
      data-row={vr.type === "row" ? vr.row.kind : vr.type}
      data-replay={p.current ? "current" : undefined}
    >
      {gutter && <div className="absolute left-1 text-right font-mono text-[10px] text-muted-foreground tabular-nums" style={{ width: geo.gutter }}>{gutter}</div>}
      {conceptRow ? (
        <span
          className={cn(
            "pointer-events-none absolute top-1/2 flex size-[18px] -translate-y-1/2 items-center justify-center rounded-full border",
            conceptRow.verb === "read"
              ? "border-amber-600/60 bg-card text-amber-600 dark:border-amber-400/60 dark:text-amber-400"
              : "border-amber-600 bg-amber-600 text-white dark:border-amber-400 dark:bg-amber-400 dark:text-amber-950",
          )}
          style={{ left: geo.laneX[lane]! - 9 }}
          aria-hidden
        >
          <ConceptNodeIcon size={12} strokeWidth={2} />
        </span>
      ) : (
        <Marker x={geo.laneX[lane]!}>{marker(vr, lane)}</Marker>
      )}
      <RowContent {...p} lane={lane} />
    </div>
  );
}

function TextButton({ x, geo, title, text, className, onRead, onClick, children }: { x: number; geo: TraceGeometry; title: string; text: string; className?: string; onRead: RowProps["onRead"]; onClick?: () => void; children: ReactNode }) {
  return (
    <button type="button" className={cn(LABEL, "text-left hover:underline", className)} style={{ left: x, right: textRight(geo) }} title={`${title}\n${cut(text, 600)}`} onClick={onClick ?? (() => onRead(title, text))}>
      {children}
    </button>
  );
}

function RowContent({ vr, lane, geo, open, onToggle, onRead, onCall, onPeek, peeking, seededMap }: RowProps & { lane: number }) {
  const x = geo.laneX[lane]!;
  const laneText = LANE_TEXT[lane];
  if (vr.type === "prompt") {
    return (
      <TextButton x={x + geo.turnIndent} geo={geo} title={`${vr.row.label} · prompt`} text={vr.row.prompt} className="text-[12.5px] font-semibold" onRead={onRead}>
        “{oneLine(cut(vr.row.prompt, 240))}”
      </TextButton>
    );
  }
  if (vr.type === "nodes") return <NodeGroupChip vr={vr} x={x} geo={geo} onToggle={onToggle} />;
  if (vr.type === "turn") {
    const t = vr.turn;
    if (t.kind === "reasoning") {
      return (
        <TextButton x={x + geo.turnIndent} geo={geo} title="reasoning" text={t.text} className="text-xs text-muted-foreground italic" onRead={onRead}>
          {oneLine(cut(t.text, 300))}
        </TextButton>
      );
    }
    // A call or its result opens the call whole: its input, its output, the nodes it named.
    const call = t.kind === "call" || t.kind === "result" ? () => onCall(vr.pill.session, t.kind === "result" ? t.order - 1 : t.order) : undefined;
    return (
      <TextButton x={x + geo.turnIndent} geo={geo} title={`${callTitle(t) || t.kind} · ${t.kind}`} text={t.text} className={cn("font-mono text-[11.5px] text-muted-foreground", t.error && "text-warning")} onRead={onRead} {...(call ? { onClick: call } : {})}>
        <span className={cn("font-semibold", laneText)}>{t.kind === "result" ? "→ " : ""}{callName(t)}</span> {oneLine(cut(t.text, 240))}
      </TextButton>
    );
  }
  const row = vr.row;
  switch (row.kind) {
    case "prompt":
      return (
        <TextButton x={x + geo.indent} geo={geo} title="prompt" text={row.text} className="text-[12.5px] font-semibold" onRead={onRead}>
          “{oneLine(cut(row.text, 240))}”
        </TextButton>
      );
    case "response":
      return (
        <TextButton x={x + geo.indent} geo={geo} title={row.error ? "error" : "response"} text={row.text} className={cn("text-[12.5px] font-semibold", row.error ? "text-warning" : laneText)} onRead={onRead}>
          “{oneLine(cut(row.text, 240))}”
        </TextButton>
      );
    case "agent": {
      const key = vr.key;
      return (
        <button
          type="button"
          onClick={() => onToggle(key)}
          title={`${row.session} — the prompt it was given`}
          className={cn(LABEL, "text-left font-mono text-[10.5px] font-bold tracking-[0.1em] uppercase", laneText)}
          style={{ left: x + geo.indent, right: textRight(geo) }}
        >
          <span className="text-[9px] opacity-80">{open.has(key) ? "▾" : "▸"}</span> sub-agent{" "}
          <span className="font-normal tracking-normal text-muted-foreground normal-case">· {row.label} · {row.status}</span>
          {!row.hasTrace && <span className="ml-2 rounded border px-1 py-px text-[9px] font-normal tracking-normal text-muted-foreground normal-case">no trace</span>}
        </button>
      );
    }
    case "pill": {
      const key = vr.key;
      const span = fmtSpan(row.durationMs);
      return (
        <div className="absolute top-1/2 flex -translate-y-1/2" style={{ left: x + geo.indent, right: RAIL_RIGHT }}>
          <button
            type="button"
            onClick={() => onToggle(key)}
            title={row.mix.map((m) => `${toolLabel(m.tool)} ×${m.count}`).join(" · ")}
            className="inline-flex max-w-full min-w-0 items-center gap-2 overflow-hidden rounded-full border bg-muted/30 px-3 py-0.5 font-mono text-[11.5px] whitespace-nowrap text-muted-foreground hover:border-muted-foreground/60 hover:text-foreground"
          >
            <span className="text-[9px] opacity-80">{open.has(key) ? "▾" : "▸"}</span>
            {row.calls > 0 && (
              <>
                <b className="font-semibold text-foreground">{row.calls}</b>
                <span>{row.calls === 1 ? "call" : "calls"}</span>
              </>
            )}
            {row.reasoning > 0 && <span>{row.calls > 0 ? "· " : ""}{row.reasoning} reasoning</span>}
            {span && <span>· {span}</span>}
            {row.errors > 0 && <span className="text-warning">· {row.errors} failed</span>}
            {row.open && <span className="size-1.5 shrink-0 rounded-full bg-success motion-safe:animate-pulse" />}
          </button>
        </div>
      );
    }
    case "node":
      return <NodeChip row={row} x={x} geo={geo} onPeek={onPeek} onCall={onCall} peeking={peeking} seededMap={seededMap} />;
  }
}

const VERB: Record<NodeRow["verb"], string> = { read: "READ", created: "+ CREATED", edited: "EDITED", deleted: "DELETED" };

/** Where a node chip sits: on the right rail, joined to its lane by a dashed line — or, with no rail, in its row after the lane. */
function chipPlace(x: number, geo: TraceGeometry): { style: CSSProperties; rail: boolean } {
  return geo.rail
    ? { style: { right: RAIL_RIGHT, width: geo.rail }, rail: true }
    : { style: { left: x + geo.indent, maxWidth: `calc(100% - ${x + geo.indent + RAIL_RIGHT}px)` }, rail: false };
}

/** A node the call named; a click opens it from the graph, the verb opens the call that named it. */
function NodeChip({ row, x, geo, onPeek, onCall, peeking, seededMap }: { row: NodeRow; x: number; geo: TraceGeometry; onPeek: RowProps["onPeek"]; onCall: RowProps["onCall"]; peeking: string | null; seededMap?: RowProps["seededMap"] }) {
  const n = row.node;
  const wrote = row.verb !== "read";
  const isConcept = isConceptNode(n);
  const name = n.name || n.ref_id.slice(0, 8);
  const sm = isConcept ? (n.seeded ? { seeded: true as const, seededRepo: n.seededRepo } : seededMap?.get(n.ref_id)) : undefined;
  const title = `${name}\n${isConcept ? "Concept Node" : (n.node_type ?? "node")} · ${row.verb} by ${row.tool}${n.peer ? ` · in @${n.peer}'s graph` : ""}${sm?.seeded ? `\n${seededConceptTooltip(sm.seededRepo)}` : ""}`;
  const place = chipPlace(x, geo);
  return (
    <>
      {place.rail && <div className="absolute top-1/2 border-t border-dashed border-amber-600/60 dark:border-amber-400/60" style={{ left: x + 12, right: RAIL_RIGHT + geo.rail + 12 }} aria-hidden />}
      <span
        data-node-type={n.node_type ?? undefined}
        className={cn(
          "absolute top-1/2 flex h-[26px] min-w-0 -translate-y-1/2 items-center rounded-full border font-mono text-[11px] hover:shadow-sm",
          wrote
            ? "border-amber-600 bg-amber-600 text-white dark:border-amber-400 dark:bg-amber-400 dark:text-amber-950"
            : "border-amber-600/45 bg-amber-500/10 text-amber-700 hover:border-amber-600 dark:border-amber-400/45 dark:text-amber-400",
          peeking === n.ref_id && "animate-pulse",
        )}
        style={place.style}
      >
        <button type="button" disabled={!!n.peer} onClick={() => onPeek(n)} title={title} className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-l-full pl-2.5 disabled:cursor-default">
          {isConcept ? (
            <>
              <ConceptNodeIcon size={13} strokeWidth={2} className="shrink-0" aria-hidden />
              <span className="shrink-0 text-[9.5px] font-medium opacity-75">Concept Node</span>
              <span className="shrink-0 opacity-45" aria-hidden>·</span>
            </>
          ) : (
            <svg width={11} height={11} viewBox="0 0 12 12" className="shrink-0" aria-hidden>
              <rect x={2.5} y={2.5} width={7} height={7} transform="rotate(45 6 6)" fill="none" stroke="currentColor" strokeWidth={1.6} />
            </svg>
          )}
          <span className="min-w-0 flex-1 overflow-hidden text-left font-semibold text-ellipsis whitespace-nowrap">{name}</span>
          {sm?.seeded && <SeededConceptIcon seeded repository={sm.seededRepo} size={11} className="text-current opacity-80" />}
        </button>
        <button type="button" onClick={() => onCall(row.session, row.order)} title={`The call: ${row.tool}`} className="h-full shrink-0 rounded-r-full pr-2.5 pl-1.5 text-[9px] tracking-[0.12em] opacity-85 hover:underline">
          {VERB[row.verb]}
        </button>
      </span>
    </>
  );
}

/** A run of nodes other than Concepts, folded: how many, of which types; a click shows them a row each, or folds them back. */
function NodeGroupChip({ vr, x, geo, onToggle }: { vr: Extract<ViewRow, { type: "nodes" }>; x: number; geo: TraceGeometry; onToggle: RowProps["onToggle"] }) {
  const types = new Map<string, number>();
  for (const r of vr.rows) types.set(r.node.node_type ?? "node", (types.get(r.node.node_type ?? "node") ?? 0) + 1);
  const ranked = [...types.entries()].sort((a, b) => b[1] - a[1]);
  const verbs = new Set(vr.rows.map((r) => r.verb));
  const verb = verbs.size === 1 ? VERB[vr.rows[0]!.verb] : "NODES";
  const names = vr.rows.slice(0, 40).map((r) => `${r.node.name || r.node.ref_id.slice(0, 8)} · ${r.node.node_type ?? "node"} · ${r.verb}`);
  const place = chipPlace(x, geo);
  return (
    <>
      {place.rail && <div className="absolute top-1/2 border-t border-dashed border-amber-600/40 dark:border-amber-400/40" style={{ left: x + 12, right: RAIL_RIGHT + geo.rail + 12 }} aria-hidden />}
      <button
        type="button"
        onClick={() => onToggle(vr.key)}
        title={`${names.join("\n")}${vr.rows.length > names.length ? `\n… ${vr.rows.length - names.length} more` : ""}`}
        className="absolute top-1/2 flex h-[26px] min-w-0 -translate-y-1/2 items-center gap-1.5 rounded-full border border-dashed border-amber-600/45 px-2.5 font-mono text-[11px] text-amber-700 hover:border-amber-600 dark:border-amber-400/45 dark:text-amber-400"
        style={place.style}
        data-testid="trace-node-group"
      >
        <span className="text-[9px] opacity-80">{vr.open ? "▾" : "▸"}</span>
        <b className="font-semibold">{vr.rows.length}</b>
        <span className="min-w-0 flex-1 overflow-hidden text-left text-ellipsis whitespace-nowrap">{ranked.map(([t, n]) => `${t} ×${n}`).join(" · ")}</span>
        <span className="shrink-0 text-[9px] tracking-[0.12em] opacity-85">{verb}</span>
      </button>
    </>
  );
}
