// A job a turn started (Hive's `JobTurnCard` + `JobLiveStrip`): its title
// and how its turn is going, collapsed; while it runs, the live strip — its
// own line of what it is doing, its checklist, the newest shot, a tally of
// the rest (`job/updates`); open, its reply, what it made (artifact cards) and its
// claims. What asks something of the person stays visible collapsed: the
// job's question (with a password box when it asks for a secret), why it
// failed, a captcha. So does what the job holds at an address (a pod's
// app, `urls` in `job/get`): a row that opens it beside the chat, or in a tab.
// With details on, its run's own details line once it settled: the job's
// model, time, spend and tool calls, which the turn that started it never counts.
import { useContext, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Bot, ChevronRight, Circle, CircleCheck, ExternalLink, Loader2, LoaderCircle, Monitor, Square } from "lucide-react";
import { useHost, useJobUpdates, useRun, useRunFile, useStrutClient, type RunFile } from "@strut/kit";
import { WalkthroughStep } from "strut/views";
import { Markdown } from "./Markdown";
import { cn } from "@/lib/utils";
import { answeredSince, askedSecret, askMarkdown, canStopJob, conceptLink, holdRows, jobLook, jobRunWorkflow, jobTag, livePicture, liveStrip, runPeer, sinceWords, type HoldView, type LiveItem, type LiveUpdate } from "../lib/jobs";
import { jobViewQuery, useConceptPage, useStop } from "../hooks";
import { inFlight } from "../lib/chat";
import { artifactLink, carded } from "../lib/artifacts";
import type { ArtifactRef, JobHold, JobView } from "../lib/types";
import { ArtifactCard, type TurnRuns } from "./ArtifactCard";
import { ClaimsPanel } from "./ClaimsPanel";
import { Deliverables } from "./Deliverables";
import { DetailsLine } from "./DetailsLine";
import { ThreadCards } from "./PullRequestCard";
import { prKey, prOf } from "../lib/pr";
import { Pill, errorText } from "./bits";
import { ConceptStrip } from "./ConceptStrip";
import { SecretBox } from "./SecretBox";
import type { RunConcept } from "../lib/types";
import { useReadOnly, useViewer } from "../viewer";

