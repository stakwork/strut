import type {
  AppRef,
  Flow,
  HostRef,
  McpServer,
  RunAttachment,
  Step,
  StepContext,
  StepRecords,
  ModelCalls,
  StepRegistry,
  RunEndInfo,
  RunEvent,
  PublicVia,
  RunOrigin,
  RunResult,
  RunSummary,
  StepCounts,
} from "./core.js";
export type { RunEndInfo } from "./core.js";
import type { AuthoringCapability, RunSearchOptions } from "./authoring.js";
import { assertWorkflowEnabled } from "./workspace.js";
import { accessedNodesOf, knowsActor, messagesOf, takeUsage, TRIAL_HELD, type AccessedNode, type ModelUsage, type OnWriteMark, type PreparedJob, type RunTrial, type StartedBy, type WakeMark } from "./core.js";
import { resolveConfig } from "./expr.js";
import { baseType } from "./step-ref.js";
import { registryAt, workspaceAt } from "./branch-versions.js";
import { resolveStep } from "./steps/registry.js";
import { nameInPackageAsync, packagePrefixOf, stepInPackage } from "./package-lookup.js";
import type { RunStore } from "./store.js";
import { MemoryRunStore, countSteps, countUsage, generateRunId, tallyStep, tallyUsage } from "./store.js";
import { addUsage, emptyUsage } from "./pricing.js";
import { executedWorkflowHash } from "./journal.js";
import { RunController, isCancelledError } from "./run-control.js";
import { budgetSpentMessage, type JobsCapability } from "./jobs.js";
import { conceptFilesAsOf, conversationsAsOf, doorsAsOf, jobsAsOf, pastTestRefusal } from "./job-case.js";
import type { ConceptFiles } from "./concept-seed.js";
import type { PeersCapability } from "./peers.js";
import type { RunsCapability } from "./runs.js";
import { graphCutOf, refuseInReplay } from "./graph/cut.js";
import { mcpOrigins } from "./mcp-servers.js";
import { resolveSettings } from "./extensions.js";
import { reachPolicyOf, withinReach } from "./reach.js";
import { appSessionId, hostSessionId, peerSessionId, publicSessionId, type SessionsCapability } from "./session-store.js";
import { bindGraph } from "./graph-writes.js";
import { bindNodeFiles } from "./node-files.js";
import { bindBranch, branchOfServices, overridesOn, type BranchesCapability } from "./branches.js";
import { withCut, withEval } from "./graph/scope.js";
import type { GraphBackend } from "./graph/backend.js";
import type { ConversationsCapability } from "./conversations.js";
import type { KnowledgeCapability } from "./knowledge.js";
import { outputTooBig } from "./output-cap.js";
import { guardEscapes } from "./escaped-errors.js";
import { shellCapability } from "./capabilities.js";
import type { RunSandbox, SandboxFor, StartProgram } from "./shell.js";
import { ParkedError, cancelWithParked, isParkedError, mergeParked, parkPrefix, parkTargets, type ParkingCapability } from "./park.js";

type JobsRecordRun = JobsCapability["recordRun"];
/** The bag's jobs capability, or undefined on a bag with none. */
const jobsOf = (services: unknown): Partial<JobsCapability> | undefined =>
  services && typeof services === "object" ? ((services as { jobs?: Partial<JobsCapability> }).jobs ?? undefined) : undefined;

// ── Runner ─────────────────────────────────────────────────────────────────

/**
 * Workspace interface for loading subflows by reference.
 * The real WorkspaceManager satisfies this; tests can stub it.
 */
export interface SubflowResolver {
  getWorkflow(name: string): Promise<Flow>;
  getWorkflowVersion(name: string, version: string): Promise<Flow>;
}

export interface RunOptions<TServices = unknown> {
  runId?: string;
  store?: RunStore;
  /** Called for every event as it happens (for SSE streaming). */
  onEvent?: (event: RunEvent) => void | Promise<void>;
  /** Resolves subflow references to Flow objects. Required if any step uses `subflow`. */
  workspace?: SubflowResolver;
  /** Consumer-defined capabilities bag exposed to every step via
   *  `ctx.services`. Use this to inject environment-specific
   *  implementations (Neo4j vs in-memory store, real vs fake LLM, …)
   *  without changing the workflow or registry. Defaults to `{}`. */
  services?: TServices;
  /** Per-run overrides for the workflow's `params` knobs. Shallow-merged
   *  over `flow.params` defaults, so a trial typically sets just one key
   *  (e.g. `{ systemPrompt: "..." }`). Only applies to the top-level flow;
   *  subflows use their own `params` defaults. Exposed to step configs via
   *  `{{ params.* }}`. */
  params?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  /** Per-run overrides keyed by workflow name, applied at EVERY level of the
   *  execution tree (entry flow + nested subflows), unlike `params` which only
   *  reaches the entry flow. Use this to tune a knob that lives in a subflow
   *  (e.g. a prompt in `process-change` invoked two levels down). For each
   *  flow, `paramOverrides[flow.name]` is shallow-merged over that flow's
   *  `params` defaults. Precedence: step `.default()` < flow `params` default
   *  < `paramOverrides[name]` < (entry only) `params`. */
  paramOverrides?: Record<string, Record<string, unknown>>;
  /** Cooperative run control (RUN_CONTROL_SPEC §2.2). Registered at the
   *  launch site; the runner awaits `checkpoint()` at every boundary (between
   *  DAG steps, loop/foreach iterations, retry attempts) and exposes a
   *  unit-scoped view to steps as `ctx.control`. Absent → uncontrolled run
   *  (unit tests, bare embedders), zero overhead. */
  controller?: RunController;
  /** Resume journal (RUN_CONTROL_SPEC §5): completed step outputs keyed by
   *  event path. A step whose path is journaled REPLAYS its output (emitting
   *  `step.replayed`) instead of executing; the first path not in the journal
   *  executes live and everything downstream follows. */
  journal?: Record<string, unknown>;
  /** True when this invocation CONTINUES an interrupted run (§5.2): emits a
   *  `run.resumed` marker instead of a fresh `run.start`, appending to the
   *  same log under the same runId. */
  resume?: boolean;
  /** A resume onto another version (§5.4): the top-level steps that re-run
   *  because they changed — recorded on `run.resumed` as `changed`. */
  resumeChanged?: string[];
  /** Content hash of the workflow version being run, recorded on `run.start`
   *  (and on `run.resumed`) so resume can refuse to replay a journal into a
   *  different DAG (§5). */
  workflowHash?: string;
  /** Active content hash of every workspace step the flow can execute
   *  (`stepHashesFor`), recorded on `run.start` / `run.resumed`. */
  stepHashes?: Record<string, string>;
  /** Cassette mode this run executes under — recorded on `run.start`. */
  cassette?: "record" | "replay";
  /** `"verify"` when the verify pass launches this run (a check);
   *  `"schedule"` when an automation does; `"peer"` when another strut does
   *  over HTTP. Recorded on `run.start`. */
  origin?: RunOrigin;
  /** With `origin: "peer"`: launched by a PERSON's credential (scope
   *  `peer:person`, plans/chained-orchestrators.md §2), so `actor` is the
   *  credential's own and the run may open that actor's sessions
   *  (`bindPeer`). Recorded on `run.start`. */
  peerPerson?: boolean;
  /** With `origin: "host"`: the host that launched it (plans/jamie-in-tribes.md
   *  §5.1). Its sessions open under `host/<host>/` (`bindHost`). Recorded on
   *  `run.start`. */
  host?: string;
  /** Launched by a WORKFLOW key (src/workflow-keys.ts): the key's id.
   *  Recorded on `run.start`, what lets that key read the run back. */
  workflowKey?: string;
  /** The automation firing this run — recorded on `run.start` and on the
   *  summary (see `RunSummary.automation`), handed to every step as
   *  `ctx.automation`. The scheduler's launch is the one site that sets it. */
  automation?: { id: string };
  /** A package's `on:` started this run (`OnWriteMark`, src/packages/on.ts):
   *  recorded on `run.start`, read back by a resume, and handed to the run's
   *  graph view, so its writes fire no entry of its own package and none
   *  past the chain's end. strut's dispatch is the one site that sets it. */
  onWrite?: OnWriteMark;
  /** Recorded on a check run's `run.start` (see `RunEvent.verify`). */
  verify?: NonNullable<RunEvent["verify"]>;
  /** The run is the AI's whatever its workflow (src/reach.ts): the meta
   *  surface's single-step runs, whose config a model wrote. */
  aiAuthored?: boolean;
  /** Who launched the run and who pays for it (plans/mothership-cost-control.md
   *  §2). Recorded on `run.start` and the summary, handed to every step as
   *  `ctx.actor` / `ctx.principal`. The launcher resolves them; the runner
   *  only carries them. */
  actor?: string;
  principal?: string;
  /** The job the run is launched under (plans/jobs.md §1). Recorded on
   *  `run.start` and the summary, handed to every step as `ctx.job` and to
   *  templates as `$job`, and — through `services.jobs.recordRun`, when the
   *  bag has it — as one line on the job's record (plans/job-index.md §1),
   *  with `title`, the launch's name for the job. A resume records nothing:
   *  the run is already on the list, and neither does a run with
   *  `offJobList`. */
  job?: string;
  /** Not a line on its job's record: a single-step run (`runSingleStep`),
   *  whose log stays in memory, so the line would name a run nobody can
   *  open. It still runs under the job. */
  offJobList?: boolean;
  /** The root flow's step configs are DATA, never templates: nothing in
   *  them is evaluated. A page's single-step call with no `input`
   *  (src/apps/tools.ts), so a message holding `{{ last }}` reaches the step
   *  as text. A subflow's own steps are templates as ever. */
  literalConfig?: boolean;
  /** The job whose BUDGET the run spends (`StepContext.budgetJob`), when
   *  not `job`: a trial's sample a job's run started spends that job's
   *  (src/trials.ts). Defaults to `job`. Children inherit it, `run.start`
   *  records it when it differs, and the runner refuses a new run and
   *  writes the run's cost by it. */
  budgetJob?: string;
  title?: string;
  /** The Concept BRANCH the run is on (src/branches.ts, ruling 10): a
   *  launch-level field beside `job`, recorded on `run.start` and the
   *  summary, handed to every step as `ctx.branch`, read back by a resume.
   *  Its Concepts are the branch's, the rest of the graph live (`bindBranch`),
   *  and so are the workflows and steps it names a version of, the run's own
   *  aside: that one is loaded by whoever launches (src/branch-versions.ts).
   *  A run launched with a bag already on a branch (a step's `ctx.services`)
   *  is on that one, and may name no other. It must exist
   *  (`services.branches`), or the run fails at its start. */
  branch?: string;
  /** The run is a TRIAL (`RunTrial`, src/core.ts): a launch-level field
   *  beside `branch`, recorded on `run.start` and the summary, handed to
   *  every step as `ctx.trial`, read back by a resume. */
  trial?: RunTrial;
  /** Started from a test: `ctx.test`, where the run's own origin does not
   *  say it (`exec`). Nothing records it. */
  test?: true;
  /** Started by a run whose actor this strut does not know: `ctx.unknownActor`,
   *  where the run's own origin does not say it. Recorded on `run.start`,
   *  read back by a resume. */
  unknownActor?: true;
  /** A job run: the TURN that started it (`RunEvent.startedBy`) — recorded
   *  on `run.start` and on the job's record; the job launcher is the one
   *  site that sets it. */
  startedBy?: StartedBy;
  /** The conversation a host's launch named (`POST …/run { conversation }`):
   *  recorded on `run.start` (`RunEvent.conversation`). */
  conversation?: string;
  /** Container mode: other jobs whose folders the run's sandbox mounts
   *  read-only (`SandboxFor`'s `reads`), the jobs the conversation this run
   *  is a turn of started (plans/agent-containers.md §2.3). strut's launch is
   *  the one site that sets it, from the conversation's record; nothing
   *  records it, and a run this one starts does not get it. */
  readJobs?: string[];
  /** The host asked for strut's wake on this conversation (`POST …/run
   *  { wake: true }`): recorded on `run.start` (`RunEvent.wakeAsked`). */
  wakeAsked?: boolean;
  /** The conversation a person's turn continues (plans/jamie-app.md §2.2):
   *  a session not under the person's own id that the launcher let them
   *  open as it is — a person token's run (`peerPerson`) or a first-party
   *  page's (`app.firstParty`). Recorded on `run.start`
   *  (`RunEvent.continues`), read by `bindPeer` / `bindApp`. */
  continues?: string;
  /** A WAKE turn (src/wake.ts): the job run(s) it woke on — recorded on
   *  `run.start`, handed to every step as `ctx.wake`. strut's wake is the
   *  one site that sets it. */
  wake?: WakeMark;
  /** A PREPARED turn (plans/package-seams.md §7): the job a conversation
   *  workflow starts with no model — recorded on `run.start`, handed to
   *  templates as `$prepared` (undefined on every other run). A launch-level
   *  field, never in `input`: `conversation/start` is the one site that sets
   *  it, so no host's launch has one. */
  prepared?: PreparedJob;
  /** The APP the run works for (plans/apps.md §5): set by `run/launch`
   *  under `ctx.app` alone — recorded on `run.start` and the summary,
   *  handed to every step as `ctx.app`, read back by a resume like `job`.
   *  Nothing a launch body sends can set it. */
  app?: AppRef;
  /** The run was started from inside another, through that run's
   *  `services.authoring` (meta/run-step, meta/run-workflow: `RunCaller`):
   *  handed to every step as `ctx.nested`, so it is never a page's own call
   *  (`pageCall`), whatever app it carries. Nothing records it. */
  nested?: boolean;
  /** A HOST's call of an app's tool (plans/people-and-hosts.md §3): handed
   *  to every step as `ctx.host`. The host's door (`runSingleStep { host }`)
   *  is the one site that sets it; nothing records it. */
  hostCall?: HostRef;
  /** The package the run's own steps look a bare name up in first
   *  (src/package-lookup.ts) — the workflow's prefix when not given; a
   *  single-step run for an app passes the app's (`runSingleStep`). */
  package?: string;
  /** The launch asked for the result to be posted to a host (`POST …/run
   *  { callback }`). The runner records the URL's ORIGIN on `run.start` / `run.resumed` and
   *  nothing more; the launcher keeps the URL and does the posting. A ROOM
   *  callback (`{ room: true }`, src/rooms.ts) is recorded as that. */
  callback?: { origin: string } | { room: true };
  /** The caller's MCP servers (`POST …/run { mcp }`, src/mcp-servers.ts),
   *  credentials included: handed to every step as `ctx.mcp`, recorded on
   *  `run.start` / `run.resumed` by name and origin only. The launcher keeps
   *  the entries for a resume (`RunStore.setRunMcp`). */
  mcp?: McpServer[];
  /** The files the launch attached, already saved under the run's
   *  artifacts by the launcher: handed to every step as `ctx.attachments`,
   *  recorded on `run.start` (no bytes), read back by a resume. */
  attachments?: RunAttachment[];
  /** The run's own cost cap in dollars, below its workflow's: a PUBLIC
   *  run's (plans/paid-runs.md §7), the smallest of the item's per-run cap,
   *  the workflow's and what is left of its daily cap. Recorded on
   *  `run.start`, handed to every step as `ctx.maxCostUsd`, and from there
   *  to `llmAuth` (`stepAuth`). */
  maxCostUsd?: number;
  /** A priced public run's credit token id (plans/paid-runs.md §6):
   *  recorded on `run.start`; its sessions open under `public/<token id>/`. */
  credit?: string;
  /** A public run a visitor's app page launched: the visit's hash
   *  (plans/paid-runs.md §10), on `run.start` and the summary. */
  visitor?: string;
  /** How a public run came in (`PublicVia`), on both too. */
  via?: PublicVia;
  /** Why this run may not PARK (src/park.ts): `ctx.park` fails the step
   *  with it instead. A single-step run passes one (`runSingleStep`): it
   *  has nothing to resume. */
  noPark?: string;
  /** With `resume`: the resume is a WAKE (src/park.ts) — recorded on
   *  `run.resumed` as `woken: true`, which the crash-loop guard does not
   *  count. */
  woken?: boolean;
  /** With `resume`: boot resumed it after a clean stop — recorded on
   *  `run.resumed` as `planned: true`, which the crash-loop guard does not
   *  count. */
  planned?: boolean;
}

