/**
 * Run + chat PROJECTOR (plans/generic-storage.md §7): a post-hoc consumer of
 * any `RunStore` / `ChatStore` that builds the graph's picture of usage —
 * `StrutRun`, `StrutAgentSession`, `StrutToolCall`, `StrutChat`, `StrutTurn`
 * nodes and the `EXECUTED` / `IN_RUN` / `IN_SESSION` / `SPAWNED` /
 * `IN_CHAT` edges — with summaries and a `log_ref` pointer back to the raw
 * log, never full payloads. The one exception is a conversation turn's
 * words, kept whole so search reads what was said (`TEXT_MAX_CHARS`): a
 * builder chat turn's message and reply, and a thread turn's (an agent step
 * with a `session`) — its `message` (the person's words when its prompt
 * wraps them, else the prompt) and its reply's text. Never the tool
 * traffic, the system prompt or attachments.
 *
 * The raw log stays the store of record (tailing, resume, replay); this is
 * the queryable skeleton on top. Zero coupling to the hot path: `createStrut`
 * projects every top-level run when it ends, and every builder chat when one
 * of its turns ends, DETACHED from the run's teardown and the turn's (graph
 * workspaces only), and it can be run again at boot, on a
 * schedule, as a workflow, or by hand — for runs cut off before their end,
 * and whenever the edge vocabulary grows. Every write is an idempotent
 * `upsert` keyed by the node's identity (`unique_source_id` stamped for
 * cheap reconciliation).
 *
 * Provenance: a tool call whose `step.end` carries `nodes` (the convention
 * in plans/generic-storage.md "v2" — graph-touching steps mark their output
 * with `withAccessedNodes`, and `wrapToolsWithEmit` lifts the marker onto
 * the event untruncated) gets one `ACCESSED` edge per node that exists in
 * this graph. Refs the graph doesn't hold (another database, a deleted
 * node) are counted as `unresolved`, never written — explicit over clever.
 * A ref tagged with a `peer` (another strut's graph, plans/federation.md
 * §2.2) is skipped outright: neither an edge nor `unresolved`.
 *
 * A Ladybug file holds no tool calls, so there the RUN is the record of
 * what was read: one `StrutRun -ACCESSED->` edge per node any step of the
 * run reported (a workflow step's `nodes`, like `context/concept`'s, as well
 * as a tool call's). The edge is in the run's namespace, the writer's rule
 * for an edge that names none. A run may read a node in another namespace
 * (a `private` run opening a `shared` Concept); the edge holds the node's
 * ref and nothing of it, and `runsThatRead` returns a use only when the
 * reader's namespaces hold the run, the edge and the node, so neither a
 * private run nor a private node shows through a shared reader.
 *
 * Threads: a `StrutAgentSession` is ONE execution of an agent step — one
 * turn. An agent that continued a thread (`session`, plans/agent-sessions.md)
 * carries `session_id` + `session_turn`, so a thread is every node with that
 * id, across runs and workflows. A thread that is an assistant CONVERSATION
 * (the index's record, src/conversations.ts) is also a node: one
 * `StrutChat` with `kind: assistant`, every turn's session `IN_CHAT` it —
 * the builder chat's type (`kind: builder`, its turns `StrutTurn`s), so a
 * conversation is one type in the graph however strut held it.
 *
 * Jobs (plans/job-index.md §6): a run under a job upserts its `StrutJob`
 * (`IN_JOB`) and one `StrutArtifact` per current deliverable of the job
 * (`HAS_ARTIFACT`), and gets a `DELIVERED` edge to each artifact its own
 * output declares. An artifact's `from` (plans/work-products.md §2) is a
 * `DERIVED_FROM` edge to each of those nodes the graph holds.
 * A job's live links (plans/work-about-a-node.md) are `ABOUT` edges from
 * its `StrutJob` to the nodes it is about (`writeJobAbout`).
 * A job whose `plan.md` has an items block also gets its `Plan` and one
 * `PlanStep` per item (plans/plan-nodes.md, `plans.ts`), written at the end
 * of each of its top-level runs the way the file says them then.
 *
 * Proposals (plans/proposals.md §2): a run's gated tool calls are one
 * `StrutProposal` each, `IN_RUN` the run, with an `ACCESSED` edge to each
 * node its apply wrote. The record (`<dataDir>/proposals/`) stays the store
 * of record and what every list reads; the node is written with the run and
 * again at each change (`projectProposalOnce`: proposed, decided, applied).
 *
 * Errors (plans/organization-memory.md §4.2, `errors.ts`): the first
 * projection of a top-level run that ended in an error writes, or counts
 * again, its deepest failing step's `Error`, with the job whose new version
 * caused it; one that ended well may say an older error is `FIXED`.
 *
 * People: a run a person launched themself (`personOf`: their Jamie turn, a
 * page's or an app's run) gets `Person -LAUNCHED->` from the `Person` whose
 * `actor` launched it, made the first time with the name this strut knows
 * them by (src/people.ts); a Jamie turn also gets `Person -SENT->` its
 * session, and a job `Person -STARTED->` from whoever started it (its
 * record's `createdBy`), wherever it was started. `people.db` stays the
 * record of who someone is; the node is how the graph reaches what they did.
 *
 * Trials (src/trials.ts): a trial's run is projected as any run is, since its
 * verdicts are evidence on its `StrutRun`, and every node it writes (the run,
 * its sessions and tool calls) says `trial: true`, as does the `StrutJob` of a
 * trial's own job (`isTrialJob`). It is a case run again, never work done
 * here: a reader of the box's work leaves those out (docs/knowledge.md).
 *
 * Not projected: `PROMOTED_FROM` — promotions publish a new version without
 * recording the source run.
 *
 * Only the types the backend's ontology holds are written: every Strut type
 * on Neo4j; on a LadybugDB file (plans/ladybug-backend.md), whose seed
 * leaves the chat and agent-session types out, `StrutRun`, `StrutJob` and
 * `StrutArtifact` and `StrutProposal` with `EXECUTED`, `IN_JOB`,
 * `HAS_ARTIFACT`, `DELIVERED`, `DERIVED_FROM`, `IN_RUN` (a proposal's) and
 * `ACCESSED` (the run's and a proposal's); the
 * agent sessions, tool calls, their edges and the whole chat projection are
 * skipped there, and the report counts what was written. The statements
 * are written with the backend's dialect helpers (`engine.ts`).
 */
import { knowsActor, type AccessedNode, type RunEvent, type RunSummary } from "../core.js";
import { blankSecrets, runSecrets } from "../run-secrets.js";
import { executedWorkflowHash } from "../journal.js";
import { countUsage, stepTypeOfRunKey, type RunStore } from "../store.js";
import type { ChatMeta, ChatStore, StoredMessage } from "../chat-store.js";
import { hostSessionId, idProblem, peerSessionId, publicSessionId } from "../session-store.js";
import { artifactEntriesOf, artifactIdOf } from "../artifact-refs.js";
import { pullRequestAt } from "../git-hosts.js";
import type { JobIndex, JobView } from "../job-index.js";
import { isTrialJob } from "../jobs.js";
import type { ConversationRecord, Conversations } from "../conversations.js";
import type { Proposal, ProposalsCapability } from "../proposals.js";
import type { PeopleReader } from "../people.js";
import type { GraphBackend } from "./backend.js";
import { composeNodeKey, type NodeInput } from "./node-writer.js";
import type { EdgeInput } from "./edge-writer.js";
import { PREVIEW_MAX_CHARS, TEXT_MAX_CHARS, WORKFLOW_USAGE_FIELDS, getStrutSchema } from "./strut-schemas.js";
import { PERSON_TYPE } from "./seed-types.js";
import { waited } from "../pulse.js";
import { PLAN_FILE, holdsPlans, readPlanFile, writePlan } from "./plans.js";
import { errorsSettled, noteRun, type EndedRun } from "./errors.js";

/** Does this backend's ontology hold nodes of `type`? Every type where
 *  Strut's own types come from code (Neo4j, and a stand-in with no store);
 *  on a Ladybug file, what its Schema rows hold. */
async function holds(backend: GraphBackend, type: string): Promise<boolean> {
  if (!backend.schemaSource?.holdsStrutTypes) return true;
  return (await backend.schemas.schema(type)) !== null;
}

/** The `unique_source_id` reconciliation stamp is jarvis's (Thing's); a type
 *  that leaves it off (a Ladybug file's) gets the nodes without it — identity
 *  is the key there anyway. */
async function fit(backend: GraphBackend, nodes: NodeInput[]): Promise<NodeInput[]> {
  if (!backend.schemaSource?.holdsStrutTypes) return nodes;
  return Promise.all(
    nodes.map(async (n) => ((await backend.schemas.schema(n.type))?.attributes["unique_source_id"] ? n : { ...n, data: Object.fromEntries(Object.entries(n.data).filter(([k]) => k !== "unique_source_id")) })),
  );
}

/** What the projector needs of the job index (plans/job-index.md §6): a
 *  job read back, to upsert its `StrutJob`, and its `plan.md`, to write its
 *  `Plan` (plans/plan-nodes.md). `createStrut` hands its `services.jobs`; a
 *  bare caller hands nothing and no job node is written. */
export type JobReader = Pick<Partial<JobIndex>, "get" | "read">;

/** What the projector needs of the conversation index (plans/jamie-app.md
 *  §2): a session's record, to project its conversation as a `StrutChat`.
 *  `createStrut` hands its index; without one no conversation is written. */
export type ConversationReader = Pick<Conversations, "record">;

/** What the projector needs of the proposals (plans/proposals.md §2): a
 *  run's, to project with it, and one by id, when it changes. `createStrut`
 *  hands its `services.proposals`; without one no proposal is written. */
export type ProposalReader = Pick<ProposalsCapability, "get" | "list">;

/** The cap on a `StrutJob.summary` — the search text. */
const JOB_SUMMARY_MAX_CHARS = 2000;

