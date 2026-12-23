import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  foldAgentTrace, useRunEvents, useStrutClient, useTranscripts,
  type AccessedNode, type AgentTraceModel, type RunEvent, type RunGraphNodeBody, type TraceAgent, type TraceEvent, type TraceTranscripts, type TraceTurn,
} from "@strut/kit";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { nodeColor } from "../../lib/colors";
import { errorText, fmtCost, fmtDuration, fmtTime } from "../../lib/format";
import { getNodes } from "../../lib/graph-steps";
import { useSeededConcepts } from "../../lib/graph";
import { RunGraphNodeReader } from "../run-graph/NodeReader";
import { ConceptNodeIcon } from "../ConceptNodeIcon";
import { SeededConceptIcon, seededConceptTooltip } from "../SeededConceptIcon";
import { RunStatus } from "../RunStatus";
import type { ReplayClock } from "../../lib/replay-clock";
import { atOf, buildViewRows, Chip, foldKeys, geometryFor, LANE_TEXT, LanesSvg, ROW_H, TOP_PAD, TraceRowItem, tokensOf, type TraceGeometry, type ViewRow } from "./TraceRows";

/** How often a live trace reads what its log gained: the server reads the
 *  whole log to answer, and a long run's agents move in minutes. */
export const AGENT_TRACE_INTERVAL_MS = 10_000;
/** How long before an agent starts (run time) the scroll goes to its heading, and how long the scroll takes. */
const HEAD_LEAD_MS = 6_000;
const HEAD_SCROLL_MS = 900;

/** The element that scrolls the trace: the nearest ancestor that scrolls vertically. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if ((overflowY === "auto" || overflowY === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

export interface AgentTraceProps {
  /** Read the run's log (`run/events`) — the importing app's grant. */
  workflow?: string;
  runId?: string;
  /** Follow the run while it is in flight, reading only what its log gained. */
  live?: boolean;
  /** Or draw this log. */
  events?: RunEvent[];
  /** Each agent's transcript by its step path; by default each FINISHED
   *  agent's is read once (`run/transcript`) for the reasoning before its calls. */
  transcripts?: TraceTranscripts;
  /** Leave the transcripts unread: the calls without the reasoning. */
  reasoning?: boolean;
  /** The node types a read shows as a row (default `Concept`); null: every type. */
  readTypes?: readonly string[] | null;
  /** How often a live trace polls (default 10 s). */
  intervalMs?: number;
  /** Where a replay elsewhere stands (epoch ms, a run graph's call): the rows it is on are marked, and the scroll goes to each agent's heading as the replay reaches it. Null or absent: none. */
  cursor?: number | null;
  /** The same replay frame by frame (a RunGraph's `clock`): the scroll goes to the next agent's heading between two calls, as the play nears it. */
  clock?: ReplayClock;
  className?: string;
}

/** What the reading dialog shows: a text whole, or one call — its input, its output, the nodes it named. */
type Reading = { title: string; text: string } | { session: string; order: number };

type Peek = { node: AccessedNode; state: "reading" } | { node: AccessedNode; state: "read"; body: RunGraphNodeBody } | { node: AccessedNode; state: "failed"; error: string };

/**
 * A run's agents as a nested cascade (`foldAgentTrace`): one section per
 * `agent` step, the ones that ran at the same time side by side as a batch;
 * in each, the prompt, pills of tool calls that open into the calls and the
 * reasoning before them, the nodes a call read or wrote on the right (a click
 * opens one from the graph), sub-agents forking off on their own lane and
 * merging back, the response. A call opens whole: its input, its output and
 * the nodes it named. Live, it grows as the log does. It fits its container's
 * width: below `COMPACT_BELOW` the lanes pack to the left and a node sits in
 * its row (`geometryFor`), so a sidebar never scrolls sideways.
 */
