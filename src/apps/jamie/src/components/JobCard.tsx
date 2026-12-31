// A job a turn started (Hive's `JobTurnCard` + `JobLiveStrip`): its title
// and how its turn is going, collapsed; while it runs, the live strip — its
// own line of what it is doing, its plan with the Concepts read under each
// step (Concepts.tsx; kept once it ended), the newest shot, a tally of the
// rest (`job/updates`); open, its reply, what it made (artifact cards) and its
// claims. What asks something of the person stays visible collapsed: the
// job's question (with a password box when it asks for a secret), why it
// failed, a captcha. So does what the job holds at an address (a pod's
// app, `urls` in `job/get`): a row that opens it beside the chat, or in a tab.
// A job that keeps a plan (`plan.md`) shows its items as a chart under its
// title (PlanItems), collapsed or open.
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { AppWindow, ArrowUpRight, Bot, ChevronRight, ExternalLink, Loader2, Monitor, Square } from "lucide-react";
import { useHost, useJobUpdates, useRun, useRunFile, useRunFileUrl, useStrutClient } from "@strut/kit";
import { friendlyError } from "@strut/kit/folds";
import { PlanChart, WalkthroughStep } from "strut/views";
import { KeepAsTest } from "./KeepAsTest";
import type { PlanChartItem } from "@strut/kit";
import { Markdown } from "./Markdown";
import { cn } from "@/lib/utils";
import { answeredSince, askedSecret, askMarkdown, canStopJob, cardTurn, conceptLink, followsLive, holdRows, jobLook, jobRunWorkflow, jobTag, jobUsage, livePicture, liveStrip, nextTurn, runPeer, settledChecklist, sinceWords, tokenBreakdown, type HoldView, type LiveUpdate } from "../lib/jobs";
import { formatClockTime, formatDuration, formatExactDateTime, relativeTime, relativeTimeLong } from "../lib/time";
import { planConcepts } from "../lib/trace";
import { jobViewQuery, useConceptPage, useStop } from "../hooks";
import { inFlight } from "../lib/chat";
import { artifactLink, carded } from "../lib/artifacts";
import type { ArtifactRef, JobView } from "../lib/types";
import { ArtifactCard, type TurnRuns } from "./ArtifactCard";
import { ClaimsPanel } from "./ClaimsPanel";
import { Deliverables } from "./Deliverables";
import { NodePill } from "./NodePill";
import { ThreadCards } from "./PullRequestCard";
import { prKey, prOf } from "../lib/pr";
import { isUncaughtError } from "../lib/proposals";
import { Pill, errorText } from "./bits";
import { Timestamp } from "./Timestamp";
import { ConceptNodeIcon } from "strut/views";
import { ConceptHoverCard } from "./ConceptHoverCard";
import { ConceptGroup, Plan } from "./Concepts";
import { ErrorCard } from "./ErrorCard";
import { SecretBox } from "./SecretBox";
import { useReadOnly, useViewer } from "../viewer";

export function useJob(job: string, live: boolean) {
  const client = useStrutClient();
  return useQuery({
    ...jobViewQuery(client, job),
    enabled: !!job,
    staleTime: 5_000,
    // Every 5 s while it runs: the Concepts it reads appear under its plan step as it reads them.
    refetchInterval: live ? 5_000 : false,
  });
}

interface JobOutput {
  text?: unknown;
  ask?: unknown;
}

interface JobCardProps {
  job: string;
  runId: string;
  /** The workflow the run is, as the turn recorded it. */
  workflow?: string;
  conversation?: string;
  /** The job's newest card in the thread: it follows the job's newer turns
   *  (`cardTurn`), so a job continued from elsewhere shows as it is now. */
  follows?: boolean;
  /** Fallback ISO timestamp (the turn that launched this job) before `job/get` loads. */
  at?: string;
  /** Current clock epoch ms for relative timestamps. */
  now?: number;
}

/** A turn that names no workflow for its job run (saved before
 *  job/continue returned one) reads it from the job's record first. */