/** Sentinel returned by steps that were skipped because their `when` didn't match. */
const SKIP = Symbol("strut.skip");

function isSkipped(v: unknown): boolean {
  return v === SKIP;
}

/** What a step's output markers put on its `step.end`, the output itself
 *  staying slim: the model session (`withMessages`) as `messages`, the
 *  graph nodes the step touched (`withAccessedNodes`) as `nodes` — the same
 *  field an agent's tool call carries, so a graph step reads the same in the
 *  log whether the workflow ran it or an agent called it — and what its
 *  model calls spent (`withUsage`, taken off the output so a container
 *  handing the same object on never reports it twice). */
function markersOf(output: unknown): { messages?: unknown[]; nodes?: AccessedNode[] } & Partial<ModelUsage> {
  const messages = messagesOf(output);
  const nodes = accessedNodesOf(output);
  return { ...(messages ? { messages } : {}), ...(nodes ? { nodes } : {}), ...takeUsage(output) };
}

/** Two spends as one, as a step's event carries them (`takeUsage`): what
 *  earlier attempts spent before they failed, and what this one did. */
function addSpend(a: Partial<ModelUsage> | undefined, b: Partial<ModelUsage>): Partial<ModelUsage> {
  if (!a) return b;
  return {
    modelCalls: (a.modelCalls ?? 0) + (b.modelCalls ?? 0),
    ...(a.usage || b.usage ? { usage: addUsage(a.usage ?? emptyUsage(), b.usage ?? emptyUsage()) } : {}),
    cost: (a.cost ?? 0) + (b.cost ?? 0),
  };
}

/** Flatten an Error's `cause` chain into one readable string (`""` when there
 *  is none). Transport failures hide their real diagnosis down this chain —
 *  the thrown message is a bare "terminated" while the socket-level reason
 *  sits on the cause — so an onError step that only sees `message` is blind to
 *  why it failed. Cycle-safe and depth-capped: causes are arbitrary values. */
function causeChain(err: Error): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let c: unknown = (err as { cause?: unknown }).cause;
  while (c && !seen.has(c) && parts.length < 5) {
    seen.add(c);
    const e = c as { message?: unknown; code?: unknown; cause?: unknown };
    const code = e.code ? `${String(e.code)}: ` : "";
    parts.push(`${code}${String(e.message ?? c)}`);
    c = e.cause;
  }
  return parts.join(" <- ");
}

/** The run's view of the services bag: `secrets`, `llm` (the grants it
 *  bills, src/llm.ts), `remote`, `peers` and `taskTypes` bound to the principal when the
 *  capability supports it (`forPrincipal`), else the bag itself. */
export function bindPrincipal<TServices>(services: TServices, principal: string | undefined, budgetJob?: string): TServices {
  if (!principal || services == null || typeof services !== "object") return services;
  const view: Record<string, unknown> = { ...(services as object) };
  let bound = false;
  // `remote`: a launch's `signIn` signs in at a seller as this person (src/remote.ts).
  // `peers`: this person's own token for a peer, else the box's (src/peers.ts).
  for (const name of ["secrets", "llm", "remote", "peers"]) {
    const cap = view[name] as { forPrincipal?: (p: string, budgetJob?: string) => unknown } | undefined;
    if (typeof cap?.forPrincipal !== "function") continue;
    // A grant made in a run that spends a job's budget is held to it (src/mothership.ts).
    view[name] = name === "llm" && budgetJob ? cap.forPrincipal(principal, budgetJob) : cap.forPrincipal(principal);
    bound = true;
  }
  return bound ? (view as TServices) : services;
}

/** A PEER's run opens its sessions under `PEER_NAMESPACE` (plans/federation.md
 *  §3): a session id a peer names — explore's `input.session` — is never a
 *  local thread, the way its `job` is never a local job (createStrut). One
 *  exception: a run a PERSON's credential launched (`person`, its actor)
 *  opens that person's own ids as they are (`peerSessionId`). A per-run
 *  view like `bindPrincipal`'s; the consumer's bag is not mutated. */
function bindPeer<TServices>(services: TServices, origin: RunOrigin | undefined, person?: string, continues?: string): TServices {
  if (origin !== "peer" || services == null || typeof services !== "object") return services;
  const sessions = (services as { sessions?: SessionsCapability }).sessions;
  if (typeof sessions?.open !== "function") return services;
  const view: SessionsCapability = {
    open: (id, holder) => sessions.open(peerSessionId(id, person, continues), holder),
    holder: (id) => sessions.holder(peerSessionId(id, person, continues)),
    turns: (id) => sessions.turns(peerSessionId(id, person, continues)),
  };
  return { ...(services as object), sessions: view } as TServices;
}

/** A HOST's run opens its sessions under `host/<host>/` (`hostSessionId`):
 *  the conversation it was launched on is there already, and a session id a
 *  workflow makes of the host's input never opens a person's own thread. A
 *  per-run view like `bindPeer`'s. */
function bindHost<TServices>(services: TServices, origin: RunOrigin | undefined, host: string | undefined): TServices {
  if (origin !== "host" || !host || services == null || typeof services !== "object") return services;
  const sessions = (services as { sessions?: SessionsCapability }).sessions;
  if (typeof sessions?.open !== "function") return services;
  const view: SessionsCapability = {
    open: (id, holder) => sessions.open(hostSessionId(id, host), holder),
    holder: (id) => sessions.holder(hostSessionId(id, host)),
    turns: (id) => sessions.turns(hostSessionId(id, host)),
  };
  return { ...(services as object), sessions: view } as TServices;
}

/** A run an APP launched opens its sessions under the app and its viewer
 *  (`appSessionId`): the assistant's thread for a page is that viewer's in
 *  that app, never a conversation a page names. A per-run view like
 *  `bindPeer`'s. */
function bindApp<TServices>(services: TServices, app: AppRef | undefined, actor?: string, job?: string, continues?: string): TServices {
  if (!app || services == null || typeof services !== "object") return services;
  const sessions = (services as { sessions?: SessionsCapability }).sessions;
  if (typeof sessions?.open !== "function") return services;
  const view: SessionsCapability = {
    open: (id, holder) => sessions.open(appSessionId(id, app.name, actor, job, app.firstParty, continues), holder),
    holder: (id) => sessions.holder(appSessionId(id, app.name, actor, job, app.firstParty, continues)),
    turns: (id) => sessions.turns(appSessionId(id, app.name, actor, job, app.firstParty, continues)),
  };
  return { ...(services as object), sessions: view } as TServices;
}

/** A PUBLIC run (plans/paid-runs.md §6) opens every session under
 *  `public/<runId>/`, or a priced run's under `public/<token id>/`
 *  (`publicSessionId`): a name a stranger chooses is never a local thread,
 *  nor another caller's. The twin of `bindPeer`, with no exception: a
 *  stranger owns no thread here. Nor a grant (`llm`): what a machine outside
 *  strut spends is outside the run's own cap. */
function bindPublic<TServices>(services: TServices, origin: RunOrigin | undefined, scope: string): TServices {
  if (origin !== "public" || services == null || typeof services !== "object") return services;
  const { llm: _grants, ...bag } = services as Record<string, unknown>;
  const sessions = (bag as { sessions?: SessionsCapability }).sessions;
  if (typeof sessions?.open !== "function") return bag as TServices;
  const view: SessionsCapability = {
    open: (id, holder) => sessions.open(publicSessionId(id, scope), holder),
    holder: (id) => sessions.holder(publicSessionId(id, scope)),
    turns: (id) => sessions.turns(publicSessionId(id, scope)),
  };
  return { ...bag, sessions: view } as TServices;
}

/** What a run started from inside this one carries of it: the launch fields
 *  this run's views of the bag are made of (`bindPublic`, `bindHost`,
 *  `bindPeer`, `bindApp`), its app (`ctx.app`, its reader of the graph) and
 *  its cost cap, and that it is a test's or an unknown person's. Not where it starts programs: in container mode the child
 *  gets a sandbox of its own from the bag's rule (`services.sandboxFor`), on
 *  the same job and person (plans/agent-containers.md §1, Decided 16 and
 *  20). A check's origin (`verify`) or a schedule's bounds nothing, so
 *  neither is carried. */
export type RunCaller = Pick<RunOptions, "origin" | "peerPerson" | "host" | "continues" | "credit" | "maxCostUsd" | "app" | "test" | "unknownActor">;

/** Is the run a test's (`StepContext.test`), and is its actor unknown here? */
const testRun = (opts: RunOptions | undefined): boolean => !!opts && (opts.test === true || !!opts.trial || opts.origin === "verify");
const unknownActor = (opts: RunOptions | undefined): boolean => !!opts && !knowsActor(opts);

const CARRIED_ORIGINS: ReadonlySet<RunOrigin> = new Set<RunOrigin>(["peer", "host", "public", "app"]);

