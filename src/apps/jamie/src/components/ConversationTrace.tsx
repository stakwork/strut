// The conversation's TRACE, the panel's second tab: every run it made,
// oldest first (`conversationRuns`) — each of Jamie's turns, each turn of
// every job it started or continued, and what a job's turn launched — each
// drawn by strut/views' AgentTrace: its agents, their tool calls (a call
// opens whole: input, output, the nodes it named), the Concepts they read
// (a click reads one). So a conversation replays end to end, its jobs
// included. Every run starts collapsed so the Trace tab opens on an
// overview of all turns; a run's trace is read only once it is expanded
// and nears the view, so a long conversation costs what is looked at.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bot, ChevronDown, ChevronRight, CornerDownRight, MessageCircle, Zap } from "lucide-react";
import { AgentTrace, RunStatus } from "strut/views";
import { cn } from "@/lib/utils";
import { inFlight } from "../lib/chat";
import type { TraceRun } from "../lib/trace";

export function ConversationTrace({ runs, live }: { runs: readonly TraceRun[]; live: boolean }) {
  return (
    <div className="h-full overflow-y-auto overscroll-contain px-2 pb-6" data-testid="panel-trace">
      {runs.length === 0 && (
        <p className="py-12 text-center text-xs text-muted-foreground">{live ? "Nothing ran yet: it shows here once it does." : "This conversation hasn't run anything yet."}</p>
      )}
      {runs.map((r) => (
        <TraceRunSection key={r.runId} run={r} />
      ))}
    </div>
  );
}

/** What a run's heading says: whose it is and which turn. */
function heading(run: TraceRun): string {
  if (!run.job) return `Jamie · turn ${run.turn}`;
  const job = run.jobTitle || `Job ${run.job.slice(0, 8)}`;
  return run.child ? `${run.workflow} · ${job}, turn ${run.turn}` : `${job} · turn ${run.turn}`;
}

function TraceRunSection({ run }: { run: TraceRun }) {
  const [open, setOpen] = useState(false);
  const status = run.status ?? "running";
  const Icon = run.child ? CornerDownRight : run.job ? Bot : run.wake ? Zap : MessageCircle;
  const sub = run.job ? undefined : run.wake ? "A job it started ended" : run.prompt;
  return (
    <section className={cn("border-b py-1.5", run.child && "pl-4")} data-testid="trace-run" data-run-id={run.runId} data-workflow={run.workflow}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title={`${run.workflow} · run ${run.runId}`}
        className="flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {open ? <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />}
        <Icon aria-hidden className={cn("mt-0.5 size-3.5 shrink-0", run.job ? "text-muted-foreground" : "text-sky-500")} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{heading(run)}</span>
          {sub && <span className="block truncate text-xs text-muted-foreground">{sub}</span>}
        </span>
        <RunStatus status={status} className="shrink-0" />
      </button>
      {open && (
        <WhenNear>
          <AgentTrace workflow={run.workflow} runId={run.runId} live={inFlight(status)} className="px-1" />
        </WhenNear>
      )}
    </section>
  );
}

/** Its children once it first comes near the view (and from then on): a
 *  trace reads its run's log only when someone may look at it. */
function WhenNear({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const el = ref.current;
    if (near || !el) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), { rootMargin: "600px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  return <div ref={ref} className="min-h-10">{near ? children : <p className="px-2 py-3 text-xs text-muted-foreground">…</p>}</div>;
}
