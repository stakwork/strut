/** The hooks (plans/apps.md §3.2): react-query over the `StrutClient`, each
 *  naming a STEP TYPE of the §5 `run/*` family — so the model never writes
 *  `postMessage`, and nothing launches a run but a call to `launch`. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  useMutation, useQueries, useQuery, useQueryClient,
  type QueryKey, type UseQueryResult,
} from "@tanstack/react-query";
import { StrutError, fileLinkUrl, FILE_LINK_PREFIX, isPublicView, paymentRequiredOf, publicRunnableItems, serverName, workerPackage, type AppIdentity, type PublicResults, type StrutClient } from "./client.js";
import { workerSteps, type WorkerSteps } from "./folds/worker-steps.js";
import { hostWalletOf, type DisplayMode, type HostState, type Theme } from "./host.js";
import { appLink, pageOf, shareLink, uiOf, type AppLinkInput } from "./links.js";
import { useStrutClient, useStrutHost } from "./provider.js";
import { useChannel } from "./channel-hooks.js";
import { isNetworkError, networkRetryDelay } from "./network-error.js";
import { foldWorkProducts, type WorkProduct, type WorkProductEvent } from "./folds/work-products.js";
import { formats, wordsFor, type Formats, type LocalText, type Words } from "./folds/words.js";

/** The run steps the hooks call (§5). */
export const RUN_STEPS = {
  list: "run/list",
  get: "run/get",
  events: "run/events",
  transcript: "run/transcript",
  launch: "run/launch",
  cancel: "run/cancel",
  workflow: "run/workflow",
  files: "run/files",
} as const;

/** How often a `live` query refetches while something it shows is in flight. */
export const LIVE_INTERVAL_MS = 2_000;
/** How long `run/get { wait }` may hold for a single live run before answering. */
export const RUN_WAIT_MS = 20_000;
/** The most events one `run/events` answers (src/runs.ts): a full answer
 *  ends in the log's terminal event when the log has one, so only the ones
 *  before it are in order. */
export const RUN_EVENTS_MAX = 5_000;

/** A run summary as `run/list` and `run/get` return it (the server's
 *  `RunSummary`; an in-flight run has no `finishedAt`). */
export interface RunSummary {
  runId: string;
  workflow: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  input?: unknown;
  output?: unknown;
  error?: { message: string; stack?: string };
  automation?: { id: string };
  job?: string;
  actor?: string;
  origin?: string;
  artifacts?: unknown[];
  [k: string]: unknown;
}

export interface RunEvent {
  type: string;
  path?: string;
  ts?: string;
  [k: string]: unknown;
}

/** What `run/transcript` returns (the server's `RunTranscript`): one
 *  agent's session as stored — AI SDK model messages — capped, with what
 *  the cap cut. */
export interface RunTranscript {
  path: string;
  messages: Array<{ role: string; content: unknown }>;
  /** `full` stitched a session turn's whole thread. */
  full?: true;
  truncated?: {
    /** The whole transcript's size, in JSON chars. */
    chars: number;
    /** Strings cut to their head and tail, and the length each was cut to. */
    strings: number;
    stringMax: number;
    /** `count` messages left out before index `at`. */
    messages?: { at: number; count: number };
  };
}

/** What `run/workflow` returns: the workflow's description, active version,
 *  `input:` block and params defaults. */