function callerOf(opts: RunOptions | undefined): RunCaller {
  const origin = opts?.origin && CARRIED_ORIGINS.has(opts.origin) ? opts.origin : undefined;
  return {
    ...(origin ? { origin } : {}),
    ...(origin === "peer" && opts?.peerPerson ? { peerPerson: true } : {}),
    ...(origin === "host" && opts?.host ? { host: opts.host } : {}),
    ...(origin === "public" && opts?.credit ? { credit: opts.credit } : {}),
    ...(opts?.continues ? { continues: opts.continues } : {}),
    ...(opts?.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
    ...(opts?.app ? { app: opts.app } : {}),
    ...(testRun(opts) ? { test: true as const } : {}),
    ...(unknownActor(opts) ? { unknownActor: true as const } : {}),
  };
}

/** A run with its own `startProgram` (its sandbox's) gets a `shell` built
 *  over it, whatever shell the bag holds: `exec`, git and every other step
 *  that shells out start their programs the run's way. A per-run view like
 *  `bindPeer`'s; the consumer's bag is not mutated. */
function bindProgram<TServices>(services: TServices, start: StartProgram | undefined): TServices {
  if (!start || services == null || typeof services !== "object") return services;
  return { ...(services as object), shell: shellCapability(start) } as TServices;
}

/** A run this one starts — a step through meta/run-step, a workflow through
 *  meta/run-workflow — is started through its `authoring`, which hands it
 *  this run's `RunCaller`: its sessions open where this run's do and it
 *  works for this run's app, so it gets what this run's own tool call gets,
 *  never more. Set here, over whatever a step sends. A per-run view like
 *  `bindPeer`'s. */
function bindAuthoring<TServices>(services: TServices, caller: RunCaller): TServices {
  if (services == null || typeof services !== "object") return services;
  const authoring = (services as { authoring?: AuthoringCapability }).authoring;
  if (typeof authoring?.runStep !== "function" || typeof authoring.runWorkflow !== "function") return services;
  const view: AuthoringCapability = {
    ...authoring,
    runStep: (type, args) => authoring.runStep(type, { ...args, caller }),
    runWorkflow: (name, input, params, version, opts) => authoring.runWorkflow(name, input, params, version, { ...opts, caller }),
  };
  return { ...(services as object), authoring: view } as TServices;
}

/** Did the AI write the version of `workflow` that runs (`which`, else the
 *  active one), on a strut with `builder.reach` (src/reach.ts)? A record
 *  that cannot be read counts as the AI's. */
async function aiAuthored(services: unknown, workflow: string, which?: { version?: string; hash?: string }): Promise<boolean> {
  const policy = reachPolicyOf(services);
  if (!policy) return false;
  return policy.aiWorkflow(workflow, which).catch(() => true);
}

/** Everything the execution tree threads through unchanged — bundled so the
 *  recursive executors don't each grow another positional parameter. */
interface Exec {
  registry: StepRegistry;
  runId: string;
  /** The run's workflow — the root flow's name, the same in every frame
   *  (`StepContext.workflow`). */
  workflow: string;
  /** The package of THIS frame's workflow: where a bare name is looked up
   *  first (`StepContext.package`, src/package-lookup.ts). A subflow's frame
   *  takes its own workflow's. */
  package?: string;
  /** THIS frame's workflow and whether it is sealed (`StepContext.frame`). */
  frame: { workflow: string; sealed?: boolean };
  emit: EmitFn;
  workspace: SubflowResolver | undefined;
  services: unknown;
  paramOverrides?: Record<string, Record<string, unknown>>;
  settings?: Record<string, unknown>;
  controller?: RunController;
  journal?: Record<string, unknown>;
  /** A step's own records at `path` (`StepContext.records`), when the store keeps them. */
  records?: (path: string) => StepRecords;
  /** Where the run keeps its model calls (`StepContext.calls`): its trial asked, and the store keeps them. */
  calls?: ModelCalls;
  actor?: string;
  principal?: string;
  /** How the run starts a program (`StepContext.startProgram`). */
  startProgram?: StartProgram;
  /** The run's sandbox (`StepContext.sandbox`), in container mode. */
  sandbox?: { folders: readonly string[]; sockets: string };
  job?: string;
  /** The job whose budget the run spends (`StepContext.budgetJob`). */
  budgetJob?: string;
  /** The run's Concept branch (`StepContext.branch`). */
  branch?: string;
  /** The run is a trial (`StepContext.trial`). */
  trial?: RunTrial;
  /** `StepContext.test`, `StepContext.unknownActor`. */
  test?: true;
  unknownActor?: true;
  app?: AppRef;
  /** Started from inside another run (`RunOptions.nested`). */
  nested?: true;
  hostCall?: HostRef;
  automation?: { id: string };
  wake?: WakeMark;
  /** A prepared turn's job (`RunOptions.prepared`): templates' `$prepared`. */
  prepared?: PreparedJob;
  mcp?: McpServer[];
  attachments?: RunAttachment[];
  /** The run's own cost cap (`RunOptions.maxCostUsd`). */
  maxCostUsd?: number;
  /** This frame is a workflow the AI published, or runs under one
   *  (`StepContext.aiAuthored`, src/reach.ts). */
  aiAuthored?: boolean;
  /** This frame's step configs are data (`RunOptions.literalConfig`): the
   *  root frame's alone, never a subflow's. */
  literalConfig?: boolean;
  /** Run-scoped disposers registered through `ctx.onRunEnd` — ONE list per
   *  run, shared by every frame (subflow, loop body, an agent's tool-call
   *  steps), drained newest-first in `runWorkflow`'s `finally`. */
  disposers: Array<(info: RunEndInfo) => unknown>;
  /** `ctx.park` for every step of the run (src/park.ts). */
  park: (on: string) => never;
  /** Why `park` would refuse a target of a prefix (`ctx.parkRefusal`). */
  parkRefusal: (prefix: string) => string | undefined;
}

/** Why `ctx.park(on)` would fail the step in one run, or undefined when
 *  something here can wake the run: a park nobody could wake would leave
 *  the run waiting for good. */
function parkRefusalFor(services: unknown, opts: Pick<RunOptions, "noPark" | "origin"> | undefined): (on: string) => string | undefined {
  return (on: string) => {
    const parking = (services as { parking?: ParkingCapability } | null | undefined)?.parking;
    return parkPrefix(on) === null
      ? `"${String(on).slice(0, 80)}" is not a park target (<prefix>:<id>, the prefix lowercase letters)`
      : opts?.noPark
        ? opts.noPark
        : // A run anyone may start never waits: nobody is there to come back to it.
          opts?.origin === "public"
          ? "a run anyone may start (a public run) cannot wait"
          : !parking
            ? "nothing on this server wakes a parked run"
            : !parking.accepts(on)
              ? `nothing on this server wakes a run parked on "${on}" (no source for "${parkPrefix(on)}")`
              : undefined;
  };
}


/** A trial schedules nothing (`RunTrial`, src/trials.ts): an automation's
 *  fires are runs of their own, outside it. And a run that is part of an
 *  eval — a trial's (the solver), or a run of a job that runs trials (the
 *  trials capability's `isEvalJob`, asked at each query) — reads its graph
 *  with raw queries off (graph/scope.ts `withEval`). The consumer's bag is
 *  never mutated. What else a trial holds (a job, a proposal, a run on
 *  another strut) its steps hold themselves, from `ctx.trial`. */
function bindTrial<TServices>(services: TServices, trial: RunTrial | undefined, job: string | undefined, store: RunStore): TServices {
  if (services == null || typeof services !== "object") return services;
  const bag = services as { automations?: { api?: Record<string, unknown> }; graph?: GraphBackend; trials?: { isEvalJob?(job: string): boolean }; jobs?: JobsCapability; conversations?: ConversationsCapability; knowledge?: KnowledgeCapability; graphChanges?: object; history?: object; conceptFiles?: ConceptFiles; runs?: RunsCapability; peers?: PeersCapability };
  const trials = bag.trials;
  const evalRun = trial ? () => true : job && typeof trials?.isEvalJob === "function" ? () => trials.isEvalJob!(job) : undefined;
  if (!trial && !evalRun) return services;
  const out: Record<string, unknown> = { ...(services as object) };
  if (evalRun && bag.graph) out["graph"] = withEval(bag.graph, evalRun);
  // A past job's case sees the server as it was at the cut: the graph and
  // the Knowledge door (src/graph/cut.ts), the pages strut ships, the jobs,
  // with this run's own, the runs, with its sample's (src/runs.ts `runSeen`),
  // and the conversations (src/job-case.ts). What reads the graph's past or
  // its writes beside those, or another strut, is off.
  const cut = graphCutOf(trial);
  // Which sample asks: every list of runs leaves a trial's out but for that
  // sample's own (src/runs.ts `leftOutTrial`), which its later turns read back.
  const asks = trial ? { trial, ...(job ? { trialJob: job } : {}) } : undefined;
  // Each of the runs capability's methods is asked `(what, by)`.
  const runsAsked = (runs: RunsCapability, by: object) =>
    Object.fromEntries(
      Object.entries(runs as unknown as Record<string, (q: unknown, by?: object) => unknown>).map(([k, f]) => [k, typeof f === "function" ? (q: unknown, given?: object) => f(q, { ...given, ...by }) : f]),
    );
  if (trial?.cut && cut && asks) {
    if (bag.graph) out["graph"] = withCut(out["graph"] as GraphBackend, cut);
    if (bag.knowledge) out["knowledge"] = bag.knowledge.asOf?.(cut);
    if (bag.graph && bag.conceptFiles) out["conceptFiles"] = conceptFilesAsOf(bag.conceptFiles, bag.graph, cut);
    if (bag.jobs) out["jobs"] = jobsAsOf(bag.jobs, trial.cut, job);
    // Its own sample's runs are told by the case and the job.
    // Nor does it write to the server or publish on it (`withCut` holds the graph's own writes).
    Object.assign(out, doorsAsOf(services, asks, store));
    if (bag.runs) out["runs"] = runsAsked(bag.runs, asks);
    if (bag.conversations) out["conversations"] = conversationsAsOf(bag.conversations, trial.cut);
    const off = (what: string, instead = "read the graph with graph/graph-search, graph/graph-get, graph/graph-neighbors or graph/find") => async () => {
      throw new Error(pastTestRefusal(what, instead));
    };
    if (bag.peers) out["peers"] = { ...bag.peers, fetch: off("reading another strut (`peer`)", "read this one, without `peer`") };
    if (bag.graphChanges) out["graphChanges"] = { ...bag.graphChanges, read: off("graph/changes") };
    if (bag.history) out["history"] = { ...bag.history, settle: off("history/read"), sync: off("history/read"), git: off("history/read") };
  } else if (asks) {
    if (bag.runs) out["runs"] = runsAsked(bag.runs, asks);
    const authoring = (services as { authoring?: AuthoringCapability }).authoring;
    if (authoring) {
      out["authoring"] = {
        ...authoring,
        listRuns: (name: string, limit?: number, _by?: unknown, trials?: boolean) => authoring.listRuns(name, limit, asks, trials),
        searchRuns: (name: string, pattern: string, opts?: RunSearchOptions) => authoring.searchRuns(name, pattern, opts, asks),
      } satisfies AuthoringCapability;
    }
  }
  const automations = bag.automations;
  if (trial && automations?.api) {
    const refuse = async () => {
      throw new Error(`${TRIAL_HELD} — nothing was scheduled`);
    };
    out["automations"] = { ...automations, api: { ...automations.api, create: refuse, update: refuse, fire: refuse } };
  }
  return out as TServices;
}
/** `ctx.park` for one run: a `ParkedError` when something here can wake
 *  the run, else an ordinary error that fails the step. */
function parkFor(refusal: (on: string) => string | undefined): (on: string) => never {
  return (on: string): never => {
    const refused = refusal(on);
    if (refused) throw new Error(`park_refused: ${refused}`);
    throw new ParkedError([on]);
  };
}

export async function runWorkflow<TServices = unknown>(
  workflow: Flow,
  input: unknown,
  registry: StepRegistry,
  opts?: RunOptions<TServices>,
): Promise<RunResult> {
  const runId = opts?.runId ?? generateRunId();
  const store = opts?.store ?? new MemoryRunStore();
  try {
    return await executeRun(workflow, input, registry, { ...opts, runId, store });
  } catch (err) {
    // The runner turns a run's own failures into its `run.error`; a throw
    // that gets here came from past that — a store write, a hook — and would
    // leave a log with no end, listed as stale. Recorded as the error it is.
    await settleUnfinishedRun(store, workflow.name, runId, err);
    throw err;
  }
}

const isTerminal = (e: RunEvent) => e.type === "run.end" || e.type === "run.error" || e.type === "run.cancelled";

/** The summary a run's log says it ended with, for a run whose process
 *  never wrote one: `status` is the end's (its `run.end` output, its
 *  `run.error` error), the stamps are `run.start`'s, the version the one it
 *  finished on. */
export function summaryFromLog(
  workflow: string,
  runId: string,
  events: RunEvent[],
  status: "success" | "error" | "cancelled",
): RunSummary {
  const start = events.find((e) => e.type === "run.start");
  const last = events[events.length - 1]!;
  const startedAt = start?.ts ?? events[0]!.ts;
  const finishedAt = isTerminal(last) ? last.ts : new Date().toISOString();
  const totals = countUsage(events);
  const workflowHash = executedWorkflowHash(events);
  return {
    runId,
    workflow,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
    status,
    input: start?.input,
    ...(status === "success" && last.output !== undefined ? { output: last.output } : {}),
    ...(status === "error" && last.error ? { error: last.error } : {}),
    // The stamps the runner's own summary carries: the scheduler's cursor,
    // the job index and the run lists read them.
    ...(start?.automation ? { automation: start.automation } : {}),
    ...(start?.actor ? { actor: start.actor } : {}),
    ...(start?.principal ? { principal: start.principal } : {}),
    ...(start?.job ? { job: start.job } : {}),
    ...(start?.branch ? { branch: start.branch } : {}),
    ...(start?.trial ? { trial: start.trial } : {}),
    ...(start?.origin ? { origin: start.origin } : {}),
    ...(start?.app ? { app: start.app } : {}),
    ...(start?.visitor ? { visitor: start.visitor } : {}),
    ...(start?.via ? { via: start.via } : {}),
    ...(workflowHash ? { workflowHash } : {}),
    stepCounts: countSteps(events),
    ...(totals.modelCalls || totals.cost ? { totals } : {}),
  };
}

/** A run that will not end by itself — its runner threw past its own
 *  handling, or its launch failed before the runner wrote anything for a
 *  resume — gets the end its log is missing: a `run.error` with `err`
 *  unless the log already ends, then the summary. Nothing when the run has
 *  no `run.start` (nothing was ever written) or a summary. Best effort: it
 *  logs, never throws. */
export async function settleUnfinishedRun(store: RunStore, workflow: string, runId: string, err: unknown): Promise<void> {
  try {
    if (await store.getRunSummary(workflow, runId)) return;
    const events = await store.getRunEvents(workflow, runId);
    if (!events.some((e) => e.type === "run.start")) return;
    let last = events[events.length - 1]!;
    if (!isTerminal(last)) {
      last = {
        ts: new Date().toISOString(),
        runId,
        path: workflow,
        type: "run.error",
        error: { message: err instanceof Error ? err.message : String(err), ...(err instanceof Error && err.stack ? { stack: err.stack } : {}) },
      };
      await store.append(workflow, runId, last);
      events.push(last);
    }
    const status = last.type === "run.end" ? "success" : last.type === "run.cancelled" ? "cancelled" : "error";
    await store.finalize(workflow, runId, summaryFromLog(workflow, runId, events, status));
  } catch (recordErr) {
    console.error(`[run ${runId}] its end could not be recorded:`, recordErr);
  }
}

async function executeRun<TServices = unknown>(
  workflow: Flow,
  input: unknown,
  registry: StepRegistry,
  opts: RunOptions<TServices> & { runId: string; store: RunStore },
): Promise<RunResult> {
  const runId = opts.runId;
  const store = opts.store;
  const wfName = workflow.name;
  const startedAt = new Date().toISOString();
  // The Concept branch: the bag's it was launched with (a step's
  // `ctx.services`, already on one), else the launch's. A launch naming
  // another than its bag's fails below (`branch_fixed:`).
  // The job whose budget the run spends: its own, unless it was started for
  // another job's work (`RunOptions.budgetJob`).
  const budgetJob = opts?.budgetJob ?? opts?.job;
  const onBag = branchOfServices(opts?.services);
  const branch = onBag ?? opts?.branch;
  // On every summary this run can write (see `RunSummary.automation`).
  const summaryStamp = {
    ...(opts?.automation ? { automation: opts.automation } : {}),
    ...(opts?.actor ? { actor: opts.actor } : {}),
    ...(opts?.principal ? { principal: opts.principal } : {}),
    ...(opts?.job ? { job: opts.job } : {}),
    ...(branch ? { branch } : {}),
    ...(opts?.trial ? { trial: opts.trial } : {}),
    ...(opts?.origin ? { origin: opts.origin } : {}),
    ...(opts?.app ? { app: opts.app } : {}),
    ...(opts?.origin === "public" && opts.visitor ? { visitor: opts.visitor } : {}),
    ...(opts?.origin === "public" && opts.via ? { via: opts.via } : {}),
    ...(opts?.workflowHash ? { workflowHash: opts.workflowHash } : {}),
  };
  // Default services to an empty object so steps can destructure freely.
  // With a principal and an actor-aware secrets capability, this run's
  // `secrets` is bound to that principal (plans/code-change.md §3.2): a
  // shallow per-run view, so the consumer's bag object is never mutated and
  // a step's `secrets.get(NAME)` needs to know nothing about actors. A
  // peer's run gets its own session namespace the same way (bindPeer), and
  // a run it starts through `authoring` the same views (bindAuthoring). Its
  // graph writes are heard (bindGraph, plans/live-feeds.md §2): told to the
  // run's job and kept in the deployment's change feed.
  // On a Concept branch its Concepts are the branch's (bindBranch); on any
  // run, a conversation stays on its first turn's branch.
  // In container mode the run starts its programs in a sandbox of its own
  // (plans/agent-containers.md §2.2), from the bag's rule: made when it first
  // starts one, removed when it ends. A child run is a run, so it gets its
  // own, on the same job and person. A sandbox that cannot start fails the
  // run with `no_sandbox:`, never a local spawn (Decided 19): the run is
  // cancelled at its next checkpoint and ends with that error.
  let sandboxFailure: Error | undefined;
  const sandboxFor = (opts?.services as { sandboxFor?: SandboxFor } | null | undefined)?.sandboxFor;
  const box: RunSandbox | undefined = sandboxFor?.({
    run: runId,
    ...(opts?.job ? { job: opts.job } : {}),
    // A public run is a stranger's: never a person's home (§2.2).
    ...(opts?.actor && opts.origin !== "public" ? { person: opts.actor } : {}),
    ...(opts?.readJobs?.length ? { reads: opts.readJobs } : {}),
    onFailure: (err) => {
      sandboxFailure = err;
      opts?.controller?.cancel();
    },
  });
  const { services, reporter: graphReports } = bindGraph(
    bindNodeFiles(bindTrial(bindBranch(
      bindApp(
        bindPeer(
          bindHost(bindPublic(bindAuthoring(bindProgram(bindPrincipal((opts?.services ?? ({} as TServices)) as TServices, opts?.principal, budgetJob), box?.start), callerOf(opts)), opts?.origin, opts?.credit ?? runId), opts?.origin, opts?.host),
          opts?.origin,
          opts?.peerPerson ? opts.actor : undefined,
          opts?.continues,
        ),
        opts?.app,
        opts?.actor,
        opts?.job,
        opts?.continues,
      ),
      branch,
    ), opts?.trial, opts?.job, store), runId, opts?.trial?.cut ? refuseInReplay : undefined),
    {
      runId,
      ...(opts?.job ? { job: opts.job } : {}),
      ...((opts?.actor ?? opts?.principal) ? { actor: (opts?.actor ?? opts?.principal)! } : {}),
      ...(unknownActor(opts) ? { unknownActor: true as const } : {}),
      ...(opts?.onWrite ? { onWrite: opts.onWrite } : {}),
      // A trial's writes are a try, not a change to the box: no `on:` fires.
      ...(opts?.trial ? { trial: true } : {}),
    },
  );

  const onEvent = opts?.onEvent;
  // The deployment-wide twin of the bag's `onRunEnd`: every event of every
  // run, for a listener set once — createStrut's events sink
  // (src/events-sink.ts) or a host's own. Guarded: a listener's failure is
  // its own, never the run's.
  const onRunEvent = (services as { onRunEvent?: (workflow: string, event: RunEvent) => unknown } | null)?.onRunEvent;
  // `RunSummary.stepCounts` and `totals`, kept as events are emitted. A
  // resume continues the same log, so it starts from what that log counted.
  const before = opts?.resume ? await store.getRunEvents(wfName, runId) : [];
  const stepCounts: StepCounts = countSteps(before);
  const totals = countUsage(before);
  const spent = () => (totals.modelCalls || totals.cost ? { totals } : {});
  const emit = async (event: Partial<RunEvent> & { type: RunEvent["type"] }) => {
    const full: RunEvent = {
      ts: new Date().toISOString(),
      runId,
      path: event.path ?? wfName,
      ...event,
    };
    await store.append(wfName, runId, full);
    tallyStep(stepCounts, full);
    tallyUsage(totals, full);
    if (onRunEvent) {
      try {
        await onRunEvent(wfName, full);
      } catch (err) {
        console.error(`[runner] services.onRunEvent failed for run ${runId}:`, err);
      }
    }
    await onEvent?.(full);
  };

  // Validate input, and the branch the run is on. A branch's params go
  // under the run's own overrides (src/branches.ts `overridesOn`), recorded
  // on `run.start` so a resume runs with the same.
  let parsedInput: unknown;
  let paramOverrides = opts?.paramOverrides;
  let workspace = opts?.workspace;
  try {
    if (opts?.branch && onBag && opts.branch !== onBag) {
      throw new Error(`branch_fixed: this run is started from one on Concept branch "${onBag}", and stays on it — it cannot run on "${opts.branch}"`);
    }
    if (branch) {
      const branches = (opts?.services as { branches?: BranchesCapability } | undefined)?.branches;
      if (!branches) throw new Error(`no_branch: this strut server keeps no Concept branches (they need a graph) — the run cannot be on "${branch}"`);
      const on = await branches.get(branch);
      if (!on) throw new Error(`no_branch: there is no Concept branch "${branch}" here (it was dropped, or never made) — GET /branches lists them`);
      paramOverrides = overridesOn(on.params, paramOverrides);
      // The versions it names stand for the live ones (src/branch-versions.ts).
      registry = await registryAt(registry, on);
      if (workspace) workspace = workspaceAt(workspace, on);
    }
    // A job whose budget is spent starts nothing more (stadeum
    // plans/experiments.md, "A budget on a job"): a new run under it is
    // refused here, whichever door launched it. A resume goes on — it was
    // started when there was money, and the gateway's link for the job
    // refuses its calls past the budget — and a check the verify pass runs
    // is the job's judging, not its work.
    if (budgetJob && !opts?.resume && opts?.origin !== "verify") {
      const budget = await jobsOf(opts?.services)?.budget?.(budgetJob).catch(() => undefined);
      if (budget && budget.leftUsd <= 0) throw new Error(budgetSpentMessage(budgetJob, budget));
    }
    // The job's files are on this disk before any step runs (src/jobs.ts
    // `openJobFiles`): the archive may have taken an idle job's, and every
    // run under a job — a resume, a check of it, a child — passes here.
    if (opts?.job) await jobsOf(opts?.services)?.open?.(opts.job);
    parsedInput = workflow.input.parse(input);
  } catch (err) {
    const branchErr = err instanceof Error && /^(branch_fixed|no_branch|branch_version|job_budget_spent|job_files):/.test(err.message);
    const error = {
      message: branchErr ? (err as Error).message : `Input validation failed: ${err instanceof Error ? err.message : String(err)}`,
      stack: err instanceof Error ? err.stack : undefined,
    };
    await emit({ type: "run.error", path: wfName, error });
    const finishedAt = new Date().toISOString();
    await store.finalize(wfName, runId, {
      runId,
      workflow: wfName,
      startedAt,
      finishedAt,
      durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
      status: "error",
      input,
      error,
      ...summaryStamp,
      stepCounts,
      ...spent(),
    });
    return { runId, status: "error", error };
  }

  if (opts?.resume) {
    // Continuing an interrupted run: same runId, same log — the marker both
    // records the gap and reopens tails past an earlier terminal event.
    await emit({
      type: "run.resumed",
      path: wfName,
      // Steps load at (re)launch: what runs from here on is what is active NOW.
      ...(opts.stepHashes ? { stepHashes: opts.stepHashes } : {}),
      // The version it runs on from here (another one when the resume moved
      // it, RUN_CONTROL_SPEC §5.4), and the steps that re-run because they
      // changed.
      ...(opts.workflowHash ? { workflowHash: opts.workflowHash } : {}),
      ...(opts.resumeChanged ? { changed: opts.resumeChanged } : {}),
      ...(opts.woken ? { woken: true as const } : {}),
      ...(opts.planned ? { planned: true as const } : {}),
      ...(opts.callback ? { callback: opts.callback } : {}),
      ...(opts.mcp?.length ? { mcp: mcpOrigins(opts.mcp) } : {}),
    });
  } else {
    await emit({
      type: "run.start",
      path: wfName,
      input: parsedInput,
      ...(opts?.workflowHash ? { workflowHash: opts.workflowHash } : {}),
      ...(opts?.stepHashes ? { stepHashes: opts.stepHashes } : {}),
      ...(opts?.cassette ? { cassette: opts.cassette } : {}),
      ...(opts?.origin ? { origin: opts.origin } : {}),
      ...(opts?.origin === "peer" && opts.peerPerson ? { peerPerson: true as const } : {}),
      ...(opts?.origin === "host" && opts.host ? { host: opts.host } : {}),
      ...(opts?.workflowKey ? { workflowKey: opts.workflowKey } : {}),
      ...(opts?.continues ? { continues: opts.continues } : {}),
      ...(opts?.automation ? { automation: opts.automation } : {}),
      ...(opts?.onWrite ? { onWrite: opts.onWrite } : {}),
      ...(opts?.verify ? { verify: opts.verify } : {}),
      ...(opts?.actor ? { actor: opts.actor } : {}),
      ...(opts?.principal ? { principal: opts.principal } : {}),
      ...(opts?.unknownActor && knowsActor({ ...opts, unknownActor: false }) ? { unknownActor: true as const } : {}),
      ...(opts?.job ? { job: opts.job } : {}),
      ...(branch ? { branch } : {}),
      ...(opts?.trial ? { trial: opts.trial } : {}),
      ...(opts?.app ? { app: opts.app } : {}),
      ...(opts?.callback ? { callback: opts.callback } : {}),
      ...(opts?.mcp?.length ? { mcp: mcpOrigins(opts.mcp) } : {}),
      ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
      ...(opts?.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
      ...(opts?.credit ? { credit: opts.credit } : {}),
      ...(opts?.origin === "public" && opts.visitor ? { visitor: opts.visitor } : {}),
      ...(opts?.origin === "public" && opts.via ? { via: opts.via } : {}),
      // Tree linkage on disk: a nested run names its parent so boot-time
      // auto-resume can tell roots from children (§5.3).
      ...(opts?.controller?.parent ? { parentRunId: opts.controller.parent.runId } : {}),
      ...(opts?.budgetJob && opts.budgetJob !== opts.job ? { budgetJob: opts.budgetJob } : {}),
      ...(opts?.startedBy ? { startedBy: opts.startedBy } : {}),
      ...(opts?.conversation ? { conversation: opts.conversation } : {}),
      ...(opts?.wakeAsked ? { wakeAsked: true as const } : {}),
      ...(opts?.wake ? { wake: opts.wake } : {}),
      ...(opts?.prepared ? { prepared: opts.prepared } : {}),
      // Recorded so a durable resume re-executes with the same knob values.
      ...(opts?.params ? { params: opts.params } : {}),
      ...(paramOverrides ? { paramOverrides } : {}),
    });
    // The job's own record of the run (plans/job-index.md §1) — every
    // launch site passes through here, children included. Bookkeeping: a
    // record that cannot be written is a warning, never a failed run. A
    // check the verify pass runs under the job (plans/job-claims.md §4) is
    // not a turn: never on the list.
    const jobs = (services as { jobs?: { recordRun?: JobsRecordRun } } | undefined)?.jobs;
    if (opts?.job && jobs?.recordRun && opts.origin !== "verify" && !opts.offJobList) {
      const parent = opts.controller?.parent?.runId;
      await jobs
        .recordRun(opts.job, {
          workflow: wfName,
          runId,
          ...(parent ? { parentRunId: parent } : {}),
          ...(opts.startedBy ? { startedBy: opts.startedBy } : {}),
          ...(opts.actor ? { actor: opts.actor } : {}),
          ...(opts.title ? { title: opts.title } : {}),
        })
        .catch((err: unknown) => console.warn(`[runner] run ${runId} was not recorded on job "${opts.job}":`, err));
    }
  }

  /** Why a park in this run fails the step, or nothing (src/park.ts). */
  const refusePark = parkRefusalFor(services, opts);
  const exec: Exec = {
    registry,
    runId,
    workflow: wfName,
    ...((opts?.package ?? packagePrefixOf(wfName)) ? { package: opts?.package ?? packagePrefixOf(wfName) } : {}),
    frame: { workflow: wfName, ...(workflow.sealed ? { sealed: true } : {}) },
    emit,
    workspace,
    services,
    paramOverrides,
    settings: opts?.settings,
    controller: opts?.controller,
    journal: opts?.journal,
    ...(store.appendStepRecord && store.stepRecords && store.dropStepRecords
      ? {
          records: (path: string): StepRecords => ({
            append: (record) => store.appendStepRecord!(wfName, runId, path, record),
            read: () => store.stepRecords!(wfName, runId, path),
            drop: () => store.dropStepRecords!(wfName, runId, path),
          }),
        }
      : {}),
    // A trial that asked keeps every model call of its runs (src/model-calls.ts).
    ...(opts?.trial?.record && store.putModelCalls ? { calls: { put: (name: string, record: unknown) => store.putModelCalls!(wfName, runId, name, record) } } : {}),
    actor: opts?.actor,
    principal: opts?.principal,
    ...(box ? { startProgram: box.start, sandbox: { folders: box.folders, sockets: box.sockets } } : {}),
    job: opts?.job,
    ...(budgetJob ? { budgetJob } : {}),
    ...(branch ? { branch } : {}),
    ...(opts?.trial ? { trial: opts.trial } : {}),
    ...(testRun(opts) ? { test: true } : {}),
    ...(unknownActor(opts) ? { unknownActor: true } : {}),
    app: opts?.app,
    ...(opts?.nested ? { nested: true } : {}),
    ...(opts?.hostCall ? { hostCall: opts.hostCall } : {}),
    automation: opts?.automation,
    ...(opts?.wake ? { wake: opts.wake } : {}),
    ...(opts?.prepared ? { prepared: opts.prepared } : {}),
    ...(opts?.mcp?.length ? { mcp: opts.mcp } : {}),
    ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
    ...(opts?.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
    ...(opts?.aiAuthored || (await aiAuthored(services, wfName, opts?.workflowHash ? { hash: opts.workflowHash } : undefined)) ? { aiAuthored: true } : {}),
    ...(opts?.literalConfig ? { literalConfig: true } : {}),
    disposers: [],
    park: parkFor(refusePark),
    parkRefusal: (prefix: string) => refusePark(`${prefix}:_`),
  };
  /** Set when the run parks, or is cancelled with its open branches parked:
   *  what the teardown hooks are told. */
  let parkedOn: string[] | undefined;
  /** How it ended, for the teardown hooks. */
  let endStatus: RunEndInfo["status"];

  try {
    const output = await executeFlow(workflow, parsedInput, exec, wfName, opts?.params);
    // A step that swallowed the sandbox's failure (an agent's bash reads it as
    // a tool result) does not make the run a success.
    if (sandboxFailure) throw sandboxFailure;

    const finishedAt = new Date().toISOString();
    await emit({ type: "run.end", path: wfName, output });
    await store.finalize(wfName, runId, {
      runId,
      workflow: wfName,
      startedAt,
      finishedAt,
      durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
      status: "success",
      input: parsedInput,
      output,
      ...summaryStamp,
      stepCounts,
      ...spent(),
    });
    endStatus = "success";
    return { runId, status: "success", output };
  } catch (err) {
    // Every branch ended or parked, and some parked (src/park.ts): the run
    // WAITS. Not an end — no `run.end`, no error — and it leaves memory: a
    // wake resumes it from its journal under the same id. Unless it is being
    // cancelled: a cancel that came after the last checkpoint any branch
    // reached would be lost, so the run ends cancelled, and what it parked
    // on is told so (`RunEndInfo.waitingOn` with `status: "cancelled"`). So
    // is what a cancel carries of the branches beside it that parked.
    if (isCancelledError(err) && parkTargets(err).length) parkedOn = parkTargets(err);
    else if (isParkedError(err) && opts?.controller?.state === "cancelling") parkedOn = err.on;
    else if (isParkedError(err)) {
      parkedOn = err.on;
      const finishedAt = new Date().toISOString();
      await emit({ type: "run.waiting", path: wfName, on: err.on });
      await store.finalize(wfName, runId, {
        runId,
        workflow: wfName,
        startedAt,
        finishedAt,
        durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
        status: "waiting",
        waitingOn: err.on,
        input: parsedInput,
        ...summaryStamp,
        stepCounts,
        ...spent(),
      });
      return { runId, status: "waiting", waitingOn: err.on };
    }
    // A sandbox that could not start is the run's error, whatever stopped it.
    const failed = sandboxFailure ?? err;
    const cancelled = !sandboxFailure && (parkedOn !== undefined || isCancelledError(err));
    // A budget's refusal (src/pulse.ts `budgetRefusal`) keeps its name, so
    // a single step's caller (an app's `step_run`) reads it, not the words.
    const budget = (failed as { budget?: unknown } | undefined)?.budget;
    const error = {
      message: failed instanceof Error ? failed.message : String(failed),
      stack: failed instanceof Error ? failed.stack : undefined,
      ...(typeof budget === "string" ? { budget } : {}),
    };
    const finishedAt = new Date().toISOString();
    // Cancellation is a DISTINCT outcome, never conflated with error
    // (RUN_CONTROL_SPEC §3): the run finalizes honestly as `cancelled`, its
    // partial outputs stay inspectable in the log, and it is never "stale".
    await emit(
      cancelled
        ? { type: "run.cancelled", path: wfName }
        : { type: "run.error", path: wfName, error },
    );
    await store.finalize(wfName, runId, {
      runId,
      workflow: wfName,
      startedAt,
      finishedAt,
      durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
      status: cancelled ? "cancelled" : "error",
      input: parsedInput,
      ...(cancelled ? {} : { error }),
      ...summaryStamp,
      stepCounts,
      ...spent(),
    });
    endStatus = cancelled ? "cancelled" : "error";
    return cancelled ? { runId, status: "cancelled" } : { runId, status: "error", error };
  } finally {
    // Generic per-run teardown hook. A consumer's services bag may implement
    // `onRunEnd(runId)` to dispose any per-run resources it allocated during the
    // run (e.g. the lab's headless browser + booted docker stack, keyed by
    // runId). Runs in a `finally` so it fires on BOTH success and error, for
    // EVERY run path (detached launch, in-process `optimizer.run`, tests) —
    // `runWorkflow` is the single choke point, and nested subflows reuse the
    // parent runId so it fires once per top-level run. The runner stays generic:
    // it never names what gets disposed. Guarded so a teardown failure can't mask
    // the run's real result. (Hard kills (SIGKILL) still skip this — identical to
    // any in-process `finally`; that case is handled out-of-band.)
    // The second argument names WHICH run settled — what a post-run
    // consumer (the verify pass, plans/claims.md §4) needs and a teardown
    // hook can ignore.
    const info: RunEndInfo = {
      workflow: wfName,
      ...(opts?.origin ? { origin: opts.origin } : {}),
      ...(parkedOn ? (endStatus ? { waitingOn: parkedOn } : { parked: true as const, waitingOn: parkedOn }) : {}),
      ...(endStatus ? { status: endStatus } : {}),
    };
    // The run's last graph writes, sent now rather than a second from now
    // (never throws: a report is a notification).
    await graphReports?.flush();
    // What the run cost, on the ledger of the job whose budget it spends:
    // that job's spend, which its budget is held to (`jobSpentUsd`). A
    // top-level run's only — a child's is in the parent that waited on it.
    // Bookkeeping, like `recordRun`: a warning, never a failed run.
    if (budgetJob && !opts?.controller?.parent && totals.cost > 0) {
      await jobsOf(services)
        ?.recordCost?.(budgetJob, runId, totals.cost)
        .catch((err: unknown) => console.warn(`[runner] the cost of run ${runId} was not recorded on job "${budgetJob}":`, err));
    }
    // Step-registered disposers (`ctx.onRunEnd`) first, newest first, each
    // guarded — a step's worktree or browser is gone before the consumer's
    // per-run teardown looks. A disposer that throws never blocks the rest.
    for (const dispose of exec.disposers.splice(0).reverse()) {
      try {
        await dispose(info);
      } catch (teardownErr) {
        console.error(`[runner] ctx.onRunEnd disposer failed for run ${runId}:`, teardownErr);
      }
    }
    try {
      await (services as { onRunEnd?: (id: string, info: RunEndInfo) => unknown })?.onRunEnd?.(runId, info);
    } catch (teardownErr) {
      console.error(`[runner] onRunEnd hook failed for run ${runId}:`, teardownErr);
    }
    // The sandbox last: a disposer above may still start a program in it
    // (git/checkout's clean-up). Its removal ends what the run left running.
    await box?.remove().catch((err: unknown) => console.error(`[runner] the sandbox of run ${runId} was not removed:`, err));
  }
}

// ── Internal: execute a flow's steps as a DAG ─────────────────────────────

type EmitFn = (event: Partial<RunEvent> & { type: RunEvent["type"] }) => Promise<void>;

/**
 * Get the dependency list for a step. If `depends` is set, use it.
 * Otherwise, the step implicitly depends on the previous step in the array
 * (sequential by default).
 */
function getDeps(step: Step, index: number, steps: Step[]): string[] {
  if (step.depends != null) {
    return Array.isArray(step.depends) ? step.depends : [step.depends];
  }
  // Implicit: depends on previous step (if any)
  if (index > 0) return [steps[index - 1]!.id];
  return [];
}

async function executeFlow(
  workflow: Flow,
  input: unknown,
  exec: Exec,
  basePath: string,
  paramsOverride?: Record<string, unknown>,
  inheritedSettings?: Record<string, unknown>,
): Promise<unknown> {
  // `params` = workflow defaults, shallow-merged with per-run overrides.
  // Exposed to step configs via `{{ params.* }}`. Distinct from `input`.
  //   - `paramOverrides[workflow.name]` applies at every level (entry + nested).
  //   - `paramsOverride` (flat) is the entry flow's run override, or a subflow
  //     step's `params` (with the keyed override already merged over it).
  // Precedence: flow defaults < keyed override < paramsOverride.
  const params = {
    ...(workflow.params ?? {}),
    ...(exec.paramOverrides?.[workflow.name] ?? {}),
    ...(paramsOverride ?? {}),
  };
  // `$runId` lets a workflow name its own run — e.g. a final pack step
  // returning the artifact path of a file it produced (/artifacts/<runId>/…).
  // `$job` is always a key — undefined on a plain run — so `session: "{{ $job }}"`
  // in a job workflow resolves to nothing (a cold agent) instead of throwing:
  // the same workflow works as a one-shot from the Run button (plans/jobs.md §2).
  // `$settings` = the workflow level of `ctx.settings` (src/extensions.ts). A
  // subflow inherits its caller's, which win over the child's own per key, as
  // a subflow step's `params` win over the child's defaults.
  const settings = inheritedSettings ? { ...(workflow.settings ?? {}), ...inheritedSettings } : workflow.settings;
  // `$prepared` = a prepared turn's job (`RunOptions.prepared`), and `$wake` =
  // a wake turn's mark (`RunOptions.wake`), keys on every run like `$job`,
  // undefined but on those turns.
  const scope: Record<string, unknown> = { input, params, $runId: exec.runId, $job: exec.job, $settings: settings, $prepared: exec.prepared, $wake: exec.wake };
  const steps = workflow.steps;

  if (steps.length === 0) return undefined;

  // Build dependency graph
  const depMap = new Map<string, string[]>();
  const stepById = new Map<string, Step>();
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    stepById.set(s.id, s);
    depMap.set(s.id, getDeps(s, i, steps));
  }

  // Track completion
  const completed = new Set<string>();
  // Each pending promise resolves with the step's output (or SKIP if skipped),
  // or REJECTS when the step failed — so dependents settle (fail fast) instead
  // of hanging, letting the flow wait for every in-flight branch before it
  // reports its outcome (required for honest cancel/error finalization: no
  // step events land after the terminal event).
  const pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: unknown) => void; promise: Promise<unknown> }
  >();

  for (const s of steps) {
    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // A rejected step promise with no dependents must not surface as an
    // unhandled rejection — the error still propagates via runStep's throw.
    promise.catch(() => {});
    pending.set(s.id, { resolve, reject, promise });
  }

  // Execute a single step once its deps are met
  async function runStep(s: Step): Promise<void> {
    try {
      // Wait for all dependencies, collecting their outputs
      const deps = depMap.get(s.id) ?? [];
      const depOutputs = await Promise.all(
        deps.map((d) => pending.get(d)?.promise ?? Promise.resolve(undefined)),
      );

      // Skip propagation: if this step has deps and ALL of them were skipped,
      // skip this step too (no useful inputs available).
      // A step with at least one real dep still runs — fan-in pattern.
      // Steps with `when` use gate logic below regardless.
      const hasGate = s.when != null;
      if (deps.length > 0 && !hasGate) {
        const allSkipped = depOutputs.every(isSkipped);
        if (allSkipped) {
          scope[s.id] = undefined;
          await exec.emit({
            type: "step.skipped",
            path: `${basePath}/${s.id}`,
            stepType: s.type,
          });
          pending.get(s.id)!.resolve(SKIP);
          return;
        }
      }

      // Gate check: if `when` is set, find the gate dependency (the one whose
      // boolean output matters). The gate is the dep whose output is boolean —
      // but more precisely, we check ALL non-skipped deps for a boolean that
      // matches `when`. If any boolean dep doesn't match, skip.
      if (hasGate) {
        // Find boolean deps (these are gates) and verify at least one matches.
        // A skipped dep can never satisfy a gate (the gate didn't run).
        let matched = false;
        let sawGate = false;
        for (let i = 0; i < deps.length; i++) {
          const out = depOutputs[i];
          if (isSkipped(out)) continue;
          if (typeof out === "boolean") {
            sawGate = true;
            if (out === s.when) {
              matched = true;
              break;
            }
          }
        }
        if (!sawGate || !matched) {
          // Either no gate ran, or its value doesn't match `when` → skip
          scope[s.id] = undefined;
          await exec.emit({
            type: "step.skipped",
            path: `${basePath}/${s.id}`,
            stepType: s.type,
          });
          pending.get(s.id)!.resolve(SKIP);
          return;
        }
      }

      // Cooperative boundary: between DAG steps (RUN_CONTROL_SPEC §2.1).
      // Blocks while paused; throws CancelledError while cancelling.
      await exec.controller?.checkpoint();

      const stepPath = `${basePath}/${s.id}`;
      const output = await executeStep(s, scope, exec, stepPath);
      scope[s.id] = output;
      completed.add(s.id);
      pending.get(s.id)!.resolve(output);
    } catch (err) {
      pending.get(s.id)!.reject(err);
      throw err;
    }
  }

  // Launch all steps — each waits for its own deps internally. allSettled (not
  // all) so a failing/cancelled branch doesn't abandon still-executing
  // branches mid-unit: every branch settles (its in-flight unit completes and
  // journals) before the flow reports its outcome.
  const settled = await Promise.allSettled(steps.map((s) => runStep(s)));
  const rejections = settled.filter(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  if (rejections.length > 0) {
    // The worst branch decides: a REAL failure over a CancelledError (so a
    // genuine error isn't masked when cancellation raced in behind it), and
    // either over a park — the flow parks only when every branch that did
    // not finish parked, waiting on all of their targets (src/park.ts). A
    // cancel carries the targets of the branches beside it that parked.
    const real = rejections.find((r) => !isCancelledError(r.reason) && !isParkedError(r.reason));
    if (real) throw real.reason;
    const cancelled = rejections.find((r) => isCancelledError(r.reason));
    if (cancelled) throw cancelWithParked(cancelled.reason, rejections.map((r) => r.reason));
    throw mergeParked(rejections.map((r) => r.reason));
  }

  // Return last step's output (by array order). If skipped, return undefined.
  const lastOut = scope[steps[steps.length - 1]!.id];
  return isSkipped(lastOut) ? undefined : lastOut;
}

// ── Internal: execute a single step with retry/onError ─────────────────────

// Control flow steps that manage their own template resolution.
const SELF_RESOLVING_STEPS = new Set(["loop", "foreach", "subflow"]);

const hasOwn = (obj: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(obj, key);

/** The slice of the resume journal that belongs to one step's own synthetic
 *  iteration events (`<path>#…`) — what a step sees as `ctx.journal`. */
function sliceJournal(
  journal: Record<string, unknown> | undefined,
  path: string,
): Record<string, unknown> | undefined {
  if (!journal) return undefined;
  const prefix = `${path}#`;
  let out: Record<string, unknown> | undefined;
  for (const key of Object.keys(journal)) {
    if (key.startsWith(prefix)) (out ??= {})[key] = journal[key];
  }
  return out;
}

async function executeStep(
  rawStep: Step,
  scope: Record<string, unknown>,
  exec: Exec,
  path: string,
  /** What the step an `onError` fallback stands in for spent before it
   *  failed: the fallback's own end carries it. */
  carried?: Partial<ModelUsage>,
): Promise<unknown> {
  // The type as this frame means it: a package's own step first
  // (src/package-lookup.ts). Events record the step that runs.
  const step = stepOfFrame(rawStep, exec);
  // Resume replay (RUN_CONTROL_SPEC §5): a step whose path has a journaled
  // output replays it — zero cost, no side effects re-executed. Emitted as
  // `step.replayed`, never a fake `step.end` (honest timings). The first path
  // NOT in the journal executes live below. A step that held something in
  // memory (a job's hold) takes it again first (`StepDef.onReplay`).
  if (exec.journal && hasOwn(exec.journal, path)) {
    const output = exec.journal[path];
    await onReplay(step, scope, exec, path, output);
    await exec.emit({ type: "step.replayed", path, stepType: baseType(step.type), output });
    return output;
  }

  const maxRetries = step.options?.retry?.max ?? 0;
  const retryDelay = step.options?.retry?.delayMs ?? 0;

  let lastError: Error | undefined;
  // What failed attempts spent before they failed (an error marked with
  // `withUsage`, as the agent step marks one): the event that ends the step
  // — its `step.end` after a retry, its `step.error`, or its fallback's —
  // carries it, so the run's totals and its job's budget count that money.
  let failedSpend = carried;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (attempt > 0) {
        await exec.emit({
          type: "step.retry",
          path,
          stepType: baseType(step.type),
          iteration: attempt,
        });
        await sleep(retryDelay);
        // Cooperative boundary: between retry attempts (§2.1).
        await exec.controller?.checkpoint();
      }

      const startTime = Date.now();

      // Control flow steps handle their own config resolution
      // (e.g. loop needs to re-resolve `until` each iteration,
      //  and may reference $current which doesn't exist yet).
      const resolvedConfig = SELF_RESOLVING_STEPS.has(step.type) || exec.literalConfig
        ? step.config
        : (resolveConfig(step.config, scope) as Record<string, unknown>);

      // Container steps don't have a scalar config-as-input, but they DO have
      // a meaningful "summary" input: a subflow's input is what it passes to
      // the child workflow; a foreach's input is the array it iterates. Emit
      // that so the run flyout shows the left column (items / child input).
      // (`loop` repeats until a condition — no natural input.)
      const startInput = SELF_RESOLVING_STEPS.has(step.type)
        ? step.type === "subflow"
          ? resolveConfig(step.config["input"] ?? {}, scope)
          : step.type === "foreach"
            ? resolveConfig(step.config["items"], scope)
            : undefined
        : resolvedConfig;

      const subflow = step.type === "subflow" ? await describeSubflow(step, scope, exec) : undefined;
      const stepVersion = await describePin(step, exec);
      await exec.emit({
        type: "step.start",
        path,
        stepType: baseType(step.type),
        input: redactInput(exec, step.type, startInput),
        ...(subflow ? { subflow } : {}),
        ...(stepVersion ? { stepVersion } : {}),
      });

      // Execute based on step type
      const output = await dispatchStep(step, resolvedConfig, scope, exec, path);
      // An output the run cannot hold fails the step like any error
      // (src/output-cap.ts): retry and onError apply, step.error says why.
      const tooBig = outputTooBig(output, `step "${path}" output`);
      if (tooBig) throw tooBig;

      const durationMs = Date.now() - startTime;

      const markers = markersOf(output);
      await exec.emit({
        type: "step.end",
        path,
        stepType: baseType(step.type),
        output,
        ...secretOutputOf(exec, step.type),
        durationMs,
        ...markers,
        ...(failedSpend ? addSpend(failedSpend, markers) : {}),
      });

      return output;
    } catch (err) {
      // Cancellation is NOT the error path (§3): never retried, never
      // diverted into onError — the branch stops at this boundary.
      if (isCancelledError(err)) throw err;
      // Nor is a park (src/park.ts): the step waits, and runs again from the
      // top when the run wakes.
      if (isParkedError(err)) {
        await exec.emit({ type: "step.parked", path, stepType: baseType(step.type), on: err.on });
        throw err;
      }

      lastError = err instanceof Error ? err : new Error(String(err));
      const spentHere = takeUsage(err);
      if (spentHere.modelCalls || spentHere.cost || spentHere.usage) failedSpend = addSpend(failedSpend, spentHere);

      if (attempt === maxRetries) {
        // All retries exhausted
        if (step.options?.onError) {
          // Run fallback step
          const errorScope = {
            ...scope,
            // `cause` carries the diagnosis for wrapped failures — a severed
            // stream surfaces as a bare "terminated" whose underlying socket
            // reason (ECONNRESET, body timeout, …) lives only on the cause.
            // Flattened to a string so an onError step can log or persist it.
            $error: {
              message: lastError.message,
              stack: lastError.stack,
              cause: causeChain(lastError),
            },
          };
          try {
            // What this step spent before it failed rides on the
            // fallback's end (its `step.end`, or its `step.error`).
            const fallbackOutput = await executeStep(
              step.options.onError,
              errorScope,
              exec,
              `${path}/onError`,
              failedSpend,
            );
            return fallbackOutput;
          } catch (fallbackErr) {
            // The fallback parked: the step waits with it.
            if (isParkedError(fallbackErr)) {
              await exec.emit({ type: "step.parked", path, stepType: baseType(step.type), on: fallbackErr.on });
              throw fallbackErr;
            }
            // Fallback itself failed
            await exec.emit({
              type: "step.error",
              path,
              stepType: baseType(step.type),
              error: {
                message: lastError.message,
                stack: lastError.stack,
              },
            });
            throw fallbackErr;
          }
        }

        await exec.emit({
          type: "step.error",
          path,
          stepType: baseType(step.type),
          error: {
            message: lastError.message,
            stack: lastError.stack,
          },
          ...failedSpend,
        });
        throw lastError;
      }
    }
  }

  // Should not reach here
  throw lastError ?? new Error("Unknown error");
}