export function useJob(job: string, live: boolean) {
  const client = useStrutClient();
  return useQuery({
    ...jobViewQuery(client, job),
    enabled: !!job,
    staleTime: 5_000,
    refetchInterval: live ? 10_000 : false,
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
  /** New Concepts first touched by this job run. */
  concepts?: readonly RunConcept[];
  onSelectConcept?: (refId: string, name: string, peer?: string) => void;
  /** Every Concept the conversation read, in the artifacts panel. */
  onOpenConcepts?: () => void;
  /** Show the run's details line (the thread's details toggle). */
  showDetails?: boolean;
}

/** A turn that names no workflow for its job run (saved before
 *  job/continue returned one) reads it from the job's record first. */
export function JobCard(props: JobCardProps) {
  const record = useJob(props.workflow ? "" : props.job, false);
  const workflow = jobRunWorkflow(props.runId, props.workflow, record.isError ? null : record.data);
  return <JobRunCard {...props} {...(workflow ? { workflow } : {})} />;
}

function JobRunCard({ job, runId, workflow, conversation, concepts, onSelectConcept, onOpenConcepts, showDetails }: JobCardProps) {
  const run = useRun(workflow ?? "", runId, { live: true });
  const status = run.data?.status ?? (run.isError ? "unreadable" : "running");
  const running = inFlight(status);
  const view = useJob(job, running);
  // Once more when the turn ends: what it made in its last seconds (a pod's link).
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) void view.refetch();
    wasRunning.current = running;
  }, [running]);
  const holds = holdRows(job, view.data?.holds, view.data?.urls);
  const [open, setOpen] = useState(false);
  const out = (run.data?.output ?? {}) as JobOutput;
  // A build on another strut (builder.yaml's `remote`): named in the title
  // row from its start, and its secrets are that strut's.
  const peer = runPeer(run.data);
  const tag = jobTag(workflow, peer);
  const text = typeof out.text === "string" ? out.text : undefined;
  const ask = typeof out.ask === "string" ? out.ask : (out.ask as { message?: string } | undefined)?.message;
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
  const details = showDetails ? view.data?.runs.find((r) => r.runId === runId)?.details : undefined;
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
          <Pill tone={look.tone} spin={running}>{isStopping ? "Stopping" : look.label}</Pill>
        </button>
        {showStop && (
          <button
            type="button"
            onClick={onStop}
            disabled={isStopping}
            aria-label={isStopping ? "Stopping job…" : "Stop job"}
            title={isStopping ? "Stopping…" : "Stop job"}
            data-testid="job-stop"
            className="mr-2 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 dark:hover:text-rose-300"
          >
            {isStopping ? <Loader2 className="size-3 animate-spin" /> : <Square className="size-2.5 fill-current" />}
            <span>{isStopping ? "Stopping…" : "Stop"}</span>
          </button>
        )}
      </div>
      {stopError && <p className="border-t px-3 py-1.5 text-xs text-rose-700 dark:text-rose-300" data-testid="job-stop-error">{stopError}</p>}
      {running && <LiveStrip job={job} runId={runId} {...(workflow ? { workflow } : {})} {...(view.data?.holds ? { holds: view.data.holds } : {})} />}
      {holds.map((h) => <HoldRow key={`${h.kind}:${h.id}`} hold={h} />)}
      {concepts && concepts.length > 0 && onSelectConcept && (
        <ConceptStrip concepts={concepts} onSelect={onSelectConcept} {...(onOpenConcepts ? { onShowAll: onOpenConcepts } : {})} className="border-t px-3 py-1.5" />
      )}
      {!open && ask && (
        <div className="border-t px-3 py-2">
          <Markdown text={askMarkdown(ask)} />
        </div>
      )}
      {!open && secretBox && <div className="px-3 pb-2">{secretBox}</div>}
      {!open && error && status === "error" && <p className="border-t px-3 py-2 text-xs text-rose-700 dark:text-rose-300">{error}</p>}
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
          {error && <p className="text-xs text-rose-700 dark:text-rose-300">{error}</p>}
          <Deliverables
            items={artifacts.map((artifact) => ({ artifact, job }))}
            runs={runs}
            card={({ artifact }, opened) => <ArtifactCard key={artifact.id} artifact={artifact} runs={runs} job={job} defaultOpen={!!opened} {...(conversation ? { conversation } : {})} />}
          />
          {view.data?.claims && view.data.claims.length > 0 && <ClaimsPanel job={job} claims={view.data.claims} run={claimsRun(view.data.runs, runId, workflow)} />}
        </div>
      )}
      {details && <DetailsLine details={details} className="border-t px-3 py-1.5" />}
    </div>
  );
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
 *  Before it has an address, "starting…". */
function HoldRow({ hold }: { hold: HoldView }) {
  const host = useHost();
  const page = useConceptPage(hold.page);
  const since = sinceWords(hold.since);
  const name = hold.page ?? hold.note;
  const main = hold.links[0];
  const button = "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground";
  return (
    <div className="flex items-center gap-1 border-t px-3 py-1.5" data-testid="job-hold" data-kind={hold.kind} data-hold={hold.id}>
      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
        <Monitor className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 capitalize">{hold.kind}</span>
        {name && <span className="shrink-0 text-muted-foreground">·</span>}
        {name && page.data ? (
          <button type="button" onClick={() => void host.openLink(conceptLink(page.data!))} title="Open its page in Knowledge" className="inline-flex min-w-0 cursor-pointer items-center gap-0.5 hover:underline" data-testid="job-hold-page">
            <span className="truncate">{name}</span>
            <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" />
          </button>
        ) : (
          name && <span className="truncate">{name}</span>
        )}
        {since && <span className="shrink-0 text-xs text-muted-foreground">· since {since}</span>}
      </div>
      {!main ? (
        <span className="shrink-0 text-xs text-muted-foreground" data-testid="job-hold-starting">starting…</span>
      ) : (
        <>
          {hold.links.map((l) => (
            <button key={l.kind} type="button" onClick={() => void host.openLink(l.beside)} title={l.hint ?? "Open beside the chat"} className={button} data-link={l.kind}>
              {l.label}
            </button>
          ))}
          <button type="button" onClick={() => void host.openLink(main.url)} title="Open in a new tab" aria-label={`${main.label} in a new tab`} className={button}>
            <ExternalLink className="size-3" />
            Tab
          </button>
        </>
      )}
    </div>
  );
}