export interface WorkflowInfo {
  name: string;
  description?: string;
  activeVersion?: string;
  input?: Record<string, unknown>;
  params?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface LaunchResult {
  runId: string;
  /** `run/launch { key }` found a run of this workflow in flight under the same key. */
  existing?: boolean;
}

const TERMINAL = new Set(["success", "error", "cancelled"]);

/** A run is in flight until its status is terminal. */
export function isInFlight(run: Pick<RunSummary, "status"> | undefined | null): boolean {
  return !!run && !TERMINAL.has(run.status);
}

export function anyInFlight(runs: ReadonlyArray<Pick<RunSummary, "status">> | undefined): boolean {
  return !!runs?.some(isInFlight);
}

const TERMINAL_EVENTS = new Set(["run.end", "run.error", "run.cancelled"]);

/** A run's log is settled once its terminal event is in it. */
export function eventsSettled(events: ReadonlyArray<Pick<RunEvent, "type">> | undefined): boolean {
  return !!events?.some((e) => TERMINAL_EVENTS.has(e.type));
}

/** Query keys, so a component can invalidate what the hooks hold. */
export const runKeys = {
  all: ["strut"] as const,
  list: (workflow: string, filter?: Record<string, unknown>) => ["strut", RUN_STEPS.list, workflow, filter ?? {}] as const,
  lists: (workflow: string) => ["strut", RUN_STEPS.list, workflow] as const,
  run: (workflow: string, runId: string) => ["strut", RUN_STEPS.get, workflow, runId] as const,
  events: (workflow: string, runId: string) => ["strut", RUN_STEPS.events, workflow, runId] as const,
  transcript: (workflow: string, runId: string, path: string, full = false) => ["strut", RUN_STEPS.transcript, workflow, runId, path, full] as const,
  workflow: (workflow: string) => ["strut", RUN_STEPS.workflow, workflow] as const,
  file: (workflow: string, runId: string, path: string) => ["strut", RUN_STEPS.files, workflow, runId, path] as const,
};

/** Drop undefined values, so the config strut sees is only what was asked. */
function compact<T extends Record<string, unknown>>(o: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}

export interface UseRunsOptions {
  status?: string;
  automation?: string;
  job?: string;
  limit?: number;
  since?: string;
  /** Refetch every `LIVE_INTERVAL_MS` while a listed run is in flight. */
  live?: boolean;
  enabled?: boolean;
}

/** `run/list`: a workflow's runs, newest first. `null` with a `job`: the
 *  job's runs across every workflow it ran. */
export function useRuns(workflow: string | null, opts: UseRunsOptions = {}): UseQueryResult<RunSummary[]> {
  const client = useStrutClient();
  const { live, enabled, ...filter } = opts;
  const config = compact({ ...(workflow ? { workflow } : {}), ...filter });
  return useQuery({
    queryKey: runKeys.list(workflow ?? "", compact(filter)),
    queryFn: () => client.run<RunSummary[]>(RUN_STEPS.list, config),
    enabled: (enabled ?? true) && (!!workflow || !!filter.job),
    refetchInterval: live ? (q) => (anyInFlight(q.state.data) ? LIVE_INTERVAL_MS : false) : false,
  });
}

export interface UseRunOptions {
  /** Long-poll with `run/get { wait }` while the run is in flight, and refetch
   *  when it answers still in flight. */
  live?: boolean;
  enabled?: boolean;
}

/** `run/get`: one run — the summary, its whole `input` and `output`, its
 *  resolved artifacts. */
export function useRun(workflow: string, runId: string | undefined, opts: UseRunOptions = {}): UseQueryResult<RunSummary> {
  const client = useStrutClient();
  const qc = useQueryClient();
  const key: QueryKey = runKeys.run(workflow, runId ?? "");
  return useQuery({
    queryKey: key,
    queryFn: () => {
      const prev = qc.getQueryData<RunSummary>(key);
      const wait = opts.live && isInFlight(prev) ? RUN_WAIT_MS : undefined;
      return client.run<RunSummary>(RUN_STEPS.get, compact({ workflow, runId, wait }));
    },
    enabled: (opts.enabled ?? true) && !!workflow && !!runId,
    refetchInterval: opts.live ? (q) => (isInFlight(q.state.data) ? LIVE_INTERVAL_MS : false) : false,
  });
}

export interface UseRunEventsOptions {
  /** Read what was appended while the log has no terminal event. */
  live?: boolean;
  /** How often, live (default `LIVE_INTERVAL_MS`). Each read is only what
   *  is new, but the server reads the whole log to answer it: a view over a
   *  long run asks every ~10 s. */
  intervalMs?: number;
  enabled?: boolean;
}

/** The log from `skip` on, past `run/events`' cap: a full answer's last
 *  event may be the terminal one out of order, so the next read starts
 *  before it. */
async function readEventsFrom(client: StrutClient, workflow: string, runId: string, skip: number): Promise<RunEvent[]> {
  const out: RunEvent[] = [];
  for (;;) {
    const page = await client.run<RunEvent[]>(RUN_STEPS.events, compact({ workflow, runId, skip: skip + out.length || undefined }));
    if (!Array.isArray(page) || page.length < RUN_EVENTS_MAX) return Array.isArray(page) ? out.concat(page) : out;
    out.push(...page.slice(0, RUN_EVENTS_MAX - 1));
  }
}

/** `run/events`: a run's event log (transcripts as links). Read once, then
 *  only what was appended (`skip`) — so following a long run costs what it
 *  adds, not the whole log each time; a log over `RUN_EVENTS_MAX` is read
 *  in pages. */
export function useRunEvents(workflow: string, runId: string | undefined, opts: UseRunEventsOptions = {}): UseQueryResult<RunEvent[]> {
  const client = useStrutClient();
  const qc = useQueryClient();
  const key: QueryKey = runKeys.events(workflow, runId ?? "");
  const interval = opts.intervalMs ?? LIVE_INTERVAL_MS;
  return useQuery({
    queryKey: key,
    queryFn: async () => {
      const have = qc.getQueryData<RunEvent[]>(key) ?? [];
      const added = await readEventsFrom(client, workflow, runId!, have.length);
      return added.length ? have.concat(added) : have;
    },
    enabled: (opts.enabled ?? true) && !!workflow && !!runId,
    // The log only grows: the new array is the old one with events after it.
    structuralSharing: false,
    refetchInterval: opts.live ? (q) => (eventsSettled(q.state.data) ? false : interval) : false,
  });
}

export interface UseWorkProducts {
  /** Every product declared so far, in the order they appeared (`foldWorkProducts`). */
  products: WorkProduct[];
  /** The log they were folded from. */
  events: UseQueryResult<RunEvent[]>;
}

/** A run's WORK PRODUCTS (plans/work-products.md): the artifacts its steps
 *  and its output declared, folded from `run/events` — live, they appear as
 *  each step declares one, and the run's own output wins once it ends. */
export function useWorkProducts(workflow: string, runId: string | undefined, opts: UseRunEventsOptions = {}): UseWorkProducts {
  const events = useRunEvents(workflow, runId, opts);
  const products = useMemo(() => foldWorkProducts((events.data ?? []) as WorkProductEvent[]), [events.data]);
  return { products, events };
}

export interface UseTranscriptOptions {
  /** A session turn: the whole thread up to it, not just the turn. */
  full?: boolean;
  enabled?: boolean;
}

/** `run/transcript`: one agent's transcript by its step path — what the
 *  `transcript` link on a `step.end` in `run/events` points at, which a page
 *  cannot follow. Written once, when the step ends, so never refetched. */
export function useTranscript(workflow: string, runId: string | undefined, path: string | undefined, opts: UseTranscriptOptions = {}): UseQueryResult<RunTranscript> {
  const client = useStrutClient();
  return useQuery({
    queryKey: runKeys.transcript(workflow, runId ?? "", path ?? "", !!opts.full),
    queryFn: () => client.run<RunTranscript>(RUN_STEPS.transcript, compact({ workflow, runId, path, full: opts.full || undefined })),
    enabled: (opts.enabled ?? true) && !!workflow && !!runId && !!path,
    staleTime: Infinity,
  });
}

/** One file of a run, as `run/files` answers (src/runs.ts `RunFile`): text
 *  as text, anything else as base64. */
export interface RunFile {
  path: string;
  mediaType: string;
  /** The file's size on disk. */
  bytes: number;
  text?: string;
  base64?: string;
  /** Cut at `run/files`' cap: what came is not the whole file. */
  truncated?: true;
}

export interface UseRunFileOptions {
  enabled?: boolean;
  /** Show this file instead of reading it. */
  initial?: RunFile;
}

/** `run/files`: one file a run made — from its job's folder when it ran
 *  under a job, else its artifacts; `path` relative to that. A page cannot
 *  fetch a URL, so a run's file reaches it as one call's answer, which is
 *  capped at 5 MB of text: a binary file up to about 3.7 MB, as base64.
 *  Read once and kept (`refetch()` reads it again); `null` when there is no
 *  such file. */
export function useRunFile(workflow: string, runId: string | undefined, path: string | undefined, opts: UseRunFileOptions = {}): UseQueryResult<RunFile | null> {
  const client = useStrutClient();
  return useQuery({
    queryKey: runKeys.file(workflow, runId ?? "", path ?? ""),
    queryFn: () => client.run<RunFile | null>(RUN_STEPS.files, { workflow, runId, path }),
    enabled: (opts.enabled ?? true) && !opts.initial && !!workflow && !!runId && !!path,
    staleTime: Infinity,
    ...(opts.initial ? { initialData: opts.initial } : {}),
  });
}

/** A run's file as a `Blob` of its own type — the bytes from base64, or the
 *  text. Throws on a file `run/files` cut short: a cut model, sound or image
 *  is not the file. */
export function runFileBlob(file: RunFile): Blob {
  if (file.truncated) {
    throw new Error(`${file.path} is ${(file.bytes / 1024 / 1024).toFixed(1)} MB, too big to read through one call — run the workflow under one of the app's jobs and load the file with useJobFileUrl(job, path), or have the workflow make it smaller`);
  }
  if (file.base64 === undefined) return new Blob([file.text ?? ""], { type: file.mediaType });
  return new Blob([bytesOf(file.base64)], { type: file.mediaType });
}

function bytesOf(base64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export interface UseRunFileUrl {
  /** A `blob:` URL of the file, or null — not read yet, no such file, or an error. */
  url: string | null;
  file: RunFile | null | undefined;
  /** Reading the file, or making its URL. */
  pending: boolean;
  error: Error | null;
  refetch(): void;
}

/**
 * A run's file as a `blob:` URL (`run/files` → `runFileBlob`), for anything
 * that takes a URL: `<img>`, `<video>`, `<audio>`, a model loader
 * (`useGLTF(url)`, `new GLTFLoader().load(url, …)`), `fetch(url)` for the
 * bytes. The URL is the page's own and reaches no server; it is let go of
 * when the file changes or the component unmounts. A file `run/files` cut
 * short (past its cap) is an `error`, never a URL.
 */
export function useRunFileUrl(workflow: string, runId: string | undefined, path: string | undefined, opts: UseRunFileOptions = {}): UseRunFileUrl {
  const q = useRunFile(workflow, runId, path, opts);
  return useBlobUrl(q.data, runFileBlob, q.isLoading, q.error as Error | null, () => void q.refetch());
}

/** A read file's `blob:` URL (a run's, a task's, a job's), made by `blobOf`
 *  when the file is read and let go of when it changes or the component
 *  unmounts. */
function useBlobUrl<F>(file: F | null | undefined, blobOf: (file: F) => Blob, loading: boolean, readError: Error | null, refetch: () => void) {
  const [made, setMade] = useState<{ file: F | null | undefined; url: string | null; error: Error | null }>({ file: undefined, url: null, error: null });
  useEffect(() => {
    if (!file) {
      setMade({ file, url: null, error: null });
      return;
    }
    let url: string;
    try {
      url = URL.createObjectURL(blobOf(file));
    } catch (err) {
      setMade({ file, url: null, error: err instanceof Error ? err : new Error(String(err)) });
      return;
    }
    setMade({ file, url, error: null });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const current = made.file === file;
  return {
    url: current ? made.url : null,
    file,
    pending: loading || (!!file && !current),
    error: readError ?? (current ? made.error : null),
    refetch,
  };
}

/**
 * Several agents' transcripts (`run/transcript`), by step path: read one at
 * a time — a page over a hundred sub-agents is no burst of calls — and kept,
 * since a finished agent's is written once. A path that cannot be read is
 * left out. Ask only for agents that ended: strut writes the transcript then.
 */
export function useTranscripts(workflow: string, runId: string | undefined, paths: readonly string[], opts: { enabled?: boolean } = {}): ReadonlyMap<string, RunTranscript> {
  const client = useStrutClient();
  const qc = useQueryClient();
  const run = `${workflow}\u0000${runId ?? ""}`;
  const store = useRef({ run, read: new Map<string, RunTranscript>() });
  if (store.current.run !== run) store.current = { run, read: new Map() };
  const [tick, setTick] = useState(0);
  const wanted = paths.join("\n");
  const enabled = (opts.enabled ?? true) && !!workflow && !!runId;
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const mine = store.current;
    void (async () => {
      for (const path of wanted ? wanted.split("\n") : []) {
        if (stopped) return;
        if (mine.read.has(path)) continue;
        try {
          const t = await qc.fetchQuery({
            queryKey: runKeys.transcript(workflow, runId!, path),
            queryFn: () => client.run<RunTranscript>(RUN_STEPS.transcript, { workflow, runId, path }),
            staleTime: Infinity,
          });
          if (stopped) return;
          mine.read.set(path, t);
          setTick((n) => n + 1);
        } catch {
          // Unreadable (gone, or not this caller's): the view goes on without it.
        }
      }
    })();
    return () => {
      stopped = true;
    };
  }, [run, wanted, enabled]);
  return useMemo(() => new Map(store.current.read), [run, tick]);
}

/** `run/workflow`: the description, the active version, the `input:` block,
 *  the params defaults — what a launch form renders. */
export function useWorkflow(workflow: string, opts: { enabled?: boolean } = {}): UseQueryResult<WorkflowInfo> {
  const client = useStrutClient();
  return useQuery({
    queryKey: runKeys.workflow(workflow),
    queryFn: () => client.run<WorkflowInfo>(RUN_STEPS.workflow, { workflow }),
    enabled: (opts.enabled ?? true) && !!workflow,
    staleTime: 60_000,
  });
}

export interface UseLaunch {
  /** Launch a run of the workflow (`run/launch`). `key` dedupes in flight:
   *  a second launch under the same key returns the running run (§5.1).
   *  `files` go with the run as its attachments — saved under its
   *  artifacts as `attachments/<name>`, on each agent's prompt; for files
   *  that outlive the run, `useUpload` into a job. */
  launch: (input?: unknown, params?: Record<string, unknown>, key?: string, files?: readonly File[]) => Promise<LaunchResult>;
  pending: boolean;
  error: Error | null;
  /** The last launch's result. */
  data: LaunchResult | undefined;
  reset: () => void;
}

export interface UseLaunchOptions {
  /** Launch every run under this job — the app's (plans/apps.md §12: a page
   *  names `library`, strut keeps `app/<name>/library`), where `useUpload`
   *  puts files and an agent on `session: "{{ $job }}"` keeps its thread. */
  job?: string;
  /** With `job`: the job's title. */
  title?: string;
}

/** A MUTATION and nothing else (§5.1): a function to call, never a query —
 *  so no render, refetch or poll launches a run; a click does. */
export function useLaunch(workflow: string, opts: UseLaunchOptions = {}): UseLaunch {
  const client = useStrutClient();
  const qc = useQueryClient();
  const { job, title } = opts;
  const m = useMutation({
    mutationFn: async (v: { input?: unknown; params?: Record<string, unknown>; key?: string; files?: readonly File[] }) => {
      const attachments = v.files?.length ? await filesData(v.files, client) : undefined;
      const result = await client.run<LaunchResult>(
        RUN_STEPS.launch,
        compact({ workflow, input: v.input, params: v.params, key: v.key, job, title: job ? title : undefined, attachments }),
      );
      // A priced public run its host could not pay (plans/paid-runs.md §10):
      // a host that pays retries the call and the page never sees this.
      const pay = paymentRequiredOf(result);
      if (pay) throw new StrutError(`payment_required: a run of ${workflow} costs $${pay.usd}, and this page's host does not pay for runs`, RUN_STEPS.launch, result);
      return result;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: runKeys.lists(workflow) }),
  });
  const launch = useCallback(
    (input?: unknown, params?: Record<string, unknown>, key?: string, files?: readonly File[]) => m.mutateAsync({ input, params, key, files }),
    [m.mutateAsync],
  );
  return { launch, pending: m.isPending, error: m.error, data: m.data, reset: m.reset };
}

/** The ASSISTANT a page talks to: the workspace's `orchestrator`, the same
 *  assistant the person has in their host's chat, granted to the app by a
 *  person (app/grant) and named in app.yaml's grants.workflows. */
export const ASSISTANT_WORKFLOW = "orchestrator";

/** One message of a chat with the assistant: the viewer's, or its reply. */
export interface AssistantMessage {
  role: "user" | "assistant";
  /** The run the turn is (one per message the viewer sent). */
  runId: string;
  text: string;
  /** The reply's deliverables (a job's, by its link), as the assistant gave them. */
  artifacts?: unknown[];
  /** A question the assistant needs answered before it goes on; the answer is the next `send`. */
  ask?: { message: string };
  /** `pending` while the turn runs; `error` when it failed (the text says why). */
  status: "pending" | "done" | "error";
}

/** A job the latest turn started or continued: follow it with
 *  `useRun(workflow, runId, { live: true })` — its workflow (`job`, or
 *  `builder`) granted in app.yaml too. */
export interface AssistantJob {
  job: string;
  runId: string;
  /** The job-shaped workflow it runs: what the launch returned, else, for
   *  a new job, what the turn named. */
  workflow?: string;
}

export interface UseAssistantOptions {
  /** The thread: the same name every visit keeps one conversation. Strut
   *  keeps it per app and per viewer, so another person's never mixes in.
   *  Default `assistant`. */
  thread?: string;
  /** How many earlier turns to read back (default 10, at most 20). */
  history?: number;
  /** Default `orchestrator`. */
  workflow?: string;
}

export interface UseAssistant {
  /** Oldest first: each turn's message and its reply. */
  messages: AssistantMessage[];
  /** Send the viewer's message (`run/launch`); the reply arrives in `messages`. */
  send: (text: string, files?: readonly File[]) => Promise<LaunchResult>;
  /** A turn is running. */
  pending: boolean;
  error: Error | null;
  /** The jobs the latest turn started or continued. */
  jobs: AssistantJob[];
}

interface AssistantInput { prompt?: unknown; session?: unknown }
interface AssistantOutput { text?: unknown; artifacts?: unknown; ask?: unknown }

function assistantMessages(run: RunSummary): AssistantMessage[] {
  const input = (run.input ?? {}) as AssistantInput;
  const out: AssistantMessage[] = [{ role: "user", runId: run.runId, text: typeof input.prompt === "string" ? input.prompt : "", status: "done" }];
  if (isInFlight(run)) return [...out, { role: "assistant", runId: run.runId, text: "", status: "pending" }];
  if (run.status !== "success") {
    return [...out, { role: "assistant", runId: run.runId, text: run.error?.message ?? `the turn ${run.status === "cancelled" ? "was cancelled" : "failed"}`, status: "error" }];
  }
  const o = (run.output ?? {}) as AssistantOutput;
  const ask = o.ask && typeof (o.ask as { message?: unknown }).message === "string" ? { message: (o.ask as { message: string }).message } : undefined;
  return [
    ...out,
    {
      role: "assistant",
      runId: run.runId,
      text: typeof o.text === "string" ? o.text : "",
      ...(Array.isArray(o.artifacts) && o.artifacts.length ? { artifacts: o.artifacts } : {}),
      ...(ask ? { ask } : {}),
      status: "done",
    },
  ];
}

/** A `job/start` or `job/continue`, as its event names it: an agent's tool
 *  call is `tool:job_start` (a tool name has no `/`; the `/` forms are kept
 *  for a log from before), and the orchestrator's own step after the turn,
 *  which starts the job its reply's `start` asked for, is `job/start`. */
const JOB_TOOL = /^(tool:)?job[_/](start|continue)$/;

/** A tool call's logged `output`: the run log keeps it as the JSON text the
 *  model was handed, an object only when a caller wrote one. */
function toolOutput(v: unknown): Record<string, unknown> | undefined {
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
}

/** The jobs a turn's log shows it started or continued (`job/start`,
 *  `job/continue` tool calls or steps that came back with a job). */
export function assistantJobs(events: readonly RunEvent[] | undefined): AssistantJob[] {
  if (!events) return [];
  const starts = new Map<string, RunEvent>();
  for (const e of events) if (e.type === "step.start" && e.path) starts.set(e.path, e);
  const out: AssistantJob[] = [];
  for (const e of events) {
    const tool = e.type === "step.end" ? JOB_TOOL.exec(String(e["stepType"] ?? "")) : null;
    if (!tool) continue;
    const o = toolOutput(e["output"]);
    if (typeof o?.["job"] !== "string" || typeof o["runId"] !== "string") continue;
    const input = toolOutput(starts.get(e.path ?? "")?.["input"]);
    const workflow = o["workflow"] ?? (tool[2] === "start" ? (input?.["workflow"] ?? "job") : undefined);
    out.push({ job: o["job"], runId: o["runId"], ...(typeof workflow === "string" ? { workflow } : {}) });
  }
  return out;
}

/**
 * A chat with the ASSISTANT (`orchestrator`) — the app's own conversation
 * with it, as the viewer, with no prompt at use: a person granted the app
 * this once (app/grant). One run per message (`run/launch`), the thread
 * kept by strut per app and viewer; the earlier turns read back with
 * `run/list` + `run/get` (one per turn, `history` of them). A mutation for
 * sending, queries for reading — nothing is sent but by `send`.
 */
export function useAssistant(opts: UseAssistantOptions = {}): UseAssistant {
  const workflow = opts.workflow ?? ASSISTANT_WORKFLOW;
  const thread = opts.thread ?? "assistant";
  const client = useStrutClient();
  const qc = useQueryClient();
  const history = Math.min(20, Math.max(1, opts.history ?? 10));
  const list = useRuns(workflow, { limit: history, live: true });
  const runs = list.data ?? [];
  const turns = useQueries({
    queries: runs.map((r) => ({
      queryKey: runKeys.run(workflow, r.runId),
      queryFn: () => client.run<RunSummary>(RUN_STEPS.get, compact({ workflow, runId: r.runId, wait: isInFlight(r) ? RUN_WAIT_MS : undefined })),
      // A settled turn never changes.
      staleTime: isInFlight(r) ? 0 : Infinity,
      refetchInterval: (q: { state: { data?: RunSummary } }) => (isInFlight(q.state.data ?? r) ? LIVE_INTERVAL_MS : false),
    })),
  });
  const mine = turns
    .map((t) => t.data)
    .filter((r): r is RunSummary => !!r && (r.input as AssistantInput | undefined)?.session === thread)
    .reverse();
  const latest = mine[mine.length - 1];
  const events = useRunEvents(workflow, latest?.runId, { live: true, enabled: !!latest });
  const m = useMutation({
    mutationFn: async (v: { text: string; files?: readonly File[] }) => {
      const attachments = v.files?.length ? await filesData(v.files, client) : undefined;
      return client.run<LaunchResult>(RUN_STEPS.launch, compact({ workflow, input: { prompt: v.text, session: thread }, attachments }));
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: runKeys.lists(workflow) }),
  });
  const send = useCallback((text: string, files?: readonly File[]) => m.mutateAsync({ text, files }), [m.mutateAsync]);
  const messages = useMemo(() => mine.flatMap(assistantMessages), [mine.map((r) => `${r.runId}:${r.status}`).join(",")]);
  return {
    messages,
    send,
    pending: m.isPending || mine.some(isInFlight),
    error: m.error ?? (list.error as Error | null),
    jobs: assistantJobs(events.data),
  };
}

