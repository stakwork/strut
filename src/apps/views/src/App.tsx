// The gallery: every component of strut/views over fixtures (./fixtures/),
// through a client that answers the steps they call — so a person, and the
// builder, can see each one as it draws against a strut, with no grant.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { LANGS, StrutProvider, useStrutClient, useStrutHost, type HostState, type Lang, type StrutHost } from "@strut/kit";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  ActionRequiredCard, AgentTrace, ArtifactView, ConceptDiff, DocumentView, LaunchForm, PlanChart, PrdCard, PrMergePlanCard, TaskForm, WorkerTask, WorkHome, RunHealth, NodeCard, NodeGraph, NodeSearch, RunGraph, RunList, RunStatus, RunTimeline, SheetView, SHEETS_STEP, SpotCheck, Transcript, WalkView, WalkthroughPlayer, WorkProducts, type RunGraphSelection,
} from "./index";
import { editEntry, type ConceptPage } from "@strut/kit";
import { createFixtureClient } from "./fixtures/client";
import { TRANSCRIPT_MARKS } from "./fixtures/content";
import { EXPLORE_PATH, REF, RUN_ID, WORKFLOW } from "./fixtures/runs";
import { REPORT_RUN_ID } from "./fixtures/report";
import { TRACE_LIVE_RUN_ID, TRACE_RUN_ID } from "./fixtures/trace";
import { COVENANT_RANGE, COVENANT_SHEET, COVENANT_SOURCES, DEVIATIONS_CSV, NDA_RANGE, NDA_SHEET, NDA_SOURCES, NDA_WORKFLOW } from "./fixtures/sheets";
import { MATTER_LIVE_RUN_ID, MATTER_RUN_ID, MATTER_WORKFLOW } from "./fixtures/matter";
import { AGENT_WALK_RUN_ID, WALK_JOIN_RUN_ID, WALK_LIVE_RUN_ID, WALK_RUN_ID, WALK_WORKFLOW } from "./fixtures/walk";
import { BIG_WALK_RUN_ID } from "./fixtures/walk-large";
import { LARGE_RUN_HIGHLIGHTS, LARGE_RUN_ID, LARGE_RUN_WORKFLOW } from "./fixtures/run-large";
import { SPOT_RUN_ID, SPOT_SUBJECTS, SPOT_WORKFLOW } from "./fixtures/provenance";
import { CAKE_CARD, CANVAS_CAKE_CARD, LEGACY_CAKE_CARD } from "./fixtures/prd";
import { EPISTEMIC_SCHEDULE_ACTION_REQUIRED, MIXED_ACTION_REQUIRED } from "./fixtures/action-required";
import { FORK_PLAN, LINE_PLAN, RUNNING_JOB } from "./fixtures/plan";
import { MULTI_WAVE_MERGE_PLAN, PARALLEL_MERGE_PLAN } from "./fixtures/pr-merge-plan";
import { HISTORY_COMMITS, HISTORY_FROM, HISTORY_TO, LIVE_PARENTS, PROPOSALS } from "./fixtures/history";

interface Entry {
  name: string;
  what: string;
  /** What the importing app grants for it. */
  grants: string;
  usage: string;
  demo: () => ReactNode;
}

function NodePicker() {
  const [ref, setRef] = useState<string>(REF.arrhythmia);
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <NodeSearch onSelect={(h) => setRef(h.ref_id)} placeholder="Search: rhythm, pressure, trial…" />
      <NodeCard refId={ref} />
    </div>
  );
}

/** The bakery's card, in a chat, on the canvas (with its link there), or legacy without pros/cons; what Go sent, under it. */
function PrdDemo() {
  const [sent, setSent] = useState<string>();
  const [round, setRound] = useState(0);
  const [mode, setMode] = useState<"chat" | "canvas" | "legacy">("chat");
  const card = mode === "canvas" ? CANVAS_CAKE_CARD : mode === "legacy" ? LEGACY_CAKE_CARD : CAKE_CARD;
  return (
    <div className="flex max-w-3xl flex-col gap-3">
      <div className="flex flex-wrap gap-1">
        {(
          [
            ["chat", "in a chat"],
            ["canvas", "on the canvas"],
            ["legacy", "legacy (no pros/cons)"],
          ] as const
        ).map(([id, label]) => (
          <button key={id} type="button" onClick={() => setMode(id)} className={cn("rounded-md border px-2.5 py-1 text-xs", mode === id ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}>
            {label}
          </button>
        ))}
      </div>
      <PrdCard
        key={`${mode}-${round}`}
        prd={card}
        version={round + 1}
        onGo={(message) => setSent(message)}
        onAnalyzeOption={async ({ option }) => ({
          short: option.length > 24 ? `${option.slice(0, 21).trim()}…` : option,
          pros: ["Fits your exact workflow"],
          cons: ["Custom option to confirm with the job"],
        })}
      />
      {sent && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            What Go sent
            <button type="button" onClick={() => { setSent(undefined); setRound((r) => r + 1); }} className="rounded-md border px-2 py-0.5 hover:bg-muted">Again</button>
          </div>
          <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs" data-testid="prd-sent">{sent}</pre>
        </div>
      )}
    </div>
  );
}

/** Action Required card: single schedule approval or multi-step mixed status; shows what completing a step sends. */
function ActionRequiredDemo() {
  const [mode, setMode] = useState<"schedule" | "mixed">("schedule");
  const [round, setRound] = useState(0);
  const [sent, setSent] = useState<string>();
  const data = mode === "mixed" ? MIXED_ACTION_REQUIRED : EPISTEMIC_SCHEDULE_ACTION_REQUIRED;
  return (
    <div className="flex max-w-2xl flex-col gap-3">
      <div className="flex flex-wrap gap-1">
        {(
          [
            ["schedule", "epistemic-continuous-checks schedule"],
            ["mixed", "multi-step (mixed status)"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              setMode(id);
              setSent(undefined);
            }}
            className={cn(
              "rounded-md border px-2.5 py-1 text-xs",
              mode === id ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60",
            )}
          >
            {label}
          </button>
        ))}
      </div>
      <ActionRequiredCard
        key={`${mode}-${round}`}
        data={data}
        onComplete={(_item, message) => setSent(message)}
      />
      {sent && (
        <div className="flex items-center justify-between gap-2 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground" data-testid="action-required-sent">
          <span>
            <span className="font-medium text-foreground">Sent to Jamie:</span> {sent}
          </span>
          <button
            type="button"
            onClick={() => {
              setSent(undefined);
              setRound((r) => r + 1);
            }}
            className="shrink-0 rounded-md border px-2 py-0.5 hover:bg-background"
          >
            Reset
          </button>
        </div>
      )}
    </div>
  );
}