/** What the job is doing while its turn runs: its own line, its checklist, the newest shot, the rest counted. */
function LiveStrip({ job, runId, workflow, holds }: { job: string; runId: string; workflow?: string; holds?: JobHold[] }) {
  const { updates } = useJobUpdates(job);
  const { status, items, tally, shot } = liveStrip(updates, runId, holds);
  if (!status && tally.length === 0) return null;
  return (
    <div className="space-y-1 border-t px-3 py-2" data-testid="job-live">
      {status && <div className="truncate text-xs text-foreground/80" title={status}>{status}</div>}
      {items.length > 0 && <Checklist items={items} />}
      {shot && workflow && <LiveShot shot={shot} job={job} workflow={workflow} runId={runId} />}
      {tally.length > 0 && <div className="truncate text-xs text-muted-foreground">{tally.join(" · ")}</div>}
    </div>
  );
}

/** The turn's steps as the job set them out (`job/status`'s `items`): done, the one under way, to do. */
function Checklist({ items }: { items: LiveItem[] }) {
  return (
    <ul className="space-y-0.5 py-0.5" data-testid="job-checklist">
      {items.map((item, i) => (
        <li key={i} className="flex items-start gap-1.5 text-xs" data-state={item.state}>
          {item.state === "done" ? (
            <CircleCheck className="mt-px size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-label="Done" />
          ) : item.state === "doing" ? (
            <LoaderCircle className="mt-px size-3.5 shrink-0 animate-spin text-amber-600 dark:text-amber-400" aria-label="Under way" />
          ) : (
            <Circle className="mt-px size-3.5 shrink-0 text-muted-foreground/60" aria-label="To do" />
          )}
          <span className={cn("min-w-0", item.state === "done" ? "text-muted-foreground line-through" : item.state === "doing" ? "font-medium text-foreground" : "text-muted-foreground")}>
            {item.text}
          </span>
        </li>
      ))}
    </ul>
  );
}

const liveDataUrls = new WeakMap<RunFile, string>();

/** A run file as a `data:` URL, made once per file object and never revoked. */
function runFileDataUrl(f: RunFile | null | undefined): string | null {
  if (!f || f.truncated) return null;
  let url = liveDataUrls.get(f);
  if (url === undefined) {
    url = f.base64 !== undefined ? `data:${f.mediaType};base64,${f.base64}` : `data:${f.mediaType};charset=utf-8,${encodeURIComponent(f.text ?? "")}`;
    liveDataUrls.set(f, url);
  }
  return url;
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
  const image = useRunFile(workflow, runId, where?.picture);
  const nextUrl = runFileDataUrl(image.data);
  // Keep the current data: URL painted until the next frame is fetched AND
  // decoded, so swapping screenshots never flashes blank or hits a revoked
  // blob: URL. The frame's words and click target swap together with it.
  const [shown, setShown] = useState<{ url: string; open: string; frame?: NonNullable<typeof where>["frame"] } | null>(null);
  const open = where?.open;
  const frame = where?.frame;
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const frameCaption = frame?.caption;
  const frameFailed = frame?.failed;
  useEffect(() => {
    if (!open) {
      setShown(null);
      return;
    }
    if (!nextUrl) return;
    let cancelled = false;
    const latestFrame = frameRef.current;
    const commit = () => {
      if (!cancelled) setShown({ url: nextUrl, open, ...(latestFrame ? { frame: latestFrame } : {}) });
    };
    if (typeof Image === "undefined") {
      commit();
      return;
    }
    const probe = new Image();
    probe.src = nextUrl;
    if (typeof probe.decode === "function") {
      void probe.decode().then(commit, commit);
    } else {
      probe.onload = commit;
      probe.onerror = commit;
    }
    return () => {
      cancelled = true;
    };
  }, [nextUrl, open, frameCaption, frameFailed]);
  if (!shown) return null;
  return (
    <button
      type="button"
      onClick={() => void host.openLink(artifactLink(shown.open))}
      title="Open beside the chat"
      className="block w-full cursor-pointer rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="job-live-shot"
    >
      {/* Fixed stage dimensions so swapping frames or aspect ratios never resizes the card. */}
      <div className="flex h-32 w-56 max-w-full items-center justify-center overflow-hidden rounded-md border bg-muted/40">
        <img src={shown.url} alt={shown.frame?.caption ?? "The newest screenshot"} className="max-h-full max-w-full object-contain" />
      </div>
      {/* Two lines kept for it, so a step of one line after one of two moves nothing under the card. */}
      {shown.frame && <WalkthroughStep frame={shown.frame} className="mt-0.5 line-clamp-2 min-h-10 text-left text-xs text-muted-foreground" />}
    </button>
  );
}