/** The job steps the file and update hooks call (plans/apps.md §12). */
export const JOB_STEPS = {
  file: "job/file",
  upload: "job/upload",
  deleteUpload: "job/delete-upload",
  updates: "job/updates",
} as const;

/** The graph's change feed (plans/live-feeds.md §3). */
export const GRAPH_CHANGES_STEP = "graph/changes";

/** How long a live feed hook holds one call: under the server's 55 s, so a
 *  host that times a tool call out never sees one this long. */
export const FEED_WAIT_MS = 25_000;
/** After a failed read, the next waits this long. */
const FEED_RETRY_MS = 5_000;

/** A job's update as `job/updates` returns it (the `job.update` a host hears
 *  on its callback, specs/CALLBACKS.md §5). */
export interface JobUpdate {
  event: "job.update";
  job: string;
  at: string;
  runId?: string;
  /** image | walkthrough | a hold's kind | evidence | verify | proposal | status | graph | … */
  kind: string;
  url?: string;
  id?: string;
  title?: string;
  state?: string;
  detail?: Record<string, unknown>;
}

/** A graph write as `graph/changes` returns it. */
export interface GraphChange {
  kind: "node" | "edge";
  op: "created" | "updated" | "deleted";
  ref_id: string;
  at: string;
  node_type?: string;
  edge_type?: string;
  source?: string;
  target?: string;
  types?: string[];
}

interface FeedAnswer { cursor: string; reset?: true; more?: true }

const pageVisible = (): boolean => typeof document === "undefined" || document.visibilityState !== "hidden";

/** Resolves when the page is visible again (at once when it is). */
function whenVisible(stopped: () => boolean): Promise<void> {
  if (pageVisible() || typeof document === "undefined") return Promise.resolve();
  return new Promise((resolve) => {
    const on = () => {
      if (!pageVisible() && !stopped()) return;
      document.removeEventListener("visibilitychange", on);
      resolve();
    };
    document.addEventListener("visibilitychange", on);
  });
}

/**
 * One feed read after another, while mounted: each call hands back the
 * cursor the last returned and, when `live`, waits on the server for
 * something new — one call in flight, none while the page is hidden. The
 * server gathers a second before it answers, so this is at most a call a
 * second however fast things change.
 */
function useFeed<A extends FeedAnswer>(
  key: string | null,
  read: (since: string | undefined, wait: number | undefined) => Promise<A>,
  live: boolean,
  /** `first`: the answer to the hook's first read (the job's history, the graph's position). */
  apply: (answer: A, first: boolean) => void,
  first?: string,
): Error | null {
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    if (key === null) return;
    let stopped = false;
    let cursor = first;
    void (async () => {
      for (let n = 0; !stopped; n++) {
        try {
          const answer = await read(cursor, live && n > 0 ? FEED_WAIT_MS : undefined);
          if (stopped) return;
          cursor = answer.cursor;
          apply(answer, n === 0);
          setError(null);
          if (!live) return;
          if (answer.more) continue;
          await whenVisible(() => stopped);
        } catch (e) {
          if (stopped) return;
          setError(e instanceof Error ? e : new Error(String(e)));
          await new Promise((r) => setTimeout(r, FEED_RETRY_MS));
        }
      }
    })();
    return () => {
      stopped = true;
    };
    // `read` and `apply` are the caller's, made anew each render; the key says what is read.
  }, [key, live]);
  return error;
}

export interface UseJobUpdatesOptions {
  /** Keep reading as the job changes (default true). */
  live?: boolean;
  enabled?: boolean;
}

export interface UseJobUpdates {
  /** The newest state of each thing the job reported, in the order they last changed. */
  updates: JobUpdate[];
  /** The newest update of a kind (`latest("status")` is the job's current line). */
  latest: (kind: string) => JobUpdate | undefined;
  error: Error | null;
}

const updateKey = (u: Pick<JobUpdate, "kind" | "url" | "id">) => `${u.kind}\u0000${u.url ?? ""}\u0000${u.id ?? ""}`;

/**
 * A JOB's live updates (`job/updates`, plans/live-feeds.md §1): the shots,
 * frames, holds, verdicts, status lines and graph writes the job reports,
 * as they happen — what a host hears on its callback, for a page that has
 * none. The job is the app's (strut keeps a page's job ids in the app's
 * namespace), including the jobs its assistant starts (`useAssistant().jobs`).
 */
export function useJobUpdates(job: string | undefined, opts: UseJobUpdatesOptions = {}): UseJobUpdates {
  const client = useStrutClient();
  const live = opts.live ?? true;
  const [updates, setUpdates] = useState<JobUpdate[]>([]);
  const kept = useMemo(() => new Map<string, JobUpdate>(), [job]);
  const error = useFeed<FeedAnswer & { updates: JobUpdate[] }>(
    job && opts.enabled !== false ? job : null,
    (since, wait) => client.run(JOB_STEPS.updates, compact({ job, since, wait })),
    live,
    (answer, first) => {
      if (answer.reset) kept.clear();
      if (!first && !answer.reset && answer.updates.length === 0) return;
      for (const u of answer.updates) {
        const k = updateKey(u);
        kept.delete(k);
        kept.set(k, u);
      }
      setUpdates([...kept.values()]);
    },
  );
  const latest = useCallback(
    (kind: string) => {
      for (let i = updates.length - 1; i >= 0; i--) if (updates[i]!.kind === kind) return updates[i];
      return undefined;
    },
    [updates],
  );
  return { updates, latest, error };
}

export interface UseGraphChangesOptions {
  /** Keep reading as the graph changes (default true). */
  live?: boolean;
  enabled?: boolean;
}

export interface UseGraphChanges {
  /** Changes each time a write of those types lands (and when the server
   *  restarted, since then anything may have): put it in the dependencies
   *  of the reads that show those types. 0 until the first write. */
  rev: number;
  /** The writes the last change brought. */
  changes: GraphChange[];
  error: Error | null;
}

/**
 * The graph writes made through strut, from now on (`graph/changes`,
 * plans/live-feeds.md §3): a page that shows part of the graph reads it
 * again when that part changes — whoever wrote it. Ids and types only; the
 * page reads what changed with the reads it already makes. Grant
 * `graph/changes` in app.yaml.
 */
export function useGraphChanges(types: readonly string[] | undefined, opts: UseGraphChangesOptions = {}): UseGraphChanges {
  const client = useStrutClient();
  const live = opts.live ?? true;
  const [state, setState] = useState<{ rev: number; changes: GraphChange[] }>({ rev: 0, changes: [] });
  const list = types?.length ? [...types].sort() : undefined;
  const error = useFeed<FeedAnswer & { changes: GraphChange[] }>(
    opts.enabled === false ? null : JSON.stringify(list ?? null),
    (since, wait) => client.run(GRAPH_CHANGES_STEP, compact({ types: list, since, wait })),
    live,
    (answer) => {
      if (!answer.reset && answer.changes.length === 0) return;
      setState((s) => ({ rev: s.rev + 1, changes: answer.changes }));
    },
    // Only what is written from here: the page has just read what is.
    "now",
  );
  return { ...state, error };
}

// ── A worker's page (plans/human-steps.md §5.3) ──────────────────────────
//
// A worker app draws tasks: a `human` step in a workflow made one, a signed-in
// worker the app's page shows takes it, answers it, and the run goes on. The
// worker is always the page's viewer — the steps read it from the session,
// never from the page. The work is a package's, the one that answers the
// `human` step on the server: the page's app.yaml names it (`worker:
// acme/work`) and grants its worker steps in `grants.steps`:
// `acme/work/next`, `submit`, `skip`, `file` and `me` (`history` for a list
// of what they did, `withdraw` to take their earnings out, `list` for a
// list of tasks they pick from, `save` for work saved as it goes:
// `useKept`). A page that names no package has no worker steps, and a
// worker hook says so (`no_worker:`).

/** The worker steps this page calls: those of the package its app.yaml
 *  names (`worker:`). Every worker hook calls through these. */
export function useWorkerSteps(): WorkerSteps {
  return useMemo(() => workerSteps(workerPackage()), []);
}

/** The same, outside a component. */
const steps = (): WorkerSteps => workerSteps(workerPackage());

/** The token a worker's invite link opened the app with (its tool input's
 *  `invite`, plans/human-steps.md §5.8): `useTask` and `useWorker` send it,
 *  and the server gives that worker the app's invite-only task types. */
function useInvite(): string | undefined {
  const invite = useToolInput<{ invite?: unknown }>()?.invite;
  return typeof invite === "string" && invite ? invite : undefined;
}

/** `useWorker()`'s query: what an answer or a skip in `useTask` reads again. */
const WORKER_QUERY_KEY = ["strut", "task", "me"] as const;
/** `useTaskHistory()`'s: read again with it. */
const HISTORY_QUERY_KEY = ["strut", "task", "history"] as const;
/** `useOpenTasks()`'s: read again with it. */
const OPEN_QUERY_KEY = ["strut", "task", "list"] as const;
/** `useKeptTask()`'s, by lease: what a save answers is written to it. */
const KEPT_QUERY_KEY = ["strut", "task", "kept"] as const;

/** How long `useTask` holds one `<package>/next`: the server's most. */
export const TASK_WAIT_S = 25;
/** After a refused or failed `<package>/next`, the next waits this long; a worker
 *  who may take nothing here (`not_active`, `not_granted`, `limit_reached`)
 *  waits longer. */
const TASK_RETRY_MS = 5_000;
const TASK_INACTIVE_RETRY_MS = 30_000;

/** A task in the worker's hands, as `<package>/next` hands it out. */
export interface WorkerTask {
  /** What the answer, a skip and a file are asked by. */
  lease: string;
  /** The task type: which of the app's views draws it. */
  type: string;
  /** What the `human` step handed the worker: any JSON. */
  show: unknown;
  /** The files the worker may open (`useTaskFile`). */
  files: string[];
  /** When the lease runs out, epoch ms: the task goes to someone else. */
  expires: number;
  /** The task type's answer schema: what `submit` must fit, and what
   *  strut/views' `TaskForm` draws. */
  answer: unknown;
  /** What an answer earns, in msat (1,000 to a sat): the task type's pay
   *  when this task was taken, locked — a later change of pay never reaches
   *  it. 0: unpaid. */
  payMsat: number;
  /** What one payout is for (`TaskType.payUnit`); absent: default ("answer"). */
  payUnit?: LocalText;
  /** `ok`: the answer earns `payMsat` only once it is marked OK (by staff,
   *  or by the workflow that asked); one sent back earns nothing. Absent:
   *  it earns as it is sent. */
  payOn?: "ok";
  /** The files an answer carries (a photo of a document): how many, and
   *  of what media types (`image/*` a family) — `submit(answer, files)`.
   *  Absent: the task type takes none. */
  attachments?: TaskAttachmentRule;
  /** True when this task is an unpaid, repeatable practice test. Never set
   *  for hidden check tests or real tasks. */
  practice?: true;
  /** A KEPT type's task (`useKept`): no time limit (`expires` is the end of
   *  time: draw no countdown), saved to as the viewer goes and handed in
   *  once. */
  kept?: true;
  /** `file`: `payMsat` is for each file the answer carries (a page). */
  payPer?: "file";
  /** A kept task as it stands: the answer saved so far, its files in order. */
  saved?: KeptSaved;
  /** The handed-in task a kept one was started from: its fix. */
  from?: string;
}

/** A kept task's saved state (`useKeptTask`, `useKept().save`): the answer
 *  so far (absent with none), and its files in order — each read with
 *  `useTaskFileUrl({ lease }, file.path)`. */
export interface KeptSaved {
  answer?: unknown;
  files: KeptFile[];
}