// ── Internal: dispatch to the correct step handler ─────────────────────────

async function dispatchStep(
  step: Step,
  resolvedConfig: Record<string, unknown>,
  scope: Record<string, unknown>,
  exec: Exec,
  path: string,
): Promise<unknown> {
  // A container's own `options.settings` reach every step inside it.
  const inner = step.options?.settings
    ? { ...scope, $settings: { ...((scope["$settings"] as Record<string, unknown> | undefined) ?? {}), ...step.options.settings } }
    : scope;
  // Handle core control flow steps specially
  switch (step.type) {
    case "loop":
      return executeLoop(step, inner, exec, path);

    case "foreach":
      return executeForeach(step, inner, exec, path);

    case "subflow":
      return executeSubflow(step, inner, exec, path);

    default: {
      // Look up in registry (a `type@vN` pin loads that version — src/step-ref.ts)
      const def = (await resolveStep(exec.registry, step.type))?.def;
      if (!def) {
        throw new Error(`Unknown step type: "${step.type}"`);
      }

      // Validate config against step's input schema.
      // Default to {} when no config is provided in the YAML.
      const validConfig = def.input.parse(resolvedConfig ?? {});
      const ctx = stepContext(step, validConfig, scope, exec, path);
      return runUnit(exec, path, () => def.run(validConfig, ctx));
    }
  }
}