export interface ProjectRunsOptions {
  /** Workflows to project. Default: every workflow with runs is unknown to a
   *  bare store, so callers pass the list (e.g. from `workspace.listWorkflows`). */
  workflows: string[];
  /** Newest N runs per workflow (default: all). */
  limitPerWorkflow?: number;
  /** Skip runs the graph already holds with a terminal status (cheap
   *  incremental re-runs; default true). Pass false to force re-projection. */
  skipSettled?: boolean;
  /** The job index, for the `StrutJob` of each run launched under a job. */
  jobs?: JobReader;
  /** The conversation index, for the `StrutChat` of each conversation turn. */
  conversations?: ConversationReader;
  /** The proposals, for the `StrutProposal` of each gated call a run made. */
  proposals?: ProposalReader;
  /** People's names, for the `Person` who launched a run (`personNode`). */
  people?: PeopleReader;
}

export interface ProjectReport {
  runs: number;
  sessions: number;
  toolCalls: number;
  chats: number;
  turns: number;
  /** Every edge written, `ACCESSED` included. */
  edges: number;
  /** `ACCESSED` edges written (tool call → node it touched). */
  accessed: number;
  /** Node refs tool calls reported that this graph does not hold — no edge. */
  unresolved: number;
  skipped: number;
  /** `StrutJob` nodes upserted (one per run of a job, from the index). */
  jobs: number;
  /** `Plan` nodes written from a job's `plan.md` (plans/plan-nodes.md). */
  plans: number;
  /** `StrutProposal` nodes upserted. */
  proposals: number;
  /** `StrutWorkflow` nodes whose run counts were recounted
   *  (`refreshWorkflowUsage`). */
  workflowUsage: number;
}

const emptyReport = (): ProjectReport => ({ runs: 0, sessions: 0, toolCalls: 0, chats: 0, turns: 0, edges: 0, accessed: 0, unresolved: 0, skipped: 0, jobs: 0, plans: 0, proposals: 0, workflowUsage: 0 });

/** A bounded text preview of any value — the shape of payload that reaches
 *  the graph, but for a conversation turn's words (`wholeText`). */
export function preview(v: unknown, max = PREVIEW_MAX_CHARS): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A conversation turn's words, whole up to `TEXT_MAX_CHARS`; past it the
 *  start and the last fifth, the middle left out. Text only. */
export function wholeText(v: unknown): string | undefined {
  if (typeof v !== "string" || !v.trim()) return undefined;
  if (v.length <= TEXT_MAX_CHARS) return v;
  const tail = TEXT_MAX_CHARS / 5;
  return `${v.slice(0, TEXT_MAX_CHARS - tail - 3)}\n…\n${v.slice(-tail)}`;
}

/** What an agent answered, as text: a structured reply's `text` (the job
 *  and orchestrator reply shape), else its result. */
export function replyText(output: unknown): string | undefined {
  if (typeof output === "string") return output;
  const o = output as { object?: { text?: unknown } | null; result?: unknown } | null | undefined;
  if (typeof o?.object?.text === "string") return o.object.text;
  return typeof o?.result === "string" ? o.result : undefined;
}

function compact(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== "") out[k] = v;
  return out;
}

const TERMINAL = new Set(["run.end", "run.error", "run.cancelled"]);

function isTerminalStatus(s: unknown): boolean {
  return s === "success" || s === "error" || s === "cancelled";
}

/** Status of a run from its summary, else from the last terminal event in
 *  the log, else "stale" (never finalized — crashed or still in flight). */
/** The deepest step whose error ended a failed run, as its event — the run
 *  overview's rule (kit/src/folds/run-overview.ts): a subflow's child fails
 *  first, then each container above it with the same message, and an agent
 *  goes on past a failed tool call, so a tool call is never it. */
function failedStep(events: RunEvent[]): RunEvent | undefined {
  const errors = events.filter((e) => e.type === "step.error" && !e.stepType?.startsWith("tool:"));
  const last = errors.at(-1);
  if (!last) return undefined;
  const message = last.error?.message ?? "";
  return errors.filter((e) => (e.error?.message ?? "") === message).reduce((m, e) => (e.path.length > m.path.length ? e : m));
}

function runStatus(summary: RunSummary | null, events: RunEvent[]): string {
  if (summary) return summary.status;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "run.resumed") return "stale";
    if (e.type === "run.end") return "success";
    if (e.type === "run.error") return "error";
    if (e.type === "run.cancelled") return "cancelled";
  }
  return "stale";
}

export interface RunProjection {
  run: NodeInput;
  sessions: NodeInput[];
  toolCalls: Array<{ node: NodeInput; sessionPath: string; accessed: AccessedNode[] }>;
  /** Every node any step of the run reported (`step.end` `nodes`: workflow
   *  steps and tool calls alike), once each, peers' left out. */
  accessed: AccessedNode[];
  workflowHash?: string;
  stepHashes?: Record<string, string>;
  /** The job the run was launched under (`run.start.job`), if any. */
  job?: string;
  /** WHO LAUNCHED it, when a person launched it themself (`personOf`): the
   *  actor, whose `Person` gets `LAUNCHED` to the run. */
  person?: string;
  /** Its end as errors.ts takes it: a run of a workflow at the top level,
   *  that is no trial and no check's. */
  ended?: EndedRun;
}

/** The workflow and agent step that is one orchestrator TURN
 *  (`src/orchestrator-seed.ts`, step `turn`). */
export const ORCHESTRATOR_WORKFLOW_NAME = "orchestrator";
export const ORCHESTRATOR_TURN_PATH = "orchestrator/turn";

/**
 * The actor of a run a PERSON launched themself — their Jamie turn, a page's
 * or an app's run, a host's turn as them, a run on their own credential from
 * another strut — or undefined. Not a run another run started (a child, a
 * job turn a Jamie turn started, a wake), a schedule's or a package's `on:`,
 * a check, a trial, a stranger's public run or another strut's own: those
 * hang off the run or the job that started them.
 */
export function personOf(start: RunEvent | undefined): string | undefined {
  const actor = start?.actor?.trim();
  if (!start || !actor) return undefined;
  if (start.parentRunId || start.startedBy || start.wake || start.onWrite || start.automation || start.verify || start.trial) return undefined;
  return start.origin !== "verify" && start.origin !== "schedule" && knowsActor(start) ? actor : undefined;
}