export function JobCard(props: JobCardProps) {
  const record = useJob(props.workflow ? "" : props.job, false);
  const workflow = jobRunWorkflow(props.runId, props.workflow, record.isError ? null : record.data);
  return <JobRunCard {...props} {...(workflow ? { workflow } : {})} />;
}

function JobRunCard({ job, runId: cardRunId, workflow: cardWorkflow, conversation, follows = false, at: fallbackAt, now: nowProp }: JobCardProps) {
  const { timeZone } = useHost();
  const now = nowProp ?? Date.now();
  // Read again every few seconds while the turn runs or waits on an answer,
  // which may come from elsewhere (a Go, another tab, the assistant).
  const [watch, setWatch] = useState(false);
  const view = useJob(job, watch);
  const { workflow, runId } = cardTurn({ ...(cardWorkflow ? { workflow: cardWorkflow } : {}), runId: cardRunId }, view.data?.runs, follows);
  const run = useRun(workflow ?? "", runId, { live: true });
  const status = run.data?.status ?? (run.isError ? "unreadable" : "running");
  const running = inFlight(status);
  const live = followsLive(run.data);
  // Once more when the turn ends: what it made in its last seconds (a pod's
  // link), and its plan, which the graph holds a moment after.
  const wasRunning = useRef(running);
  const [endedAt, setEndedAt] = useState(0);
  useEffect(() => {
    if (wasRunning.current && !running) {
      void view.refetch();
      setEndedAt(Date.now());
    }
    wasRunning.current = running;
  }, [running]);
  const holds = holdRows(job, view.data?.holds, view.data?.urls);
  // What it is doing (`job/updates`, live while it runs) and its plan, with
  // the Concepts it read under the step under way then: watched appearing
  // while it runs, kept on the card once it ended.
  const { updates } = useJobUpdates(job, { live });
  const until = nextTurn(view.data?.runs, runId);
  const strip = liveStrip(updates, runId, view.data?.holds, until);
  const plan = planConcepts(settledChecklist(strip.items, status), view.data?.runs.find((r) => r.runId === runId)?.concepts);
  const planned = (
    <>
      <ConceptGroup who="Job" concepts={plan.before} defaultOpen={running && plan.steps.length === 0} />
      <Plan steps={plan.steps} running={running} />
    </>
  );
  const hasPlan = plan.before.length > 0 || plan.steps.length > 0;
  const [open, setOpen] = useState(false);
  const out = (run.data?.output ?? {}) as JobOutput;
  // A build on another strut (builder.yaml's `remote`): named in the title
  // row from its start, and its secrets are that strut's.
  const peer = runPeer(run.data);
  const tag = jobTag(workflow, peer);
  const text = typeof out.text === "string" ? out.text : undefined;
  // A question the job took another turn since is answered: no longer asked.
  const asked = typeof out.ask === "string" ? out.ask : (out.ask as { message?: string } | undefined)?.message;
  const ask = asked && !answeredSince(view.data?.runs, runId) ? asked : undefined;
  const waiting = follows && status === "success" && !!ask;
  useEffect(() => setWatch(live || waiting), [live, waiting]);
  const look = run.isError ? { label: "Unreadable", tone: "muted" as const } : jobLook(status, ask);
  const title = view.data?.title ?? (typeof run.data?.["title"] === "string" ? run.data["title"] : job);
  const artifacts = ((run.data?.artifacts ?? []) as ArtifactRef[]).filter(carded);
  const file = workflow ? { workflow, runId } : undefined;
  const runs: TurnRuns = { byJob: new Map(file ? [[job, file]] : []), byRun: new Map(file ? [[runId, file]] : []) };
  const captchas = artifacts.filter((a) => a.kind === "captcha");
  // Its pull requests stay in sight collapsed, unless the thread shows them.
  const threadCards = useContext(ThreadCards);
  const prs = artifacts.filter((a) => {
    const pr = prOf(a);
    return pr && !threadCards.has(prKey(pr));
  });
  const error = run.data?.error?.message;
  const friendly = error ? friendlyError(error) : null;
  // A secret the build asks for (`ask.secret`): a box under the question,
  // for the person who started the job, until the job takes another turn —
  // never for a build that ran on another strut, whose secret is there.
  const viewer = useViewer();
  const readOnly = useReadOnly();
  const stop = useStop();
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  useEffect(() => {
    if (!running) {
      setStopping(false);
      setStopError(null);
    }
  }, [running]);
  const showStop = canStopJob(status, workflow, readOnly);
  const isStopping = stopping || stop.isPending || status === "cancelling";
  const onStop = () => {
    if (!workflow || isStopping) return;
    setStopping(true);
    setStopError(null);
    stop.mutate(
      { workflow, runId },
      {
        onSuccess: () => {
          void run.refetch();
        },
        onError: (err) => {
          setStopping(false);
          setStopError(errorText(err));
        },
      },
    );
  };
  const actors = view.data?.actors;
  const nodes = view.data?.about ?? [];
  const runRecord = view.data?.runs.find((r) => r.runId === runId);
  const usage = jobUsage({
    runTotals: (run.data?.["totals"] as { usage?: unknown } | undefined)?.usage,
    ...(runRecord?.details?.usage ? { detailsUsage: runRecord.details.usage } : {}),
    updates,
    runId,
    ...(until ? { until } : {}),
  });
  const tokens = usage ? tokenBreakdown(usage) : null;
  const startedAt = runRecord?.details?.startedAt ?? runRecord?.at ?? fallbackAt;
  const finishedAt = runRecord?.details?.finishedAt;
  const durationMs = runRecord?.details?.durationMs ?? runRecord?.durationMs ?? run.data?.durationMs;
  const jobRel = relativeTime(startedAt, now, { timeZone });
  const jobExact = formatExactDateTime(startedAt, timeZone);
  const jobDur = !running ? formatDuration(durationMs) : undefined;
  const finishedClock = finishedAt ? formatClockTime(finishedAt, timeZone) : undefined;
  const jobSub = [
    relativeTimeLong(startedAt, now, timeZone),
    running ? "Running" : finishedClock ? `Finished ${finishedClock}` : undefined,
    jobDur,
  ].filter(Boolean).join(" · ");
  const secret = status === "success" && !peer ? askedSecret(out.ask) : null;
  const secretBox =
    secret && (!actors || (!!viewer && actors.includes(viewer))) && !answeredSince(view.data?.runs, runId) ? (
      <SecretBox name={secret} job={job} workflow={view.data?.workflow ?? workflow ?? "job"} {...(conversation ? { conversation } : {})} />
    ) : null;
  return (
    <div className="rounded-lg border bg-card text-card-foreground" data-testid="job-card" data-job={job} data-status={status}>
      <div className="flex items-center gap-1">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
          <Bot className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
          {tag && <span className="shrink-0 text-xs text-muted-foreground">{tag}</span>}
          {startedAt && jobRel && jobExact && (
            <Timestamp
              at={startedAt}
              label={jobRel}
              exact={`Started ${jobExact}`}
              {...(jobSub ? { sub: jobSub } : {})}
              {...(jobDur ? { suffix: jobDur, suffixClassName: "hidden sm:inline" } : {})}
              testId="job-time"
            />
          )}
          <Pill tone={look.tone} spin={running}>{isStopping ? "Stopping" : look.label}</Pill>
        </button>
        {nodes.length > 0 && (
          <div className={cn("flex shrink-0 items-center gap-1", !showStop && "mr-2")} data-testid="job-nodes">
            {nodes.slice(0, 2).map((n) => (
              <NodePill key={n.node} node={n} />
            ))}
          </div>
        )}
        {showStop && (
          <button
            type="button"
            onClick={onStop}
            disabled={isStopping}
            aria-label={isStopping ? "Stopping job…" : "Stop job"}
            title={isStopping ? "Stopping…" : "Stop job"}
            data-testid="job-stop"
            className="mr-2 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-amber-500/40 hover:bg-amber-500/10 hover:text-amber-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 dark:hover:text-amber-300"
          >
            {isStopping ? <Loader2 className="size-3 animate-spin" /> : <Square className="size-2.5 fill-current" />}
            <span>{isStopping ? "Stopping…" : "Stop"}</span>
          </button>
        )}
      </div>
      {stopError && <p className="border-t px-3 py-1.5 text-xs text-amber-700 dark:text-amber-300" data-testid="job-stop-error">{stopError}</p>}
      {running ? (
        <LiveStrip job={job} runId={runId} strip={strip} plan={hasPlan ? planned : null} {...(workflow ? { workflow } : {})} />
      ) : (
        hasPlan && <div className="space-y-1 border-t px-3 py-2" data-testid="job-plan">{planned}</div>
      )}
      {view.data?.files?.includes(PLAN_FILE) && <PlanItems job={job} endedAt={endedAt} />}
      {holds.map((h) => <HoldRow key={`${h.kind}:${h.id}`} hold={h} />)}
      {!open && ask && (
        <div className="border-t px-3 py-2">
          <Markdown text={askMarkdown(ask)} />
        </div>
      )}
      {!open && secretBox && <div className="px-3 pb-2">{secretBox}</div>}
      {!open && error && status === "error" && (
        friendly ? (
          <div className="border-t px-3 py-2">
            <ErrorCard error={friendly} compact />
          </div>
        ) : (
          <p className={cn("border-t px-3 py-2 text-xs", isUncaughtError(error) ? "text-rose-700 dark:text-rose-300" : "text-amber-700 dark:text-amber-300")}>{error}</p>
        )
      )}
      {!open && [...prs, ...captchas].map((a) => (
        <div key={a.id} className="border-t px-3 py-2">
          <ArtifactCard artifact={a} runs={runs} job={job} {...(conversation ? { conversation } : {})} />
        </div>
      ))}
      {open && (
        <div className="space-y-2 border-t px-3 py-2">
          {text ? <Markdown text={text} /> : <p className="text-xs text-muted-foreground">{running ? "Working…" : "No reply."}</p>}
          {ask && (
            <div className="rounded-md bg-amber-500/10 px-2 py-1.5">
              <Markdown text={askMarkdown(ask)} />
            </div>
          )}
          {secretBox}
          {error && (friendly ? <ErrorCard error={friendly} compact /> : <p className={cn("text-xs", isUncaughtError(error) ? "text-rose-700 dark:text-rose-300" : "text-amber-700 dark:text-amber-300")}>{error}</p>)}
          <Deliverables
            items={artifacts.map((artifact) => ({ artifact, job }))}
            runs={runs}
            card={({ artifact }, opened, gallery) => <ArtifactCard artifact={artifact} runs={runs} job={job} defaultOpen={!!opened} {...(gallery ? { gallery } : {})} {...(conversation ? { conversation } : {})} />}
          />
          {view.data?.claims && view.data.claims.length > 0 && <ClaimsPanel job={job} claims={view.data.claims} run={claimsRun(view.data.runs, runId, workflow)} />}
          <KeepAsTest job={job} view={view.data} running={running} />
        </div>
      )}
      {tokens && (
        <div
          className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-t px-3 py-1.5 text-[11px] tabular-nums text-muted-foreground"
          data-testid="job-tokens"
          title={tokens.title}
        >
          <span className="font-medium text-foreground/70">Tokens</span>
          <span>
            <span className="text-foreground/80">{tokens.input}</span> in
          </span>
          <span aria-hidden>·</span>
          <span>
            <span className="text-foreground/80">{tokens.cache}</span> cache
          </span>
          <span aria-hidden>·</span>
          <span>
            <span className="text-foreground/80">{tokens.output}</span> out
          </span>
        </div>
      )}
    </div>
  );
}