/** What a leaf step's body is handed (`ctx`). */
function stepContext(step: Step, validConfig: unknown, scope: Record<string, unknown>, exec: Exec, path: string): StepContext<unknown> {
  const stepJournal = sliceJournal(exec.journal, path);
  return withinReach(step.type, validConfig, {
    runId: exec.runId,
    path,
    workflow: exec.workflow,
    ...(exec.package ? { package: exec.package } : {}),
    frame: exec.frame,
    ...(exec.workspace ? { resolveWorkflow: (name: string) => workflowOfFrame(exec, name) } : {}),
    scope,
    input: scope["input"],
    emit: exec.emit,
    services: exec.services,
    registry: exec.registry,
    settings: resolveSettings({ deployment: (exec.services as any)?.settings, workflow: scope["$settings"], step: step.options?.settings, run: exec.settings }),
    // Unit-scoped control: a parked `ctx.control.checkpoint()` releases
    // this unit so the subtree can quiesce (§2.2 threading).
    ...(exec.controller ? { control: exec.controller.forUnit() } : {}),
    ...(stepJournal ? { journal: stepJournal } : {}),
    ...(exec.records ? { records: exec.records(path) } : {}),
    ...(exec.calls ? { calls: exec.calls } : {}),
    // Same run, same principal — a subflow's steps inherit these unchanged.
    ...(exec.actor ? { actor: exec.actor } : {}),
    ...(exec.principal ? { principal: exec.principal } : {}),
    ...(exec.startProgram ? { startProgram: exec.startProgram } : {}),
    ...(exec.sandbox ? { sandbox: exec.sandbox } : {}),
    ...(exec.job ? { job: exec.job } : {}),
    ...(exec.budgetJob ? { budgetJob: exec.budgetJob } : {}),
    ...(exec.branch ? { branch: exec.branch } : {}),
    ...(exec.trial ? { trial: exec.trial } : {}),
    ...(exec.test ? { test: true } : {}),
    ...(exec.unknownActor ? { unknownActor: true } : {}),
    ...(exec.app ? { app: exec.app } : {}),
    ...(exec.nested ? { nested: true } : {}),
    ...(exec.hostCall ? { host: exec.hostCall } : {}),
    ...(exec.automation ? { automation: exec.automation } : {}),
    ...(exec.wake ? { wake: exec.wake } : {}),
    ...(exec.mcp ? { mcp: exec.mcp } : {}),
    ...(exec.attachments ? { attachments: exec.attachments } : {}),
    ...(exec.maxCostUsd !== undefined ? { maxCostUsd: exec.maxCostUsd } : {}),
    // One disposer list per run (`Exec.disposers`), whatever frame the
    // step runs in; drained in runWorkflow's `finally`.
    onRunEnd: (fn) => void exec.disposers.push(fn),
    park: exec.park,
    parkRefusal: exec.parkRefusal,
    ...(exec.aiAuthored ? { aiAuthored: true } : {}),
    ...(dataRootOf(exec.services) ? { dataRoot: dataRootOf(exec.services) } : {}),
  });
}