/** What a rejection asks of one file of the answer (a page): `replace` it
 *  (retake it), `remove` it, or `add` a page after it (one is missing). */
export interface FileMark {
  do: "replace" | "remove" | "add";
  /** What the reviewer said of this file. */
  why?: string;
}

/** A rejection's mark on one file of the answer, by its `path`. */
export interface ReviewMark extends FileMark {
  path: string;
}

/** One file of a kept task. On the fix of one that was sent back
 *  (`useKept().start({ from })`), `mark` is what the rejection asked of it,
 *  until it is done: replacing or removing the file ends it, and a save's
 *  `done` takes it off (the page added after one marked `add`). */
export interface KeptFile extends TaskReplyFile {
  mark?: FileMark;
}

/** One task the viewer may pick (`<package>/list`, `useOpenTasks`). */
export interface OpenTask {
  /** The task's id: `useTask(type, { task })` takes it. */
  task: string;
  type: string;
  /** What the task asks, as `useTask().task.show` would be. */
  show: unknown;
  /** What an answer earns were it taken now, msat; 0: unpaid. */
  payMsat: number;
  /** What one payout is for (`TaskType.payUnit`); absent: default ("answer"). */
  payUnit?: LocalText;
}

/** A worker's current test phase for a task type (`<package>/me`). */
export type TestPhase = "practicing" | "qualifying" | "waiting" | "qualified";

/** Feedback returned on `<package>/submit` for a practice test. */
export interface PracticeFeedback {
  passed?: boolean;
  pending?: boolean;
  expected?: unknown;
  explain?: LocalText;
  note?: string;
}

/** Result of `<package>/submit` (`useTask().submit`). */
export interface SubmitTaskResult {
  ok: true;
  practice?: PracticeFeedback;
  /** What this answer earns, msat, when the step says: with pay for each
   *  file, the task's pay times the files sent. Absent: the task's `payMsat`. */
  payMsat?: number;
}

/** Feedback attached to a `<package>/history` item: graded practice tests carry
 *  `expected` + `explain` + `note`; missed checks (`grade === "fail"`) carry
 *  `explain` + `note` ONLY (never `expected`); passed checks remain unmarked. */
export type WorkerHistoryFeedback =
  | { kind: "practice"; passed: boolean; expected?: unknown; explain?: LocalText; note?: string }
  | { kind: "check"; passed: false; explain?: LocalText; note?: string };

/** Prerequisite info for a locked task type (reserved for skill-tree unlocks). */
export interface WorkerTypeLocked {
  type: string;
  title?: LocalText;
  minStanding?: number;
}

/** What files a task type takes with an answer (`WorkerTask.attachments`). */
export interface TaskAttachmentRule {
  /** At most this many. */
  max: number;
  /** At least this many: 0 when they are optional. */
  min: number;
  /** Media types; `image/*` is any image. */
  types: string[];
}

/** A worker's payout on its way (`<package>/me`'s `payout.out`). */
export interface WorkerPayoutOut {
  key: string;
  /** What the worker receives. */
  msat: number;
  /** The most the routing fee may come to: it comes off the balance. */
  maxFeeMsat: number;
  /** When it was asked, epoch ms. */
  at: number;
  /** Still unanswered a day on: staff settle it. */
  stale: boolean;
}

/** Whether the viewer may withdraw here, and how much (`<package>/me`). */
export interface WorkerPayout {
  /** Withdrawing is open here now. */
  on: boolean;
  /** Why not. `no_address`: sign in with Peel, which sends the account's address. */
  why?: "off" | "no_wallet" | "no_keysend" | "no_address" | "not_here";
  /** `lightning`: the viewer signed in with their browser's own key, which
   *  has no Sphinx address. `useWithdraw().withdraw(msat)` is called the same
   *  way; the page's host then asks them for a Lightning address or invoice
   *  in a sheet of its own (a page never names where money goes), and a sheet
   *  they close answers `cancelled: …`. Absent: it goes to their Sphinx account. */
  to?: "lightning";
  minMsat: number;
  /** This worker's cap left today. */
  dayLeftMsat: number;
  /** The most one withdrawal may ask now; 0 when under `minMsat`. */
  maxMsat: number;
  out?: WorkerPayoutOut;
}

/** What a worker is owed here, in msat (`<package>/me`). An earning waits in its
 *  hold (the task type's) before it can be withdrawn. */
export interface WorkerBalance {
  /** Earned, less what was taken back and withdrawn. */
  totalMsat: number;
  /** Of which still in its hold. */
  heldMsat: number;
  /** Past its hold: what a withdrawal may take. */
  withdrawableMsat: number;
  /** When the next held earning releases, epoch ms. */
  nextReleaseAt?: number;
}

/** A task type on the worker's menu (`<package>/me`). */
export interface WorkerType {
  name: string;
  /** What workers call it, in their language (plans/i18n.md); absent: its
   *  name, as `typeLabel` writes it. Absent from a server before titles.
   *  A string, or a map `{ en, es }` of the languages it is written in. */
  title?: LocalText;
  app: string;
  /** What an answer earns now, msat; 0 when unpaid. */
  payMsat: number;
  /** What one payout is for (`TaskType.payUnit`); absent: default ("answer"). */
  payUnit?: LocalText;
  /** Every task they get of it is a test until they qualify, so tasks
   *  arrive at once. A flag, never a score. */
  qualifying: boolean;
  /** Current test phase for this type: `practicing`, `qualifying`, `waiting`, or `qualified`. */
  phase?: TestPhase;
  /** Practice progress and availability (present when `need > 0` or `available > 0`). */
  practice?: { done: number; need: number; available: number };
  /** Qualifying progress (present while `phase` is `qualifying` or `waiting`). */
  qualify?: { done: number; need: number };
  /** Short "how to do this well" intro (`TaskType.intro`). */
  intro?: LocalText;
  /** `ok`: an answer earns only once marked OK (`TaskType.payOn`). */
  payOn?: "ok";
  /** Prerequisite metadata when this open type is locked behind another type. */
  locked?: WorkerTypeLocked;
  /** Given with every invite (`TaskType.starter`): the first-time run. Once
   *  done, with no work of it waiting, Tasks leaves it off the home. */
  starter?: true;
  /** There is work of it whenever they ask: their ask makes the task.
   *  Absent from a server before the dashboard. */
  standing?: boolean;
  /** A KEPT type: its task stays open, with no time limit, and is saved to
   *  as they go (`useKept`). */
  keep?: true;
  /** `file`: `payMsat` is for each file an answer carries (a page). */
  payPer?: "file";
  /** How many of its tasks wait that they could take. Absent from a server
   *  before the dashboard. */
  waiting?: number;
}

/** One of the viewer's tasks here (`<package>/history`), newest first. */
export interface WorkerHistoryItem {
  lease: string;
  type: string;
  /** What the task asked, as they saw it (`show.ask`, else `show.title`);
   *  a string, or a map `{ en, es }`. */
  ask?: LocalText;
  /** When they took it, and when it left their hand; epoch ms. */
  taken: number;
  closed?: number;
  /** `open`: in hand; `submitted`: answered. The server lists no task
   *  skipped or run out; a server from before may (`skipped`, `expired`). */
  status: "open" | "submitted" | "skipped" | "expired";
  /** A paid answer: what it earned, when its hold ends (then it can be
   *  withdrawn), and whether it was taken back. */
  earned?: { msat: number; releases: number; takenBack?: true };
  /** On a task type that pays only once an answer is marked OK: what this
   *  one earns then, while it waits (never with `earned`; gone once it is
   *  rejected). */
  pending?: { msat: number };
  /** What the workflow told them after their answer (its `<package>/reply`
   *  step), on an answer of theirs alone: open its files with
   *  `useTaskFile(item, file.path)`. Absent: it told them nothing (yet). */
  reply?: TaskReply;
  /** The group the workflow put the task in (its `<package>/reply`'s `group`:
   *  a book, a batch). */
  group?: string;
  /** Staff's verdict on the answer: `rejected` with why is what to fix, and
   *  `marks` which of its files (a page to retake, take off, or add one
   *  after); a kept task's fix starts with them on its files.
   *  `byRun`: the task's own workflow gave it, with its reply (`<package>/reply`'s
   *  `verdict`): the reply is what it told them, its `why` the run's record. */
  review?: { verdict: "ok" | "rejected"; why?: string; marks?: ReviewMark[]; at: number; byRun?: true };
  /** Practice result (with expected answer & explain) or missed hidden check
   *  feedback (explain/note only, never expected). */
  feedback?: WorkerHistoryFeedback;
  /** A KEPT task (`useKept`), in progress (`status: "open"`) or handed in:
   *  how many files it holds and the first of them (its cover), the answer
   *  saved so far or given, and the handed-in task it was started from
   *  (`from`: this one is its fix). `files`, every file in order, only when
   *  the task was asked for by its lease (`useKeptTask`). */
  kept?: { count: number; first?: KeptFile; answer?: unknown; from?: string; files?: KeptFile[] };
}

/** One of the viewer's groups (`useTaskHistory({ groups: true })`): their
 *  own answers in it and how staff reviewed them. */
export interface WorkerTaskGroup {
  group: string;
  type: string;
  tasks: number;
  answers: number;
  ok: number;
  rejected: number;
  unreviewed: number;
  /** When its first task was made, and its newest answered; epoch ms. */
  first: number;
  last: number;
  /** Staff's status of it, `open` until they set one; when (epoch ms) and
   *  why, from their newest change. Absent: a server from before. */
  status?: "open" | "done";
  statusAt?: number;
  why?: string;
}

/** What a workflow tells the workers who answered a task, after the answer
 *  (`<package>/reply`): a JSON object and files of its run. */
export interface TaskReply {
  show?: Record<string, unknown>;
  files?: TaskReplyFile[];
  /** When it was made, epoch ms: a later reply replaces it. */
  at: number;
}

/** One file of a reply: read it with `useTaskFile(item, path)`. */
export interface TaskReplyFile {
  name: string;
  mediaType: string;
  size: number;
  path: string;
}

/** Who the viewer is as a worker here (`<package>/me`). */
export interface WorkerInfo {
  actor: string;
  /** `new`: not granted anything yet; only `active` takes tasks. */
  status: "new" | "active" | "suspended" | "banned";
  /** Total submitted leases for this worker across all types (real, check,
   *  and practice): used to detect first-time level-0 users. */
  completedTasks?: number;
  /** The task types they hold that this app draws: the app's menu. */
  types: WorkerType[];
  /** The task in their hand now: `useTask` hands it back before any other,
   *  and asking for another type is refused until it is answered or skipped.
   *  `lease` lets a dashboard let it go whichever app draws it:
   *  `<package>/skip { lease, all: true }` (strut/views' WorkHome). */
  holding?: { type: string; expires: number; lease?: string };
  /** What they are owed here: zeros with nothing earned. */
  balance: WorkerBalance;
  /** What their answers will earn once marked OK, msat, on task types that
   *  pay only then (not in `balance` yet). Absent when nothing waits. */
  pendingMsat?: number;
  /** Withdrawing what passed its hold (`useWithdraw`). Absent on a server without it. */
  payout?: WorkerPayout;
  /** The exchange rate this server trusts, to show fiat beside sats (sats are
   *  what is paid): units of each currency per bitcoin by ISO 4217 code
   *  (`perBtc.USD`, `perBtc.EUR`, …; `fiatOfMsat`). Absent when none can be read. */
  rate?: { perBtc: Record<string, number>; at: string; source: string };
  /** Their XP: everything they ever earned here in whole sats (withdrawing
   *  never lowers it), and the level it reaches — starting at Level 1 (0 sats),
   *  Level 2 at 1k sats, 3 at 2.5k, 4 at 5k, then from 10k round steps, ten
   *  times as much every ten levels, and the last, 119, at 21M BTC. `fromSats`
   *  is where this level starts, `toSats` where the next does (absent at the
   *  top). Absent on a server without it. */
  xp?: { sats: number; level: number; fromSats: number; toSats?: number };
  /** The worker's own channel on this app, where the package says a task of
   *  theirs changed (`useWorkerLive`). Absent when the package sends none. */
  channel?: string;
}

/** The refusal code a task call's error begins with (`not_active`,
 *  `lease_expired`, …), or undefined. */
export function taskErrorCode(err: unknown): string | undefined {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /\b(not_active|not_granted|limit_reached|wrong_app|lease_held|no_lease|lease_closed|lease_expired|task_closed|too_many|unknown_type|unknown_task|type_disabled|bad_answer|bad_request|not_listed|no_file|insufficient_funds|group_done)\b:/.exec(message)?.[1];
}

/** Refusals after which the task in hand is no longer the worker's. */
const LOST = new Set(["no_lease", "lease_closed", "lease_expired", "task_closed", "not_granted", "not_active"]);

/** - `waiting`: no task in hand; a `<package>/next { wait }` is held on the server.
 *  - `working`: a task in hand.
 *  - `sending`: an answer or a skip on its way.
 *  - `inactive`: the viewer may take no task here now (`useWorker` says why).
 *  - `error`: a call failed; it is asked again shortly. */
export type TaskHookStatus = "waiting" | "working" | "sending" | "inactive" | "error";