/** The file a job keeps its plan in (plans/plan-nodes.md). */
const PLAN_FILE = "plan.md";
/** How long after a turn ends its plan is read again, every few seconds: the
 *  graph holds what the turn wrote a moment after it ends. */
const PLAN_SETTLE_MS = 30_000;

/** The items of the plan a job keeps (`job/plan`), as a chart: an item is
 *  running when Jamie already reads its job running (its card is in the
 *  thread), never fetched for that; a tap on an item that has a job opens
 *  that job's card under the chart, a second tap closes it. */
function PlanItems({ job, endedAt }: { job: string; endedAt: number }) {
  const client = useStrutClient();
  const plan = useQuery({
    queryKey: ["assistant", "job-plan", job],
    queryFn: () => client.run<{ items: PlanChartItem[] } | null>("job/plan", { job }),
    staleTime: 10_000,
    refetchInterval: () => (Date.now() - endedAt < PLAN_SETTLE_MS ? 3_000 : false),
  });
  const items = plan.data?.items;
  const jobs = useMemo(() => [...new Set((items ?? []).flatMap((i) => i.jobs ?? []))], [items]);
  const views = useQueries({ queries: jobs.map((j) => ({ ...jobViewQuery(client, j), enabled: false })) });
  const runningKey = jobs.filter((_, i) => views[i]?.data?.runs.some((r) => inFlight(r.status))).join("\n");
  const running = useMemo(() => new Set(runningKey ? runningKey.split("\n") : []), [runningKey]);
  const [opened, setOpened] = useState<{ id: string; job: string } | null>(null);
  if (!items?.length) return null;
  return (
    <div className="space-y-2 border-t px-3 py-2" data-testid="job-plan-chart">
      <PlanChart
        items={items}
        running={running}
        {...(opened ? { selected: opened.id } : {})}
        onOpen={(n) => setOpened((o) => (o?.id === n.id || !n.job ? null : { id: n.id, job: n.job }))}
      />
      {opened && <ItemJob key={opened.job} job={opened.job} />}
    </div>
  );
}