/** The run's data root (`StepContext.dataRoot`): the deployment's data folder. */
function dataRootOf(services: unknown): string | undefined {
  const dir = (services as { dataDir?: unknown } | undefined)?.dataDir;
  return typeof dir === "string" && dir ? dir : undefined;
}

/** A leaf step's body as one unit of the run's work (RUN_CONTROL_SPEC §2.2). */
async function runUnit<T>(exec: Exec, path: string, body: () => Promise<T>): Promise<T> {
  if (exec.controller) {
    // checkpoint → beginUnit with no interleaving await, so a pause can
    // never observe a false quiesce between the two.
    await exec.controller.checkpoint();
    exec.controller.beginUnit();
  }
  try {
    // An error the step lets escape (a callback's throw, a promise it
    // never awaits) fails the step, not the process (src/escaped-errors.ts).
    const running = guardEscapes(`step "${path}"`, body);
    // A force-cancel stops waiting on a step that never returns.
    return await (exec.controller ? exec.controller.raceForce(Promise.resolve(running)) : running);
  } finally {
    exec.controller?.endUnit();
  }
}

/** A replayed step's `onReplay` (StepDef.onReplay): what its run held in
 *  this process's memory — a job's hold — taken again. A throw fails the
 *  step as its `run` would (no retry: what it would retry is replayed). */