export interface UseTask {
  /** The task in hand, or null. */
  task: WorkerTask | null;
  /** Answer it: in the task type's answer schema, with the `files` its
   *  `attachments` rule takes (a photo from `useCamera().capture()`: at
   *  most 10, 5 MB an image, 15 MB together) — saved in the task's run for
   *  the workflow's next steps. Then the next one is asked for, and
   *  `useWorker()` is read again, so its balance moves. Returns `{ ok: true,
   *  practice? }` (with immediate feedback for practice tasks). */
  submit: (answer: unknown, files?: readonly File[]) => Promise<SubmitTaskResult>;
  /** Pass on it: it goes to someone else, never back to this worker. */
  skip: (reason?: string) => Promise<void>;
  status: TaskHookStatus;
  /** True once the server has said there is no task for the viewer now;
   *  false while the first ask since the last task is out — so a page
   *  shows it is loading, not that there is no work. */
  empty: boolean;
  error: Error | null;
}

export interface UseTaskOptions {
  enabled?: boolean;
  /** When true, request an unpaid, repeatable practice test if one is ready. */
  practice?: boolean;
  /** The one task to take: an item's `task` from `useOpenTasks()`, which
   *  the viewer picked. It is asked for once and never waited for: `empty`
   *  when it cannot be theirs (someone has it, or it is answered or gone)
   *  and once they answered or passed on it — no other task is taken. While
   *  they hold another task, `error` is `lease_held`. */
  task?: string;
}

/**
 * The next task for the page's viewer (`<package>/next`): of `type`, or of any
 * type they hold that this app draws — its `type` says which view to show.
 * One `<package>/next` at a time while there is no task in hand — the first
 * answered at once (`empty` once it says none), the rest held (`wait`) —
 * and none while the page is hidden; a page that reloads gets its task back.
 * The task is dropped when its lease runs out or the server says it is no
 * longer the worker's, and the next is asked for. With `task`, that one
 * task alone (a type whose workers pick, `useOpenTasks`).
 */