/** Pure: the nodes one run contributes (no graph access). */
export function projectRunEvents(workflow: string, runId: string, events: RunEvent[], summary: RunSummary | null): RunProjection | null {
  if (events.length === 0 && !summary) return null;
  const start = events.find((e) => e.type === "run.start");
  const status = runStatus(summary, events);
  const lastError = [...events].reverse().find((e) => e.type === "step.error" || e.type === "run.error")?.error;
  const stepEnds = events.filter((e) => e.type === "step.end").length;
  const durationMs = summary?.durationMs;
  const errorMessage = summary?.error?.message ?? lastError?.message;
  const summaryText = errorMessage
    ? `${status}: ${errorMessage}`.slice(0, PREVIEW_MAX_CHARS)
    : `${status} · ${stepEnds} step${stepEnds === 1 ? "" : "s"} completed${durationMs != null ? ` in ${durationMs}ms` : ""}`;
  const logRef = `${workflow}/${runId}`;
  // The job (plans/jobs.md §1): on `run.start`, and on the summary.
  const job = typeof start?.job === "string" ? start.job : summary?.job;
  // A trial's run (src/trials.ts): marked on every node it writes, so a
  // reader of the box's work leaves it out (docs/knowledge.md).
  const trial = start?.trial || summary?.trial ? true : undefined;
  const app = start?.app ?? summary?.app;
  // A run cut off before its summary has its spend in its log.
  const totals = summary?.totals ?? countUsage(events);
  const spent = totals.modelCalls > 0 || totals.cost > 0;
  const failed = status === "error" ? failedStep(events) : undefined;
  const startedAt = summary?.startedAt ?? start?.ts ?? events[0]?.ts ?? new Date(Number(runId) || Date.now()).toISOString();

  const run: NodeInput = {
    type: "StrutRun",
    data: compact({
      run_id: runId,
      job,
      workflow_name: workflow,
      run_status: status,
      summary: summaryText,
      started_at: startedAt,
      finished_at: summary?.finishedAt,
      duration_ms: durationMs,
      workflow_hash: executedWorkflowHash(events),
      params_json: start?.params ? JSON.stringify(start.params) : undefined,
      input_preview: preview(summary?.input ?? start?.input),
      output_preview: preview(summary?.output),
      error_message: errorMessage,
      log_ref: logRef,
      origin: start?.origin ?? summary?.origin,
      automation_id: (start?.automation ?? summary?.automation)?.id,
      actor: start?.actor ?? summary?.actor,
      principal: start?.principal ?? summary?.principal,
      parent_run_id: start?.parentRunId,
      app: app?.name,
      app_version: app?.version,
      cost_usd: spent ? totals.cost : undefined,
      model_calls: spent ? totals.modelCalls : undefined,
      input_tokens: spent ? totals.usage.inputTokens + totals.usage.cacheReadTokens + totals.usage.cacheWriteTokens : undefined,
      output_tokens: spent ? totals.usage.outputTokens : undefined,
      failed_step: failed?.path,
      trial,
      unique_source_id: `strutrun:${runId}`,
    }),
  };

  // Agent sessions: every `agent` step.start, paired with its end/error at
  // the same path (+ iteration).
  const sessions: NodeInput[] = [];
  const sessionPaths: string[] = [];
  const keyOf = (e: RunEvent) => `${e.path}${e.iteration != null ? `#${e.iteration}` : ""}`;
  const ends = new Map<string, RunEvent>();
  for (const e of events) if ((e.type === "step.end" || e.type === "step.error") && e.stepType === "agent") ends.set(keyOf(e), e);
  // A peer's run opened its sessions under PEER_NAMESPACE (runner.ts
  // `bindPeer`), not under the id its config names — but for a person's
  // own ids, when a person's credential launched it, and the conversation
  // it continues.
  const person = start?.peerPerson ? start.actor : undefined;
  // A public run's, under `public/<runId>/`, a priced one's under
  // `public/<token id>/` (`bindPublic`).
  // A host's, under `host/<host>/` (`bindHost`).
  const threadOf =
    start?.origin === "peer"
      ? (id: string) => peerSessionId(id, person, start?.continues)
      : start?.origin === "public"
        ? (id: string) => publicSessionId(id, start.credit ?? start.runId)
        : start?.origin === "host" && start.host
          ? (id: string) => hostSessionId(id, start.host!)
          : (id: string) => id;
  for (const e of events) {
    if (e.type !== "step.start" || e.stepType !== "agent") continue;
    const end = ends.get(keyOf(e));
    const input = (e.input ?? {}) as Record<string, unknown>;
    // The thread this execution was a turn of (plans/agent-sessions.md). The
    // id is the step's resolved config, so a turn that FAILED is grouped with
    // its thread too; the number is in the output, which only a committed
    // turn has. An id the step refused (a missing template value) names no
    // thread.
    const thread = typeof input["session"] === "string" && !idProblem(input["session"]) ? threadOf(input["session"]) : undefined;
    const turn = (end?.output as { session?: { turn?: unknown } } | null | undefined)?.session?.turn;
    // What the turn answered: the step's `message` (the person's words,
    // when the prompt wraps them in more), else its prompt.
    const asked = input["message"] ?? input["prompt"];
    const reply = replyText(end?.output);
    sessionPaths.push(e.path);
    sessions.push({
      type: "StrutAgentSession",
      data: compact({
        run_id: runId,
        path: keyOf(e),
        step_type: e.stepType,
        model: typeof input["model"] === "string" ? input["model"] : undefined,
        iteration: e.iteration,
        prompt_preview: preview(asked ?? input["system"] ?? e.input),
        result_preview: preview(reply ?? end?.output),
        // A turn of a thread keeps its words whole; a one-shot agent's
        // prompt (a janitor's mandate, a page) stays a preview.
        message: thread !== undefined ? wholeText(asked) : undefined,
        reply: thread !== undefined ? wholeText(reply) : undefined,
        started_at: e.ts,
        duration_ms: end?.durationMs,
        error_message: end?.error?.message,
        log_ref: logRef,
        session_id: thread,
        session_turn: thread !== undefined && typeof turn === "number" ? turn : undefined,
        job,
        trial,
        unique_source_id: `strutagentsession:${runId}:${keyOf(e)}`,
      }),
    });
  }

  // Tool calls: `tool:<name>` steps nested under a session path, numbered
  // per session in log order. `accessed` is the end event's `nodes` list
  // (the provenance marker), deduplicated by ref_id.
  const toolCalls: RunProjection["toolCalls"] = [];
  const seqBySession = new Map<string, number>();
  const toolEnds = new Map<string, RunEvent>();
  for (const e of events) if ((e.type === "step.end" || e.type === "step.error") && e.stepType?.startsWith("tool:")) toolEnds.set(keyOf(e), e);
  for (const e of events) {
    if (e.type !== "step.start" || !e.stepType?.startsWith("tool:")) continue;
    const session = sessionPaths.filter((p) => e.path.startsWith(`${p}/`)).sort((a, b) => b.length - a.length)[0];
    if (!session) continue;
    const seq = (seqBySession.get(session) ?? 0) + 1;
    seqBySession.set(session, seq);
    const end = toolEnds.get(keyOf(e));
    const accessed: AccessedNode[] = [];
    const seenRef = new Set<string>();
    for (const n of end?.nodes ?? []) {
      if (!n || typeof n.ref_id !== "string" || !n.ref_id || seenRef.has(n.ref_id)) continue;
      // A ref tagged with a peer is in ANOTHER strut's graph
      // (plans/federation.md §2.2): never resolved here — no edge, and not
      // counted unresolved either; it is simply not this graph's.
      if (n.peer) continue;
      seenRef.add(n.ref_id);
      accessed.push(n);
    }
    toolCalls.push({
      sessionPath: session,
      accessed,
      node: {
        type: "StrutToolCall",
        data: compact({
          run_id: runId,
          path: keyOf(e),
          seq,
          tool_name: e.stepType.slice("tool:".length),
          input_preview: preview(e.input),
          output_preview: preview(end?.output),
          started_at: e.ts,
          duration_ms: end?.durationMs,
          error_message: end?.error?.message,
          log_ref: logRef,
          trial,
          unique_source_id: `struttoolcall:${runId}:${keyOf(e)}:${seq}`,
        }),
      },
    });
  }

  const accessed = new Map<string, AccessedNode>();
  for (const e of events) {
    if (e.type !== "step.end") continue;
    for (const n of e.nodes ?? []) if (n && typeof n.ref_id === "string" && n.ref_id && !n.peer && !accessed.has(n.ref_id)) accessed.set(n.ref_id, n);
  }

  const launcher = personOf(start);
  const workflowHash = executedWorkflowHash(events);
  const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const error = failed?.error ?? summary?.error ?? lastError;
  // Nobody's use (src/usage.ts): a load test's public run, and one started by a page strut's own browser opened.
  const notUse = start?.via?.test || start?.app?.use === false;
  const ended: EndedRun | undefined =
    !start || start.parentRunId || start.trial || notUse || start.verify || start.origin === "verify" || stepTypeOfRunKey(workflow) || !isTerminalStatus(status)
      ? undefined
      : {
          workflow,
          runId,
          ...(workflowHash ? { version: workflowHash } : {}),
          success: status === "success",
          startedAt: seconds(startedAt),
          ...(status === "error" && error?.message
            ? { failure: { ...(failed ? { path: failed.path } : {}), ...(failed?.stepType ? { stepType: failed.stepType } : {}), message: error.message, ...(error.stack ? { stack: error.stack } : {}), at: seconds(failed?.ts ?? summary?.finishedAt ?? startedAt) } }
            : {}),
        };
  return { run, sessions, toolCalls, accessed: [...accessed.values()], workflowHash, stepHashes: start?.stepHashes, job, ...(launcher ? { person: launcher } : {}), ...(ended ? { ended } : {}) };
}

/** The job's node (plans/job-index.md §6), from the index's view: the
 *  title, a summary made of its current deliverables and its latest reply
 *  (the search text), counts, and the id as `log_ref` — `GET /jobs/:id` is
 *  the record. */
export function jobNode(view: JobView): NodeInput {
  const lines = [...view.artifacts.map((a) => [a.title, a.summary].filter(Boolean).join(" — ")), ...(view.text ? [view.text] : [])];
  return {
    type: "StrutJob",
    data: compact({
      job_id: view.job,
      title: view.title ?? view.job,
      summary: preview(lines.join("\n"), JOB_SUMMARY_MAX_CHARS),
      started_at: view.createdAt ?? view.runs[view.runs.length - 1]?.at ?? new Date().toISOString(),
      last_used_at: view.usedAt || undefined,
      run_count: view.runs.length,
      artifact_count: view.artifacts.length,
      log_ref: view.job,
      trial: isTrialJob(view.job) || undefined,
      unique_source_id: `strutjob:${view.job}`,
    }),
    ...(view.createdBy ? { created_by: view.createdBy } : {}),
  };
}

/**
 * The job's `StrutJob`, upserted from the index's view (plans/job-index.md
 * §6) — one node per job, as fresh as its record. Returns its ref_id, or
 * null when there is no index or no record (the job was deleted: the node
 * the graph holds stays, and nothing is written). Shared by the run-end
 * projection and the claims layer, which needs the node to exist when a
 * claim about a job is written — during the job's first turn, before any
 * run of it ended (plans/job-claims.md §1).
 */
export async function ensureJobNode(backend: GraphBackend, jobs: JobReader | undefined, job: string): Promise<string | null> {
  return (await upsertJob(backend, jobs, job))?.jobRef ?? null;
}

/** The ref_id of a job's node as the graph has it, else written from the
 *  index (`ensureJobNode`): for a link to a job, which needs the node and
 *  not its newest record. */
export async function jobNodeRef(backend: GraphBackend, jobs: JobReader | undefined, job: string): Promise<string | null> {
  const node = await backend.reader.getNodeByKey("StrutJob", composeNodeKey(getStrutSchema("StrutJob")!, { job_id: job })).catch(() => null);
  return node?.ref_id ?? (await ensureJobNode(backend, jobs, job));
}

/** An assistant conversation as a `StrutChat` (`kind: assistant`), from the
 *  index's record: the builder chat's node, so a conversation is one type
 *  in the graph whoever held it. Who opened it is the first person who
 *  spoke (a wake turn has no speaker of its own). */
export function conversationNode(rec: ConversationRecord): NodeInput {
  const last = rec.turns[rec.turns.length - 1];
  const by = rec.turns.find((t) => !t.wake && t.by)?.by;
  return {
    type: "StrutChat",
    data: compact({
      chat_id: rec.id,
      kind: "assistant",
      title: rec.title,
      status: last?.status,
      started_at: rec.createdAt,
      last_active_at: rec.updatedAt,
      turn_count: rec.turns.length,
      log_ref: rec.id,
      unique_source_id: `strutchat:${rec.id}`,
    }),
    ...(by ? { created_by: by } : {}),
  };
}

/** One `StrutArtifact` per (job, artifact id), from the index's fold (the
 *  newest version of each id): a re-delivery in a later turn lands on the
 *  same node (see the schema's key comment). `at` is when the run that
 *  delivered that version started. */
export function artifactNode(job: string, a: JobView["artifacts"][number], at?: string): NodeInput {
  return {
    type: "StrutArtifact",
    data: compact({
      job_id: job,
      artifact_id: a.id,
      kind: a.kind,
      label: a.label,
      title: a.title,
      summary: preview(a.summary, JOB_SUMMARY_MAX_CHARS),
      url: a.url,
      path: a.path,
      run_id: a.runId,
      delivered_at: at,
      unique_source_id: `strutartifact:${job}:${a.id}`,
    }),
  };
}

/** The artifact ids a run's output declares, as the fold reads them (an
 *  entry with a string `title`, keyed by `artifactIdOf`: its `id`, else its
 *  path, url, app or title). */
function declaredArtifactIds(output: unknown): string[] {
  return (artifactEntriesOf(output) ?? []).flatMap((e) => {
    const r = e as Record<string, unknown> | null;
    if (!r || typeof r !== "object" || typeof r["title"] !== "string") return [];
    const id = artifactIdOf(r);
    return id ? [id] : [];
  });
}

/** An artifact that is another pull request than the one its node holds says
 *  nothing of how that one ended (`pr_state`, src/steps/lib/job/pr-checks.ts):
 *  taken away before the new one is written, and read again by a later pass. */