async function onReplay(step: Step, scope: Record<string, unknown>, exec: Exec, path: string, output: unknown): Promise<void> {
  const def = SELF_RESOLVING_STEPS.has(step.type) ? undefined : exec.registry[step.type];
  if (!def?.onReplay) return;
  try {
    const validConfig = def.input.parse(resolveConfig(step.config, scope) ?? {});
    const ctx = stepContext(step, validConfig, scope, exec, path);
    await runUnit(exec, path, () => def.onReplay!(validConfig, ctx, output));
  } catch (err) {
    if (isCancelledError(err)) throw err;
    const error = err instanceof Error ? err : new Error(String(err));
    await exec.emit({ type: "step.error", path, stepType: baseType(step.type), error: { message: error.message, stack: error.stack } });
    throw error;
  }
}

// ── Control flow implementations ───────────────────────────────────────────

async function executeLoop(
  step: Step,
  scope: Record<string, unknown>,
  exec: Exec,
  path: string,
): Promise<unknown> {
  // Resolve scalar config values (but not `until` or `body` which need per-iteration resolution)
  const maxIterations = resolveConfig(step.config["maxIterations"], scope) as number;
  const delayMs = (resolveConfig(step.config["delayMs"], scope) as number) ?? 0;
  const untilExpr = step.config["until"] as string; // raw template, re-evaluated each iteration
  // Use the raw (unresolved) body step — we re-resolve its config each
  // iteration — its type as this frame means it (a package's own first).
  const rawBody = stepOfFrame(step.config["body"] as Step, exec);

  let current: unknown = undefined;

  for (let i = 0; i < maxIterations; i++) {
    // Cooperative boundary: between loop iterations (§2.1).
    await exec.controller?.checkpoint();

    const iterPath = `${path}#${i}`;

    // Resume replay of a completed iteration (§5): the `until` condition is
    // still re-evaluated against the replayed `$current`, reconstructing the
    // loop's original control flow.
    if (exec.journal && hasOwn(exec.journal, iterPath)) {
      current = exec.journal[iterPath];
      await exec.emit({
        type: "step.replayed",
        path: iterPath,
        stepType: baseType(rawBody.type),
        output: current,
        iteration: i,
      });
      const done = resolveConfig(untilExpr, { ...scope, $current: current });
      if (done) return current;
      continue;
    }

    // Make $current available in scope for template resolution
    const iterScope = { ...scope, $current: current };

    // Resolve the body step's config with this iteration's scope
    const resolvedBodyConfig = resolveConfig(rawBody.config, iterScope) as Record<string, unknown>;

    const stepVersion = await describePin(rawBody, exec);
    await exec.emit({
      type: "step.start",
      path: iterPath,
      stepType: baseType(rawBody.type),
      iteration: i,
      input: redactInput(exec, rawBody.type, resolvedBodyConfig),
      ...(stepVersion ? { stepVersion } : {}),
    });

    const startTime = Date.now();
    // A parked iteration parks the loop: its iterations depend on each other.
    current = await parkedIteration(exec, iterPath, rawBody, i, () => dispatchStep(rawBody, resolvedBodyConfig, iterScope, exec, iterPath));
    const tooBig = outputTooBig(current, `step "${iterPath}" output`);
    if (tooBig) throw tooBig;

    await exec.emit({
      type: "step.end",
      path: iterPath,
      stepType: baseType(rawBody.type),
      output: current,
      ...secretOutputOf(exec, rawBody.type),
      durationMs: Date.now() - startTime,
      iteration: i,
      ...markersOf(current),
    });

    if (delayMs > 0 && i < maxIterations - 1) {
      await sleep(delayMs);
    }

    // Evaluate the `until` condition with updated $current
    const untilScope = { ...scope, $current: current };
    const done = resolveConfig(untilExpr, untilScope);
    if (done) return current;
  }

  throw new Error(
    `Loop "${step.id}" exceeded maxIterations (${maxIterations}) without until becoming true`,
  );
}

/**
 * Execute a `foreach` step: resolve `items` to an array, run `body` once
 * per item, and return the collected outputs as an array (in input order).
 *
 * Per-iteration scope exposes:
 *   - `$current` — the current item
 *   - `$index`   — the zero-based position
 *
 * Body config is re-resolved each iteration so templates referencing
 * `$current` / `$index` see the right values.
 *
 * `concurrency: N` (default 1) runs up to N iterations at once through a
 * bounded worker pool. Results stay in input order, each iteration keeps its
 * own `#i` event path (so journal replay and per-iteration inspection are
 * unchanged), and the cooperative checkpoint moves to just before each
 * iteration STARTS — pause parks new starts while in-flight iterations
 * drain, cancel stops the pool at the same boundary. The practical ceiling
 * is usually the targets the body talks to (rate limits), not CPU — set it
 * per call site, low.
 */