export function useTask(type?: string, opts: UseTaskOptions = {}): UseTask {
  const client = useStrutClient();
  const qc = useQueryClient();
  const invite = useInvite();
  const [task, setTask] = useState<WorkerTask | null>(null);
  const [status, setStatus] = useState<TaskHookStatus>("waiting");
  const [empty, setEmpty] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  /** Moves on each time the task in hand is let go of: asks again. */
  const [round, setRound] = useState(0);
  const enabled = opts.enabled !== false;
  const practice = opts.practice === true;
  const pick = opts.task;
  const pickRef = useRef(pick);
  pickRef.current = pick;
  /** The picked task this hook held and let go: never asked for again. */
  const spent = useRef<string | undefined>(undefined);
  const taskRef = useRef<WorkerTask | null>(null);
  taskRef.current = task;

  const drop = useCallback(() => {
    spent.current = pickRef.current;
    setTask(null);
    setStatus("waiting");
    setEmpty(false);
    setRound((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    if (pick && spent.current === pick) {
      setEmpty(true);
      return;
    }
    let stopped = false;
    let endPause: (() => void) | undefined;
    /** A wait that ends at once when the hook stops. */
    const pause = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        endPause = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    // The first ask answers at once (no `wait`), so "none" is known before
    // a held wait begins; the asks after it are held.
    let held = false;
    setEmpty(false);
    void (async () => {
      while (!stopped) {
        await whenVisible(() => stopped);
        if (stopped) return;
        try {
          const got = await client.run<WorkerTask | { none: true }>(
            steps().next,
            compact({ type, task: pick, wait: held ? TASK_WAIT_S : undefined, invite, practice: practice || undefined }),
          );
          if (stopped) return;
          setError(null);
          if ("none" in got) {
            setEmpty(true);
            setStatus("waiting");
            // A picked task is theirs now or not at all.
            if (pick) return;
            held = true;
            continue;
          }
          setTask(got);
          setEmpty(false);
          setStatus("working");
          return;
        } catch (e) {
          if (stopped) return;
          const err = e instanceof Error ? e : new Error(String(e));
          const code = taskErrorCode(err);
          // A type's limit (its budget, the worker's day) waits like no grant.
          const inactive = code === "not_active" || code === "not_granted" || code === "limit_reached";
          setError(err);
          setStatus(inactive ? "inactive" : "error");
          await pause(inactive ? TASK_INACTIVE_RETRY_MS : TASK_RETRY_MS);
        }
      }
    })();
    return () => {
      stopped = true;
      endPause?.();
    };
  }, [client, type, round, enabled, invite, practice, pick]);

  // A lease that ran out is someone else's task: let it go and ask again
  // (a clock ahead of the server's just gets the same lease back).
  useEffect(() => {
    // A kept task has no time limit (and a timer cannot hold its `expires`).
    if (!task || task.kept) return;
    const timer = setTimeout(() => {
      if (taskRef.current?.lease === task.lease) drop();
    }, Math.max(0, task.expires - Date.now()) + 1_000);
    return () => clearTimeout(timer);
  }, [task, drop]);

  const send = useCallback(
    async <T,>(step: string, config: Record<string, unknown>): Promise<T> => {
      const held = taskRef.current;
      if (!held) throw new Error("no task in hand");
      setStatus("sending");
      try {
        const result = await client.run<T>(step, { lease: held.lease, ...config });
        setError(null);
        drop();
        // An answer earned and a skip let one go: the balance and the
        // waiting counts `useWorker()` shows moved, and `useTaskHistory()`
        // has one more.
        void qc.invalidateQueries({ queryKey: WORKER_QUERY_KEY });
        void qc.invalidateQueries({ queryKey: HISTORY_QUERY_KEY });
        void qc.invalidateQueries({ queryKey: OPEN_QUERY_KEY });
        return result;
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        setError(err);
        const code = taskErrorCode(err);
        if (code && LOST.has(code)) drop();
        else setStatus("working");
        throw err;
      }
    },
    [client, drop, qc],
  );
  const submit = useCallback(
    async (answer: unknown, files?: readonly File[]): Promise<SubmitTaskResult> => {
      const attachments = files?.length ? await filesData(files, client) : undefined;
      const result = await send<SubmitTaskResult | undefined>(steps().submit, compact({ answer, attachments }));
      return result && typeof result === "object" && "ok" in result ? result : { ok: true };
    },
    [send],
  );
  const skip = useCallback(async (reason?: string) => {
    await send(steps().skip, compact({ reason }));
  }, [send]);
  return { task, submit, skip, status, empty, error };
}

/** Who the page's viewer is as a worker here (`<package>/me`): their status and
 *  the task types they hold that this app draws — with `all`, of every app
 *  they can open here, each naming its `app` (`<package>/next` still hands out
 *  only this app's: open the type's app for the rest). The first call writes a
 *  viewer the server has not seen as a `new` worker, for an admin to grant. */
export function useWorker(opts: { enabled?: boolean; all?: boolean } = {}): UseQueryResult<WorkerInfo> {
  const client = useStrutClient();
  const invite = useInvite();
  return useQuery({
    queryKey: [...WORKER_QUERY_KEY, ...(opts.all ? ["all"] : []), invite ?? ""],
    queryFn: () => client.run<WorkerInfo>(steps().me, compact({ invite, all: opts.all || undefined })),
    enabled: opts.enabled ?? true,
  });
}

/** Keep the worker's reads fresh as their tasks change elsewhere (a review,
 *  a verdict, a reply, a cancel): follow their channel (`useWorker().data
 *  .channel`), and on `{ kind: "task_updated", lease? }` read `useWorker`,
 *  `useTaskHistory`, `useOpenTasks` and the kept task (that lease's, or
 *  every one) again. Without a channel it joins nothing. Call it once a page:
 *  `WorkerPage` does. */
export function useWorkerLive(channel: string | undefined): void {
  const qc = useQueryClient();
  useChannel(channel, {
    onMessage: ({ data }) => {
      const update = data as { kind?: unknown; lease?: unknown } | null;
      if (update?.kind !== "task_updated") return;
      void qc.invalidateQueries({ queryKey: WORKER_QUERY_KEY });
      void qc.invalidateQueries({ queryKey: HISTORY_QUERY_KEY });
      void qc.invalidateQueries({ queryKey: OPEN_QUERY_KEY });
      void qc.invalidateQueries({ queryKey: typeof update.lease === "string" && update.lease ? [...KEPT_QUERY_KEY, update.lease] : KEPT_QUERY_KEY });
    },
  });
}

/** The tasks the viewer may pick from (`<package>/list`): every open task they
 *  could take now, whatever they hold, of the task types this app draws that
 *  are saved `pick: true` — or of `type` alone — each with what it asks
 *  (`show`) and what an answer earns, in the order `useTask` would hand them
 *  out, at most 100 (`more` when there are others). `useTask(type, { task })`
 *  takes the one they choose; a type not saved `pick` lists nothing. Grant
 *  `<package>/list`. An answer or a skip in `useTask` reads it again;
 *  `refetchInterval` (ms) reads it again while the page is shown. */
export function useOpenTasks(
  type?: string,
  opts: { enabled?: boolean; refetchInterval?: number | false } = {},
): UseQueryResult<{ tasks: OpenTask[]; more?: true }> {
  const client = useStrutClient();
  return useQuery({
    queryKey: [...OPEN_QUERY_KEY, type ?? ""],
    queryFn: () => client.run<{ tasks: OpenTask[]; more?: true }>(steps().list, compact({ type })),
    enabled: opts.enabled ?? true,
    ...(opts.refetchInterval ? { refetchInterval: opts.refetchInterval } : {}),
  });
}

/** The viewer's own tasks here, newest first, at most 50 (`<package>/history`;
 *  with `all`, of every app they can open here, each naming its type):
 *  what they did, how each ended, what each answer earned, what the
 *  workflow replied (`reply`), the group it put the task in (`group`) and
 *  staff's verdict (`review`, a rejection's `why` is what to fix). With
 *  `group`, every answer of theirs in that group instead; with `groups`,
 *  also their groups and each one's verdicts; with `kept`, their kept tasks
 *  instead, in progress and handed in (`useKept` reads it for one type). Grant `<package>/history`. An answer or a skip in
 *  `useTask` reads it again; `refetchInterval` (ms) reads it again while the
 *  page is shown, to wait for a reply after an answer. */
export function useTaskHistory(
  opts: { enabled?: boolean; all?: boolean; group?: string; groups?: boolean; kept?: boolean; refetchInterval?: number | false } = {},
): UseQueryResult<{ items: WorkerHistoryItem[]; groups?: WorkerTaskGroup[] }> {
  const client = useStrutClient();
  const input = { ...(opts.all ? { all: true } : {}), ...(opts.group ? { group: opts.group } : {}), ...(opts.groups ? { groups: true } : {}), ...(opts.kept ? { kept: true } : {}) };
  return useQuery({
    // Under the history's key, so an answer's refresh reaches every read of it.
    queryKey: Object.keys(input).length ? [...HISTORY_QUERY_KEY, input] : HISTORY_QUERY_KEY,
    queryFn: () => client.run<{ items: WorkerHistoryItem[]; groups?: WorkerTaskGroup[] }>(steps().history, input),
    enabled: opts.enabled ?? true,
    ...(opts.refetchInterval ? { refetchInterval: opts.refetchInterval } : {}),
  });
}

export interface UseKept {
  /** The viewer's kept tasks of the type, newest first: in progress
   *  (`status: "open"`) and handed in (`submitted`), each with `kept` — how
   *  many files, the first of them, the answer — and, once handed in, what it
   *  earned (`earned`, `pending`), the workflow's `reply` and the verdict
   *  (`review`: a `rejected` one was sent back, its `why` what to fix). One
   *  whose fix was started (another item's `kept.from` names it) is the fix's
   *  to show. */
  items: WorkerHistoryItem[];
  /** True until the list was read once. */
  loading: boolean;
  error: Error | null;
  /** Start one — or get back the one opened and left empty, so calling it
   *  twice makes one. `from`, the lease of a handed-in task that was sent
   *  back, starts its fix: a new task holding its answer and files (the fix
   *  already started comes back). Holding other tasks never stands in the way. */
  start(opts?: { from?: string }): Promise<WorkerTask>;
  /** Save to one as the viewer goes: `add` files (a photo from
   *  `useCamera().capture()`; `{ file, at }` puts it at that place, 0 first,
   *  else it goes last), `remove` files by `path`, `answer` what is filled in
   *  so far. One call may do all three: a page retaken is
   *  `{ remove: [old.path], add: [{ file, at }] }`. At most 10 files a call, 5
   *  MB an image, 15 MB together. Safe to send again when the answer was lost
   *  on the way: a file the task holds, by its name and bytes, is not added
   *  twice — so send the SAME `File` again, and give each photo a name of
   *  its own. Answers the task as it now stands. */
  save(lease: string, change: KeptChange): Promise<KeptSaved>;
  /** Hand it in, once: the saved files, and the saved answer (or `answer`,
   *  given now) in the task type's answer schema. Its workflow gets every
   *  file in order. */
  submit(lease: string, answer?: unknown): Promise<void>;
  /** Let one in progress go: it is deleted, with its files. */
  discard(lease: string): Promise<void>;
  /** Read the list again. */
  refetch(): void;
}

/** One save to a kept task (`useKept().save`). */
export interface KeptChange {
  answer?: Record<string, unknown>;
  add?: ReadonlyArray<File | { file: File; at?: number }>;
  remove?: readonly string[];
  /** Files whose mark is done, by path: the mark comes off (send it with
   *  the page added after one marked `add`). */
  done?: readonly string[];
}

/**
 * The viewer's KEPT tasks of `type` (a task type saved `keep: true`): work
 * done over hours or days — a document scanned a page at a time. A kept task
 * has no time limit and the viewer holds any number of them, beside any
 * other task: `start()` one, `save()` to it as they go (each save is on the
 * server at once, so they can leave and come back on any device), read it
 * with `useKeptTask(lease)`, and `submit()` it once. Grant `<package>/next`,
 * `<package>/save`, `<package>/submit`, `<package>/skip`, `<package>/file` and `<package>/history`.
 * A save is shown on the list with no second read; starting, handing in and
 * letting go read it again, and a hand-in `useWorker()` too;
 * `refetchInterval` (ms) reads it again while the page is shown, to wait for
 * a verdict.
 */
export function useKept(type: string, opts: { enabled?: boolean; refetchInterval?: number | false } = {}): UseKept {
  const client = useStrutClient();
  const qc = useQueryClient();
  const invite = useInvite();
  const list = useTaskHistory({ kept: true, ...(opts.enabled === undefined ? {} : { enabled: opts.enabled }), ...(opts.refetchInterval ? { refetchInterval: opts.refetchInterval } : {}) });
  const items = useMemo(() => (list.data?.items ?? []).filter((i) => i.type === type && i.kept), [list.data, type]);
  const changed = useCallback(() => void qc.invalidateQueries({ queryKey: HISTORY_QUERY_KEY }), [qc]);
  const start = useCallback(
    async (o: { from?: string } = {}): Promise<WorkerTask> => {
      const got = await client.run<WorkerTask | { none: true }>(steps().next, compact({ type, from: o.from, invite }));
      if ("none" in got) throw new Error(`type_disabled: no task of ${type} can be started now`);
      if (got.saved) qc.setQueryData<KeptSaved>([...KEPT_QUERY_KEY, got.lease], got.saved);
      changed();
      return got;
    },
    [client, qc, type, invite, changed],
  );
  const save = useCallback(
    async (lease: string, change: KeptChange): Promise<KeptSaved> => {
      const add = change.add?.length
        ? (await filesData(change.add.map((x) => ("file" in x ? x.file : x)), client)).map((d, i) => {
            const x = change.add![i]!;
            return "file" in x && x.at !== undefined ? { ...d, at: x.at } : d;
          })
        : undefined;
      const r = await client.run<{ ok: true } & KeptSaved>(
        steps().save,
        compact({ lease, answer: change.answer, add, remove: change.remove?.length ? [...change.remove] : undefined, done: change.done?.length ? [...change.done] : undefined }),
      );
      const saved: KeptSaved = { ...(r.answer !== undefined ? { answer: r.answer } : {}), files: r.files };
      qc.setQueryData<KeptSaved>([...KEPT_QUERY_KEY, lease], saved);
      // The list shows it too, with no read of its own: a page a second
      // is a save a second, never two calls.
      qc.setQueriesData<{ items: WorkerHistoryItem[] }>({ queryKey: HISTORY_QUERY_KEY }, (was) =>
        was?.items.some((i) => i.lease === lease && i.kept)
          ? {
              ...was,
              items: was.items.map((i) => {
                if (i.lease !== lease || !i.kept) return i;
                const { first: _first, answer: _answer, ...rest } = i.kept;
                return { ...i, kept: { ...rest, count: saved.files.length, ...(saved.files[0] ? { first: saved.files[0] } : {}), ...(saved.answer !== undefined ? { answer: saved.answer } : {}), ...(rest.files ? { files: saved.files } : {}) } };
              }),
            }
          : was,
      );
      return saved;
    },
    [client, qc],
  );
  const submit = useCallback(
    async (lease: string, answer?: unknown): Promise<void> => {
      await client.run(steps().submit, compact({ lease, answer }));
      changed();
      void qc.invalidateQueries({ queryKey: WORKER_QUERY_KEY });
    },
    [client, qc, changed],
  );
  const discard = useCallback(
    async (lease: string): Promise<void> => {
      await client.run(steps().skip, { lease });
      qc.removeQueries({ queryKey: [...KEPT_QUERY_KEY, lease] });
      changed();
    },
    [client, qc, changed],
  );
  return { items, loading: list.isLoading, error: (list.error as Error | null) ?? null, start, save, submit, discard, refetch: changed };
}

/** One KEPT task with every file (`<package>/history { lease }`): `{ answer?,
 *  files }`, the files in order, for the viewer's own task in progress or
 *  handed in — draw each with `useTaskFileUrl({ lease }, file.path)`. What
 *  `useKept().save` answers is written here, so the page shows a new file
 *  with no second read. Nothing is read without a lease. */
export function useKeptTask(lease: string | null | undefined, opts: { enabled?: boolean } = {}): UseQueryResult<KeptSaved> {
  const client = useStrutClient();
  return useQuery({
    queryKey: [...KEPT_QUERY_KEY, lease ?? ""],
    queryFn: async (): Promise<KeptSaved> => {
      const r = await client.run<{ items: WorkerHistoryItem[] }>(steps().history, { lease });
      const kept = r.items[0]?.kept;
      if (!kept) throw new Error("no_lease: no kept task of yours has this lease");
      return { ...(kept.answer !== undefined ? { answer: kept.answer } : {}), files: kept.files ?? [] };
    },
    enabled: (opts.enabled ?? true) && !!lease,
  });
}

/** How often `useWithdraw` reads `useWorker()` again while a payout is on its way. */
const PAYOUT_POLL_MS = 5_000;

/** What `<package>/withdraw` answers: `settled`, `pending` (on its way, and
 *  `useWorker().data.payout.out` shows it) or `failed` (the reserve is back),
 *  with the fee. */
export interface WithdrawResult {
  state: "settled" | "pending" | "failed";
  /** The payout's key: `payout.out.key` while it is on its way. */
  key: string;
  msat: number;
  feeMsat: number;
  maxFeeMsat: number;
  /** A failed payout's words. */
  error?: string;
}

export interface UseWithdraw {
  /** Withdraw `msat` to the viewer's own Sphinx account (`<package>/withdraw`):
   *  `msat` is what they receive, and a fee of at most `maxFeeMsat` comes off
   *  their balance. Throws the refusal (`below_minimum`, `over_balance`,
   *  `payout_out`, `no_address`, …). The server picks the address, never the page.
   *  Where `payout.to` is `lightning` the host asks the viewer where it goes,
   *  and the answer's `msat` is what they chose there. */
  withdraw(msat: number): Promise<WithdrawResult>;
  status: "idle" | "sending" | "error";
  error: Error | null;
}

/** Withdraw what passed its hold. Grant `<package>/withdraw` (and `<package>/me`) in
 *  app.yaml. Reads `useWorker()` again when a withdrawal answers, then every
 *  5 s while its `payout.out` is there. */
export function useWithdraw(): UseWithdraw {
  const client = useStrutClient();
  const qc = useQueryClient();
  const me = useWorker();
  const [status, setStatus] = useState<UseWithdraw["status"]>("idle");
  const [error, setError] = useState<Error | null>(null);
  const out = me.data?.payout?.out;
  useEffect(() => {
    if (!out) return;
    const timer = setInterval(() => void qc.invalidateQueries({ queryKey: WORKER_QUERY_KEY }), PAYOUT_POLL_MS);
    return () => clearInterval(timer);
  }, [out?.key, qc]);
  const withdraw = useCallback(
    async (msat: number) => {
      setStatus("sending");
      try {
        const r = await client.run<WithdrawResult>(steps().withdraw, { msat });
        setError(null);
        setStatus("idle");
        return r;
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        setError(err);
        setStatus("error");
        throw err;
      } finally {
        void qc.invalidateQueries({ queryKey: WORKER_QUERY_KEY });
      }
    },
    [client, qc],
  );
  return { withdraw, status, error };
}

/** `<package>/file`: one file the task in hand names (`task.files`), read
 *  through its lease — as text or base64, `run/files`' shape, so
 *  `runFileBlob` turns it into a Blob. Only a path on the task's list. Pass
 *  `useTask().task`; nothing is read without one. After an answer, pass the
 *  `useTaskHistory()` item instead: its lease reads the files of the
 *  workflow's `reply`, and nothing else. */
export function useTaskFile(task: Pick<WorkerTask, "lease"> | null | undefined, path: string | undefined, opts: { enabled?: boolean; all?: boolean } = {}): UseQueryResult<RunFile> {
  const client = useStrutClient();
  const lease = task?.lease;
  return useQuery({
    queryKey: ["strut", "task", "file", lease ?? "", path ?? "", !!opts.all],
    queryFn: () => client.run<RunFile>(steps().file, { lease, path, ...(opts.all ? { all: true } : {}) }),
    enabled: (opts.enabled ?? true) && !!lease && !!path,
    staleTime: Infinity,
  });
}

/** How long a file link a page was handed is used before it asks again: a
 *  link opens its file for 48 hours at least. */
export const FILE_LINK_FRESH_MS = 12 * 3600_000;

/** What `<package>/file { link: true }` answers where the server hands out file
 *  links: the file's link, and a picture's small copy. */
interface FileLinkAnswer {
  path: string;
  mediaType?: string;
  url: string;
  small?: string;
}

const isFileLink = (v: unknown): v is FileLinkAnswer => typeof (v as FileLinkAnswer | null)?.url === "string" && (v as FileLinkAnswer).url.startsWith(FILE_LINK_PREFIX);

/** A task's file as a URL, for an `<img>`, a `<video>`, a viewer. Where the
 *  server hands out file links, the file's own link (`<package>/file { link:
 *  true }`): the phone keeps what it loaded, so a page opened again shows it
 *  at once, and `small: true` is a picture's small copy (at most 360 px on
 *  its longest side), for a thumbnail. Elsewhere a `blob:` URL of the file
 *  read through the call (`<package>/file` → `runFileBlob`), let go of when the
 *  file changes or the component unmounts; `file` is null for a link. A
 *  file cut short (past its cap) is an `error`. */
export function useTaskFileUrl(task: Pick<WorkerTask, "lease"> | null | undefined, path: string | undefined, opts: { enabled?: boolean; all?: boolean; small?: boolean } = {}): UseRunFileUrl {
  const client = useStrutClient();
  const lease = task?.lease;
  // This page loads file links: its document says from where.
  const links = fileLinkUrl(FILE_LINK_PREFIX) !== undefined;
  const q = useQuery({
    queryKey: ["strut", "task", "file", lease ?? "", path ?? "", !!opts.all, links ? "link" : "bytes"],
    // A server or package from before links ignores `link` and answers the file.
    queryFn: () => client.run<RunFile | FileLinkAnswer>(steps().file, { lease, path, ...(links ? { link: true } : {}), ...(opts.all ? { all: true } : {}) }),
    enabled: (opts.enabled ?? true) && !!lease && !!path,
    staleTime: links ? FILE_LINK_FRESH_MS : Infinity,
  });
  const refetch = () => void q.refetch();
  const link = isFileLink(q.data) ? fileLinkUrl((opts.small && q.data.small) || q.data.url) : undefined;
  const blob = useBlobUrl(link || isFileLink(q.data) ? undefined : (q.data as RunFile | undefined), runFileBlob, q.isLoading, q.error as Error | null, refetch);
  return link ? { url: link, file: null, pending: false, error: null, refetch } : blob;
}

/** The most a file sent INLINE in a call may be, and the most one call
 *  carries inline: a larger file goes to strut first, in parts of this size
 *  (`app/upload`), and the call names it by its `upload`. */
export const FILE_PART_BYTES = 10 * 1024 * 1024;
/** The step a large file's parts go to (always granted to an app). */
export const APP_UPLOAD_STEP = "app/upload";

/** A browser file as a step takes one: `{ name, mediaType, data }`, the
 *  bytes base64, or `{ name, mediaType, upload }`, a file sent in parts. */
export type FileData = { name: string; mediaType?: string } & ({ data: string } | { upload: string });

/** A browser file as a step takes one — so a page never writes `FileReader`
 *  code. With the page's `client`, a file over `FILE_PART_BYTES` is sent
 *  in parts first and named by its `upload`: up to 200 MB, never one string
 *  in the page or one request. */
export async function fileData(file: File, client?: StrutClient): Promise<FileData> {
  return client && file.size > FILE_PART_BYTES ? inParts(file, client) : inline(file);
}

/** The files of ONE call: inline while together they stay within
 *  `FILE_PART_BYTES`, the rest sent in parts first. */
export async function filesData(files: readonly File[], client: StrutClient): Promise<FileData[]> {
  const out: FileData[] = [];
  let carried = 0;
  for (const file of files) {
    const fits = carried + file.size <= FILE_PART_BYTES;
    if (fits) carried += file.size;
    out.push(fits ? await inline(file) : await inParts(file, client));
  }
  return out;
}

async function inline(file: File): Promise<FileData> {
  return { name: file.name, ...(file.type ? { mediaType: file.type } : {}), data: await base64Of(file) };
}

async function inParts(file: File, client: StrutClient): Promise<FileData> {
  let upload: string | undefined;
  for (let at = 0; at < file.size; at += FILE_PART_BYTES) {
    const data = await base64Of(file.slice(at, at + FILE_PART_BYTES));
    ({ upload } = await client.run<{ upload: string; size: number }>(APP_UPLOAD_STEP, compact({ upload, at, data })));
  }
  return { name: file.name, ...(file.type ? { mediaType: file.type } : {}), upload: upload! };
}

async function base64Of(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  // In slices: one String.fromCharCode over megabytes overflows the stack.
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** What `job/upload` returns: `path` is relative to the job's folder —
 *  what a run launched under the job is handed in its `input`. */
export interface UploadResult {
  job: string;
  path: string;
  name: string;
  mediaType: string;
  size: number;
}

export interface UseUpload {
  /** Save a file into the job's `uploads/` (`job/upload`); a taken name is numbered. */
  upload: (file: File) => Promise<UploadResult>;
  /** Remove one by the `path` its upload returned (`job/delete-upload`). */
  remove: (path: string) => Promise<{ job: string; path: string; removed: boolean }>;
  pending: boolean;
  error: Error | null;
  /** The last upload's result. */
  data: UploadResult | undefined;
  reset: () => void;
}

/** Files into a JOB (plans/apps.md §12): the app's — a page names `library`,
 *  strut keeps `app/<name>/library` — so every run the page launches under
 *  it (`useLaunch(workflow, { job })`) and an agent on
 *  `session: "{{ $job }}"` find them at the same path. Mutations: nothing
 *  is sent until `upload` is called. */
export function useUpload(job: string): UseUpload {
  const client = useStrutClient();
  const up = useMutation({
    mutationFn: async (file: File) => client.run<UploadResult>(JOB_STEPS.upload, { job, ...(await fileData(file, client)) }),
  });
  const del = useMutation({
    mutationFn: (path: string) => client.run<{ job: string; path: string; removed: boolean }>(JOB_STEPS.deleteUpload, { job, path }),
  });
  const upload = useCallback((file: File) => up.mutateAsync(file), [up.mutateAsync]);
  const remove = useCallback((path: string) => del.mutateAsync(path), [del.mutateAsync]);
  return { upload, remove, pending: up.isPending || del.isPending, error: up.error ?? del.error, data: up.data, reset: up.reset };
}

/** One part of a job's file, as `job/file` answers it: `size` is the whole
 *  file's, and `version` changes when the file is written again. */
interface JobFilePart {
  mediaType: string;
  size: number;
  version: string;
  data: string;
}

/** A file of one of the app's jobs, whole, of any kind and size: read in
 *  parts (`job/file`) one after another and joined. `onProgress` is told how
 *  much of it is here, 0 to 1, after each part. A part the network lost is
 *  asked for again, so a dropped connection costs one part and not the file. */
export async function jobFileBlob(client: StrutClient, job: string, path: string, opts: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {}): Promise<Blob> {
  const part = async (at: number): Promise<JobFilePart> => {
    for (let failed = 0; ; failed++) {
      opts.signal?.throwIfAborted();
      try {
        return await client.run<JobFilePart>(JOB_STEPS.file, { job, path, at });
      } catch (err) {
        if (!isNetworkError(err)) throw err;
        await new Promise((r) => setTimeout(r, networkRetryDelay(failed)));
      }
    }
  };
  const first = await part(0);
  const parts: Blob[] = [];
  let at = 0;
  for (let next = first; ; next = await part(at)) {
    if (next.version !== first.version) throw new Error(`${path} changed while it was read — read it again`);
    const bytes = bytesOf(next.data);
    // Each part a Blob of its own: the browser may keep it on disk.
    parts.push(new Blob([bytes]));
    at += bytes.length;
    opts.onProgress?.(first.size ? at / first.size : 1);
    if (at >= first.size) return new Blob(parts, { type: first.mediaType });
    if (!bytes.length) throw new Error(`${path} ended at ${at} of ${first.size} bytes`);
  }
}

export interface UseJobFileUrl {
  /** A `blob:` URL of the file, or null — not here yet, or an error. */
  url: string | null;
  /** How much of the file is here, 0 to 1. */
  progress: number;
  /** The file itself, once it is here. */
  file: Blob | null | undefined;
  pending: boolean;
  error: Error | null;
  refetch(): void;
}

/** How long a file read whole is kept after the last component showing it
 *  goes: coming straight back shows it at once, and a page that shows many
 *  recordings does not hold them all. */
const JOB_FILE_KEEP_MS = 60_000;

/**
 * A file of one of the app's JOBS as a `blob:` URL, whatever its kind and
 * size — an uploaded screen recording in a `<video>`, what a run under the
 * job made (`job/file`; grant it). `path` is what `useUpload` returned, or one
 * of `job/get`'s `files`. The whole file is read before there is a URL, in
 * parts, `progress` saying how far. The URL is the page's own, so the page
 * may draw the video's frames on a canvas and read them back.
 */
export function useJobFileUrl(job: string | undefined, path: string | undefined, opts: { enabled?: boolean } = {}): UseJobFileUrl {
  const client = useStrutClient();
  const qc = useQueryClient();
  const key = ["strut", "job", "file", job ?? "", path ?? ""];
  const q = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => jobFileBlob(client, job!, path!, { signal, onProgress: (n) => qc.setQueryData([...key, "progress"], n) }),
    enabled: (opts.enabled ?? true) && !!job && !!path,
    // The parts retry themselves.
    retry: false,
    staleTime: Infinity,
    gcTime: JOB_FILE_KEEP_MS,
  });
  // Beside the file and not in this component: two that show one file share the read.
  const { data: progress } = useQuery({ queryKey: [...key, "progress"], queryFn: () => 0, enabled: false, initialData: 0 });
  const made = useBlobUrl(q.data, sameBlob, q.isLoading, q.error as Error | null, () => void q.refetch());
  return { ...made, progress: q.data ? 1 : progress };
}

const sameBlob = (file: Blob): Blob => file;

export interface UseCancel {
  cancel: (workflow: string, runId: string) => Promise<unknown>;
  pending: boolean;
  error: Error | null;
}

/** `run/cancel`, a mutation. */
export function useCancel(): UseCancel {
  const client = useStrutClient();
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: (v: { workflow: string; runId: string; force?: boolean }) =>
      client.run(RUN_STEPS.cancel, { workflow: v.workflow, runId: v.runId, ...(v.force ? { force: true } : {}) }),
    onSuccess: (_r, v) => {
      void qc.invalidateQueries({ queryKey: runKeys.lists(v.workflow) });
      void qc.invalidateQueries({ queryKey: runKeys.run(v.workflow, v.runId) });
    },
  });
  const cancel = useCallback((workflow: string, runId: string, force?: boolean) => m.mutateAsync({ workflow, runId, force }), [m.mutateAsync]);
  return { cancel, pending: m.isPending, error: m.error };
}