export function AgentTrace({ workflow, runId, live, events: given, transcripts: givenTranscripts, reasoning = true, readTypes, intervalMs, cursor = null, clock, className }: AgentTraceProps) {
  const wf = workflow ?? "";
  const q = useRunEvents(wf, runId, { live, intervalMs: intervalMs ?? AGENT_TRACE_INTERVAL_MS, enabled: !given && !!workflow && !!runId });
  const events = (given ?? q.data) as TraceEvent[] | undefined;
  const opts = useMemo(() => (readTypes === undefined ? {} : { readTypes }), [readTypes]);
  // The paths to read come from the log alone; the transcripts then refold it.
  const finished = useMemo(() => {
    if (!events || givenTranscripts || !reasoning) return [];
    return foldAgentTrace(events, undefined, opts).sessions.filter((s) => s.status !== "running" && s.transcript).map((s) => s.path);
  }, [events, givenTranscripts, reasoning, opts]);
  const read = useTranscripts(wf, runId, finished, { enabled: finished.length > 0 });
  const model = useMemo(() => (events ? foldAgentTrace(events, givenTranscripts ?? read, opts) : null), [events, givenTranscripts, read, opts]);
  const missingConceptRefs = useMemo(() => {
    const refs: string[] = [];
    for (const a of model?.agents ?? []) {
      for (const r of a.rows) {
        if (r.kind === "node" && r.node.node_type === "Concept" && !r.node.peer && !r.node.seeded && r.node.ref_id) {
          refs.push(r.node.ref_id);
        }
      }
    }
    return refs;
  }, [model]);
  const seededLookup = useSeededConcepts(missingConceptRefs);

  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback((key: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  }), []);
  const allPills = useMemo(() => new Set(model?.agents.flatMap((a) => foldKeys(a.rows)) ?? []), [model]);
  const allOpen = allPills.size > 0 && [...allPills].every((k) => open.has(k));
  const viewRows = useMemo(() => new Map((model?.agents ?? []).map((a) => [a.session.path, buildViewRows(a.rows, open)])), [model, open]);
  /** The time of the rows a replay is on: the last to happen at or before the cursor. */
  const current = useMemo(() => {
    if (cursor === null) return null;
    let best: number | null = null;
    for (const rows of viewRows.values()) for (const vr of rows) {
      const at = atOf(vr);
      if (at !== null && at <= cursor && (best === null || at > best)) best = at;
    }
    return best;
  }, [cursor, viewRows]);

  const [reading, setReading] = useState<Reading | null>(null);
  const onRead = useCallback((title: string, text: string) => setReading({ title, text }), []);
  const onCall = useCallback((session: string, order: number) => setReading({ session, order }), []);

  const client = useStrutClient();
  const [peek, setPeek] = useState<Peek | null>(null);
  const bodies = useRef(new Map<string, RunGraphNodeBody>());
  const onPeek = useCallback(async (node: AccessedNode) => {
    if (node.peer) return;
    const known = bodies.current.get(node.ref_id);
    if (known) return setPeek({ node, state: "read", body: known });
    setPeek({ node, state: "reading" });
    try {
      const n = (await getNodes(client, [node.ref_id])).get(node.ref_id);
      if (!n || "error" in n) throw new Error(n && "error" in n ? n.error : "The graph has no such node.");
      const body: RunGraphNodeBody = { ref_id: n.ref_id, node_type: n.node_type, labels: [], properties: n.properties };
      bodies.current.set(node.ref_id, body);
      setPeek((p) => (p?.node.ref_id === node.ref_id ? { node: { ...node, name: n.name || node.name, node_type: n.node_type }, state: "read", body } : p));
    } catch (e) {
      setPeek((p) => (p?.node.ref_id === node.ref_id ? { node, state: "failed", error: errorText(e) } : p));
    }
  }, [client]);

  const root = useRef<HTMLDivElement>(null);
  // The layout follows the container's width, not the window's: a trace in a sidebar is narrow on any screen.
  const [width, setWidth] = useState(0);
  const drawn = model !== null && model.agents.length > 0;
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) => entry && setWidth(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [drawn]);
  const geo = geometryFor(width);
  // The scroll follows the replay an agent at a time: a little before the
  // replay (the clock, frame by frame — else the cursor) reaches an agent, or
  // a batch of them side by side, its heading is scrolled to the top; the
  // rows in between move nothing.
  const heads = useMemo(() => {
    const out: Array<{ key: string; start: number }> = [];
    for (const a of model?.agents ?? []) {
      const key = `batch-${a.batch}`;
      const start = a.session.startedAt;
      const last = out[out.length - 1];
      if (last?.key === key) {
        if (start !== null && start < last.start) last.start = start;
      } else out.push({ key, start: start ?? last?.start ?? -Infinity });
    }
    return out;
  }, [model]);
  const headsRef = useRef(heads);
  headsRef.current = heads;
  const shownHead = useRef<string | null>(null);
  const headFrame = useRef(0);
  const toHead = useCallback((t: number | null) => {
    if (t === null) return;
    let key: string | null = null;
    for (const h of headsRef.current) if (h.start - HEAD_LEAD_MS <= t) key = h.key;
    if (!key || key === shownHead.current) return;
    const el = root.current?.querySelector<HTMLElement>(`[data-head="${key}"]`);
    const box = el ? scrollParent(el) : null;
    if (!el || !box) return;
    shownHead.current = key;
    const from = box.scrollTop;
    const to = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 8));
    const started = performance.now();
    cancelAnimationFrame(headFrame.current);
    const frame = (time: number) => {
      const u = Math.min(1, (time - started) / HEAD_SCROLL_MS);
      const e = u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2;
      box.scrollTop = from + (to - from) * e;
      if (u < 1) headFrame.current = requestAnimationFrame(frame);
    };
    headFrame.current = requestAnimationFrame(frame);
  }, []);
  useEffect(() => () => cancelAnimationFrame(headFrame.current), []);
  useEffect(() => {
    if (!clock) return toHead(cursor);
    toHead(clock.get());
    return clock.listen(toHead);
  }, [clock, cursor, toHead]);

  if (!model) {
    if (q.isError) return <p className={cn("text-sm text-warning", className)}>{errorText(q.error)}</p>;
    return <Skeleton className={cn("h-40 w-full", className)} />;
  }
  if (!model.agents.length) return <p className={cn("text-sm text-muted-foreground", className)}>{model.finished ? "The run started no agents." : "No agent has started yet."}</p>;

  const s = model.summary;
  const batches: TraceAgent[][] = [];
  for (const a of model.agents) {
    const last = batches[batches.length - 1];
    if (last && last[0]!.batch === a.batch) last.push(a);
    else batches.push([a]);
  }
  const section = (a: TraceAgent, head?: string) => (
    <AgentSection key={a.session.path} head={head} agent={a} rows={viewRows.get(a.session.path) ?? []} geo={geo} current={current} startMs={s.startedAt} open={open} onToggle={toggle} onRead={onRead} onCall={onCall} onPeek={onPeek} peeking={peek?.state === "reading" ? peek.node.ref_id : null} seededMap={seededLookup.data} />
  );

  return (
    <div ref={root} className={cn("flex flex-col text-sm", className)} data-testid="agent-trace">
      <div className="flex flex-wrap items-center gap-2 py-2">
        {s.running && (
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold text-success">
            <span className="size-2 rounded-full bg-success motion-safe:animate-pulse" />
            running
          </span>
        )}
        {/* The run's totals; with one agent and no sub-agent its own heading says them. */}
        {(s.agents > 1 || s.subAgents > 0) && (
          <>
            <Chip label="agents" value={s.agents} />
            {s.subAgents > 0 && <Chip label="sub-agents" value={s.subAgents} />}
            <Chip label="tool calls" value={s.toolCalls} />
            {tokensOf(s.usage) && <Chip label="tok" value={tokensOf(s.usage)} />}
            {s.cost > 0 && <Chip label="cost" value={fmtCost(s.cost)} />}
          </>
        )}
        {s.nodes > 0 && <Chip label="nodes" value={s.nodes} />}
        <button type="button" onClick={() => setOpen(allOpen ? new Set() : new Set([...open, ...allPills]))} className="ml-auto rounded-md border px-3 py-1 font-mono text-[11px] text-muted-foreground hover:text-foreground">
          {allOpen ? "collapse all" : "expand all"}
        </button>
      </div>
      <div className="pb-2">
        <div className="flex min-w-0 flex-col gap-1">
          {batches.map((batch) =>
            batch.length === 1 ? section(batch[0]!, `batch-${batch[0]!.batch}`) : (
              <div key={`batch-${batch[0]!.batch}`} className="border-l-2 border-dashed pl-2" data-batch={batch[0]!.batch} data-head={`batch-${batch[0]!.batch}`}>
                <div className="px-1 pt-2 font-mono text-[10px] tracking-[0.14em] text-muted-foreground/70 uppercase">∥ parallel ×{batch.length}</div>
                {batch.map((a) => section(a))}
              </div>
            ),
          )}
        </div>
      </div>

      <Dialog open={reading !== null} onOpenChange={(o) => !o && setReading(null)}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          {reading && "text" in reading ? (
            <>
              <DialogHeader>
                <DialogTitle className="font-mono text-sm break-all">{reading.title}</DialogTitle>
                <DialogDescription className="sr-only">The whole text, as the run's log keeps it.</DialogDescription>
              </DialogHeader>
              <WholeText text={reading.text} />
            </>
          ) : reading ? (
            <CallView model={model} session={reading.session} order={reading.order} onPeek={(n) => { setReading(null); void onPeek(n); }} seededMap={seededLookup.data} />
          ) : null}
        </DialogContent>
      </Dialog>
      {peek?.state === "read" && (
        <RunGraphNodeReader
          node={{ ref_id: peek.node.ref_id, node_type: peek.node.node_type ?? "Node", name: peek.node.name || peek.node.ref_id.slice(0, 8), namespace: null, found: true }}
          body={peek.body}
          color={nodeColor(peek.node.node_type ?? "Node")}
          open
          onOpenChange={(o) => !o && setPeek(null)}
        />
      )}
      <Dialog open={peek?.state === "failed"} onOpenChange={(o) => !o && setPeek(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{peek?.node.name || peek?.node.ref_id}</DialogTitle>
            <DialogDescription>{peek?.state === "failed" ? peek.error : ""}</DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** A text as the log keeps it: JSON laid out, anything else as it is; a long word breaks rather than widening the dialog. */
function WholeText({ text }: { text: string }) {
  let shown = text;
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === "object") shown = JSON.stringify(v, null, 2);
  } catch {
    // Not JSON, or cut short by the log: as it is.
  }
  return <pre className="rounded-md bg-muted/40 p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{shown}</pre>;
}

/** One call, whole: the step it ran (and the tool that ran it), its input, its output, and the nodes it named — a click opens one. */
function CallView({ model, session, order, onPeek, seededMap }: { model: AgentTraceModel | null; session: string; order: number; onPeek: (node: AccessedNode) => void; seededMap?: ReadonlyMap<string, { seeded: true; seededRepo?: string }> }) {
  const turns = model?.sessions.find((x) => x.path === session)?.turns ?? [];
  const call: TraceTurn | undefined = turns.find((t) => t.kind === "call" && t.order === order);
  const result = turns.find((t) => t.kind === "result" && t.order === order + 1);
  if (!call) {
    return (
      <DialogHeader>
        <DialogTitle>Call</DialogTitle>
        <DialogDescription>This call is no longer in the trace.</DialogDescription>
      </DialogHeader>
    );
  }
  const at = call.at !== null ? fmtTime(new Date(call.at).toISOString(), true) : "";
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="trace-call">
      <DialogHeader>
        <DialogTitle className="font-mono text-sm break-all">{call.tool}</DialogTitle>
        <DialogDescription className="font-mono text-xs">{[call.via && `via ${call.via}`, call.access === "write" ? "writes" : "reads", at].filter(Boolean).join(" · ")}</DialogDescription>
      </DialogHeader>
      {!!call.nodes?.length && (
        <section className="flex flex-col gap-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">{call.access === "write" ? "Wrote" : "Read"} {call.nodes.length === 1 ? "1 node" : `${call.nodes.length} nodes`}</h3>
          <div className="flex flex-wrap gap-1.5">
            {call.nodes.map((n) => {
              const isConcept = n.node_type === "Concept";
              const typeLabel = isConcept ? "Concept Node" : (n.node_type ?? "node");
              const sm = isConcept ? (n.seeded ? { seeded: true as const, seededRepo: n.seededRepo } : seededMap?.get(n.ref_id)) : undefined;
              return (
                <button
                  key={n.peer ? `${n.peer}:${n.ref_id}` : n.ref_id}
                  type="button"
                  disabled={!!n.peer}
                  onClick={() => onPeek(n)}
                  title={`${typeLabel} · ${n.ref_id}${sm?.seeded ? `\n${seededConceptTooltip(sm.seededRepo)}` : ""}`}
                  className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-amber-600/45 bg-amber-500/10 px-2.5 py-0.5 font-mono text-[11px] text-amber-700 hover:border-amber-600 disabled:cursor-default dark:border-amber-400/45 dark:text-amber-400"
                >
                  {isConcept && <ConceptNodeIcon size={12} strokeWidth={2} className="shrink-0" aria-hidden />}
                  <span className="truncate font-semibold">{n.name || n.ref_id.slice(0, 8)}</span>
                  {sm?.seeded && <SeededConceptIcon seeded repository={sm.seededRepo} size={11} className="text-current opacity-80" />}
                  <span className="shrink-0 opacity-70">{typeLabel}</span>
                </button>
              );
            })}
          </div>
        </section>
      )}
      <section className="flex min-w-0 flex-col gap-1.5">
        <h3 className="text-xs font-medium text-muted-foreground">Input</h3>
        <WholeText text={call.text} />
      </section>
      <section className="flex min-w-0 flex-col gap-1.5">
        <h3 className={cn("text-xs font-medium text-muted-foreground", result?.error && "text-warning")}>{result?.error ? "Error" : "Output"}</h3>
        {result ? <WholeText text={result.text} /> : <p className="text-xs text-muted-foreground">No answer yet.</p>}
      </section>
      <p className="text-[11px] text-muted-foreground">As the run's log keeps it: a long output is its first part.</p>
    </div>
  );
}