async function forgetPrStates(backend: GraphBackend, job: string, artifacts: JobView["artifacts"]): Promise<void> {
  if (!(await backend.schemas.schema("StrutArtifact"))?.attributes["pr_state"]) return;
  const d = backend.dialect;
  const held = await backend.query(
    `MATCH ${d.node("a", "StrutArtifact", { namespace: "$ns", job_id: "$job" })} WHERE ${d.live("a")} AND a.pr_state IS NOT NULL RETURN a.ref_id AS ref, a.artifact_id AS id, a.url AS url`,
    { ns: backend.namespace, job },
  );
  const at = (url: unknown) => (typeof url === "string" ? (pullRequestAt(url)?.url ?? url) : undefined);
  for (const h of held) {
    const now = artifacts.find((a) => a.id === h["id"]);
    if (now && at(now.url) !== at(h["url"])) await backend.nodes.update(String(h["ref"]), { remove: ["pr_state"] });
  }
}

interface JobUpsert {
  jobRef: string;
  /** Who started the job: the actor of its first run. */
  createdBy?: string;
  /** The job's runs, as the index reads them. */
  runs: JobView["runs"];
  /** The job's title and the files in its directory. */
  title?: string;
  files: string[];
  /** The nodes its live links name (plans/work-about-a-node.md). */
  about: string[];
  /** Artifact ref_ids by artifact id. */
  artifacts: Map<string, string>;
}

/** The job node, plus its artifacts and `HAS_ARTIFACT` edges. Left out: a
 *  deliverable another strut server holds (`peer`: its url and path are
 *  that server's, and its node is on that server's graph — the handle rule,
 *  plans/federation.md §2.2), and one with an `error` (nothing to open).
 *  The artifact part is best effort: a failure there never costs the job
 *  node, the run projection or the turn. */