export interface UseStep<T> {
  /** Run the step with this config (its fields) and input (its template scope). */
  run: (config?: Record<string, unknown>, input?: unknown) => Promise<T>;
  pending: boolean;
  error: Error | null;
  data: T | undefined;
  reset: () => void;
}

/** Any granted step as a function — a tool call in the viewer's name (§5.1). */
export function useStep<T = unknown>(type: string): UseStep<T> {
  const client = useStrutClient();
  const m = useMutation({
    mutationFn: (v: { config?: Record<string, unknown>; input?: unknown }) => client.run<T>(type, v.config, v.input),
  });
  const run = useCallback((config?: Record<string, unknown>, input?: unknown) => m.mutateAsync({ config, input }), [m.mutateAsync]);
  return { run, pending: m.isPending, error: m.error, data: m.data, reset: m.reset };
}

/** The step behind `useNames` (plans/people-and-hosts.md §1). */
export const PEOPLE_NAMES_STEP = "people/names";
/** How many actors one `people/names` call asks for: the server's most. */
const PEOPLE_NAMES_MAX = 200;
/** Every `useNames` list's query key starts with this. */
const NAMES_KEY = ["strut", "people", "names"] as const;

/** People's names, by actor (`people/names`; grant it): only those who have
 *  one, so `names[actor] ?? <what showed before>` is what to show — a name
 *  is for showing, and the actor stays the person. Asked once for the list,
 *  200 actors a call; a visitor's page gets the visitor's own name alone.
 *  `data` is undefined until the answer, and on an error. Every answer
 *  also updates the page's other lists holding the same people, so two
 *  lists never show one person under two names. */
export function useNames(actors: readonly string[] | undefined, opts: { enabled?: boolean } = {}): UseQueryResult<Readonly<Record<string, string>>> {
  const client = useStrutClient();
  const qc = useQueryClient();
  const list = [...new Set(actors ?? [])].sort();
  return useQuery({
    queryKey: [...NAMES_KEY, list],
    queryFn: async () => {
      const out: Record<string, string> = {};
      for (let i = 0; i < list.length; i += PEOPLE_NAMES_MAX) {
        const got = await client.run<{ people: Record<string, { name?: string }> }>(PEOPLE_NAMES_STEP, { actors: list.slice(i, i + PEOPLE_NAMES_MAX) });
        for (const [actor, p] of Object.entries(got?.people ?? {})) if (typeof p?.name === "string" && p.name) out[actor] = p.name;
      }
      // The newest answer is every list's: another list holding any of these
      // people takes their names from it.
      for (const [key, old] of qc.getQueriesData<Record<string, string>>({ queryKey: NAMES_KEY })) {
        const theirs = key[NAMES_KEY.length];
        if (!old || !Array.isArray(theirs)) continue;
        const shared = list.filter((a) => (theirs as string[]).includes(a));
        if (!shared.length || shared.every((a) => old[a] === out[a])) continue;
        const next = { ...old };
        for (const a of shared) {
          if (out[a] === undefined) delete next[a];
          else next[a] = out[a];
        }
        qc.setQueryData(key, next);
      }
      return out;
    },
    enabled: (opts.enabled ?? true) && list.length > 0,
    staleTime: 60_000,
  });
}

/** The steps behind `useSql` and `useSqlMutation`: the app's own SQLite
 *  (plans/apps.md §4.4; grant it with `grants: { sqlite: true }`). */
export const SQL_STEPS = { query: "sqlite/query", exec: "sqlite/exec", batch: "sqlite/batch" } as const;

/** What `sqlite/query` answers: one object per row, keyed by column. */
export interface SqlRows<Row = Record<string, unknown>> {
  columns: string[];
  rows: Row[];
  /** There were more rows than `maxRows` (default 1000): page with LIMIT … OFFSET. */
  truncated: boolean;
}

export interface UseSqlOptions {
  enabled?: boolean;
  /** At most this many rows (default 1000, at most 10000). */
  maxRows?: number;
  /** Read again every this many ms (react-query's `refetchInterval`). */
  refetchInterval?: number | false;
}

/** ONE read of the app's own tables (`sqlite/query`), as a query: refetched
 *  when a `useSqlMutation` write lands. Values go in `params` (`?` as a list,
 *  `:name` as an object), never into the text: the strut server runs only a
 *  statement written whole in the published code. `:actor` and `:admin` are who
 *  is asking, bound there. A blob comes back as `{ base64 }`. */
export function useSql<Row = Record<string, unknown>>(sql: string | undefined, params?: unknown[] | Record<string, unknown>, opts: UseSqlOptions = {}): UseQueryResult<SqlRows<Row>> {
  const client = useStrutClient();
  return useQuery({
    queryKey: ["strut", "sqlite", sql, params ?? null, opts.maxRows ?? null],
    queryFn: () =>
      client.run<SqlRows<Row>>(SQL_STEPS.query, {
        sql,
        ...(params !== undefined ? { params } : {}),
        ...(opts.maxRows !== undefined ? { maxRows: opts.maxRows } : {}),
      }),
    enabled: (opts.enabled ?? true) && !!sql,
    ...(opts.refetchInterval !== undefined ? { refetchInterval: opts.refetchInterval } : {}),
  });
}

/** A statement to write: SQL text, or `{ sql, params }`. */
export type SqlStatement = string | { sql: string; params?: unknown[] | Record<string, unknown> };

export interface UseSqlMutation {
  /** ONE statement (`sqlite/exec`): `{ changes, lastInsertRowid }`. */
  exec: (sql: string, params?: unknown[] | Record<string, unknown>) => Promise<{ changes: number; lastInsertRowid: number | string }>;
  /** Several in ONE transaction, all or none (`sqlite/batch`). */
  batch: (statements: SqlStatement[]) => Promise<{ results: Array<{ changes: number; lastInsertRowid: number | string }> }>;
  pending: boolean;
  error: Error | null;
}