async function executeForeach(
  step: Step,
  scope: Record<string, unknown>,
  exec: Exec,
  path: string,
): Promise<unknown> {
  // Resolve `items` once against the parent scope. A non-negative integer N
  // means "iterate 0..N-1" ($current = $index) — the range form the template
  // language deliberately cannot construct (e.g. `items: {{ params.samples }}`
  // to repeat a body a parameterized number of times).
  const itemsResolved = resolveConfig(step.config["items"], scope);

  if (
    !Array.isArray(itemsResolved) &&
    !(typeof itemsResolved === "number" && Number.isInteger(itemsResolved) && itemsResolved >= 0)
  ) {
    throw new Error(
      `foreach step "${step.id}" requires "items" to resolve to an array or a non-negative integer, got ${
        itemsResolved === null
          ? "null"
          : typeof itemsResolved === "object"
            ? "object"
            : typeof itemsResolved === "number"
              ? `number (${itemsResolved})`
              : typeof itemsResolved
      }`,
    );
  }

  const items: unknown[] = Array.isArray(itemsResolved)
    ? itemsResolved
    : Array.from({ length: itemsResolved as number }, (_, i) => i);
  const maxIterations = step.config["maxIterations"] != null
    ? (resolveConfig(step.config["maxIterations"], scope) as number)
    : undefined;

  if (maxIterations !== undefined && items.length > maxIterations) {
    throw new Error(
      `foreach step "${step.id}" received ${items.length} items, which exceeds maxIterations (${maxIterations})`,
    );
  }

  const body = step.config["body"] as Step;
  if (!body || typeof body !== "object" || !body.type) {
    throw new Error(`foreach step "${step.id}" requires a "body" step`);
  }
  // Its type as this frame means it: a package's own step first.
  const rawBody = stepOfFrame(body, exec);

  const concurrencyRaw = step.config["concurrency"] != null
    ? (resolveConfig(step.config["concurrency"], scope) as number)
    : 1;
  const concurrency = Math.max(1, Math.floor(Number(concurrencyRaw) || 1));

  const results: unknown[] = new Array(items.length);

  const runIteration = async (i: number): Promise<void> => {
    // Cooperative boundary: before each iteration STARTS (§2.1) — under a
    // pool, pause parks new starts while in-flight iterations drain.
    await exec.controller?.checkpoint();

    const iterPath = `${path}#${i}`;

    // Resume replay of a completed iteration (§5): a failed iteration re-runs
    // alone — completed ones replay by their `#i` paths.
    if (exec.journal && hasOwn(exec.journal, iterPath)) {
      const output = exec.journal[iterPath];
      await exec.emit({
        type: "step.replayed",
        path: iterPath,
        stepType: baseType(rawBody.type),
        output,
        iteration: i,
      });
      results[i] = output;
      return;
    }

    const iterScope = { ...scope, $current: items[i], $index: i };
    const resolvedBodyConfig = resolveConfig(rawBody.config, iterScope) as Record<string, unknown>;

    const stepVersion = await describePin(rawBody, exec);
    await exec.emit({
      type: "step.start",
      path: iterPath,
      stepType: baseType(rawBody.type),
      iteration: i,
      input: redactInput(exec, rawBody.type, resolvedBodyConfig),
      ...(stepVersion ? { stepVersion } : {}),
    });

    const startTime = Date.now();
    const output = await parkedIteration(exec, iterPath, rawBody, i, () => dispatchStep(rawBody, resolvedBodyConfig, iterScope, exec, iterPath));
    const tooBig = outputTooBig(output, `step "${iterPath}" output`);
    if (tooBig) throw tooBig;

    await exec.emit({
      type: "step.end",
      path: iterPath,
      stepType: baseType(rawBody.type),
      output,
      ...secretOutputOf(exec, rawBody.type),
      durationMs: Date.now() - startTime,
      iteration: i,
      ...markersOf(output),
    });

    results[i] = output;
  };

  // A parked iteration does not stop the others (src/park.ts): the rest
  // run, and the foreach parks at the end on every iteration that did — so
  // a foreach over 100 documents makes its 100 waits in one pass.
  const parked: unknown[] = [];
  if (concurrency === 1) {
    for (let i = 0; i < items.length; i++) {
      try {
        await runIteration(i);
      } catch (err) {
        if (!isParkedError(err)) throw cancelWithParked(err, parked);
        parked.push(err);
      }
    }
    if (parked.length) throw mergeParked(parked);
    return results;
  }

  // Bounded pool: workers pull the next index off a shared cursor. On the
  // first failure no NEW iterations start; in-flight ones finish (they are
  // mid-spend and aborting a body mid-step isn't supported), then the error
  // that would have surfaced first sequentially — the lowest-index one —
  // propagates. A cancellation always wins over an ordinary error so the run
  // finalizes as cancelled, never as error (RUN_CONTROL_SPEC §3).
  let cursor = 0;
  const failures: { i: number; err: unknown }[] = [];
  const worker = async (): Promise<void> => {
    while (failures.length === 0) {
      const i = cursor++;
      if (i >= items.length) return;
      try {
        await runIteration(i);
      } catch (err) {
        if (isParkedError(err)) {
          parked.push(err);
          continue;
        }
        failures.push({ i, err });
        return;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );
  if (failures.length > 0) {
    const cancelled = failures.find((f) => isCancelledError(f.err));
    if (cancelled) throw cancelWithParked(cancelled.err, parked);
    failures.sort((a, b) => a.i - b.i);
    throw failures[0]!.err;
  }
  if (parked.length) throw mergeParked(parked);

  return results;
}

/** One loop or foreach iteration's body: a park there is recorded at the
 *  iteration's own path (`step.parked`) and passed on. */
async function parkedIteration(exec: Exec, iterPath: string, body: Step, iteration: number, run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (err) {
    if (isParkedError(err)) {
      await exec.emit({ type: "step.parked", path: iterPath, stepType: baseType(body.type), iteration, on: err.on });
    }
    throw err;
  }
}

/** The output fields a step's type declares a secret for whoever started
 *  the run (`StepDef.secretOutput`), for its `step.end`: by name alone. */
function secretOutputOf(exec: Exec, type: string): { secretOutput?: readonly string[] } {
  const fields = exec.registry[baseType(type)]?.secretOutput;
  return fields?.length ? { secretOutput: fields } : {};
}

/** A step's input as its run events keep it: the fields its def names in
 *  `redact` (a value a person typed — `secret/add`'s) as `"[redacted]"`. */
function redactInput(exec: Exec, type: string, input: unknown): unknown {
  const fields = exec.registry[baseType(type)]?.redact;
  if (!fields?.length || !input || typeof input !== "object" || Array.isArray(input)) return input;
  const out: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  for (const f of fields) if (f in out) out[f] = "[redacted]";
  return out;
}

/** Which child a `subflow` step is about to run (`RunEvent.subflow`). Never
 *  throws: a bad reference fails in `executeSubflow`, with its own message.
 *  The hash needs more than a `SubflowResolver` — a full workspace has it. */
/** `step.start.stepVersion` for a step that runs another version than the
 *  active one, PINNED (`type@vN`) or named by the run's branch: the label and
 *  content hash of the version that will run — the twin of `subflow`, and
 *  the record verify reads instead of `run.start.stepHashes`. Undefined for
 *  any other, an unknown type among them (its dispatch says so). A pin the
 *  registry cannot honor throws here, before the step starts. */
async function describePin(step: Step, exec: Exec): Promise<RunEvent["stepVersion"]> {
  const r = await resolveStep(exec.registry, step.type);
  return r?.version && r.hash ? { version: r.version, hash: r.hash } : undefined;
}

async function describeSubflow(step: Step, scope: Record<string, unknown>, exec: Exec): Promise<RunEvent["subflow"]> {
  try {
    const named = resolveConfig(step.config["workflow"], scope);
    if (typeof named !== "string" || !named) return undefined;
    const workflow = await workflowOfFrame(exec, named);
    const v = step.config["version"] != null ? resolveConfig(step.config["version"], scope) : undefined;
    const version = typeof v === "string" && v ? v : undefined;
    const hashOf = (exec.workspace as { getWorkflowHash?: (name: string, version?: string) => Promise<string | null> } | undefined)?.getWorkflowHash;
    const hash = hashOf ? await hashOf.call(exec.workspace, workflow, version).catch(() => null) : null;
    return { workflow, ...(version ? { version } : {}), ...(hash ? { hash } : {}) };
  } catch {
    return undefined;
  }
}

async function executeSubflow(
  step: Step,
  scope: Record<string, unknown>,
  exec: Exec,
  path: string,
): Promise<unknown> {
  // Resolve workflow name, version, and input from parent scope
  const wfName = resolveConfig(step.config["workflow"], scope) as string;
  const version = step.config["version"] != null
    ? (resolveConfig(step.config["version"], scope) as string)
    : undefined;
  const childInput = resolveConfig(step.config["input"] ?? {}, scope);

  if (!wfName || typeof wfName !== "string") {
    throw new Error(`subflow step "${step.id}" requires a "workflow" config (workflow name)`);
  }

  if (!exec.workspace) {
    throw new Error(
      `subflow step "${step.id}" references workflow "${wfName}" but no workspace was provided to runWorkflow`,
    );
  }

  // The child as this frame means it — its package's own first — and its
  // steps then look names up in the CHILD's package.
  const childName = await workflowOfFrame(exec, wfName);
  await assertWorkflowEnabled(exec.workspace as Parameters<typeof assertWorkflowEnabled>[0], childName);
  const childFlow = version
    ? await exec.workspace.getWorkflowVersion(childName, version)
    : await exec.workspace.getWorkflow(childName);

  // Validate child flow input against its schema
  const validatedInput = childFlow.input.parse(childInput);

  // The step's `params` override the child's defaults for this call. A run's
  // keyed `paramOverrides[child]` still wins — the experiment surface reaches
  // a knob wherever the workflow sets it. The entry-only flat `paramsOverride`
  // never reaches a child.
  const stepParams = step.config["params"] != null ? resolveConfig(step.config["params"], scope) : undefined;
  if (stepParams !== undefined && (typeof stepParams !== "object" || Array.isArray(stepParams))) {
    throw new Error(`subflow step "${step.id}": params must be an object`);
  }
  const params = { ...(stepParams as Record<string, unknown> | undefined), ...exec.paramOverrides?.[childFlow.name] };
  // Once a frame is the AI's, everything under it is (src/reach.ts).
  const childPackage = packagePrefixOf(childName);
  const childAi = !exec.aiAuthored && (await aiAuthored(exec.services, childFlow.name, version ? { version } : undefined));
  const childExec: Exec = {
    ...exec,
    frame: { workflow: childFlow.name, ...(childFlow.sealed ? { sealed: true } : {}) },
    ...(childAi ? { aiAuthored: true } : {}),
  };
  if (childPackage) childExec.package = childPackage;
  else delete childExec.package;
  delete childExec.literalConfig;
  return executeFlow(childFlow, validatedInput, childExec, path, params, (scope["$settings"] as Record<string, unknown> | undefined) ?? {});
}

// ── Utilities ──────────────────────────────────────────────────────────────

/** A step as its frame means it: its type found in the frame's package
 *  first (src/package-lookup.ts). Every step that runs comes through here:
 *  a flow's own (`executeStep`) and a `loop`'s or `foreach`'s `body`.
 *  Control flow and a templated type are what they say; a body that is not
 *  a step is left for its executor to refuse. */
function stepOfFrame(step: Step, exec: Exec): Step {
  if (!exec.package || typeof step?.type !== "string" || SELF_RESOLVING_STEPS.has(step.type) || step.type.includes("{{")) return step;
  const type = stepInPackage(exec.package, step.type, (t) => !!exec.registry[t]);
  return type === step.type ? step : { ...step, type };
}

/** A workflow name as this frame means it: `<package>/<name>` when the
 *  frame's package holds that workflow, else the name. */
async function workflowOfFrame(exec: Exec, name: string): Promise<string> {
  const ws = exec.workspace;
  if (!exec.package || !ws) return name;
  const meta = (ws as { getWorkflowMetadata?: (n: string) => Promise<unknown> }).getWorkflowMetadata;
  return nameInPackageAsync(exec.package, name, async (candidate) => {
    if (meta) return !!(await meta.call(ws, candidate).catch(() => null));
    return ws.getWorkflow(candidate).then(
      () => true,
      () => false,
    );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