/** A line of nine or a fork, its running job's item spinning; a tap picks an item that has a job. */
function PlanDemo() {
  const [fork, setFork] = useState(false);
  const [picked, setPicked] = useState<string>();
  const running = useMemo(() => new Set([RUNNING_JOB]), []);
  return (
    <div className="flex max-w-md flex-col gap-3">
      <div className="flex gap-1">
        {[false, true].map((f) => (
          <button key={String(f)} type="button" onClick={() => { setFork(f); setPicked(undefined); }} className={cn("rounded-md border px-2.5 py-1 text-xs", fork === f ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}>
            {f ? "a fork" : "a line"}
          </button>
        ))}
      </div>
      <PlanChart key={String(fork)} items={fork ? FORK_PLAN : LINE_PLAN} running={running} {...(picked ? { selected: picked } : {})} onOpen={(n) => setPicked((p) => (p === n.id ? undefined : n.id))} />
      {picked && <p className="text-xs text-muted-foreground">Opens the job of “{(fork ? FORK_PLAN : LINE_PLAN).find((i) => i.id === picked)?.title}”</p>}
    </div>
  );
}

/** Multi-wave PR overlap grouping or parallel disjoint PRs; shows what Ask Jamie sends. */
function PrMergePlanDemo() {
  const [mode, setMode] = useState<"waves" | "parallel">("waves");
  const [asked, setAsked] = useState<string>();
  return (
    <div className="flex max-w-2xl flex-col gap-3">
      <div className="flex gap-1">
        {(
          [
            ["waves", "multi-wave overlaps"],
            ["parallel", "disjoint parallel wave"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              setMode(id);
              setAsked(undefined);
            }}
            className={cn(
              "rounded-md border px-2.5 py-1 text-xs",
              mode === id ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60",
            )}
          >
            {label}
          </button>
        ))}
      </div>
      <PrMergePlanCard
        groups={mode === "waves" ? MULTI_WAVE_MERGE_PLAN : PARALLEL_MERGE_PLAN}
        onRefresh={() => {}}
        onAskJamie={(prompt) => setAsked(prompt)}
      />
      {asked && (
        <div className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground" data-testid="pr-merge-plan-asked">
          <span className="font-medium text-foreground">Prompt sent to Jamie:</span> {asked}
        </div>
      )}
    </div>
  );
}

/** The same run folded, or every row at its depth with the foreach's iterations side by side. */
function TimelineDemo() {
  const [report, setReport] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-1">
        {[false, true].map((r) => (
          <button key={String(r)} type="button" onClick={() => setReport(r)} className={cn("rounded-md border px-2.5 py-1 text-xs", report === r ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}>
            {r ? "tree split — a report's run" : "default"}
          </button>
        ))}
      </div>
      {report ? <RunTimeline key="report" workflow={WORKFLOW} runId={REPORT_RUN_ID} tree split /> : <RunTimeline key="default" workflow={WORKFLOW} runId={RUN_ID} />}
    </div>
  );
}

/** The finished run, or the same run replayed as if in flight (its log revealed a little more at each read). */
function TraceDemo() {
  const [live, setLive] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-1">
        {[false, true].map((l) => (
          <button key={String(l)} type="button" onClick={() => setLive(l)} className={cn("rounded-md border px-2.5 py-1 text-xs", live === l ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}>
            {l ? "Live replay" : "Finished run"}
          </button>
        ))}
      </div>
      {live ? <AgentTrace key="live" workflow={WORKFLOW} runId={TRACE_LIVE_RUN_ID} live intervalMs={1500} /> : <AgentTrace key="done" workflow={WORKFLOW} runId={TRACE_RUN_ID} />}
    </div>
  );
}

const SHEET_DEMOS = {
  nda: "NDA deviation matrix — a run filling it",
  covenant: "Covenant compliance — formulas, two tabs",
  csv: "A CSV a run wrote",
} as const;

/** The matrix a review run fills row by row (Replay launches it again), a finished book with formulas, a run's CSV. */
function SheetDemo() {
  const client = useStrutClient();
  const qc = useQueryClient();
  const [shown, setShown] = useState<keyof typeof SHEET_DEMOS>("nda");
  const [runId, setRunId] = useState<string>();
  const replay = useCallback(() => {
    qc.removeQueries({ queryKey: ["strut", SHEETS_STEP, NDA_SHEET] });
    void client.run<{ runId: string }>("run/launch", { workflow: NDA_WORKFLOW }).then((r) => setRunId(r.runId));
  }, [client, qc]);
  useEffect(replay, [replay]);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-1">
        {(Object.keys(SHEET_DEMOS) as Array<keyof typeof SHEET_DEMOS>).map((k) => (
          <button key={k} type="button" onClick={() => setShown(k)} className={cn("rounded-md border px-2.5 py-1 text-xs", shown === k ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}>
            {SHEET_DEMOS[k]}
          </button>
        ))}
        {shown === "nda" && (
          <button type="button" onClick={replay} className="ml-auto rounded-md border px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted/60">
            Replay
          </button>
        )}
      </div>
      {shown === "nda" && runId && <SheetView key={runId} spreadsheet={NDA_SHEET} range={NDA_RANGE} workflow={NDA_WORKFLOW} runId={runId} sources={NDA_SOURCES} intervalMs={1200} />}
      {shown === "covenant" && <SheetView spreadsheet={`https://docs.google.com/spreadsheets/d/${COVENANT_SHEET}/edit#gid=0`} range={COVENANT_RANGE} sources={COVENANT_SOURCES} />}
      {shown === "csv" && <SheetView workflow={WORKFLOW} runId={RUN_ID} path={DEVIATIONS_CSV} />}
    </div>
  );
}