/** The card of the job a plan's item was done in, at its newest turn. */
function ItemJob({ job }: { job: string }) {
  const view = useJob(job, false);
  const turn = view.data?.runs.find((r) => !r.parentRunId);
  if (!turn) return view.isError ? <p className="text-xs text-muted-foreground">{errorText(view.error)}</p> : null;
  return <JobCard job={job} runId={turn.runId} workflow={turn.workflow} follows />;
}

/** The run a job's claims are about: its newest turn (whose files are the job's, where their evidence is read). */
function claimsRun(runs: JobView["runs"], runId: string, workflow?: string): { workflow: string; runId: string } {
  const newest = runs.find((r) => !r.parentRunId);
  return newest ? { workflow: newest.workflow, runId: newest.runId } : { workflow: workflow ?? "job", runId };
}

/** One thing the job holds, a row: what it is and what for (a pod's
 *  workspace, linked to its Concept page when it has one), since when, and
 *  a button for each of its addresses — beside the chat (the host reads the
 *  address from the job) — and its own in a tab, the way that always works.
 *  Before it has an address, "starting…". On a narrow card the buttons
 *  wrap below what it is, never over it. */
function HoldRow({ hold }: { hold: HoldView }) {
  const host = useHost();
  const page = useConceptPage(hold.page);
  const since = sinceWords(hold.since);
  const name = hold.page ?? hold.note;
  const main = hold.links[0];
  const button = "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground";
  return (
    <div className="flex flex-wrap items-center gap-x-1 gap-y-0.5 border-t px-3 py-1.5" data-testid="job-hold" data-kind={hold.kind} data-hold={hold.id}>
      <div className="flex min-w-0 grow items-center gap-1.5 text-sm">
        <Monitor className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 capitalize">{hold.kind}</span>
        {name && <span className="shrink-0 text-muted-foreground">·</span>}
        {name && page.data ? (
          <ConceptHoverCard concept={{ ref_id: page.data, name }}>
            <button type="button" onClick={() => void host.openLink(conceptLink(page.data!, { open: "tab" }))} className="inline-flex min-w-0 cursor-pointer items-center gap-1 hover:underline" data-testid="job-hold-page">
              <ConceptNodeIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
              <span className="truncate">{name}</span>
              <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" />
            </button>
          </ConceptHoverCard>
        ) : (
          name && <span className="truncate">{name}</span>
        )}
        {since && <span className="shrink-0 text-xs text-muted-foreground">· since {since}</span>}
      </div>
      {!main ? (
        <span className="shrink-0 text-xs text-muted-foreground" data-testid="job-hold-starting">starting…</span>
      ) : (
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {hold.links.map((l) => (
            <button key={l.kind} type="button" onClick={() => void host.openLink(l.beside)} title={l.hint ?? "Open beside the chat"} className={button} data-link={l.kind}>
              {l.label}
            </button>
          ))}
          <button type="button" onClick={() => void host.openLink(main.url)} title="Open in a new tab" aria-label={`${main.label} in a new tab`} className={button}>
            <ExternalLink className="size-3" />
            Tab
          </button>
        </div>
      )}
    </div>
  );
}