async function upsertJob(backend: GraphBackend, jobs: JobReader | undefined, job: string): Promise<JobUpsert | null> {
  if (!jobs?.get) return null;
  const view = await jobs.get(job, { threads: false });
  if (!view) return null;
  const [node] = await backend.nodes.writeMany(await fit(backend, [jobNode(view)]), "upsert");
  const jobRef = node!.ref_id;
  const out: JobUpsert = { jobRef, runs: view.runs, files: view.files ?? [], about: [...new Set((view.about ?? []).map((l) => l.node))], artifacts: new Map(), ...(view.title ? { title: view.title } : {}), ...(view.createdBy ? { createdBy: view.createdBy } : {}) };
  const local = view.artifacts.filter((a) => !a.peer && !a.error);
  if (local.length && (await holds(backend, "StrutArtifact"))) {
    try {
      await forgetPrStates(backend, job, local);
      const written = await backend.nodes.writeMany(await fit(backend, local.map((a) => artifactNode(job, a, view.runs.find((r) => r.runId === a.runId)?.at))), "upsert");
      await backend.edges.writeMany(written.map((w) => ({ edge: "HAS_ARTIFACT", source_ref_id: jobRef, target_ref_id: w.ref_id })));
      written.forEach((w, i) => out.artifacts.set(local[i]!.id, w.ref_id));
    } catch (e) {
      console.warn(`[projector] job ${job}: artifacts not written: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      await writeDerivedFrom(backend, local.flatMap((a) => (out.artifacts.has(a.id) && a.from?.length ? [{ ref: out.artifacts.get(a.id)!, from: a.from }] : [])));
    } catch (e) {
      console.warn(`[projector] job ${job}: DERIVED_FROM not written: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

/**
 * A job's live links (plans/work-about-a-node.md) as `ABOUT` edges from its
 * `StrutJob`, exactly: one to each linked node the graph holds, and an edge
 * to a node no longer linked deleted. A node the graph does not hold gets
 * none, and a write the graph refuses (another namespace's node, a
 * package's private domain) is skipped with a warning.
 */
export async function writeJobAbout(backend: GraphBackend, jobRef: string, nodes: readonly string[]): Promise<{ written: number; removed: number }> {
  const want = new Set(nodes);
  const have = await backend.reader.neighbors(jobRef, { edge_types: ["ABOUT"], direction: "forward", limit: 1000 });
  const present = new Set<string>();
  let removed = 0;
  for (const e of have.edges) {
    if (e.source !== jobRef || e.edge_type !== "ABOUT") continue;
    if (want.has(e.target)) present.add(e.target);
    else if (await backend.edges.delete(e.ref_id)) removed++;
  }
  let written = 0;
  for (const node of want) {
    if (present.has(node) || !(await backend.reader.getNode(node).catch(() => null))) continue;
    try {
      await backend.edges.write({ edge: "ABOUT", source_ref_id: jobRef, target_ref_id: node });
      written++;
    } catch (e) {
      console.warn(`[projector] ABOUT ${node} not written: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { written, removed };
}

/** `writeJobAbout` for a job by its id, from about/link and about/unlink:
 *  null when the graph has no node for the job yet (its first run's end
 *  writes the node, links and all). */
export async function writeJobAboutOf(backend: GraphBackend, job: string, nodes: readonly string[]): Promise<{ written: number; removed: number } | null> {
  const node = await backend.reader.getNodeByKey("StrutJob", composeNodeKey(getStrutSchema("StrutJob")!, { job_id: job })).catch(() => null);
  return node ? writeJobAbout(backend, node.ref_id, nodes) : null;
}

/** The job's `plan.md`, when it has an items block, as its `Plan` and
 *  `PlanStep`s (plans.ts). An item's job is found by its key, and written
 *  from the index when the graph has none yet. False when nothing was
 *  written: no file, no block, or a graph whose `Plan` is not strut's. */
async function projectPlan(backend: GraphBackend, jobs: JobReader | undefined, job: string, up: JobUpsert): Promise<boolean> {
  if (!jobs?.read) return false;
  const file = await jobs.read(job, PLAN_FILE);
  const plan = file?.text ? readPlanFile(file.text) : null;
  if (!plan || !(await holdsPlans(backend))) return false;
  await writePlan(backend, plan, { job, jobRef: up.jobRef, ...(up.title ? { title: up.title } : {}), jobRefOf: (id) => jobNodeRef(backend, jobs, id) });
  return true;
}

/** `DERIVED_FROM`: each artifact → every node its `from` names that this
 *  graph holds (plans/work-products.md §2) — a ref on another graph, or a
 *  node since deleted, gets no edge (the writer refuses a missing end).
 *  Add-only, like every edge here: one per (artifact, node), so a ref a
 *  later version no longer names keeps its edge. */
async function writeDerivedFrom(backend: GraphBackend, artifacts: { ref: string; from: string[] }[]): Promise<void> {
  const wanted = [...new Set(artifacts.flatMap((a) => a.from))];
  if (!wanted.length) return;
  const present = new Set<string>();
  for (const id of wanted) if (await backend.reader.getNode(id).catch(() => null)) present.add(id);
  const edges = artifacts.flatMap((a) => a.from.filter((id) => present.has(id)).map((id) => ({ edge: "DERIVED_FROM", source_ref_id: a.ref, target_ref_id: id })));
  if (edges.length) await backend.edges.writeMany(edges);
}

/** One `StrutProposal` per proposal, from its record: what it is, why, who
 *  proposed it and what was decided — never its input or its result, which
 *  stay behind `GET /proposals/:id`. A later apply that succeeds keeps the
 *  last failed one's `error_message` (an upsert leaves what it does not set). */
export function proposalNode(p: Proposal): NodeInput {
  return {
    type: "StrutProposal",
    data: compact({
      proposal_id: p.id,
      step: p.step,
      title: p.title,
      proposal_status: p.status,
      rationale: preview(p.rationale),
      summary: preview(p.summary, JOB_SUMMARY_MAX_CHARS),
      workflow_name: p.by?.workflow,
      run_id: p.by?.runId,
      job_id: p.by?.job,
      session_id: p.by?.session,
      conversation_id: p.by?.conversation,
      proposed_by: p.by?.actor,
      proposed_at: p.createdAt,
      decided_by: p.decision?.by,
      decided_at: p.decision?.at,
      reason: preview(p.decision?.reason),
      error_message: p.status === "failed" ? preview(p.result?.error) : undefined,
      log_ref: p.id,
      unique_source_id: `strutproposal:${p.id}`,
    }),
  };
}

/** The refs this graph holds as nodes. A ref may point at another
 *  database or a since-deleted node, and the edge writer refuses a missing
 *  end. Neo4j's `:Data_Bank` is every data node; on a file, any node but a
 *  Schema row (`ladybug/registry.ts` SCHEMA_TYPE, not imported: it would
 *  load the driver), in any namespace. */
async function heldNodes(backend: GraphBackend, ids: string[]): Promise<Set<string>> {
  const want = [...new Set(ids)];
  if (!want.length) return new Set();
  if (backend.kind === "neo4j") {
    const rows = await backend.query(`MATCH (n:Data_Bank) WHERE n.ref_id IN $ids RETURN DISTINCT n.ref_id AS ref_id`, { ids: want });
    return new Set(rows.map((r) => r["ref_id"] as string));
  }
  const held = await backend.tx((tx) => backend.edgeEngine.endpoints(tx, want));
  return new Set(
    want.filter((id) => {
      const type = held.get(id)?.type;
      return !!type && type !== "Schema";
    }),
  );
}

/** In-flight work per key, for `oneAtATime`. */
type Slots<T> = Map<string, { tail: Promise<T>; queued?: Promise<T> }>;

/** `fn` one at a time per key and backend: a call while one runs queues ONE
 *  more, which every later call joins and which starts when the running one
 *  ends — so what changed meanwhile is read by the next. */
function oneAtATime<T>(all: WeakMap<GraphBackend, Slots<T>>, backend: GraphBackend, key: string, fn: () => Promise<T>): Promise<T> {
  let slots = all.get(backend);
  if (!slots) all.set(backend, (slots = new Map()));
  const inFlight = slots;
  const slot = inFlight.get(key);
  if (slot?.queued) return slot.queued;
  const queued = performance.now();
  const next: Promise<T> = (slot?.tail ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => {
      if (entry.queued === next) delete entry.queued;
      // How long it waited behind the one before it (src/pulse.ts).
      waited("projector", performance.now() - queued);
      return fn();
    });
  const entry: { tail: Promise<T>; queued?: Promise<T> } = { tail: next, queued: next };
  inFlight.set(key, entry);
  void next.catch(() => undefined).finally(() => inFlight.get(key) === entry && inFlight.delete(key));
  return next;
}

/** The window `usage_count_30d` counts. */
const USAGE_WINDOW_SECS = 30 * 86_400;

/**
 * A workflow's run counts onto its `StrutWorkflow` (`WORKFLOW_USAGE_FIELDS`):
 * every live `StrutRun` that EXECUTED one of its versions — `usage_count`,
 * `usage_count_30d` (started in the 30 days before `now`), `success_count`
 * and `error_count` by `run_status` (a cancelled or stale run counts only
 * as a run), and the newest one's `last_run_at` + `last_run_status`.
 * RECOUNTED from the graph, never incremented, so a run projected again
 * changes nothing and `graph/project` backfills the counts. A deleted
 * workflow's versions are deleted with it, so a workflow published again
 * under the name starts from none — but on a Ladybug file, where a delete
 * hides a node's edges rather than removing them, publishing a deleted
 * version's very content brings that version back with its runs. False when
 * the graph holds no live `StrutWorkflow` of that name (a filesystem
 * workspace's).
 */
export async function refreshWorkflowUsage(backend: GraphBackend, workflow: string, now = Date.now()): Promise<boolean> {
  const { namespace: ns, dialect: d } = backend;
  const wf = d.node("w", "StrutWorkflow", { namespace: "$ns", name: "$name" });
  const [w] = await backend.query(`MATCH ${wf} WHERE ${d.live("w")} RETURN ${d.project("w", ["ref_id", ...WORKFLOW_USAGE_FIELDS])} AS p LIMIT 1`, { ns, name: workflow });
  const current = w?.["p"] as Record<string, unknown> | undefined;
  if (!current || typeof current["ref_id"] !== "string") return false;
  // One row per status: a handful, however many runs. `count` of a CASE
  // with no ELSE counts the matches (an INT64 on Ladybug, where `sum` is not).
  const rows = await backend.query(
    `MATCH ${wf}<-[:VERSION_OF]-${d.node("v", "StrutWorkflowVersion", { namespace: "$ns" })}<-[:EXECUTED]-${d.node("r", "StrutRun", { namespace: "$ns" })}
     WHERE ${d.live("w")} AND ${d.live("v")} AND ${d.live("r")}
     RETURN r.run_status AS status, count(r) AS runs, count(CASE WHEN r.started_at >= $since THEN 1 END) AS recent, max(r.started_at) AS last`,
    { ns, name: workflow, since: Math.floor(now / 1000) - USAGE_WINDOW_SECS },
  );
  const n = (v: unknown) => Number(v) || 0;
  const of = (status: string) => n(rows.find((r) => r["status"] === status)?.["runs"]);
  const newest = rows.reduce<Record<string, unknown> | undefined>((a, r) => (r["last"] != null && (!a || n(r["last"]) > n(a["last"])) ? r : a), undefined);
  const runs = rows.reduce((sum, r) => sum + n(r["runs"]), 0);
  const desired: Record<string, unknown> = runs
    ? {
        usage_count: runs,
        usage_count_30d: rows.reduce((sum, r) => sum + n(r["recent"]), 0),
        success_count: of("success"),
        error_count: of("error"),
        last_run_at: newest ? n(newest["last"]) : undefined,
        last_run_status: newest?.["status"],
      }
    : {};
  const set: Record<string, unknown> = {};
  const remove: string[] = [];
  for (const k of WORKFLOW_USAGE_FIELDS) {
    const want = desired[k];
    if (want == null) {
      if (current[k] != null) remove.push(k);
    } else if (current[k] !== want) set[k] = want;
  }
  if (Object.keys(set).length || remove.length) await backend.nodes.update(current["ref_id"], { set, remove });
  return true;
}

const usageRefreshes = new WeakMap<GraphBackend, Slots<boolean>>();

/** `refreshWorkflowUsage`, one at a time per workflow, so two runs ending
 *  together never leave the earlier count on the node. Never throws: the
 *  counts are derived, and a failure never costs a run its projection. */
export function refreshWorkflowUsageOnce(backend: GraphBackend, workflow: string): Promise<boolean> {
  return oneAtATime(usageRefreshes, backend, workflow, () => refreshWorkflowUsage(backend, workflow)).catch((e) => {
    console.warn(`[projector] workflow ${workflow}: run counts not written: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  });
}

/** The `StrutRun` the graph holds for a run, with its status; null when the
 *  run is not projected (yet). Never projects. */
async function heldRun(backend: GraphBackend, workflow: string, runId: string): Promise<{ ref: string; status: unknown } | null> {
  // Lazy: the writer loads the driver, and this module is imported by hosts
  // that have no graph.
  const { composeNodeKey } = await import("./node-writer.js");
  const rows = await backend.query(
    `MATCH ${backend.dialect.node("r", "StrutRun", { key: "$key", namespace: "$ns" })} WHERE r.workflow_name = $wf RETURN r.ref_id AS ref_id, r.run_status AS status`,
    { key: composeNodeKey(getStrutSchema("StrutRun")!, { run_id: runId }), ns: backend.namespace, wf: workflow },
  );
  const row = rows[0];
  return row && typeof row["ref_id"] === "string" ? { ref: row["ref_id"], status: row["status"] } : null;
}

/** One proposal's node, `IN_RUN` its run when the graph holds it, and
 *  `ACCESSED` to each node its apply wrote (`result.nodes`, what the step
 *  reported) that the graph holds; a peer's ref is skipped outright. Every
 *  write is an upsert or an add-only edge, so writing it again moves the
 *  node to its record's state and adds nothing twice. */
async function projectProposal(backend: GraphBackend, proposals: ProposalReader, id: string): Promise<ProjectReport> {
  const report = emptyReport();
  const p = await proposals.get(id);
  if (!p || !(await holds(backend, "StrutProposal"))) return report;
  const [node] = await backend.nodes.writeMany(await fit(backend, [proposalNode(p)]), "upsert");
  const ref = node!.ref_id;
  report.proposals++;
  const edges: EdgeInput[] = [];
  const run = p.by?.workflow && p.by.runId ? await heldRun(backend, p.by.workflow, p.by.runId) : null;
  if (run) edges.push({ edge: "IN_RUN", source_ref_id: ref, target_ref_id: run.ref });
  const wrote = (p.result?.nodes ?? []).flatMap((n) => {
    const a = n as AccessedNode | null;
    return a && typeof a.ref_id === "string" && !a.peer ? [a.ref_id] : [];
  });
  const held = await heldNodes(backend, wrote);
  for (const target of new Set(wrote)) {
    if (held.has(target)) {
      edges.push({ edge: "ACCESSED", source_ref_id: ref, target_ref_id: target });
      report.accessed++;
    } else report.unresolved++;
  }
  if (edges.length) {
    await backend.edges.writeMany(edges);
    report.edges += edges.length;
  }
  return report;
}

const proposalProjections = new WeakMap<GraphBackend, Slots<ProjectReport>>();

/**
 * `projectProposal`, one at a time per proposal: a call while it is being
 * projected queues ONE more, which every later call joins and which reads
 * the record when it starts — so the last change (a decision, then its
 * apply) is in the graph after it. What createStrut calls at each change,
 * and the run's projection for each proposal the run made.
 */
export function projectProposalOnce(backend: GraphBackend, proposals: ProposalReader, id: string): Promise<ProjectReport> {
  return oneAtATime(proposalProjections, backend, id, () => projectProposal(backend, proposals, id));
}

/** Project runs from a `RunStore` into the graph. */
export async function projectRuns(backend: GraphBackend, store: RunStore, opts: ProjectRunsOptions): Promise<ProjectReport> {
  const report = emptyReport();
  const { namespace: ns, dialect: d } = backend;
  for (const workflow of opts.workflows) {
    let runIds = await store.listRuns(workflow);
    if (opts.limitPerWorkflow != null) runIds = runIds.slice(0, opts.limitPerWorkflow);
    if (runIds.length === 0) continue;

    // Settled runs already in the graph don't need re-reading.
    let settled = new Set<string>();
    if (opts.skipSettled !== false) {
      const rows = await backend.query(
        `MATCH ${d.node("r", "StrutRun", { namespace: "$ns", workflow_name: "$wf" })} WHERE r.run_id IN $ids RETURN r.run_id AS id, r.run_status AS status`,
        { ns, wf: workflow, ids: runIds },
      );
      settled = new Set(rows.filter((r) => isTerminalStatus(r["status"])).map((r) => r["id"] as string));
    }

    for (const runId of runIds) {
      if (settled.has(runId)) {
        report.skipped++;
        continue;
      }
      await projectRun(backend, store, workflow, runId, report, opts.jobs, opts.conversations, opts.proposals, opts.people);
    }
    // Once per workflow, settled runs or not: a graph projected before the
    // counts were written gets them here.
    if (!stepTypeOfRunKey(workflow) && (await refreshWorkflowUsageOnce(backend, workflow))) report.workflowUsage++;
  }
  return report;
}

/**
 * Project ONE run and return its `StrutRun` ref_id (null for an unknown
 * run). `workflow` is the run-store key: a workflow name, or `step:<type>`
 * for a kept single-step run — which gets `EXECUTED → StrutStepVersion`
 * from `run.start.stepHashes` instead of the workflow-version edge. The
 * verify pass projects the run it is about to attach evidence to
 * (plans/claims.md §3) — the only way a STEP run reaches the graph: one that
 * produced no evidence never does, and `projectRuns` never lists them.
 */
export async function projectRun(
  backend: GraphBackend,
  store: RunStore,
  workflow: string,
  runId: string,
  report: ProjectReport = emptyReport(),
  jobs?: JobReader,
  conversations?: ConversationReader,
  proposals?: ProposalReader,
  people?: PeopleReader,
  /** Told of the run's end, once its nodes are written (`projectRunOnce`). */
  onEnded?: (run: EndedRun) => Promise<void>,
): Promise<string | null> {
  const { namespace: ns, dialect: d } = backend;
  const [raw, rawSummary] = await Promise.all([store.getRunEvents(workflow, runId), store.getRunSummary(workflow, runId)]);
  // Whoever reads the graph reads the run as anyone but its launcher does:
  // a secret a step made for the launcher blanked (src/run-secrets.ts).
  const secrets = runSecrets(raw);
  const [events, summary] = [blankSecrets(raw, secrets), blankSecrets(rawSummary, secrets)];
  const p = projectRunEvents(workflow, runId, events, summary);
  if (!p) return null;

  // A file that holds no agent sessions (and so no tool calls) gets the run alone.
  if (!(await holds(backend, "StrutAgentSession"))) {
    p.sessions = [];
    p.toolCalls = [];
  }
  const nodes = await fit(backend, [p.run, ...p.sessions, ...p.toolCalls.map((t) => t.node)]);
  const written = await backend.nodes.writeMany(nodes, "upsert");
  const runRef = written[0]!.ref_id;
  const sessionRef = new Map<string, string>();
  p.sessions.forEach((s, i) => sessionRef.set(String(s.data["path"]).replace(/#\d+$/, ""), written[1 + i]!.ref_id));
  report.runs++;
  report.sessions += p.sessions.length;
  report.toolCalls += p.toolCalls.length;

  const edges: EdgeInput[] = [];
  p.sessions.forEach((s) => {
    const ref = sessionRef.get(String(s.data["path"]).replace(/#\d+$/, ""))!;
    edges.push({ edge: "IN_RUN", source_ref_id: ref, target_ref_id: runRef });
  });
  const toolRef = (i: number) => written[1 + p.sessions.length + i]!.ref_id;
  p.toolCalls.forEach((t, i) => {
    edges.push({ edge: "IN_SESSION", source_ref_id: toolRef(i), target_ref_id: sessionRef.get(t.sessionPath)! });
  });
  // ACCESSED: only toward nodes this graph actually holds (the edge
  // writer treats a missing endpoint as an error, and a ref may point
  // at another database or a since-deleted node). Neo4j's `:Data_Bank` is
  // every data node; tool calls exist nowhere else.
  const wanted = new Set(p.toolCalls.flatMap((t) => t.accessed.map((n) => n.ref_id)));
  if (wanted.size && backend.kind === "neo4j") {
    const present = await heldNodes(backend, [...wanted]);
    p.toolCalls.forEach((t, i) => {
      for (const n of t.accessed) {
        if (present.has(n.ref_id)) {
          edges.push({ edge: "ACCESSED", source_ref_id: toolRef(i), target_ref_id: n.ref_id });
          report.accessed++;
        } else report.unresolved++;
      }
    });
  } else if (p.accessed.length && backend.kind !== "neo4j") {
    // A file: the run → each node it read that the file holds.
    const held = await heldNodes(backend, p.accessed.map((n) => n.ref_id));
    for (const n of p.accessed) {
      if (held.has(n.ref_id)) {
        edges.push({ edge: "ACCESSED", source_ref_id: runRef, target_ref_id: n.ref_id });
        report.accessed++;
      } else report.unresolved++;
    }
  }
  const stepType = stepTypeOfRunKey(workflow);
  const stepHash = stepType ? p.stepHashes?.[stepType] : undefined;
  if (stepType && stepHash) {
    const rows = await backend.query(
      `MATCH ${d.node("v", "StrutStepVersion", { namespace: "$ns", step_type: "$type", content_hash: "$h" })} RETURN v.ref_id AS ref_id LIMIT 1`,
      { ns, type: stepType, h: stepHash },
    );
    if (rows.length) edges.push({ edge: "EXECUTED", source_ref_id: runRef, target_ref_id: rows[0]!["ref_id"] as string });
  } else if (p.workflowHash) {
    const rows = await backend.query(
      `MATCH ${d.node("v", "StrutWorkflowVersion", { namespace: "$ns", name: "$wf", content_hash: "$h" })} RETURN v.ref_id AS ref_id LIMIT 1`,
      { ns, wf: workflow, h: p.workflowHash },
    );
    if (rows.length) edges.push({ edge: "EXECUTED", source_ref_id: runRef, target_ref_id: rows[0]!["ref_id"] as string });
  }
  // The job (plans/job-index.md §6): one `StrutJob` per job, upserted from
  // the index on every run of it — as fresh as the job's last finished run
  // — and `IN_JOB` from this run. No index, or no record (the job was
  // deleted): nothing written, and the node the graph holds stays.
  let jobStarter: { actor: string; ref: string } | undefined;
  if (p.job) {
    const up = await upsertJob(backend, jobs, p.job);
    if (up) {
      edges.push({ edge: "IN_JOB", source_ref_id: runRef, target_ref_id: up.jobRef });
      if (up.createdBy) jobStarter = { actor: up.createdBy, ref: up.jobRef };
      report.jobs++;
      // DELIVERED from this run to each artifact its output declares, read
      // as the fold reads a turn (a top-level, successful run), so
      // projecting any run of the job — in any order — writes its own.
      const line = up.runs.find((r) => r.runId === runId);
      if (line && !line.parentRunId && !line.sealed && summary?.status === "success") {
        for (const id of declaredArtifactIds(summary.output)) {
          const ref = up.artifacts.get(id);
          if (ref) edges.push({ edge: "DELIVERED", source_ref_id: runRef, target_ref_id: ref });
        }
      }
      // What the job is about: its live links as ABOUT edges, set again at
      // the end of each of its turns (a link made or removed on a finished
      // job is written by about/link and about/unlink themselves).
      if (line && !line.parentRunId) {
        try {
          await writeJobAbout(backend, up.jobRef, up.about);
        } catch (e) {
          console.warn(`[projector] job ${p.job}: ABOUT edges not written: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      // The job's plan (plans/plan-nodes.md): its `plan.md`'s items block as
      // a `Plan` and its `PlanStep`s, read again at the end of each of the
      // job's turns, whatever the turn's status. Best effort, like its
      // artifacts: a failure never costs the run's projection.
      if (line && !line.parentRunId && up.files.includes(PLAN_FILE)) {
        try {
          if (await projectPlan(backend, jobs, p.job, up)) report.plans++;
        } catch (e) {
          console.warn(`[projector] job ${p.job}: plan not written: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }
  // The conversation (plans/jamie-app.md §2): each agent session that is a
  // turn of one is `IN_CHAT` its `StrutChat`, upserted from the index's
  // record — as fresh as the turn that just ended. A thread that is no
  // conversation (a job's) has no record: nothing written. Best effort, like
  // a job's artifacts: a failure never costs the run's projection.
  if (conversations && p.sessions.length && (await holds(backend, "StrutChat"))) {
    const threads = new Map<string, string[]>();
    p.sessions.forEach((s, i) => {
      const id = s.data["session_id"];
      if (typeof id === "string") threads.set(id, [...(threads.get(id) ?? []), written[1 + i]!.ref_id]);
    });
    for (const [id, refs] of threads) {
      try {
        const rec = await conversations.record(id);
        if (!rec) continue;
        const [chat] = await backend.nodes.writeMany(await fit(backend, [conversationNode(rec)]), "upsert");
        for (const ref of refs) edges.push({ edge: "IN_CHAT", source_ref_id: ref, target_ref_id: chat!.ref_id });
        report.chats++;
      } catch (e) {
        console.warn(`[projector] conversation ${id}: not written: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  if (edges.length) {
    await backend.edges.writeMany(edges);
    report.edges += edges.length;
  }
  // The proposals the run made (plans/proposals.md §2), after the run's own
  // node, so each is `IN_RUN` it. Through the per-proposal queue, so a
  // decision landing now never writes beside this. Best effort, like a
  // conversation: a failure never costs the run's projection.
  if (proposals) {
    try {
      for (const q of (await proposals.list({ runId })).filter((q) => q.by?.workflow === workflow)) {
        const r = await projectProposalOnce(backend, proposals, q.id);
        report.proposals += r.proposals;
        report.edges += r.edges;
        report.accessed += r.accessed;
        report.unresolved += r.unresolved;
      }
    } catch (e) {
      console.warn(`[projector] run ${workflow}/${runId}: proposals not written: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // PEOPLE: who launched it (`personOf`) -LAUNCHED-> the run and -SENT-> a
  // Jamie turn's session; who started its job -STARTED-> the job. Each
  // optional, and never allowed to fail the projection.
  const links: Array<{ actor: string; edge: string; target: string }> = [];
  if (p.person) {
    links.push({ actor: p.person, edge: "LAUNCHED", target: runRef });
    const turn = workflow === ORCHESTRATOR_WORKFLOW_NAME ? sessionRef.get(ORCHESTRATOR_TURN_PATH) : undefined;
    if (turn) links.push({ actor: p.person, edge: "SENT", target: turn });
  }
  if (jobStarter) links.push({ actor: jobStarter.actor, edge: "STARTED", target: jobStarter.ref });
  for (const l of links) {
    try {
      const person = await personNode(backend, l.actor, people);
      if (!person) continue;
      await backend.edges.writeMany([{ edge: l.edge, source_ref_id: person, target_ref_id: l.target }]);
      report.edges++;
    } catch (e) {
      // A graph with no `Person -SENT-> StrutAgentSession` rule refuses that one.
      if (l.edge !== "SENT") console.warn(`[projector] run ${workflow}/${runId}: ${l.edge} not written: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // Its error, or the ones it did not have (errors.ts). Best effort, like
  // the rest: a failure never costs the run's projection.
  if (p.ended && onEnded) {
    try {
      await onEnded(p.ended);
    } catch (e) {
      console.warn(`[projector] run ${workflow}/${runId}: its errors were not written: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return runRef;
}

const personWrites = new WeakMap<GraphBackend, Map<string, Promise<string | null>>>();

/**
 * The ref_id of the `Person` whose `actor` this is, made when there is none,
 * or null where strut keeps no actor on a Person (a `Person` a box declared
 * keyed by its name, with no `actor`). A new Person is named as
 * this strut names them (`people`), else by the actor; a name that is still
 * the bare actor takes their name once one is known, and a name the graph
 * gave them since (memory learned it) stays. One at a time per actor, so
 * runs ending together make one Person; across processes the identifier
 * rule refuses a second, and the one made first is used.
 */
export function personNode(backend: GraphBackend, actor: string, people?: PeopleReader): Promise<string | null> {
  let byActor = personWrites.get(backend);
  if (!byActor) personWrites.set(backend, (byActor = new Map()));
  const inFlight = byActor;
  const running = inFlight.get(actor);
  if (running) return running;
  const p = ensurePerson(backend, actor, people).finally(() => inFlight.delete(actor));
  inFlight.set(actor, p);
  return p;
}

async function ensurePerson(backend: GraphBackend, actor: string, people?: PeopleReader): Promise<string | null> {
  const schema = await backend.schemas.schema(PERSON_TYPE);
  if (!schema || schema.key_spec !== "ref_id" || !schema.attributes["actor"]) return null;
  const { namespace: ns, dialect: d } = backend;
  const find = async () => {
    const [row] = await backend.query(
      `MATCH ${d.node("p", PERSON_TYPE, { namespace: "$ns", actor: "$actor" })} WHERE ${d.live("p")} RETURN p.ref_id AS ref_id, p.name AS name LIMIT 1`,
      { ns, actor },
    );
    return typeof row?.["ref_id"] === "string" ? { ref: row["ref_id"], name: row["name"] } : undefined;
  };
  const name = (await people?.names([actor]).catch(() => undefined))?.[actor]?.name;
  const held = await find();
  if (held) {
    if (name && held.name === actor) await backend.nodes.update(held.ref, { set: { name } });
    return held.ref;
  }
  try {
    return (await backend.nodes.write({ type: PERSON_TYPE, data: { name: name ?? actor, actor } }, "create")).ref_id;
  } catch (e) {
    const again = await find();
    if (again) return again.ref;
    throw e;
  }
}

/** The ledger stamp of the one-time people backfill (`backfillPeople`). */
export const PEOPLE_BACKFILL_MIGRATION_ID = "strut_people_backfill_v1";
/** Nodes read per page by the backfill. */
const BACKFILL_PAGE = 500;

export interface PeopleBackfillReport {
  /** `already_done`: the ledger holds the stamp, nothing read. `stopped`:
   *  `stopped()` said so between pages, no stamp (the next boot starts over). */
  status: "done" | "already_done" | "stopped" | "no_person_type";
  /** Runs read whose `Person` got `LAUNCHED` (written or already there). */
  runs: number;
  /** Jobs whose `Person` got `STARTED`. */
  jobs: number;
  edges: number;
}

/**
 * ONCE PER GRAPH, the people links the projector writes at each run's end,
 * for what the graph already held before it did: `Person -LAUNCHED->` each
 * `StrutRun` a person launched themself (read from its log's `run.start`,
 * `personOf`), `-SENT->` a Jamie turn's session, and `-STARTED->` each
 * `StrutJob` from its record's `createdBy`. Only nodes the graph holds: a
 * run never projected gets nothing. A page at a time, its edges in one
 * write; the edge writer keeps one edge per (source, type, target), so a
 * run the projector linked since is no second edge. Stamped in the ledger
 * when done; `stopped()` (strut closing) ends it between pages, unstamped.
 * A graph whose `Person` is not strut's gets nothing, stamped.
 */
export async function backfillPeople(
  backend: GraphBackend,
  store: RunStore,
  opts: { jobs?: JobReader; people?: PeopleReader; stopped?: () => boolean } = {},
): Promise<PeopleBackfillReport> {
  const report: PeopleBackfillReport = { status: "done", runs: 0, jobs: 0, edges: 0 };
  const { namespace: ns, dialect: d } = backend;
  const [ledger] = await backend.query(`MATCH (m:Migration {migration_id: $id}) RETURN count(m) AS c`, { id: PEOPLE_BACKFILL_MIGRATION_ID });
  if (Number(ledger?.["c"] ?? 0) > 0) return { ...report, status: "already_done" };
  const stamp = () => backend.schemaSource?.stampMigration(PEOPLE_BACKFILL_MIGRATION_ID);
  const schema = await backend.schemas.schema(PERSON_TYPE);
  if (!schema || schema.key_spec !== "ref_id" || !schema.attributes["actor"]) {
    await stamp();
    return { ...report, status: "no_person_type" };
  }
  const refs = new Map<string, string | null>();
  const personRef = async (actor: string) => {
    if (!refs.has(actor)) refs.set(actor, await personNode(backend, actor, opts.people));
    return refs.get(actor)!;
  };
  const sessions = await holds(backend, "StrutAgentSession");
  /** Every live node of `type` with `fields`, a page at a time by ref_id. */
  async function* pages(type: string, fields: string[], where = "") {
    let after = "";
    for (;;) {
      if (opts.stopped?.()) return;
      const rows = await backend.query(
        `MATCH ${d.node("n", type, { namespace: "$ns" })} WHERE ${d.live("n")} AND n.ref_id > $after${where} RETURN n.ref_id AS ref_id, ${fields.map((f) => `n.${f} AS ${f}`).join(", ")} ORDER BY n.ref_id LIMIT ${BACKFILL_PAGE}`,
        { ns, after },
      );
      if (!rows.length) return;
      yield rows;
      after = String(rows[rows.length - 1]!["ref_id"]);
      if (rows.length < BACKFILL_PAGE) return;
    }
  }
  const write = async (edges: EdgeInput[], edge: string) => {
    if (!edges.length) return;
    try {
      await backend.edges.writeMany(edges);
      report.edges += edges.length;
    } catch (e) {
      // A graph with no `Person -SENT-> StrutAgentSession` rule refuses those.
      if (edge !== "SENT") throw e;
    }
  };

  for await (const rows of pages("StrutRun", ["run_id", "workflow_name"], " AND n.actor IS NOT NULL")) {
    const launched: EdgeInput[] = [];
    const turns: Array<{ person: string; runId: string }> = [];
    for (const r of rows) {
      const workflow = String(r["workflow_name"] ?? "");
      const runId = String(r["run_id"] ?? "");
      if (!workflow || !runId) continue;
      const actor = personOf((await store.getRunStart(workflow, runId).catch(() => null)) ?? undefined);
      const person = actor ? await personRef(actor) : null;
      if (!person) continue;
      launched.push({ edge: "LAUNCHED", source_ref_id: person, target_ref_id: String(r["ref_id"]) });
      if (workflow === ORCHESTRATOR_WORKFLOW_NAME) turns.push({ person, runId });
      report.runs++;
    }
    await write(launched, "LAUNCHED");
    if (sessions && turns.length) {
      const held = await backend.query(
        `MATCH ${d.node("s", "StrutAgentSession", { namespace: "$ns", path: "$path" })} WHERE s.run_id IN $ids RETURN s.run_id AS run_id, s.ref_id AS ref_id`,
        { ns, path: ORCHESTRATOR_TURN_PATH, ids: turns.map((t) => t.runId) },
      );
      const sessionOf = new Map(held.map((h) => [String(h["run_id"]), String(h["ref_id"])]));
      await write(turns.flatMap((t) => (sessionOf.has(t.runId) ? [{ edge: "SENT", source_ref_id: t.person, target_ref_id: sessionOf.get(t.runId)! }] : [])), "SENT");
    }
  }
  if (opts.jobs?.get) {
    for await (const rows of pages("StrutJob", ["job_id"])) {
      const started: EdgeInput[] = [];
      for (const r of rows) {
        const view = await opts.jobs.get(String(r["job_id"] ?? ""), { threads: false }).catch(() => null);
        const person = view?.createdBy ? await personRef(view.createdBy) : null;
        if (!person) continue;
        started.push({ edge: "STARTED", source_ref_id: person, target_ref_id: String(r["ref_id"]) });
        report.jobs++;
      }
      await write(started, "STARTED");
    }
  }
  if (opts.stopped?.()) return { ...report, status: "stopped" };
  await stamp();
  return report;
}

/** One run that read a node (`runsThatRead`). */
export interface NodeRead {
  run_ref_id: string;
  run_id: string;
  workflow_name: string;
  run_status?: string;
}

/**
 * Which runs read this node, newest first: how a Concept's use is read. On
 * a Ladybug file, the run's own `ACCESSED` edge; on Neo4j, a tool call's,
 * up through its session to the run. `namespaces` are the reader's (default
 * the backend's own): a run is returned only when the run, the edge (on a
 * file) and the node are all in them.
 */
export async function runsThatRead(backend: GraphBackend, refId: string, opts: { namespaces?: string[]; limit?: number } = {}): Promise<NodeRead[]> {
  const d = backend.dialect;
  const params = { ref: refId, ns: opts.namespaces ?? [backend.namespace] };
  const limit = Math.max(1, Math.floor(opts.limit ?? 50));
  const ret = `RETURN DISTINCT r.ref_id AS run_ref_id, r.run_id AS run_id, r.workflow_name AS workflow_name, r.run_status AS run_status, r.started_at AS started_at ORDER BY started_at DESC LIMIT ${limit}`;
  const rows =
    backend.kind === "neo4j"
      ? await backend.query(
          `MATCH (r:StrutRun)<-[:IN_RUN]-(:StrutAgentSession)<-[:IN_SESSION]-(:StrutToolCall)-[:ACCESSED]->(n:Data_Bank {ref_id: $ref}) WHERE r.namespace IN $ns AND n.namespace IN $ns AND ${d.live("r")} ${ret}`,
          params,
        )
      : await backend.query(
          `MATCH ${d.node("r", "StrutRun")}-[e:ACCESSED]->(n:Node {ref_id: $ref}) WHERE r.namespace IN $ns AND e.namespace IN $ns AND n.namespace IN $ns AND ${d.live("r")} ${ret}`,
          params,
        );
  return rows.map((r) => ({
    run_ref_id: r["run_ref_id"] as string,
    run_id: r["run_id"] as string,
    workflow_name: r["workflow_name"] as string,
    ...(typeof r["run_status"] === "string" ? { run_status: r["run_status"] } : {}),
  }));
}

const projecting = new WeakMap<GraphBackend, Map<string, Promise<string | null>>>();

/**
 * `projectRun`, one at a time per run: a caller that arrives while the run
 * is being projected joins that projection, so the same nodes are never
 * written side by side. What the run-end hook calls (`createStrut` projects
 * every top-level run); the verify pass goes through `runRef`. The first
 * projection of a run that has ended also writes its error (errors.ts
 * `noteRun`), so projecting it again counts nothing twice; `projectRuns`,
 * which goes over old runs, writes none.
 */
export function projectRunOnce(
  backend: GraphBackend,
  store: RunStore,
  workflow: string,
  runId: string,
  jobs?: JobReader,
  conversations?: ConversationReader,
  proposals?: ProposalReader,
  people?: PeopleReader,
): Promise<string | null> {
  let runs = projecting.get(backend);
  if (!runs) projecting.set(backend, (runs = new Map()));
  const inFlight = runs;
  const key = `${workflow}/${runId}`;
  const running = inFlight.get(key);
  if (running) return running;
  const project = async () => {
    const before = await heldRun(backend, workflow, runId);
    const onEnded = isTerminalStatus(before?.status) ? undefined : (run: EndedRun) => noteRun(backend, run, (job) => jobNodeRef(backend, jobs, job));
    return projectRun(backend, store, workflow, runId, emptyReport(), jobs, conversations, proposals, people, onEnded);
  };
  // Then the workflow's run counts, which now include this run.
  const p = project()
    .then(async (ref) => {
      if (ref && !stepTypeOfRunKey(workflow)) await refreshWorkflowUsageOnce(backend, workflow);
      return ref;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

/**
 * The `StrutRun` of a run that has ended, for a caller that needs the NODE
 * and not a fresh projection — the verify pass, whose evidence points at it.
 * The projection in flight when there is one; else the node the graph
 * already holds in a settled state (every top-level run is projected when it
 * ends); else a projection — a kept step run's first, or an older run's.
 */
export async function runRef(backend: GraphBackend, store: RunStore, workflow: string, runId: string): Promise<string | null> {
  const running = projecting.get(backend)?.get(`${workflow}/${runId}`);
  if (running) return running;
  const held = await heldRun(backend, workflow, runId);
  if (held && isTerminalStatus(held.status)) return held.ref;
  return projectRunOnce(backend, store, workflow, runId);
}

/** Resolves once nothing started through `projectRunOnce`,
 *  `projectChatOnce` or `projectProposalOnce`, nor an error's write
 *  (errors.ts), is in flight — for a caller about to pull the graph from
 *  under it (a test's wipe). */
export async function projectionsSettled(backend: GraphBackend): Promise<void> {
  const runs = projecting.get(backend);
  const queues = [chatProjections, proposalProjections, usageRefreshes].map((q) => q.get(backend) as Slots<unknown> | undefined);
  while (runs?.size || queues.some((q) => q?.size))
    await Promise.allSettled([...(runs?.values() ?? []), ...queues.flatMap((q) => [...(q?.values() ?? [])].map((c) => c.tail))]);
  await errorsSettled(backend);
}

/** Resolves once the projections in flight of these runs have — a chat
 *  links only the runs the graph holds, and a run it launched is projected
 *  when it ends, as the turn goes on. */
async function runProjectionsSettled(backend: GraphBackend, runIds: string[]): Promise<void> {
  const runs = projecting.get(backend);
  if (!runs?.size || !runIds.length) return;
  const ids = new Set(runIds);
  await Promise.allSettled([...runs].filter(([key]) => ids.has(key.slice(key.lastIndexOf("/") + 1))).map(([, p]) => p));
}

// ── Chats ─────────────────────────────────────────────────────────────────

/** Plain text of a stored message's content (string, or AI-SDK parts). */
export function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    // Text parts only: a reasoning part carries `text` too, and the model's
    // thinking is not what it said.
    const texts = content
      .map((p) => {
        const part = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
        return (part["type"] === undefined || part["type"] === "text") && typeof part["text"] === "string" ? part["text"] : "";
      })
      .filter(Boolean);
    return texts.length ? texts.join("\n") : undefined;
  }
  return undefined;
}

/** Run ids launched from this transcript: every `run_workflow` tool result
 *  carrying a `runId` (deep search — the tool-result envelope shape varies
 *  by SDK version). */
export function spawnedRunIds(messages: StoredMessage[]): string[] {
  const ids = new Set<string>();
  const findRunId = (v: unknown, depth = 0): string | undefined => {
    if (!v || typeof v !== "object" || depth > 8) return undefined;
    const o = v as Record<string, unknown>;
    if (typeof o["runId"] === "string") return o["runId"];
    for (const x of Object.values(o)) {
      const r = findRunId(x, depth + 1);
      if (r) return r;
    }
    return undefined;
  };
  const walk = (v: unknown, depth = 0): void => {
    if (!v || typeof v !== "object" || depth > 8) return;
    const o = v as Record<string, unknown>;
    if (o["toolName"] === "run_workflow") {
      const id = findRunId(o);
      if (id) ids.add(id);
    }
    for (const x of Object.values(o)) walk(x, depth + 1);
  };
  for (const m of messages) if (m.role === "tool" || m.role === "assistant") walk(m.content);
  return [...ids];
}

/** Project every chat (and its turns) from a `ChatStore` into the graph.
 *  Nothing on a backend that holds no chats (a Ladybug file). */
export async function projectChats(backend: GraphBackend, chatStore: ChatStore): Promise<ProjectReport> {
  const report = emptyReport();
  if (!(await holds(backend, "StrutChat"))) return report;
  for (const meta of await chatStore.listChats()) await writeChat(backend, chatStore, meta, report);
  return report;
}

/** Project ONE chat and its turns. Nothing on a backend that holds no chats,
 *  or for a chat the store does not have. */
export async function projectChat(backend: GraphBackend, chatStore: ChatStore, chatId: string): Promise<ProjectReport> {
  const report = emptyReport();
  if (!(await holds(backend, "StrutChat"))) return report;
  const meta = await chatStore.getMeta(chatId);
  if (meta) await writeChat(backend, chatStore, meta, report);
  return report;
}

const chatProjections = new WeakMap<GraphBackend, Slots<ProjectReport>>();

/**
 * `projectChat`, one at a time per chat: a call while the chat is being
 * projected queues ONE more projection, which every later call joins, so
 * what changed during a projection is in the graph after the next. What
 * createStrut calls at the end of every chat turn.
 */
export function projectChatOnce(backend: GraphBackend, chatStore: ChatStore, chatId: string): Promise<ProjectReport> {
  return oneAtATime(chatProjections, backend, chatId, () => projectChat(backend, chatStore, chatId));
}

async function writeChat(backend: GraphBackend, chatStore: ChatStore, meta: ChatMeta, report: ProjectReport): Promise<void> {
  const { namespace: ns, dialect: d } = backend;
  const messages = await chatStore.loadMessages(meta.id);
  const turns: NodeInput[] = [];
  let turn = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    turn++;
    // The reply is every assistant text up to the next user message: a turn
    // narrates across its steps, and the person reads all of it.
    const next = messages.findIndex((x, j) => j > i && x.role === "user");
    const said = messageText(m.content);
    const answered =
      messages
        .slice(i + 1, next < 0 ? undefined : next)
        .filter((x) => x.role === "assistant")
        .map((x) => messageText(x.content))
        .filter(Boolean)
        .join("\n\n") || undefined;
    turns.push({
      type: "StrutTurn",
      data: compact({
        chat_id: meta.id,
        turn,
        user_text_preview: preview(said),
        assistant_text_preview: preview(answered),
        user_text: wholeText(said),
        assistant_text: wholeText(answered),
        log_ref: `${meta.id}/${turn}`,
        unique_source_id: `strutturn:${meta.id}:${turn}`,
      }),
    });
  }
  const chat: NodeInput = {
    type: "StrutChat",
    data: compact({
      chat_id: meta.id,
      kind: "builder",
      title: meta.title,
      summary: preview(turns[0] ? (turns[0].data["user_text_preview"] as string) : undefined),
      status: meta.status,
      model: meta.model,
      started_at: meta.createdAt,
      last_active_at: meta.updatedAt,
      turn_count: turns.length,
      log_ref: meta.id,
      unique_source_id: `strutchat:${meta.id}`,
    }),
    ...(meta.createdBy ? { created_by: meta.createdBy } : {}),
  };
  const written = await backend.nodes.writeMany([chat, ...turns], "upsert");
  const chatRef = written[0]!.ref_id;
  report.chats++;
  report.turns += turns.length;

  const edges: EdgeInput[] = turns.map((_, i) => ({ edge: "IN_CHAT", source_ref_id: written[1 + i]!.ref_id, target_ref_id: chatRef }));
  const runIds = spawnedRunIds(messages);
  if (runIds.length) {
    await runProjectionsSettled(backend, runIds);
    const rows = await backend.query(
      `MATCH ${d.node("r", "StrutRun", { namespace: "$ns" })} WHERE r.run_id IN $ids RETURN r.ref_id AS ref_id`,
      { ns, ids: runIds },
    );
    for (const r of rows) edges.push({ edge: "SPAWNED", source_ref_id: chatRef, target_ref_id: r["ref_id"] as string });
  }
  if (edges.length) {
    await backend.edges.writeMany(edges);
    report.edges += edges.length;
  }
}

/** Runs first (so chats can link to them), then chats. */
export async function projectAll(
  backend: GraphBackend,
  src: { store: RunStore; chatStore?: ChatStore; workflows: string[]; jobs?: JobReader; conversations?: ConversationReader; proposals?: ProposalReader; people?: PeopleReader },
  opts: Omit<ProjectRunsOptions, "workflows" | "jobs" | "conversations" | "proposals" | "people"> = {},
): Promise<ProjectReport> {
  const a = await projectRuns(backend, src.store, { ...opts, workflows: src.workflows, jobs: src.jobs, conversations: src.conversations, proposals: src.proposals, people: src.people });
  const b = src.chatStore ? await projectChats(backend, src.chatStore) : emptyReport();
  return {
    runs: a.runs + b.runs,
    sessions: a.sessions + b.sessions,
    toolCalls: a.toolCalls + b.toolCalls,
    chats: a.chats + b.chats,
    turns: a.turns + b.turns,
    edges: a.edges + b.edges,
    accessed: a.accessed + b.accessed,
    unresolved: a.unresolved + b.unresolved,
    skipped: a.skipped + b.skipped,
    jobs: a.jobs + b.jobs,
    plans: a.plans + b.plans,
    proposals: a.proposals + b.proposals,
    workflowUsage: a.workflowUsage + b.workflowUsage,
  };
}