/** Spot checks of three things a matter run made; each part a formula reads, or a number a passage states, follows on. */
function SpotCheckDemo() {
  const [i, setI] = useState(0);
  const [opened, setOpened] = useState<string | null>(null);
  return (
    <div className="flex max-w-2xl flex-col gap-3">
      <div className="flex flex-wrap gap-1">
        {SPOT_SUBJECTS.map((s, k) => (
          <button key={s.label} type="button" onClick={() => setI(k)} className={cn("rounded-md border px-2.5 py-1 text-xs", i === k ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}>
            {s.label}
          </button>
        ))}
      </div>
      <SpotCheck workflow={SPOT_WORKFLOW} runId={SPOT_RUN_ID} subject={SPOT_SUBJECTS[i]!.subject} onOpenStep={(path) => setOpened(path)} className="rounded-lg border p-3" />
      {opened && <p className="text-xs text-muted-foreground">onOpenStep: {opened}</p>}
    </div>
  );
}

const CONCEPT_DIFF_DEMOS = {
  moments: "Between two moments",
  commit: "One commit",
  history: "A page's history",
  proposal: "A pending proposal",
  edit: "An unsaved edit",
} as const;

/** An unsaved edit: the NDA page as a person is typing it, against the page as shown. */
const SHOWN_NDA: ConceptPage = HISTORY_COMMITS[HISTORY_COMMITS.length - 1]!.pages["concepts/concept-nda.md"]!;
const EDITED_NDA: ConceptPage = { ...SHOWN_NDA, attributes: { ...SHOWN_NDA.attributes, description: "NDAs: who may share what, and for how long." }, docs: `${SHOWN_NDA.docs}\n- A jurisdiction clause pointing somewhere unexpected.` };

/** The tree between two moments, what one commit did, a page's history, a proposal laid over its page, a person's unsaved edit — one view. */
function ConceptDiffDemo() {
  const [shown, setShown] = useState<keyof typeof CONCEPT_DIFF_DEMOS>("moments");
  const [proposal, setProposal] = useState(Object.keys(PROPOSALS)[0]!);
  const [opened, setOpened] = useState<string | null>(null);
  const parentsOf = useCallback((n: string) => LIVE_PARENTS[n], []);
  const commit = HISTORY_COMMITS[3]!;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-1">
        {(Object.keys(CONCEPT_DIFF_DEMOS) as Array<keyof typeof CONCEPT_DIFF_DEMOS>).map((k) => (
          <button key={k} type="button" onClick={() => setShown(k)} className={cn("rounded-md border px-2.5 py-1 text-xs", shown === k ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}>
            {CONCEPT_DIFF_DEMOS[k]}
          </button>
        ))}
      </div>
      {shown === "proposal" && (
        <div className="flex flex-wrap gap-1">
          {Object.entries(PROPOSALS).map(([id, p]) => (
            <button key={id} type="button" onClick={() => setProposal(id)} className={cn("rounded-md border px-2 py-0.5 text-xs", proposal === id ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}>
              {p.label}
            </button>
          ))}
        </div>
      )}
      {shown === "moments" && <ConceptDiff from={HISTORY_FROM} to={HISTORY_TO} parentsOf={parentsOf} />}
      {shown === "commit" && <ConceptDiff from={HISTORY_COMMITS[2]!.id} to={commit.id} parentsOf={parentsOf} />}
      {shown === "history" && (
        <div className="max-w-xl">
          <ConceptDiff page={{ name: "NDA" }} onOpenRun={(r) => setOpened(r)} />
        </div>
      )}
      {shown === "proposal" && <ConceptDiff key={proposal} proposal={proposal} parentsOf={parentsOf} />}
      {shown === "edit" && <ConceptDiff entries={[editEntry("concepts/concept-nda.md", SHOWN_NDA, EDITED_NDA)]} parentsOf={parentsOf} />}
      {opened && <p className="text-xs text-muted-foreground">onOpenRun: {opened}</p>}
    </div>
  );
}

/** A legal matter's products: the finished run, or the run replayed as if in flight — they appear one by one. */
function WorkProductsDemo() {
  const [live, setLive] = useState(true);
  const [node, setNode] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-1">
        {[true, false].map((l) => (
          <button key={String(l)} type="button" onClick={() => setLive(l)} className={cn("rounded-md border px-2.5 py-1 text-xs", live === l ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}>
            {l ? "Live replay" : "Finished run"}
          </button>
        ))}
      </div>
      <WorkProducts key={String(live)} workflow={MATTER_WORKFLOW} runId={live ? MATTER_LIVE_RUN_ID : MATTER_RUN_ID} intervalMs={1500} onOpenNode={setNode} />
      {node && <NodeCard refId={node} className="max-w-md" />}
    </div>
  );
}

/**
 * A graph/walk step live from its start (its log revealed a hop and a half
 * at each read), joined mid-walk, finished (at its end, the controls to step
 * back), a finished run opened in replay (playing from its start at the pace
 * it ran), an agent walking the same tree by its own calls, or a walk over
 * a very large graph (2,000 candidates, names past 120 characters).
 */
function WalkDemo() {
  const demos = [
    ["live", "live, from the start"],
    ["join", "live, joined mid-walk"],
    ["done", "finished"],
    ["replay", "finished, opened in replay"],
    ["agent", "an agent's own graph calls"],
    ["big", "a very large graph (2,000 candidates)"],
  ] as const;
  const [shown, setShown] = useState<(typeof demos)[number][0]>("live");
  // The view in a panel of its own width: it sizes by its container, never the window.
  const [width, setWidth] = useState<number | null>(null);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-1">
        {demos.map(([d, label]) => (
          <button key={d} type="button" onClick={() => setShown(d)} className={cn("rounded-md border px-2.5 py-1 text-xs", shown === d ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}>
            {label}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground" role="group" aria-label="Panel width">
        <span className="mr-1">Panel</span>
        {([null, 480, 900, 1400] as const).map((w) => (
          <button key={String(w)} type="button" onClick={() => setWidth(w)} aria-pressed={width === w} className={cn("rounded-md border px-2 py-0.5", width === w ? "bg-muted font-medium text-foreground" : "hover:bg-muted/60")} data-testid={`walk-demo-width-${w ?? "fill"}`}>
            {w ? `${w.toLocaleString("en-US")} px` : "fill"}
          </button>
        ))}
      </div>
      <div className="overflow-x-auto">
        <div className={cn(width && "rounded-lg border border-dashed p-3")} style={width ? { width, boxSizing: "content-box" } : undefined} data-testid="walk-demo-panel">
          {shown === "live" && <WalkView key="live" workflow={WALK_WORKFLOW} runId={WALK_LIVE_RUN_ID} live intervalMs={1200} />}
          {shown === "join" && <WalkView key="join" workflow={WALK_WORKFLOW} runId={WALK_JOIN_RUN_ID} live intervalMs={2500} />}
          {shown === "done" && <WalkView key="done" workflow={WALK_WORKFLOW} runId={WALK_RUN_ID} />}
          {shown === "replay" && <WalkView key="replay" workflow={WALK_WORKFLOW} runId={WALK_RUN_ID} replay />}
          {shown === "agent" && <WalkView key="agent" workflow={WALK_WORKFLOW} runId={AGENT_WALK_RUN_ID} />}
          {shown === "big" && <WalkView key="big" workflow={WALK_WORKFLOW} runId={BIG_WALK_RUN_ID} />}
        </div>
      </div>
    </div>
  );
}

/** What a lens would highlight, by run. */
const LENSES = {
  normal: { walk: [REF.medicine, REF.cardiology, REF.arrhythmia], sources: [REF.guideline, REF.trial] },
  large: { walk: LARGE_RUN_HIGHLIGHTS.walk, sources: LARGE_RUN_HIGHLIGHTS.products },
} as const;

/**
 * RunGraph as a run screen's master view: a lens highlights part of it (the
 * rest dims where it is) and a panel beside it answers a click — the app
 * holds the selection. The large run touches about 3,000 nodes.
 */
function RunGraphDemo() {
  const [run, setRun] = useState<"normal" | "large">("normal");
  const [lens, setLens] = useState<"none" | "walk" | "sources">("none");
  const [selected, setSelected] = useState<RunGraphSelection | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  const highlight = useMemo(() => (lens === "none" ? undefined : [...LENSES[run][lens]]), [run, lens]);
  const pick = (r: typeof run) => {
    setRun(r);
    setSelected(null);
  };
  const lensLabel = { none: "No lens", walk: "Walk", sources: run === "large" ? "Work products" : "Sources" } as const;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1 text-xs">
        {(["normal", "large"] as const).map((r) => (
          <button key={r} type="button" onClick={() => pick(r)} className={cn("rounded-md border px-2.5 py-1", run === r ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")} data-testid={`run-graph-demo-${r}`}>
            {r === "normal" ? "a run" : "a run touching ~3,000 nodes"}
          </button>
        ))}
        <span className="mx-2 text-muted-foreground">Lens</span>
        {(["none", "walk", "sources"] as const).map((l) => (
          <button key={l} type="button" onClick={() => setLens(l)} aria-pressed={lens === l} className={cn("rounded-md border px-2.5 py-1", lens === l ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")} data-testid={`run-graph-lens-${l}`}>
            {lensLabel[l]}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground" role="group" aria-label="Panel width">
        <span className="mr-1">Panel</span>
        {([null, 900, 1400] as const).map((w) => (
          <button key={String(w)} type="button" onClick={() => setWidth(w)} aria-pressed={width === w} className={cn("rounded-md border px-2 py-0.5", width === w ? "bg-muted font-medium text-foreground" : "hover:bg-muted/60")} data-testid={`run-graph-demo-width-${w ?? "fill"}`}>
            {w ? `${w.toLocaleString("en-US")} px` : "fill"}
          </button>
        ))}
      </div>
      <div className="overflow-x-auto">
        <div className="flex h-[640px] gap-3" style={width ? { width } : undefined} data-testid="run-graph-demo-panel">
          <div className="min-w-0 flex-1 overflow-hidden rounded-lg border">
            <RunGraph
              key={run}
              workflow={run === "normal" ? WORKFLOW : LARGE_RUN_WORKFLOW}
              runId={run === "normal" ? RUN_ID : LARGE_RUN_ID}
              fill
              {...(highlight ? { highlight } : {})}
              selected={selected?.ref_id ?? null}
              onSelectNode={setSelected}
              details={false}
              calls={false}
            />
          </div>
          <aside className="flex w-52 shrink-0 flex-col gap-2 rounded-lg border p-3 text-sm" data-testid="run-graph-demo-lens-panel">
            <p className="font-mono text-[11px] tracking-wide text-muted-foreground uppercase">{lensLabel[lens]}</p>
            {selected ? (
              <>
                <p className="break-words font-medium">{selected.name}</p>
                <p className="font-mono text-xs text-muted-foreground">{selected.node_type}</p>
                <button type="button" onClick={() => setSelected(null)} className="self-start text-xs text-muted-foreground hover:text-foreground">clear</button>
              </>
            ) : (
              <p className="text-muted-foreground">{highlight ? `${highlight.length.toLocaleString("en-US")} nodes highlighted. ` : ""}Click a node: the lens's panel answers.</p>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}

const ENTRIES: Entry[] = [
  {
    name: "RunTimeline",
    what: "The run at a glance: status, cost, model calls, time, and a row per step with the work it started (agents, llm calls, child runs), its tokens and cost. `tree` puts every row under the one that started it, at any depth; `split` gives a foreach's iterations a row each, so the ones that ran in parallel sit side by side.",
    grants: "grants.workflows: the run's workflow",
    usage: `<RunTimeline workflow="research" runId={runId} tree split onOpenRun={(wf, id) => …} />`,
    demo: () => <TimelineDemo />,
  },
  {
    name: "RunHealth",
    what: "What went wrong and what was done about it: the steps that failed, the ones tried again, the ones an onError fallback stood in for, skipped branches and which way each `if` went, what was cut off, the tool calls that failed by tool — and the log's own numbers.",
    grants: "grants.workflows: the run's workflow",
    usage: `<RunHealth workflow="research" runId={runId} onOpenStep={(path) => …} />`,
    demo: () => <RunHealth workflow={WORKFLOW} runId={REPORT_RUN_ID} />,
  },
  {
    name: "DocumentView",
    what: "A document a run produced — an HTML page, markdown, text — drawn in the page with the terms you give highlighted and the first scrolled to. An HTML page is drawn from its safe elements (SafeHtml): nothing of it runs, only text and plain elements survive, a link opens through the host.",
    grants: "grants.workflows: the run's workflow (run/files) · none: pass the text",
    usage: `<DocumentView workflow="research" runId={runId} path="memo.html" terms={["atrial fibrillation"]} />  <SafeHtml html={html} />`,
    demo: () => (
      <div className="grid gap-6 lg:grid-cols-2">
        <DocumentView workflow={WORKFLOW} runId={RUN_ID} path="memo.html" terms={["atrial fibrillation", "130/80"]} />
        <DocumentView workflow={WORKFLOW} runId={RUN_ID} path="report.md" terms={["hypertension"]} />
      </div>
    ),
  },
  {
    name: "SheetView",
    what: "A spreadsheet work product drawn in the page, filling in as a workflow writes it: a Google Sheet (one read brings its tabs, values and formulas), a CSV, TSV or JSON table a run wrote, or rows you pass. While the run that writes it is in flight it reads again and lights what each read changed. The header row and first column stay put while the rest scrolls; numbers sit right; fx shows the formulas; a corner mark on a cited cell opens the Concepts and passages it came from. An app may not frame Google, so Open in Google Sheets goes through the host.",
    grants: "grants.steps: sheets/get-values (a Google sheet), graph/graph-get-batched (sources) · grants.workflows: the run's workflow (run/get while it writes, run/files for a file)",
    usage: `<SheetView spreadsheet={id} range="Matrix!A1:H40" workflow="nda-review" runId={runId} sources={{ "Non-solicit": [conceptRef], C4: [passageRef] }} />`,
    demo: () => <SheetDemo />,
  },
  {
    name: "SpotCheck",
    what: "Where one thing a run made came from — a sheet cell, a passage of a document, a graph node — read off the run's own log: where the run first saw it, every time an agent wrote it (the agent's words before the write and the calls just before it), every time it was used or read back. A formula's cells, the numbers typed into it, the figures a passage states and the cells a write cites are each a spot check of their own; the back arrow returns. SheetView (a selected cell) and DocumentView (selected text) offer it through onSpotCheck.",
    grants: "grants.workflows: the run's workflow (run/provenance)",
    usage: `<SheetView … onSpotCheck={setSubject} />\n<DocumentView … onSpotCheck={setSubject} />\n<SpotCheck workflow="openlaw-run" runId={runId} subject={subject} onOpenStep={(path) => setScope(path)} />`,
    demo: () => <SpotCheckDemo />,
  },
  {
    name: "ConceptDiff",
    what: "Two states of the Concept tree drawn as one: the tree with each page marked added, removed, renamed, moved or edited, a parent that did not change drawn faint for where the change sits, and a page opening to what changed — its name, its parents, its attributes, its docs line by line. The states come from the history (two commits or two times — “a day ago” and `main`), from a pending proposal laid over the page as it is now, or from a person's unsaved edit, and are drawn the same way. A page renamed and rewritten, which git sees as one removed and one added, is paired by its parents and its words. Given a page, its history instead: every commit that changed it, followed through renames, with who and which run; a click draws what that commit did, two ticked are compared, and “The concept then” shows it as it was.",
    grants: "grants.steps: history/read · a proposal: proposal/get, graph/graph-get-batched · entries you pass: none",
    usage: `<ConceptDiff from={dayAgo} to="main" parentsOf={(name) => liveParents[name]} />\n<ConceptDiff page={{ name: "NDA" }} onOpenRun={(runId) => …} />\n<ConceptDiff proposal={id} />  <ConceptDiff entries={[editEntry(path, shown, edited)]} />`,
    demo: () => <ConceptDiffDemo />,
  },
  {
    name: "WorkProducts",
    what: "What a run made for a person — memos, sheets, redlines, timelines — as a shelf that fills while the run goes: each step's declared artifacts, the run's own output winning. A card says which step made it and how many Concepts it draws on; it opens in the viewer its kind reads in (a .docx or redline through its HTML render, media, a dated list, a sheet or table in SheetView — here the deviation matrix, filling in while the run writes it), and the nodes it was made from are listed under it. `renderers` plugs a page's own viewer in per kind.",
    grants: "grants.workflows: the run's workflow (run/events, run/get, run/files) · grants.steps: graph/graph-get-batched (to name what a product draws on), sheets/get-values (a Google sheet)",
    usage: `<WorkProducts workflow="matter" runId={runId} onOpenNode={(ref) => …} renderers={{ timeline: ({ product }) => <MyTimeline … /> }} />`,
    demo: () => <WorkProductsDemo />,
  },
  {
    name: "RunGraph",
    what: "Every graph call the run made as a tree, the nodes laid out by stage under their lineage, a replay through the calls, child runs opened in place, a peer's nodes badged. A run screen's master view: `highlight` (a lens's nodes) dims the rest where it is, `onSelectNode` and `selected` let a lens's panel answer a click. At the scale of a whole server's graph a cell folds what it cannot draw into “+N” nodes a click opens, and names only what is highlighted, selected, hovered or folded; the replay never changes its size.",
    grants: "grants.workflows: the run's (and its child runs') workflows · grants.steps: graph/graph-get-batched, graph/graph-edges, graph/graph-neighbors",
    usage: `<RunGraph workflow="research" runId={runId} highlight={lens.nodes} selected={picked} onSelectNode={(n) => setPicked(n.ref_id)} details={false} calls={false} />`,
    demo: () => <RunGraphDemo />,
  },
  {
    name: "AgentTrace",
    what: "A run's agents as a nested cascade: one lane per agent step, the ones that ran together side by side, pills of tool calls that open into each call and the reasoning before it, the nodes a call read or wrote (a click opens one), sub-agents forking off and merging back. Live, it reads only what the log gained.",
    grants: "grants.workflows: the run's workflow · grants.steps: graph/graph-get-batched (to open a node)",
    usage: `<AgentTrace workflow="research" runId={runId} live />`,
    demo: () => <TraceDemo />,
  },
  {
    name: "WalkView",
    what: "A walk through the graph as it plays out: the path as a trail that grows hop by hop (Law › Corporate / M&A › NDA › …), the node chosen at each hop drawn solid, the candidates it considered behind “+N considered” — kept ones outlined, dropped ones faded — and the newest hop pulsing. It reads a graph/walk step's hops, or an agent's own graph calls (a listing, then the nodes it read next, one or several at once), and draws them the same way. Live and replay are one view with RunGraph's controls above the walk — a hop back, play/pause, a hop on, scrub, speed: joined in flight it shows the hops so far and follows, Live returns to the newest; a finished walk replays from its log alone, at the pace it ran. The walk is laid out whole and the hops shown drawn in place, so scrubbing never changes its height. A click on a node opens it in a drawer over the walk (✕, Esc or a click outside closes it), or hands it to `onOpenNode`; Tree draws everything it discovered, fitted to the width, with pan and zoom. It sizes by its container: try the panel widths.",
    grants: "grants.workflows: the run's workflow · grants.steps: graph/graph-get-batched (a node's card)",
    usage: `<WalkView workflow="matter-intake" runId={runId} live />  <WalkView workflow="matter-intake" runId={runId} replay onOpenNode={(node) => …} />`,
    demo: () => <WalkDemo />,
  },
  {
    name: "LaunchForm",
    what: "A routine's face: the workflow's input: block as a form, a button that launches it deduped by key, the run it joined, the last run's status.",
    grants: "grants.workflows: the workflow",
    usage: `<LaunchForm workflow="research" onLaunched={({ runId }) => …} />`,
    demo: () => <LaunchForm workflow={WORKFLOW} initial={{ question: "What drives AF in hypertension?" }} />,
  },
  {
    name: "PrdCard",
    what: "A Requirements card (kind `prd`): what a job understood and the few decisions that are the person's, already filled in with its suggestions — each requirement kept (✕ drops it, ✓ Keep brings it back) and a line to add one, each decision's suggested option picked, each value in its box. Go sends the card as it stands as one message, the job's next prompt; a card that lives on the canvas has Open on the canvas, its `canvas.link` opened through the host; closed, it is its title and a line of the answers.",
    grants: "none: it draws the card it is given · the page's own launch sends the message",
    usage: `<PrdCard prd={prdJson} version={2} onGo={(message) => client.run("run/launch", { workflow: "job", job, input: { prompt: message } })} />`,
    demo: () => <PrdDemo />,
  },
  {
    name: "ActionRequiredCard",
    what: "An Action Required card (kind `action_required`): compact list of human-required steps (enabling a recurring automation, approving a proposal, merging a pull request) with a calm status badge, direct action links, a per-row Details toggle for human-readable config/why, and an 'I completed this step' button that notifies Jamie.",
    grants: "none: it draws the payload it is given · the page's own launch sends the completion message",
    usage: `<ActionRequiredCard data={actionRequiredJson} onComplete={(_item, message) => client.run("run/launch", { workflow: "job", job, input: { prompt: message } })} />`,
    demo: () => <ActionRequiredDemo />,
  },
  {
    name: "PlanChart",
    what: "A plan's items as a small chart, left to right: each item its title and a mark (done, running, started, not started, dropped struck through), an arrow from each item to the ones that come after it, two items after the same one side by side. Wider than its place it scrolls sideways, opened at the first item not done. A tap on an item that has a job hands it to `onOpen`; the plan's later items are one muted line under it.",
    grants: "none: it draws the items it is given · `job/plan` reads a job's plan",
    usage: `const plan = await client.run("job/plan", { job });  plan && <PlanChart items={plan.items} running={runningJobs} onOpen={(item) => open(item.job)} />`,
    demo: () => <PlanDemo />,
  },
  {
    name: "TaskForm",
    what: "A task's answer as a form, for a task type that needs no UI of its own (plans/human-steps.md §5.3): the type's answer schema — text, numbers, yes or no, one of a list, several of a list — drawn in order and checked before it is sent. A schema it cannot draw (a box on a photo) says the type needs its own UI. The page shows what the task shows; this is only the answer.",
    grants: "worker: <package> · grants.steps: <package>/next, <package>/submit, <package>/skip (useTask)",
    usage: `const { task, submit, skip } = useTask();  task && <TaskForm task={task} onSubmit={submit} onSkip={skip} />`,
    demo: () => <TaskFormDemo />,
  },
  {
    name: "PrMergePlanCard",
    what: "Groups 2+ open pull requests targeting the same repository into minimum-rerun merge waves based on changed-file overlap, with live CI status, conflict indicators, and overlapping file callouts.",
    grants: "grants.steps: git/pr-merge-plan",
    usage: `const plan = await client.run("git/pr-merge-plan", { prs });  <PrMergePlanCard groups={plan.groups} errors={plan.errors} onRefresh={…} onAskJamie={…} />`,
    demo: () => <PrMergePlanDemo />,
  },
  {
    name: "WorkerTask",
    what: "A worker app's pieces (plans/human-steps.md §5): WorkerTask draws any task with no view of its own, phone first — what it pays, what it asks (show.ask and show's other plain fields, its image files), then for a type that takes photos the camera's stage (TaskPhotos: Take a photo in the host's camera, or Choose one), then the answer's fields (TaskForm: yes or no, a short list and a 1–5 range as buttons to tap), with Skip and Send in a bar at the bottom. WorkerPage is a whole worker app: sign in, then tasks one after another, and what the last one earned. strut/tasks is that page.",
    grants: "worker: <package> · grants.steps: <package>/next, <package>/submit, <package>/skip (<package>/file for a task's files) · permissions: camera",
    usage: `export default () => <WorkerPage title="Labels" intro="Photograph nutrition labels for sats." />  // or: const { task, submit, skip } = useTask();  task && <WorkerTask task={task} submit={submit} skip={skip} />`,
    demo: () => <WorkerTaskDemo />,
  },
  {
    name: "RunList",
    what: "A workflow's runs, newest first, live while one is in flight; where each came from.",
    grants: "grants.workflows: the workflow",
    usage: `<RunList workflow="research" onSelect={(run) => …} />`,
    demo: () => <RunList workflow={WORKFLOW} onSelect={() => {}} />,
  },
  {
    name: "RunStatus",
    what: "A run's status as a badge; given a run, it reads it live.",
    grants: "none (a status) · grants.workflows (a run)",
    usage: `<RunStatus status="running" />  <RunStatus workflow="research" runId={runId} />`,
    demo: () => (
      <div className="flex flex-wrap gap-2">
        {["running", "paused", "success", "error", "cancelled", "stale"].map((s) => <RunStatus key={s} status={s} />)}
      </div>
    ),
  },
  {
    name: "Transcript",
    what: "An agent's session: the person's messages, the model's markdown, tool calls with their results, the server's notices, turn marks. Read from a run's agent step, or drawn from messages you pass.",
    grants: "grants.workflows: the run's workflow (run/transcript) · none: pass the messages",
    usage: `<Transcript workflow="research" runId={runId} path="research/explore" />  <Transcript messages={messages} />`,
    demo: () => <Transcript workflow={WORKFLOW} runId={RUN_ID} path={EXPLORE_PATH} marks={TRANSCRIPT_MARKS} />,
  },
  {
    name: "ArtifactView",
    what: "A file a run produced, rendered: markdown, an HTML page (its safe elements, through DocumentView), images, video, sound, text, a walkthrough's frames to scrub; a PDF opens in strut.",
    grants: "grants.workflows: the run's workflow (run/files)",
    usage: `<ArtifactView workflow="research" runId={runId} path="report.md" />`,
    demo: () => (
      <div className="grid gap-6 lg:grid-cols-2">
        <ArtifactView workflow={WORKFLOW} runId={RUN_ID} path="report.md" />
        <ArtifactView workflow={WORKFLOW} runId={RUN_ID} path="walkthrough/walkthrough.json" />
        <ArtifactView workflow={WORKFLOW} runId={RUN_ID} path="memo.html" />
        <ArtifactView workflow={WORKFLOW} runId={RUN_ID} path="/artifacts/1790000000100/chart.svg" />
        <div className="flex flex-col gap-4">
          <ArtifactView workflow={WORKFLOW} runId={RUN_ID} path="notes.txt" />
          <ArtifactView workflow={WORKFLOW} runId={RUN_ID} path="report.pdf" />
        </div>
      </div>
    ),
  },
  {
    name: "WalkthroughPlayer",
    what: "A browser recording played like a video: play (800 ms a frame), a slider over a bar of one segment per step, the frame's caption and page, a filmstrip, ← → once it has focus; a recording in progress followed to its newest frame. A journey's frame draws its step instead of the caption: a tick for a check, the words it looks for, the elements it names. Compact (no filmstrip, no keys) for inside a claim; a thumb, the newest frame with a play mark. A phone's frames are drawn at their own shape, full height, with `head`, the step, the list of steps and the controls beside them; stacked when narrow.",
    grants: "grants.workflows: the run's workflow (run/files)",
    usage: `<WalkthroughPlayer workflow="research" runId={runId} path={manifest} />  <WalkthroughPlayer … mode="compact" />  <WalkthroughPlayer … mode="thumb" onOpen={…} />`,
    demo: () => (
      <div className="grid gap-6 lg:grid-cols-2">
        <WalkthroughPlayer workflow={WORKFLOW} runId={RUN_ID} path="walkthrough/walkthrough.json" />
        <WalkthroughPlayer workflow={WORKFLOW} runId={RUN_ID} path="walkthrough-stopped/walkthrough.json" />
        <WalkthroughPlayer workflow={WORKFLOW} runId={RUN_ID} path="walkthrough-journey/walkthrough.json" mode="compact" />
        <WalkthroughPlayer workflow={WORKFLOW} runId={RUN_ID} path="walkthrough-journey-stopped/walkthrough.json" mode="compact" />
        <WalkthroughPlayer workflow={WORKFLOW} runId={RUN_ID} path="walkthrough/walkthrough.json" mode="compact" className="max-w-sm" />
        <WalkthroughPlayer workflow={WORKFLOW} runId={RUN_ID} path="walkthrough/walkthrough.json" mode="thumb" onOpen={() => {}} />
        <WalkthroughPlayer
          workflow={WORKFLOW}
          runId={RUN_ID}
          path="walkthrough-phone/walkthrough.json"
          mode="compact"
          className="lg:col-span-2"
          head={<p className="text-sm">A worker retakes a page before sending and the count holds</p>}
        />
        <WalkthroughPlayer workflow={WORKFLOW} runId={RUN_ID} path="walkthrough-phone/walkthrough.json" mode="compact" className="max-w-sm" />
      </div>
    ),
  },
  {
    name: "NodeSearch · NodeCard",
    what: "Search the graph as you type; a node at a glance — its type, the start of its prose, its edges.",
    grants: "grants.steps: graph/graph-search, graph/graph-get-batched",
    usage: `<NodeSearch type="Concept" onSelect={(hit) => …} />  <NodeCard refId={hit.ref_id} />`,
    demo: () => <NodePicker />,
  },
  {
    name: "NodeGraph",
    what: "A node's neighbourhood in React Flow; a node's chip opens its neighbours or folds them; a click selects.",
    grants: "grants.steps: graph/graph-get-batched, graph/graph-neighbors",
    usage: `<NodeGraph refId={refId} onSelect={(n) => …} />`,
    demo: () => <NodeGraph refId={REF.cardiology} />,
  },
];

/** The host as it is, but for its locale: the gallery's language switch
 *  (plans/i18n.md). Its state is one object until the host's changes, as
 *  `useSyncExternalStore` needs. */
function withLocale(host: StrutHost, locale: string): StrutHost {
  let seen: HostState | undefined;
  let made: HostState | undefined;
  return {
    getState: () => {
      const s = host.getState();
      if (s !== seen) {
        seen = s;
        made = { ...s, locale };
      }
      return made!;
    },
    subscribe: (listener) => host.subscribe(listener),
    sendMessage: (text) => host.sendMessage(text),
    openLink: (url) => host.openLink(url),
    requestDisplayMode: (mode) => host.requestDisplayMode(mode),
  };
}

export default function App() {
  const outer = useStrutHost();
  /** The gallery's language: the host's, or one picked here. */
  const [lang, setLang] = useState<Lang | null>(null);
  const host = useMemo(() => (lang ? withLocale(outer, lang) : outer), [outer, lang]);
  const client = useMemo(() => createFixtureClient(), []);
  const [shown, setShown] = useState(ENTRIES[0]!.name);
  const entry = ENTRIES.find((e) => e.name === shown) ?? ENTRIES[0]!;
  return (
    <StrutProvider client={client} host={host}>
      <div className="flex min-h-screen flex-col bg-background text-foreground md:flex-row">
        <nav className="flex shrink-0 flex-col gap-0.5 border-b p-3 md:w-60 md:border-r md:border-b-0" aria-label="Components">
          <div className="px-2 pb-2">
            <div className="font-semibold">strut/views</div>
            <div className="text-xs text-muted-foreground">import {"{ … }"} from "strut/views"</div>
            <div className="mt-2 flex gap-1" role="group" aria-label="Language">
              {LANGS.map((l) => (
                <button
                  key={l}
                  type="button"
                  aria-pressed={lang === l}
                  onClick={() => setLang(lang === l ? null : l)}
                  className={cn("rounded-md border px-2 py-0.5 text-xs uppercase", lang === l ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}
                >
                  {l}
                </button>
              ))}
            </div>
          </div>
          {ENTRIES.map((e) => (
            <button
              key={e.name}
              type="button"
              onClick={() => setShown(e.name)}
              className={cn("rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted", shown === e.name && "bg-muted font-medium")}
            >
              {e.name}
            </button>
          ))}
        </nav>
        <main className="flex min-w-0 flex-1 flex-col gap-4 p-6" data-testid="gallery">
          <div className="flex flex-col gap-1.5">
            <h1 className="text-xl font-semibold">{entry.name}</h1>
            <p className="text-sm text-muted-foreground">{entry.what}</p>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge variant="outline" className="font-normal">needs</Badge>
              <span className="text-muted-foreground">{entry.grants}</span>
            </div>
            <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs">{entry.usage}</pre>
          </div>
          <section key={entry.name}>{entry.demo()}</section>
        </main>
      </div>
    </StrutProvider>
  );
}

/** A pet-match review's answer, and a box on a photo, which needs its own UI. */
const TASK_ANSWER = {
  type: "object",
  properties: {
    same: { type: "boolean", title: "Same pet?" },
    confidence: { type: "string", title: "How sure", enum: ["low", "medium", "high"] },
    marks: { type: "array", title: "What matches", items: { type: "string", enum: ["coat", "ears", "collar", "markings"] } },
    note: { type: "string", title: "Note", maxLength: 2000 },
  },
  required: ["same", "confidence"],
};
const BOX_ANSWER = { type: "object", properties: { box: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4 } }, required: ["box"] };

/** Tasks as WorkerTask draws them: a photo type camera first, the rest form
 *  first (plans/human-steps.md §5.7). */
const WORKER_TASKS = {
  photo: {
    lease: "demo-photo",
    type: "label-photo",
    show: { ask: "Photograph a nutrition label: the whole panel, flat, in good light.", where: "Any packaged food" },
    files: [],
    expires: Date.now() + 600_000,
    answer: { type: "object", properties: { product: { type: "string", title: "Product", maxLength: 120 } } },
    payMsat: 50_000,
    attachments: { max: 2, min: 1, types: ["image/*"] },
  },
  "yes or no": {
    lease: "demo-spam",
    type: "spam-check",
    show: { ask: "Is this post spam?", post: "FREE BTC giveaway!! Send 0.01 to the address in my bio and get 0.1 back, today only", posted_by: "@crypto_lucky_drop" },
    files: [],
    expires: Date.now() + 600_000,
    answer: { type: "object", properties: { spam: { type: "boolean", title: "Spam?" } }, required: ["spam"] },
    payMsat: 5_000,
  },
  pick: {
    lease: "demo-category",
    type: "categorize",
    show: { ask: "Pick the category this product belongs in.", product: "Stainless steel French press, 1 litre" },
    files: [],
    expires: Date.now() + 600_000,
    answer: {
      type: "object",
      properties: { category: { type: "string", title: "Category", oneOf: [{ const: "kitchen", title: "Kitchen & dining" }, { const: "electronics", title: "Electronics" }, { const: "garden", title: "Home & garden" }, { const: "other", title: "None of these" }] } },
      required: ["category"],
    },
    payMsat: 8_000,
  },
  rate: {
    lease: "demo-rate",
    type: "rate-reply",
    show: { ask: "How helpful is this reply?", reply: "Unplug it for 30 seconds, plug it back in, and wait for the lights to settle." },
    files: [],
    expires: Date.now() + 600_000,
    answer: { type: "object", properties: { score: { type: "integer", title: "Helpfulness", minimum: 1, maximum: 5 } }, required: ["score"] },
    payMsat: 10_000,
  },
  write: {
    lease: "demo-summary",
    type: "summarize",
    show: { ask: "Write a one-line summary of this notice.", notice: "The Main Street branch closes for renovation from March 3 to April 18; returns go to Elm Park." },
    files: [],
    expires: Date.now() + 600_000,
    answer: { type: "object", properties: { summary: { type: "string", title: "Summary" } }, required: ["summary"] },
    payMsat: 20_000,
  },
};

function WorkerTaskDemo() {
  const [kind, setKind] = useState<keyof typeof WORKER_TASKS | "dashboard">("photo");
  const [sent, setSent] = useState<unknown>(null);
  return (
    <div className="grid max-w-md gap-3">
      <div className="flex flex-wrap gap-1">
        {([...Object.keys(WORKER_TASKS), "dashboard"] as Array<keyof typeof WORKER_TASKS | "dashboard">).map((k) => (
          <button key={k} type="button" onClick={() => (setKind(k), setSent(null))} className={cn("rounded-md border px-2.5 py-1 text-xs", kind === k ? "bg-muted font-medium" : "text-muted-foreground hover:bg-muted/60")}>
            {k}
          </button>
        ))}
      </div>
      <div className="flex min-h-[640px] flex-col rounded-3xl border p-4">
        {kind === "dashboard" ? (
          <WorkHome onStart={() => {}} />
        ) : (
          <WorkerTask key={kind} task={WORKER_TASKS[kind]} submit={async (answer, files) => {
            setSent({ answer, files: (files ?? []).map((f) => f.name) });
            return { ok: true };
          }} skip={async () => setSent("skipped")} />
        )}
      </div>
      {sent !== null && <pre className="rounded bg-muted p-2 text-xs">{JSON.stringify(sent, null, 2)}</pre>}
    </div>
  );
}

function TaskFormDemo() {
  const [sent, setSent] = useState<unknown>(null);
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div className="grid gap-2">
        <TaskForm task={{ lease: "demo", answer: TASK_ANSWER }} onSubmit={(answer) => setSent(answer)} onSkip={() => setSent("skipped")} />
        {sent !== null && <pre className="rounded bg-muted p-2 text-xs">{JSON.stringify(sent, null, 2)}</pre>}
      </div>
      <TaskForm task={{ lease: "demo-box", answer: BOX_ANSWER }} onSubmit={() => {}} />
    </div>
  );
}