/** Writes to the app's own tables — functions to call, never on a render.
 *  Each one that lands refetches every `useSql` read. */
export function useSqlMutation(): UseSqlMutation {
  const client = useStrutClient();
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: (v: { exec: { sql: string; params?: unknown[] | Record<string, unknown> } } | { batch: SqlStatement[] }) =>
      "exec" in v
        ? client.run(SQL_STEPS.exec, { sql: v.exec.sql, ...(v.exec.params !== undefined ? { params: v.exec.params } : {}) })
        : client.run(SQL_STEPS.batch, { statements: v.batch }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["strut", "sqlite"] }),
  });
  const exec = useCallback((sql: string, params?: unknown[] | Record<string, unknown>) => m.mutateAsync({ exec: { sql, ...(params !== undefined ? { params } : {}) } }) as Promise<{ changes: number; lastInsertRowid: number | string }>, [m.mutateAsync]);
  const batch = useCallback((statements: SqlStatement[]) => m.mutateAsync({ batch: statements }) as Promise<{ results: Array<{ changes: number; lastInsertRowid: number | string }> }>, [m.mutateAsync]);
  return { exec, batch, pending: m.isPending, error: m.error };
}

/** The step behind `useAppState` (src/apps/state.ts on the server). */
export const APP_STATE_STEP = "app/state";
/** A page's state writes go out at most this often, every key set since
 *  the last one in one call: a draft typed into a box is a call per this. */
export const APP_STATE_WRITE_MS = 500;

type AppState = Record<string, unknown>;

/** One page's state: what the server holds, under what it has not answered
 *  for yet. Every call — the read, then each batch of writes — goes out in
 *  order, so an answer never lands behind a later one. */
class AppStateStore {
  private server: AppState = {};
  /** Set and not sent; `undefined` removes the key. */
  private pending = new Map<string, unknown>();
  /** Sent and not answered. */
  private sending = new Map<string, unknown>();
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private refreshing = false;
  private listeners = new Set<() => void>();
  private rev = 0;
  loaded = false;
  error: Error | null = null;

  constructor(private client: StrutClient) {
    if (typeof window !== "undefined") window.addEventListener("pagehide", () => this.flush());
    // Mobile browsers fire visibilitychange (hidden) as soon as a user switches apps,
    // before the OS suspends or discards the tab — pagehide may fire too late or not at all.
    // Becoming visible again re-reads server state so picks saved in another tab/host (or
    // missed by a transient initial read error) show up without a reload.
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") this.flush();
        else if (document.visibilityState === "visible") this.refresh();
      });
    }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  version = () => this.rev;
  private emit() {
    this.rev++;
    for (const fn of this.listeners) fn();
  }

  /** Under a host's own client (no app identity) there is no server state:
   *  the page's lasts its life. */
  load() {
    if (this.started) {
      if (this.error) this.refresh();
      return;
    }
    this.started = true;
    if (!this.client.app) {
      this.loaded = true;
      this.emit();
      return;
    }
    this.send({}).then(() => {
      this.loaded = true;
      this.emit();
    });
  }

  /** Re-read server state without dropping pending or in-flight local writes. */
  refresh() {
    if (!this.started || !this.client.app || this.refreshing) return;
    this.refreshing = true;
    void this.send({}).then(() => {
      this.refreshing = false;
      this.emit();
    });
  }

  get(key: string, initial: unknown): unknown {
    for (const m of [this.pending, this.sending]) if (m.has(key)) return m.get(key) ?? initial;
    return key in this.server ? this.server[key] : initial;
  }

  set(key: string, value: unknown) {
    this.pending.set(key, value);
    this.emit();
    if (this.client.app) this.timer ??= setTimeout(() => this.flush(), APP_STATE_WRITE_MS);
  }

  flush = () => {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending.size || !this.client.app) return;
    const batch = this.pending;
    this.pending = new Map();
    this.sending = new Map([...this.sending, ...batch]);
    void this.send({ set: Object.fromEntries([...batch].map(([k, v]) => [k, v === undefined ? null : v])) }).then((ok) => {
      // A refused write stays on the page (a draft never vanishes); the
      // next set of its key sends it again.
      if (ok) for (const [k, v] of batch) if (this.sending.get(k) === v) this.sending.delete(k);
      this.emit();
    });
  };

  /** The viewer changed (a visitor signed in or out, plans/app-repos.md
   *  §5): the new viewer's state is read anew, and what this page set and
   *  strut did not keep is dropped — an app that wants it kept sets it
   *  again once signed in (a functional set reads the new state). */
  reload() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = new Map();
    this.sending = new Map();
    this.server = {};
    this.error = null;
    this.refreshing = false;
    if (!this.started || !this.client.app) return this.emit();
    this.loaded = false;
    this.emit();
    void this.send({}).then(() => {
      this.loaded = true;
      this.emit();
    });
  }

  private send(config: Record<string, unknown>): Promise<boolean> {
    const call = this.queue.then(() => this.client.run<{ state: AppState }>(APP_STATE_STEP, config)).then(
      (r) => {
        this.server = r.state;
        this.error = null;
        return true;
      },
      (e: unknown) => {
        this.error = e instanceof Error ? e : new Error(String(e));
        return false;
      },
    );
    this.queue = call;
    return call;
  }
}

const appStateStores = new WeakMap<StrutClient, AppStateStore>();

/** Read this page's `useAppState` again, for a new viewer (`useVisitor`). */
export function reloadAppState(client: StrutClient): void {
  appStateStores.get(client)?.reload();
}

/**
 * What THIS viewer's page remembers, across visits, hosts and devices — a
 * tab, a filter, a draft — like `useState`: `const [tab, setTab] =
 * useAppState("tab", "runs")`. A framed page has no browser storage
 * (`localStorage` throws), so strut keeps it (`app/state`, always granted):
 * the value shows at once and goes out within half a second, all keys set
 * meanwhile in one call — call `flush()` right after `set` for discrete
 * preference picks that should persist immediately without waiting for the
 * batch window. `initial` until the viewer's state is read (`loaded`);
 * `undefined` removes the key. 256 KB a viewer: data others or an agent
 * should see goes in the graph.
 */
export function useAppState<T>(
  key: string,
  initial: T,
): [T, (value: T | ((prev: T) => T)) => void, { loaded: boolean; error: Error | null; flush: () => void }] {
  const client = useStrutClient();
  let store = appStateStores.get(client);
  if (!store) appStateStores.set(client, (store = new AppStateStore(client)));
  const s = store;
  useSyncExternalStore(s.subscribe, s.version, s.version);
  useEffect(() => s.load(), [s]);
  const first = useRef(initial);
  first.current = initial;
  const set = useCallback(
    (value: T | ((prev: T) => T)) =>
      s.set(key, typeof value === "function" ? (value as (prev: T) => T)(s.get(key, first.current) as T) : value),
    [s, key],
  );
  return [s.get(key, initial) as T, set, { loaded: s.loaded, error: s.error, flush: s.flush }];
}

function useHostState(): HostState {
  const host = useStrutHost();
  return useSyncExternalStore(host.subscribe, host.getState, host.getState);
}

/** The page's locale (BCP 47, plans/i18n.md): the host's — `ui/initialize`'s
 *  `locale`, which strut's UI takes from the link's `lang=` or the browser —
 *  else the browser's, else `en-US`. */
export function useLocale(): string {
  const s = useHostState();
  return s.locale || (typeof navigator !== "undefined" && navigator.language) || "en-US";
}

/** Ask the host to change the page's locale (`strut/locale/set`, plans/i18n.md).
 *  Returns `undefined` on older hosts that do not advertise `strut/locale`. */
export function useSetLocale(): ((locale: string) => Promise<void>) | undefined {
  const host = useStrutHost();
  const s = useHostState();
  const supported = Boolean(s.connected && host.canSetLocale?.() && host.setLocale);
  return useMemo(() => (supported ? (locale: string) => host.setLocale!(locale) : undefined), [host, supported]);
}

/** A screen's words in the page's language (`{ en, es }`: the folds'
 *  `Words`), English when it has none there. */
export function useWords<W>(words: Words<W>): W {
  return wordsFor(words, useLocale());
}

/** Numbers, sats and times as the page's locale writes them (the folds'
 *  `formats`). */
export function useFormats(): Formats {
  const locale = useLocale();
  return useMemo(() => formats(locale), [locale]);
}

/** Which app this page is (plans/apps.md §7.2), off its identity: the
 *  workspace app `{ name, version }`. Undefined under a host's own client. */
export function useApp(): AppIdentity | undefined {
  return useStrutClient().app;
}

/** What the model or a link opened the app with (`ui/notifications/tool-input`,
 *  the bridge): `{ view?, runId?, … }`, undefined until one arrives. A
 *  link's values are strings (`appLink`). */
export function useToolInput<T extends Record<string, unknown> = Record<string, unknown>>(): T | undefined {
  return useHostState().toolInput as T | undefined;
}

/** Links to THIS app opened with an input (`appLink`, off the page's
 *  identity): `openLink(link({ view: "/runs" }))` shows that view, with the
 *  host's address bar following where it has one, so the person can share
 *  it. Under a host's own client (no identity) the link throws: pass the
 *  name to `appLink` there. */
export function useAppLink(): (input?: AppLinkInput) => string {
  const app = useApp();
  return useCallback(
    (input?: AppLinkInput) => {
      if (!app) throw new Error("useAppLink: this page has no app identity — use appLink(name, input)");
      return appLink(app.name, input);
    },
    [app?.name],
  );
}

/** Links a person can PASTE to open this app at an input: the host's page
 *  address (`strut/page` in its context — Stadeum's own, or strut's UI) with
 *  `?input=`, the same address the host's bar shows once the page is there
 *  (`useAppLink` + `openLink`). Undefined where the host gives no address
 *  (a native app's web view, an older host): offer no Copy link there. */
export function useShareLink(): ((input?: AppLinkInput) => string) | undefined {
  const page = pageOf(useHostState().context);
  return useMemo(() => (page ? (input?: AppLinkInput) => shareLink(page, input) : undefined), [page]);
}

/** Strut's own UI base address (`strut/ui` in the host context), for building
 *  standalone artifact or app links (`?artifact=…&solo=1`, `?app=…&solo=1`). */
export function useUiBase(): string | undefined {
  return uiOf(useHostState().context);
}

export interface UseHost {
  connected: boolean;
  theme: Theme;
  displayMode: DisplayMode;
  availableDisplayModes: DisplayMode[];
  locale?: string;
  timeZone?: string;
  /** A message to the host's conversation (`ui/message`). */
  sendMessage: (text: string) => Promise<void>;
  /** A link the host opens (`ui/open-link`): a strut deep link in strut's UI,
   *  anything else in a new tab (§7.1). */
  openLink: (url: string) => Promise<void>;
  requestDisplayMode: (mode: DisplayMode) => Promise<DisplayMode>;
  /** The page is a VISITOR's, served in a strut server's public view
   *  (plans/public-surface.md §5): it may read what that view opens and
   *  start only the workflows in `runnable` — cancelling and saving state
   *  are refused, so disable those controls. */
  public: boolean;
  /** In the public view, the granted workflows a visitor may START
   *  (plans/paid-runs.md §10): ones a person made runnable, free or priced
   *  — a priced one's host pays before the launch returns. Empty outside the
   *  public view, where a page starts what its viewer may. */
  runnable: readonly string[];
  /** For each of `runnable`, what the visitor reads of the runs it
   *  launched: `output` — `useRun` and the files the output declares;
   *  `useRunEvents`, `useWorkProducts` and a run timeline are refused — or
   *  `run`, everything. */
  results: Readonly<Record<string, PublicResults>>;
  /** The strut server's name, when a person gave it one (its brand): who
   *  the server is to the people who use it — the employer a worker works
   *  for. Put it where a page says whose it is. */
  name?: string;
  /** Name of the native host wallet framing this app (e.g. "Peel"), if any. */
  walletName?: string;
}

/** The host behind the page: theme, display mode, locale, and the two
 *  requests the page may make of it. */
export function useHost(): UseHost {
  const host = useStrutHost();
  const s = useHostState();
  return useMemo(
    () => ({
      connected: s.connected,
      theme: s.theme,
      displayMode: s.displayMode,
      availableDisplayModes: s.availableDisplayModes,
      locale: s.locale,
      timeZone: s.timeZone,
      sendMessage: (text: string) => host.sendMessage(text),
      openLink: (url: string) => host.openLink(url),
      requestDisplayMode: (mode: DisplayMode) => host.requestDisplayMode(mode),
      public: isPublicView(),
      ...(() => {
        const name = serverName();
        return name ? { name } : {};
      })(),
      ...(() => {
        const walletName = hostWalletOf(s.context);
        return walletName ? { walletName } : {};
      })(),
      ...(() => {
        const items = publicRunnableItems();
        return { runnable: items.map((i) => i.name), results: Object.fromEntries(items.map((i) => [i.name, i.results])) };
      })(),
    }),
    [host, s],
  );
}

export { useUploadQueue, type UseUploadQueue, type UseUploadQueueOptions } from "./upload-queue-hooks.js";
export type { StrutClient };