/** What the job is doing while its turn runs: its own line, its plan with
 *  the Concepts it read, the newest shot, the rest counted. */
function LiveStrip({ job, runId, workflow, strip, plan }: { job: string; runId: string; workflow?: string; strip: ReturnType<typeof liveStrip>; plan: ReactNode }) {
  const host = useHost();
  const { status, tally, shot, app } = strip;
  if (!status && tally.length === 0 && !plan && !app) return null;
  return (
    <div className="space-y-1 border-t px-3 py-2" data-testid="job-live">
      {status && <div className="truncate text-xs text-foreground/80" title={status}>{status}</div>}
      {plan}
      {app && (
        <button
          type="button"
          onClick={() => void host.openLink(app.href)}
          title="Open beside the chat"
          className="flex w-full cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="job-live-app"
        >
          <AppWindow className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-medium">{app.title}</span>
          <span className="shrink-0 text-muted-foreground">Live</span>
          <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" />
        </button>
      )}
      {shot && workflow && <LiveShot shot={shot} job={job} workflow={workflow} runId={runId} />}
      {tally.length > 0 && <div className="truncate text-xs text-muted-foreground">{tally.join(" · ")}</div>}
    </div>
  );
}

/** The newest picture the job took, small: a shot, or a recording's newest
 *  frame. Read through the turn's run: a job run's files are the job's
 *  directory. A click opens it beside the chat. */