function AgentSection({ head, agent, rows, geo, current, startMs, open, onToggle, onRead, onCall, onPeek, peeking, seededMap }: {
  /** The heading the scroll goes to, when this agent runs alone. */
  head?: string;
  agent: TraceAgent;
  rows: ViewRow[];
  geo: TraceGeometry;
  current: number | null;
  startMs: number | null;
  open: ReadonlySet<string>;
  onToggle: (key: string) => void;
  onRead: (title: string, text: string) => void;
  onCall: (session: string, order: number) => void;
  onPeek: (node: AccessedNode) => void;
  peeking: string | null;
  seededMap?: ReadonlyMap<string, { seeded: true; seededRepo?: string }>;
}) {
  const s = agent.session;
  const height = TOP_PAD + rows.length * ROW_H + (agent.live ? 40 : 8);
  const took = s.startedAt !== null && s.endedAt !== null ? fmtDuration(s.endedAt - s.startedAt) : null;
  return (
    <section data-agent={s.path} data-head={head}>
      <div className="flex flex-wrap items-center gap-2 border-t px-1 pt-3 pb-1">
        <span className={cn("min-w-0 truncate font-mono text-[10.5px] font-bold tracking-[0.1em] uppercase", LANE_TEXT[0])} title={s.path}>{s.label}</span>
        <RunStatus status={s.status} />
        {took && <span className="font-mono text-[10.5px] text-muted-foreground">· {took}</span>}
        <span className="ml-auto inline-flex max-w-full min-w-0 flex-wrap items-center gap-2">
          <Chip label="calls" value={s.toolCalls} />
          {tokensOf(s.usage) && <Chip label="tok" value={tokensOf(s.usage)} />}
          {s.cost > 0 && <Chip label="cost" value={fmtCost(s.cost)} />}
          {s.model && <Chip label="model" value={s.model} />}
        </span>
      </div>
      <div className="relative" style={{ height }}>
        <LanesSvg rows={rows} height={height} live={agent.live} geo={geo} />
        {rows.map((vr, i) => (
          <TraceRowItem key={vr.key} vr={vr} index={i} geo={geo} startMs={startMs} open={open} onToggle={onToggle} onRead={onRead} onCall={onCall} onPeek={onPeek} peeking={peeking} current={current !== null && atOf(vr) === current} seededMap={seededMap} />
        ))}
        {agent.live && (
          <div
            className="absolute size-2.5 rounded-full bg-cyan-600 motion-safe:animate-pulse dark:bg-cyan-400"
            style={{ left: geo.laneX[0]! - 5, top: TOP_PAD + (rows.length - 1) * ROW_H + ROW_H / 2 + ROW_H * 0.8 - 5 }}
          />
        )}
      </div>
    </section>
  );
}