function LiveShot({ shot, job, workflow, runId }: { shot: LiveUpdate; job: string; workflow: string; runId: string }) {
  const host = useHost();
  const first = livePicture(shot, job);
  // A recording's manifest grows frame by frame: read again at each of its updates.
  const manifest = useRunFile(workflow, runId, first?.manifest);
  const { refetch } = manifest;
  const read = useRef(shot.at);
  useEffect(() => {
    if (read.current === shot.at) return;
    read.current = shot.at;
    if (first?.manifest) void refetch();
  }, [shot.at, first?.manifest]);
  const where = first?.manifest ? livePicture(shot, job, manifest.data?.text) : first;
  const image = useRunFileUrl(workflow, runId, where?.picture);
  // The picture in sight stays until the next one is read, so a new frame
  // (or a new recording) replaces it in place and the card never jumps. Its
  // blob: URL is let go of by then, but an <img> keeps what it drew while its
  // src stays; the frame's words and the click go with the picture shown.
  const shown = useRef<{ url: string; open: string; frame?: NonNullable<typeof where>["frame"] } | null>(null);
  if (!where) shown.current = null;
  else if (image.url) shown.current = { url: image.url, open: where.open, ...(where.frame ? { frame: where.frame } : {}) };
  if (!shown.current) return null;
  const { url, open, frame } = shown.current;
  return (
    <button
      type="button"
      onClick={() => void host.openLink(artifactLink(open))}
      title="Open beside the chat"
      className="block cursor-pointer rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="job-live-shot"
    >
      <img src={url} alt={frame?.caption ?? "The newest screenshot"} className="max-h-32 max-w-full rounded-md border bg-muted/40 object-contain" />
      {/* Two lines kept for it, so a step of one line after one of two moves nothing under the card. */}
      {frame && <WalkthroughStep frame={frame} className="mt-0.5 line-clamp-2 min-h-10 text-left text-xs text-muted-foreground" />}
    </button>
  );
}
