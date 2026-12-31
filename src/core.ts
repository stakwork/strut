import { z } from "zod";
import type { ArtifactRef } from "./artifact-refs.js";
import type { InputBlock } from "./input-block.js";
import type { TokenUsage } from "./pricing.js";
import type { Retention } from "./retention.js";
import type { StartProgram } from "./shell.js";

// ── Types ──────────────────────────────────────────────────────────────────

/** A step definition registered in the step registry.
 *
 * `TServices` is the shape of the capabilities bag injected at run time
 * via `runWorkflow({ services })`. Consumers define this as an interface
 * in their own app and pass concrete implementations per environment
 * (e.g. Neo4j in prod, in-memory in tests). Steps that don't touch
 * services leave it as the default `unknown` and ignore `ctx.services`.
 * An adapter that wants typed `http`/`secrets` can opt in by annotating
 * `defineStep<"t", In, Out, StrutCapabilities>(…)` (import the type from
 * "strut") — kept opt-in so it doesn't collide with consumer `ctx.services`
 * casts (the standard server always provides `http`/`secrets` regardless).
 */
/** A step's backend-only parts (`StepDef.graphNotes`). */
export interface GraphNotes {
  ladybug?: string;
  ladybugDescription?: string;
  ladybugInputs?: readonly string[];
  ladybugOnly?: boolean;
}

export interface StepDef<
  TType extends string = string,
  TInput extends z.ZodTypeAny = z.ZodTypeAny,
  TOutput extends z.ZodTypeAny = z.ZodTypeAny,
  TServices = unknown,
> {
  type: TType;
  description?: string;
  /** A YAML example of the step in a workflow. A lookup of the step
   *  (meta/get-step, the chat builder's get_step) returns it; a tool made
   *  from the step does not carry it, so it costs nothing on every call. */
  example?: string;
  /** What an agent sees only when its workspace graph is of that kind
   *  (`agent`'s tools): what only that backend has, kept out of the tools
   *  the other one's agents see. `ladybug` is more of the description;
   *  `ladybugDescription` replaces it; `ladybugInputs` are input fields the
   *  other backend's agents do not see; `ladybugOnly` keeps the step off
   *  their tool lists. */
  graphNotes?: GraphNotes;
  input: TInput;
  output: TOutput;
  /** Optional source code for this step, surfaced by `GET /steps/:type/source`
   *  and the UI's step viewer. Set by consumers that inject in-code steps via
   *  `createRegistry([...])` (which have no discoverable on-disk file) so their
   *  real implementation can still be inspected. */
  source?: string;
  /** Sealed from the meta surface (`src/sealed.ts`): an in-workflow author
   *  may never run this step or publish anything that reaches it. The
   *  grader namespaces are sealed by name; this seals one step anywhere. */
  sealed?: boolean;
  /** The secrets this step can take its credential from when its config
   *  passes none (`SLACK_BOT_TOKEN`); it works when ANY one is set (gdrive:
   *  an access token or a service account). Credentials only, never an
   *  optional setting. Listed by `GET /steps`, so a host can tell which
   *  connectors are set up; strut itself never reads it. */
  secrets?: string[];
  /** Whether running this step changes anything outside the run: `write`
   *  for one that posts, sends or edits, `read` for one that only fetches.
   *  Listed by `GET /steps`, so a host can fill its `approve:` lists. Absent
   *  (or any other value): not declared, which a host treats as `write`. */
  effect?: StepEffect;
  /** Config fields a run's events never keep: `step.start.input` carries
   *  `"[redacted]"` in their place (src/runner.ts). For a value a person
   *  typed that no log may hold — `secret/add`'s `value`. */
  redact?: readonly string[];
  /** Output fields that are a SECRET the step made for whoever started the
   *  run: a token a device or a camera connects with. The run's log keeps
   *  them; the run's launcher and the deployment key read them, and anyone
   *  else who reads the run gets `"[secret]"` wherever one appears, in a
   *  later step that copied it too (src/run-secrets.ts `blankSecrets`). */
  secretOutput?: readonly string[];
  /** For a step an agent's `approve:` gates (src/proposals.ts): a proposal
   *  of it waits for every proposal of the step `step` not yet applied
   *  (pending, being applied, failed) whose input `when` returns true for —
   *  accepting it first is refused (409), so it applies after them. Named by
   *  step type so the check reads that step's proposals alone.
   *  `meta/set-automation` waits for the publish of the workflow it schedules. */
  after?: { step: string; when: (cfg: z.infer<TInput>, input: unknown) => boolean };
  /** For a gated step (plans/proposals.md §7): what the person's CARD says
   *  beyond the input — a title in their words and a summary read at
   *  proposal time (`package/install` reads the index's page of the
   *  package). Called by the gate once, best effort: a throw or nothing
   *  leaves the description's first sentence as the title — except the
   *  package fence's refusal, which fails the call (src/packages/fence.ts). */
  describe?: (cfg: z.infer<TInput>, ctx: StepContext<TServices>) => Promise<ProposalDescription | undefined>;
  /** For a gated step whose card declares `editable` fields: map the person's
   *  edited field values (`decision.edits`, keyed by `EditableField.key`) back
   *  onto the step's input before validation and apply. */
  applyEdits?: (cfg: z.infer<TInput>, ctx: StepContext<TServices>, edits: Record<string, string>) => Promise<unknown> | unknown;
  /** For a gated step: one line saying what its apply DID, read from its
   *  output (markdown, a link allowed): kept on the applied proposal as
   *  `result.outcome`, shown on the card and in the agent's
   *  `[proposal-result]` line. For an outcome the card did not already say:
   *  `package/commit` names the pull request a person must still merge. A
   *  throw or nothing: no line. A step's own process only: a custom step run
   *  in a sandbox (src/step-runner.ts) has none. */
  outcome?: (output: z.infer<TOutput>) => string | undefined;
  /** For a call an agent's `approve:` gates: the step's OWN answer in place
   *  of the proposal, or undefined to propose it as usual. For a call there
   *  is nothing for a person to decide on here: `knowledge/edit-page` answers
   *  a page whose text comes from git itself (its own proposal into a
   *  checkout, or skipped), whatever the review says; `strut/run-workflow`
   *  runs the person's assistant asking their own on a linked server. */
  answerGated?: (cfg: z.infer<TInput>, ctx: StepContext<TServices>) => Promise<unknown>;
  /** For a gated step: who may ACCEPT a proposal of it (src/proposals.ts).
   *  `admin`: only an ADMIN of this strut server (plans/member-rights.md) —
   *  the deployment key, an admin's session, a host's server holding the
   *  key — never a member's session or a person token, which may still
   *  reject. A turn whose person is known not to be an admin is refused
   *  the proposal itself (`admin_required:`), so none waits on nobody.
   *  `package/install` sets it. Absent: whoever may decide the proposal.
   *  A function decides it per call, at proposal time, and the record keeps
   *  its answer; one that throws is `admin` (`package/commit`: an admin's
   *  for a repository, the person's own for a release here). */
  approver?: "admin" | ((cfg: z.infer<TInput>, ctx: StepContext<TServices>) => Promise<"admin" | undefined>);
  /** A WORKER's step (plans/human-steps.md §5.1): one that decides from its
   *  own caller — the page's viewer, `ctx.actor` in `ctx.app` — and is never
   *  kept as a run. A signed-in visitor's page may call one its app grants
   *  (`signedInRefusal`), and the app monitor counts its volume per viewer.
   *  The `task/*` steps set it. */
  worker?: boolean;
  run: (
    cfg: z.infer<TInput>,
    ctx: StepContext<TServices>,
  ) => Promise<z.infer<TOutput>>;
  /** Called when a durable resume REPLAYS this step's journaled output
   *  instead of running it (RUN_CONTROL_SPEC §5): a wake, a restart, a
   *  person's resume. It puts back what `run` held in this process's memory
   *  and the park or the dead process let go — a job's hold (`job/dir`).
   *  Its config is resolved as for `run`; a throw fails the step. Most
   *  steps have none: a replay costs nothing. */
  onReplay?: (cfg: z.infer<TInput>, ctx: StepContext<TServices>, output: z.infer<TOutput>) => Promise<void>;
}

/** What a gated step says of itself on the person's card (`StepDef.describe`).
 *  A host shows the title, the summary and the dangers, and folds the rest
 *  under Details: say each thing once, in the place it belongs. */
export interface ProposalDescription {
  /** The headline: what happens, in one line ("Commit 15 changes to
   *  stakwork/strut-canvas → main"). */
  title?: string;
  /** One short line under it, when there is one worth seeing at a glance (a
   *  commit's message title, a page's description). Never what the title
   *  or the fields already say. */
  summary?: string;
  /** The facts the person decides on, for the card (src/proposal-card.ts
   *  clamps them: 12 fields, 500 chars a value), folded under Details.
   *  Nothing: the card is built from the step's input. */
  fields?: CardField[];
  /** Button labels; default Accept / Reject. */
  actions?: { accept: string; reject: string };
  /** False when `fields` leave part of what will run out. */
  full?: boolean;
  /** Inline-editable fields shown when a person clicks Edit on the card.
   *  Values are un-clamped and mapped back to input by `StepDef.applyEdits`. */
  editable?: EditableField[];
  /** The input to KEEP on the record in place of the one asked: the same
   *  input with a default the step read now filled in (`app/make-public`
   *  names the app's version live when asked), so the yes applies what the
   *  card showed and not what is there by then. Parsed by the step's schema;
   *  one that does not parse is ignored. */
  input?: unknown;
  /** A waiting proposal this one REPLACES (one `ProposalsCapability.waiting`
   *  found): strut closes it when this one is made — rejected, "Replaced by
   *  a newer card", its `replacedBy` this one — so the thread is left with
   *  one card. Ignored unless that one is still pending, of the same step,
   *  in the same thread. */
  replaces?: string;
}

/** One line of a proposal's card (`ProposalCard.fields`). */
export interface EditableField {
  key: string;
  label: string;
  value: string;
  kind?: "text" | "multiline";
  required?: boolean;
}

export interface CardField {
  label: string;
  value: string;
  kind?: "text" | "code" | "markdown" | "ref" | "diff";
  danger?: boolean;
  /** A setting most people need not read: a host folds it under "Details"
   *  (a host that does not know the flag shows it with the rest). A danger
   *  is never one. */
  detail?: boolean;
}

/** What running a step does outside the run (`StepDef.effect`). */
export type StepEffect = "read" | "write";

/** One of the caller's MCP servers (`POST …/run { mcp }`, src/mcp-servers.ts)
 *  — Hive's `McpServerConfig`, field for field. HTTP only: a caller names a
 *  URL to reach it at, never a process for strut to start. */
export interface McpServer {
  /** Prefixes its tools for the model (`<name>_<tool>`): letters, digits,
   *  `_` and `-`, unique per launch. */
  name: string;
  /** The server's Streamable HTTP endpoint, http(s). */
  url: string;
  /** Shorthand for `Authorization: Bearer <token>`. */
  token?: string;
  /** Request headers, for any other scheme; `token` wins on Authorization. */
  headers?: Record<string, string>;
  /** Only these of its tools (exact names, or globs: `get_*`); absent or
   *  empty = all. */
  toolFilter?: string[];
}

/** A file the caller attached to a launch (`POST …/run { attachments }`,
 *  src/ai/attachments.ts): saved under the run's artifacts when the run
 *  starts, so the bytes are never in the log — only this. */
export interface RunAttachment {
  name: string;
  mediaType: string;
  /** Bytes. */
  size: number;
  /** Where it is saved, relative to the run's artifact directory
   *  (`attachments/<name>`). */
  path: string;
  /** The run whose artifacts hold it, when not this one: a file an earlier
   *  turn of an agent's thread carried, which the agent hands its tools
   *  (`ctx.attachments`). Absent on what a run records. */
  runId?: string;
}

/**
 * A TRIAL (src/trials.ts, plans/claim-trials.md §3): the run replays one
 * case of a claim on a Concept, so that claim can judge it. A launch-level
 * field shaped like `branch`: on `run.start` and the summary, `ctx.trial`,
 * kept by a resume, inherited by every run the run starts. Nothing a trial
 * does leaves it: the job launcher answers that the job was held, a gated
 * call is not proposed, no wake and no callback follow its end, and a run on
 * another strut is held (`TRIAL_HELD`).
 */
export interface RunTrial {
  /** The `TestCase` replayed, by its id (src/graph/claims.ts `testCaseId`). */
  case: string;
  /** The claims it tested when it was launched: their checks judge the run
   *  whatever their policy, and each verdict names the case. */
  claims: string[];
  /** Optional target Concept root (Contract §2): when set, `verifyWork`
   *  always observes this Concept at its active `(version, treeVersion)` even
   *  when the solver never opened it or missed a newly added child Concept
   *  (routing miss). */
  root?: string;
  /** A past job's case (`Case.cut`, src/job-case.ts): when that job was
   *  asked, ISO. The run sees the server as it was then: the graph, its job
   *  lookups, its run reads and the conversations (src/runner.ts
   *  `bindTrial`), its Recent Work (context/recent) and its checkouts
   *  (git/checkout). It writes nothing to the graph and publishes nothing.
   *  Inherited by every run it starts, as the trial is. */
  cut?: string;
  /** With a `cut`: the Concepts the run reads as they are NOW, by name,
   *  whenever they were made: those the test is about (a page written because
   *  of that job, put to the job again) and those the past job's own turn read
   *  (`Case.read`), which it is told to follow. Each one's text and the link
   *  that puts it under its parent, not what was put under it since. A sealed
   *  claim's page is never named here: the list is in the run's log. */
  pages?: string[];
  /** A case with a person (`Case.person`): the turn of the sample this run
   *  answers, by run id, of the same workflow. Its input's `prompt` is what
   *  the stand-in for the person said to that turn's reply, and it belongs to
   *  that turn's work (src/work.ts), so the checks judge every turn as one. */
  after?: string;
  /** Keep every model call the run makes (`StepContext.calls`,
   *  src/model-calls.ts): its trial asked (`trial({ record })`), so a
   *  dataset can be built from its samples. */
  record?: true;
}

/** A run's recorded model calls (`RunTrial.record`): one record per agent
 *  loop, kept beside the run under a name of the loop's own and written
 *  again at each of its calls (`RunStore.putModelCalls`). */
export interface ModelCalls {
  put(name: string, record: unknown): Promise<void>;
}

/**
 * A run that `on:` started (plans/package-seams.md §2, src/packages/on.ts):
 * the package whose entry it is, what fired it, the run that did (or
 * `proposal:<id>`), and how many `on:` runs its chain holds with this one.
 * What fired it is a write — what happened to which node of which type — or
 * an event: a job turn's end (`job.ended`, plans/synthesis.md §3), naming
 * the job, or a worker's payout paid (`payout.paid`), naming the payout.
 * Set by strut's dispatch alone, recorded on `run.start`, read
 * back by a resume; what the run does fires no entry of its package, and
 * none past the chain's end.
 */
export type OnWriteMark = OnNodeMark | OnEventMark;

interface OnMarkBase {
  package: string;
  by: string;
  depth: number;
}

/** `on:` started the run for a node's write. */
export interface OnNodeMark extends OnMarkBase {
  op: "created" | "updated" | "deleted";
  type: string;
  ref_id: string;
}

/** `on:` started the run for an event: a job turn's end, or a payout paid
 *  (`by` is then `payout:<key>`: no run fired it). */
export type OnEventMark = (OnMarkBase & { event: "job.ended"; job: string }) | (OnMarkBase & { event: "payout.paid"; payout: string });

/** What a step answers in a trial instead of doing what would leave it. */
export const TRIAL_HELD = "held: this run is a trial, so nothing it starts leaves it";

/** Context passed to every step's `run` function.
 *
 * `services` is the consumer-defined capabilities bag — typically a
 * record of typed interfaces (graph store, file system, LLM client, …)
 * whose concrete implementations are swapped per environment.
 */
/** A step's own records beside the run log (`StepContext.records`). */
export interface StepRecords {
  append(record: unknown): Promise<void>;
  /** Every record appended since the last `drop`, oldest first. */
  read(): Promise<unknown[]>;
  drop(): Promise<void>;
}

export interface StepContext<TServices = unknown> {
  runId: string;
  path: string;
  /** The RUN's workflow: the flow it was launched with, whose name its
   *  events are written under and every event path begins with — slashes
   *  included, so `acme/linear/sync`'s step `fetch` runs at
   *  `acme/linear/sync/fetch` and the first `/` of a path is not where the
   *  workflow ends. A subflow's steps and an agent's tool calls see the
   *  run's, never their own frame's. Set by the runner; read it with
   *  `workflowOf(ctx)`, which also answers for a context built by hand. */
  workflow?: string;
  /** The PACKAGE of the frame this step runs in — the prefix of the
   *  workflow being executed (`acme/tools` for `acme/tools/summarize`),
   *  which a subflow's steps take from their own workflow, unlike
   *  `workflow`. A bare name the step looks up is found in it first
   *  (src/package-lookup.ts): an agent's grants read it. Absent outside a
   *  package. */
  package?: string;
  /** THIS frame's workflow, unlike `workflow`: a subflow's steps see the
   *  subflow's, and an agent's tool calls the agent's frame's. `sealed` is
   *  its YAML `sealed: true` (`src/sealed.ts`). Set by the runner; the
   *  graph's reader rule reads it (`src/graph/scope.ts`). */
  frame?: { workflow: string; sealed?: boolean };
  /** A workflow name as this frame means it — `<package>/<name>` when the
   *  frame's package holds that, else the name (src/package-lookup.ts). Set
   *  by the runner; a step that launches or reads a run by name (`run/*`,
   *  `meta/run-workflow`) asks it. */
  resolveWorkflow?: (name: string) => Promise<string>;
  scope: Record<string, unknown>;
  input: unknown;
  emit: (event: RunEvent) => Promise<void>;
  services: TServices;
  /** The step registry, populated by the runner. Lets a step that orchestrates
   *  OTHER steps (e.g. the `agent` step exposing registry step-types as LLM
   *  tools) look up their defs by type — without promoting itself to a
   *  runner-handled container step. Optional: absent when a step is invoked
   *  outside the runner (e.g. unit tests). Read-only by convention. */
  registry?: StepRegistry;
  settings?: Record<string, unknown>;
  /** Cooperative run control (RUN_CONTROL_SPEC §6). A step with a long
   *  internal loop should `await ctx.control?.checkpoint()` per iteration so
   *  pause/cancel take effect between iterations rather than only at the
   *  step's boundary. Optional (absent outside the runner, like `registry`);
   *  ignoring it just leaves the step coarse-grained. */
  control?: import("./run-control.js").RunControl;
  /** On resume: this step's own prior synthetic `step.end` outputs (keys are
   *  full event paths under this step's path, e.g. `wf/evolve#3`). A step
   *  that emits per-iteration synthetic `step.end` events can consume this to
   *  skip completed iterations (RUN_CONTROL_SPEC §5/§6). Absent on a fresh
   *  run or when there is nothing journaled under this step. */
  journal?: Record<string, unknown>;
  /** This step's own records, kept beside the run log while it runs and
   *  served by nothing (`RunStore.appendStepRecord`): what it needs to go on
   *  when the process dies under it, read back when a durable resume runs it
   *  again. The step drops them when it ends. Absent outside the runner and
   *  on a store that keeps none. */
  records?: StepRecords;
  /** Where the run keeps its model calls, when its trial asked for them
   *  (`RunTrial.record`): `resolveModel` records every call through it.
   *  Absent otherwise, and on a store that keeps none. */
  calls?: ModelCalls;
  /** True when this step is executing as an AGENT'S TOOL CALL (granted via
   *  `agentTools`) rather than as a step of the workflow's DAG. A step that
   *  acts on the caller's authority reads it: what a harness workflow does
   *  deliberately and what a model inside it decided to do are not the same
   *  actor (plans/claims.md §4.1, fixed point 3). */
  agentTool?: boolean;
  /** The step types the agent whose tool call this is asks a person before
   *  running (its `approve`, expanded, and its parent agent's): set by the
   *  agent step on its tools' context. `meta/run-step` refuses them, so a
   *  gated tool is not run around its ask. Absent outside an agent's tools. */
  gated?: ReadonlySet<string>;
  /** The step types the agent asks a person before running that are NOT
   *  among its tools (its `approve`, expanded, past its grants, and its
   *  parent agent's): `meta/run-step` proposes them, as it does a step that
   *  declares `approver`, so a step left out of the tools still waits for
   *  the person. Absent outside an agent's tools, and under an app. */
  asks?: ReadonlySet<string>;
  /** This step runs inside a version of a workflow the meta surface wrote
   *  (`source: agent`) on a strut whose host set `builder.reach`: the
   *  runner sets it, a subflow keeps it, and an agent's tool calls inherit
   *  it. Each step is then held to reach, as resolved (src/reach.ts). */
  aiAuthored?: boolean;
  /** The DATA ROOT (plans/app-journeys.md "Data root"): the one folder a
   *  step keeps data under that strut does not manage itself — a ledger, a
   *  database of its own, photos. The server's data folder on a live run,
   *  and the throwaway copy's on a journey's (src/journeys/copy.ts), so a
   *  step that keeps its data here never reaches live data from a test.
   *  `exec` hands it to its child as `STRUT_DATA_ROOT`. Set by the runner
   *  from `ctx.services.dataDir`; absent on a bare in-code bag. */
  dataRoot?: string;
  /** Set only when the step runs as an ACCEPTED proposal (src/proposals.ts
   *  `applyProposal`): which one, and who proposed it. A step that must
   *  only ever run on a person's yes requires it (`meta/set-automation`). */
  proposal?: { id: string; by: { workflow: string; runId: string } };
  /** The JOB this run was launched under (plans/jobs.md §1): a flat, global
   *  string the caller minted — `POST …/run { job }` — that every run of the
   *  job shares, whatever its workflow. `job/dir` hands out its directory;
   *  templates see it as `{{ $job }}`. Absent on a plain run. */
  job?: string;
  /** The job whose BUDGET the run spends (src/jobs.ts `budgetUsd`): `job`,
   *  unless the run was started for another job's work — a trial's sample
   *  run by a job's run spends that job's. What the gateway's link for the
   *  run and its grants sit under (src/mothership.ts), and where its cost is
   *  written. Absent with no job. */
  budgetJob?: string;
  /** The Concept BRANCH the run is on (src/branches.ts), a launch-level
   *  field like `job`: set by whoever launched the root, inherited by every
   *  run it starts, never in `input`. Its Concepts are the branch's (the
   *  bag's view, `bindBranch`). Absent: main, the live tree. */
  branch?: string;
  /** The run is a TRIAL (`RunTrial`, src/trials.ts), a launch-level field
   *  like `branch`: set by whoever launched the root, inherited by every run
   *  it starts, never in `input`. A trial starts nothing outside itself: a
   *  step that would start a job, record a proposal or reach another strut
   *  answers that it was held. */
  trial?: RunTrial;
  /** The run is a TEST's: a trial, a check's (`origin: "verify"`), or a run
   *  one of those started. A version it publishes names no job
   *  (`publishedFrom`, src/workspace.ts). Absent otherwise. */
  test?: true;
  /** The APP this call or run works for (plans/apps.md §5), the twin of
   *  `job`: set by the app door (`step_run`) for a page's call, and carried
   *  by a run the app launched (`run/launch`) — never by a launch body. A
   *  step that keeps something per app (its SQLite file, its declared
   *  graph types, its schedules) finds the app here. Absent otherwise. */
  app?: AppRef;
  /** The run was started from inside another (meta/run-step,
   *  meta/run-workflow): it carries that run's app and origin, and is never
   *  a page's own call (`pageCall`, src/run-step.ts), whatever app it
   *  carries. Absent otherwise. */
  nested?: true;
  /** The HOST this call came through (plans/people-and-hosts.md §3): set by
   *  the host's door alone (`step_run` on `POST /mcp` with a host key), never
   *  by a launch body, and not carried by a run the step launches. Absent
   *  otherwise. */
  host?: HostRef;
  /** The AUTOMATION whose fire this run is (plans/automations.md §6): set
   *  by the scheduler's launch alone, recorded on `run.start`, read back by
   *  a resume. Nothing a caller sends (`POST …/run`, `meta/run-workflow`)
   *  can set it, so a host step that acts on an automation's grant names
   *  the automation from here, never from the input. Absent otherwise. */
  automation?: { id: string };
  /** The job end(s) this run is the WAKE turn of (src/wake.ts): set by
   *  strut's wake alone, recorded on `run.start`, read back by a resume. An
   *  `agent` step with a `session` marks its turn line `wake: true`. */
  wake?: WakeMark;
  /** How this run starts a program (src/shell.ts `StartProgram`,
   *  plans/agent-containers.md §1): what the `agent` step's `bash` and search
   *  tools and `acp/prompt` start theirs with, and what the runner builds the
   *  run's `services.shell` over (so `exec`, git and the rest). The RUN's,
   *  never a step's config: in container mode its own sandbox's
   *  (`services.sandboxFor`), kept by its subflows and an agent's tool calls;
   *  a run it starts gets a sandbox of its own. Absent: `startLocal`, a
   *  child of this process. */
  startProgram?: StartProgram;
  /** Container mode: the run's sandbox, where `startProgram` starts every
   *  program (plans/agent-containers.md §2). `folders` are where a program
   *  may start, the run's own first; `sockets` is the run's socket folder.
   *  Absent in `local` mode. */
  sandbox?: { folders: readonly string[]; sockets: string };
  /** Who launched this run — an opaque string the host resolved from the
   *  request (plans/mothership-cost-control.md §2). Strut stores and forwards
   *  it, never interprets it. Absent when nobody is known. */
  actor?: string;
  /** `actor` is no known person of this strut's: another strut's key named
   *  them (`origin: "peer"` without `peerPerson`), the run is a stranger's
   *  (`public`), or one of those started it (`RunEvent.unknownActor`). What
   *  it publishes keeps the name and makes no `Person`, as its run's node
   *  has none (graph/projector.ts `personOf`). */
  unknownActor?: true;
  /** Who this run's spend is billed to: the actor, else the workflow's
   *  owner (§2, the principal rule). What `llmAuth` receives. */
  principal?: string;
  /** The CALLER's MCP servers (`POST …/run { mcp }`, src/mcp-servers.ts):
   *  what the launch handed strut to reach back into the caller — credentials
   *  included, so it is read by the `agent` step (its tools) and the launch
   *  steps that pass it on (job/start, job/continue, meta/run-workflow), and
   *  never logged. An agent with `mcp: false` hands its tools a context
   *  without it. Absent on a run launched without. */
  mcp?: McpServer[];
  /** The files the launch attached (`POST …/run { attachments }`), saved
   *  under the run's artifacts: an `agent` step of the workflow puts them on
   *  its prompt (`attachments`, default true), and job/start / job/continue
   *  hand the ones the model names on to the job. An agent with a `session`
   *  (strut's own, or one over ACP) hands its tools the files its thread's
   *  earlier turns carried too, after these, newest turn first, each with
   *  the `runId` that holds it. Absent on a run launched without. */
  attachments?: RunAttachment[];
  /** The agent session whose turn this tool call is (`turn` 0-based): set
   *  by an `agent` step with a `session` on the context its tools get, so
   *  a fact a tool saves can say which conversation and turn it came from.
   *  Absent outside such a turn. */
  agentTurn?: { session: string; turn: number };
  /** The coding agent whose turn this tool call is (acp/prompt's `agent`:
   *  a preset or a command line), set by an ACP turn on the context its
   *  tools get, so a job its job/start launches runs on the same agent. The
   *  launch named it, never the model. Absent on strut's own agent's tools. */
  acpAgent?: string;
  /** The model picked for that coding agent's turn (acp/prompt's `model`),
   *  beside `acpAgent`, so a job its job/start launches runs on it too.
   *  Absent when the turn named none: the job runs on the agent's own
   *  default, as the turn did. */
  acpModel?: string;
  /** The model strut's own agent turn runs on (canonical `provider/id`),
   *  set by the `agent` step on the context its tools get, so a job its
   *  job/start or job/continue launches runs on it when the person picked
   *  none: the turn's own default (the deployment's connected model, or
   *  its workflow's), not the job workflow's. Absent on an ACP turn's tools. */
  turnModel?: string;
  /** The effective thinking/reasoning effort strut's own agent turn runs at
   *  (`"high"` for Tinker models, else `cfg.reasoning`). Set by the `agent`
   *  step on its tools' context. */
  turnReasoning?: string;
  /** Hook set by an `agent` step on its tools' context so workflow-authoring
   *  tools (`meta/publish-workflow`, `meta/edit-workflow`) register newly
   *  published versions to be stamped with the step's cost and token usage. */
  onWorkflowPublished?: (published: { name: string; version: string }) => void;
  /** The run's own cost cap in dollars, when it has one below its
   *  workflow's (a public run's, plans/paid-runs.md §7): `stepAuth` hands it
   *  to `llmAuth`, and the Mothership's run link carries the smaller of the
   *  two. Absent on every other run. */
  maxCostUsd?: number;
  /** Register a run-scoped disposer: the runner calls every registered `fn`
   *  in its `finally` when the run settles — success, error AND cancel —
   *  newest first, each guarded, BEFORE the services bag's own `onRunEnd`.
   *  For a step that allocates something that must not outlive the run (a
   *  git worktree, a browser, a booted stack) and cannot reach the consumer's
   *  services hook. Subflow frames and an agent's tool-call steps share the
   *  run's list. Optional (absent outside the runner, like `registry`);
   *  a hard kill skips it like any in-process `finally`. */
  onRunEnd?: (fn: (info: RunEndInfo) => unknown) => void;
  /** PARK the run on `on` (src/park.ts, plans/human-steps.md §2): never
   *  returns. The step, and every step that depends on it, waits for `on`
   *  (`<prefix>:<id>`, a source registered under the prefix); the run leaves
   *  memory as `waiting` and is resumed from its journal when the source
   *  wakes it, so the step runs AGAIN from the top and must find what it
   *  started (keyed by `runId` and `path`) instead of starting it twice.
   *  Fails the step instead — an ordinary error — where nothing could wake
   *  the run: no source for the prefix, a single-step run, a public run, an
   *  agent's tool call. Absent outside the runner. */
  park?: (on: string) => never;
  /** Why `ctx.park` would fail the step here for a target of `prefix` (a
   *  single-step run, a public run, an agent's tool call, no source for the
   *  prefix), or undefined when it would park. For a step that must not
   *  START what it would wait on where nothing could wake the run: the
   *  `human` step asks before it makes a task. Absent outside the runner. */
  parkRefusal?: (prefix: string) => string | undefined;
}

/** What a run's teardown hooks (`ctx.onRunEnd`, `services.onRunEnd`) are told
 *  about the settled run. */
export interface RunEndInfo {
  /** The flow's name — the run-store key the run was written under. */
  workflow: string;
  origin?: RunOrigin;
  /** The run PARKED (src/park.ts): it is `waiting`, not ended. Per-run
   *  resources go as at any end; what runs at a run's real end (the verify
   *  pass, the projection) waits for it. */
  parked?: true;
  /** With `parked`: what it waits on. With `status: "cancelled"`: what the
   *  branches it stopped had parked on — a cancel that came after their
   *  last checkpoint. Each target's source is told, as for a cancel of a
   *  waiting run. */
  waitingOn?: string[];
  /** How the run ended, when it did (not `parked`). */
  status?: "success" | "error" | "cancelled";
}

/** Error handling options for a step. */
export interface StepOptions {
  retry?: { max: number; delayMs: number };
  onError?: Step;
  settings?: Record<string, unknown>;
}

/** A step instance in a workflow. */
export interface Step {
  id: string;
  type: string;
  config: Record<string, unknown>;
  depends?: string | string[];
  /** Gate condition: only run this step when the gate step it depends on
   *  evaluated to this value. `true`/`false` match the boolean result of
   *  an `if` gate. Omit to always run (no gating). */
  when?: boolean;
  options?: StepOptions;
}

/**
 * A declared mapping from a value in THIS workflow's run output to a `param`
 * default on a (possibly different) target workflow — the "promote a winner"
 * surface (Tier 2). After a run, the UI resolves each spec against the run's
 * output and offers a one-click "promote": write the resolved value into the
 * target's `params[param]` default and publish a new version. Fully generic —
 * nothing keys off a specific output name; the optimize loop just declares
 * `from: bestPrompt`, `to: <targetWorkflow>.<promptParam>`.
 *
 * Inert by itself: declaring a promote NEVER writes anything. Promotion is a
 * human-reviewed action (see the diff, click Apply); only then is the target's
 * param overwritten + a new version published.
 */
export interface PromoteSpec {
  /** Dotted path into this workflow's run output (e.g. `bestPrompt`,
   *  `best.prompt`, `results[0].prompt`). */
  from: string;
  /** Destination as `"<workflow>.<param>"` — the param default to overwrite.
   *  Split on the FIRST dot (workflow names contain no dots). */
  to: string;
  /** Optional human label for the UI (defaults to the `to` string). */
  label?: string;
}

/** A workflow (flow) definition. */
export interface Flow {
  name: string;
  input: z.ZodTypeAny;
  steps: Step[];
  /** Tunable default knobs (prompts, thresholds, sample sizes, …) exposed
   *  to step configs via `{{ params.* }}`. Distinct from `input`: `input`
   *  is the per-run subject (validated against `input`); `params` are the
   *  experiment surface (all defaults, sparsely overridden per run via
   *  `RunOptions.params`). Override precedence: run override > these
   *  defaults. Omit for workflows with no knobs. */
  params?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  /** The YAML `input:` block as written (`src/input-block.ts`) — what built
   *  `input` for a YAML flow, kept so the flow endpoint can return it and the
   *  Run form can be built from it. Absent when the workflow declares none. */
  inputBlock?: InputBlock;
  /** Declared "promote a run output → a target param default" mappings.
   *  Resolved against a run's output by the UI to offer one-click promotion
   *  of a winning value (e.g. an optimize loop's `bestPrompt`). */
  promotes?: PromoteSpec[];
  /** The YAML `sealed: true` — a grading harness (`src/sealed.ts`): the meta
   *  surface never runs it, reads its runs, or publishes anything that
   *  reaches it. Content like `claims:`, so it rides in the version hash. */
  sealed?: boolean;
  /** The YAML `peer:` — another strut may launch it (plans/federation.md
   *  §3): a peer-scoped launch of a workflow without it is refused. `true`:
   *  any peer request; `"person"`: only one whose credential names a person
   *  (scope `peer:person`, plans/chained-orchestrators.md §2). Content like
   *  `sealed:`, so it rides in the version hash. */
  peer?: PeerOpen;
  /** The YAML `retain:` — how long a finished run's log is kept
   *  (`src/retention.ts`): a window, or the newest N runs. */
  retain?: Retention;
}

/** Who another strut's request must be to launch a workflow: any peer
 *  (`true`), or one whose credential names a person (`"person"`). */
export type PeerOpen = true | "person";

/** Run event types for the JSONL log. */
export type RunEventType =
  | "step.start"
  | "step.end"
  | "step.error"
  | "step.retry"
  | "step.skipped"
  /** A completed step's journaled output was replayed on resume — zero cost,
   *  no side effects re-executed. Never a fake `step.end` (honest timings). */
  | "step.replayed"
  /** The step PARKED (src/park.ts): `on` is what it waits for. Not an error
   *  and not an end: a wake runs the step again, which starts a new attempt.
   *  A container a parked step stopped (subflow, foreach, loop) parks too,
   *  with everything below it in `on`. */
  | "step.parked"
  | "run.start"
  | "run.end"
  | "run.error"
  /** Terminal: the run tree was cooperatively cancelled (RUN_CONTROL_SPEC §3). */
  | "run.cancelled"
  /** Non-terminal markers so parked time is visible in the log (§4), and so a
   *  `run.resumed` after a terminal event reopens tails (§5.2). */
  | "run.paused"
  | "run.resumed"
  /** Non-terminal marker: cancel was REQUESTED. The run finalizes as
   *  `run.cancelled` at its next boundary — but if the process dies first,
   *  this marker is what tells boot-time auto-resume (§5.3) that the run
   *  was being cancelled, not cut off. */
  | "run.cancelling"
  /** Not terminal: every branch of the run ended or parked, and some parked
   *  (src/park.ts) — `on` is what it waits for. The summary says `waiting`;
   *  a wake resumes the run from its journal (`run.resumed { woken: true }`). */
  | "run.waiting"
  /** A piece of an agent's reply as the model writes it (`stream: true` on
   *  the agent step, plans/private-voice.md §3.4): `{ path, call, text,
   *  reset? }`, batched about every 50 ms. Kept in the log, never sent by the
   *  events sink, skipped by the UI and the folds. */
  | "reply.delta";

/** Who launched a run, when it was not a person or an API call. `"app"`:
 *  an APP's page, through `step_run` → `run/launch` (plans/apps.md §5, §11)
 *  — a person's click in the viewer's name, so the run carries `app` too. */
export type RunOrigin = "verify" | "schedule" | "peer" | "app" | "public" | "host";

/** Is a run's actor somebody this strut knows? Not a name another strut's key
 *  gave with no person's credential behind it, nor a stranger's, nor either
 *  handed on to a run it started (`unknownActor`). */
export const knowsActor = (run: { origin?: RunOrigin; peerPerson?: boolean; unknownActor?: boolean }): boolean =>
  !run.unknownActor && run.origin !== "public" && (run.origin !== "peer" || run.peerPerson === true);

/** How a PUBLIC run came in, beside who paid and which visit: the app whose
 *  page a visitor launched it from (never `app`, whose runs act for the app),
 *  and whether it is nobody's use: a load test's token carried it
 *  (src/tests.ts), or strut's own browser opened that page. */
export interface PublicVia {
  app?: string;
  test?: true;
}

/** The APP a run or a step works for (plans/apps.md §5): what `step_run`
 *  sets as `ctx.app` for the page's call, and what a run the app launches
 *  records on `run.start` as a job run records `job`. A workspace app at a
 *  version. (A JOB's app, a directory in a job's with no versions, is
 *  retired: plans/chained-orchestrators.md §6.) */
/** The job a PREPARED turn starts (plans/package-seams.md §7): a turn of the
 *  conversation workflow with no model, launched by `conversation/start`
 *  alone. job/start's fields: `brief` is its prompt. */
export interface PreparedJob {
  title: string;
  brief: string;
  kind?: string;
  repos?: string[];
  /** The package that started it (`ConversationRecord.from`), which the
   *  turn names when it says whose words the message is. strut's, never the
   *  caller's. */
  from?: string;
}

/** The turn that started a job (`RunEvent.startedBy`). */
export interface StartedBy {
  workflow: string;
  runId: string;
  /** The launching run's `input.session`, when it named one. */
  session?: string;
}

/** On a WAKE turn (src/wake.ts, plans/jamie-app.md §1): the job run it woke
 *  on — `peer` when that run was another strut's (`POST
 *  /conversations/wake`) — and `also` the others when several ended while
 *  the conversation was busy and went as one turn. A DECISION it woke on is
 *  `proposal` (the card's id) with the run that proposed it and that run's
 *  job, if any; the jobs come first. */
export interface WakeMark extends WakeOn {
  also?: WakeOn[];
}

/** One thing a wake turn woke on: a job's run, or a decided proposal. */
export interface WakeOn {
  job?: string;
  runId: string;
  peer?: string;
  /** With `peer`: what the job delivered, which only that strut holds
   *  (src/peer-jobs.ts). */
  artifacts?: ArtifactRef[];
  proposal?: string;
}

export type AppRef = WorkspaceAppRef;

export interface WorkspaceAppRef {
  name: string;
  version: string;
  /** A FIRST-PARTY page (plans/jamie-app.md §3): an app strut ships (a
   *  `strut/` name, a seeded version) shown to a person. Set by the app
   *  door alone (src/apps/tools.ts), never from a request, and carried by
   *  every run the page launches. Such a page acts with its viewer's own
   *  rights: their sessions, jobs, runs and proposals. */
  firstParty?: true;
  /** A PACKAGE's own `admin: true` app (src/apps/tools.ts `packageAdminOf`)
   *  shown to an admin: what lets strut's `staff/*` steps and
   *  `earnings/read` answer it as they answer strut's own admin pages (a
   *  package's Workers app, src/apps/workers-app.ts). Set by the app door
   *  alone, like `firstParty`, and carried by every run the page launches. */
  packageAdmin?: true;
  /** The VIEWER is an ADMIN of this strut server (plans/member-rights.md):
   *  the page's calls came with its full scope — the deployment key, an
   *  admin's session. Never for a member's session, a person token or a
   *  visitor. Set by the app door alone, like `firstParty`, and carried by
   *  every run the page launches, so a turn knows whether its person may
   *  accept what only an admin accepts (`StepDef.approver`). */
  admin?: true;
  /** A LINKED BOX's page (plans/peer-work-pages.md): the version is a copy
   *  of an app that lives on this peer, by our record's id for it (a
   *  customer's box). Set by the app door alone, from the copy's own record
   *  (src/apps/peer-pages.ts), never from a request: what lets a worker
   *  package answer such a page for that peer's work alone. */
  peer?: string;
  /** false: NOBODY'S USE of the app, a load test's call or strut's own
   *  browser looking at the page (app/look). Set by the app door alone and
   *  carried by every run the page launches, which the usage lines
   *  (src/usage.ts) then leave out. */
  use?: false;
}

/** A HOST's call of an app's tool (plans/people-and-hosts.md §3), as a step
 *  reads it on `ctx.host`. */
export interface HostRef {
  /** The host key's name (`STRUT_HOST_KEYS`). */
  name: string;
  /** The account that spoke, `<kind>:<key>` (`x-strut-account`). */
  account: string;
  /** Nobody linked the account: the call runs as the key's own actor. */
  unlinked: boolean;
}

/** Is this a first-party page's call or run (`AppRef.firstParty`)? */
export const isFirstParty = (app: AppRef | undefined): boolean => app?.firstParty === true;

/** A single event in the run log. */
export interface RunEvent {
  ts: string;
  runId: string;
  path: string;
  type: RunEventType;
  /** `reply.delta`: the tool call (`"text"` in text mode, `answer-<n>` for a
   *  forced final-answer turn) the piece belongs to, the text new since the
   *  last delta of that call, and `reset: true` when a new answer starts over
   *  what was said. */
  call?: string;
  text?: string;
  reset?: true;
  stepType?: string;
  input?: unknown;
  output?: unknown;
  /** On a `step.end`: the output fields its step's type declares a secret
   *  for whoever started the run (`StepDef.secretOutput`), by name — never
   *  the values. What lets any reader of the log blank them
   *  (src/run-secrets.ts `runSecrets`). */
  secretOutput?: readonly string[];
  error?: { message: string; stack?: string };
  durationMs?: number;
  iteration?: number;
  /** Content hash of the workflow version this run executes, recorded on
   *  `run.start` and again on a durable `run.resumed` — the version it runs
   *  on from there, another one when the resume moved it (§5.4; the newest
   *  wins, `executedWorkflowHash`). Resume refuses to replay a journal into
   *  a DIFFERENT DAG unless it compared the two (RUN_CONTROL_SPEC §5). */
  workflowHash?: string;
  /** On a `run.resumed` that moved the run onto another version (§5.4): the
   *  top-level steps that re-run because they changed in it. */
  changed?: string[];
  /** Content hash of the ACTIVE version of every workspace (custom) step
   *  this run can execute, keyed by step type — recorded on `run.start`, and
   *  again on `run.resumed` (a resume loads whatever is active THEN). A bare
   *  `type` runs the active version, so for those steps this is the ONLY
   *  record of which version a run executed; a PINNED step (`type@vN`)
   *  records its own on `step.start.stepVersion` instead. Without either,
   *  the verify pass writes no evidence for that step (plans/claims.md
   *  §3–§4). */
  stepHashes?: Record<string, string>;
  /** On a PINNED step's `step.start` (`type: name@vN`, src/step-ref.ts):
   *  the version label and the content hash of the version that ran. The
   *  step twin of `subflow` below; `stepType` stays the bare type. */
  stepVersion?: { version: string; hash: string };
  /** Cassette mode the run executed under, on `run.start`; absent = live. A
   *  `replay` run is a unit test against a fixture: real evidence, weaker
   *  than live. */
  cassette?: "record" | "replay";
  /** Who launched the run, on `run.start`; absent = a person or an API call.
   *  `"verify"`: the verify pass (a check) — such runs are never themselves
   *  verified, the recursion guard. `"schedule"`: an automation's fire
   *  (plans/automations.md) — a real execution, verified like any other.
   *  `"peer"`: launched over HTTP by another strut (a `peer`-scoped
   *  request, plans/federation.md §3) — the only runs a peer may cancel,
   *  pause or resume. `"public"`: launched by anyone through `POST
   *  /public/workflows/:name/run` (plans/paid-runs.md §6) — no actor, the
   *  workflow as published, its sessions under `public/<runId>/`. `"host"`:
   *  a turn a HOST launched with its key (plans/jamie-in-tribes.md §5.1) as
   *  the person it named — never an admin's, its sessions under
   *  `host/<host>/`, woken like a person's. */
  origin?: RunOrigin;
  /** On a host run's `run.start` (`origin: "host"`): the host's name, as in
   *  `STRUT_HOST_KEYS`. Read back by a resume. */
  host?: string;
  /** On `run.start` of a run a WORKFLOW key launched (src/workflow-keys.ts):
   *  the key's id, what lets that key read the run back, and nothing else. */
  workflowKey?: string;
  /** On a peer run's `run.start`: launched by a PERSON's credential (scope
   *  `peer:person`), so `actor` is the credential's own and the run may
   *  open that actor's sessions (plans/chained-orchestrators.md §2). Read
   *  back by a resume. */
  peerPerson?: true;
  /** On `run.start`: the conversation a PERSON's turn continues
   *  (plans/jamie-app.md §2.2) — a session outside the person's own ids
   *  (`<actor>`, `<actor>/…`) that they took a turn in, or a shared one,
   *  checked against the conversation index at launch. The run opens it as
   *  it is; a person token's run would open any other id under `peer/`, a
   *  first-party page's under `app/`. Read back by a resume and the graph
   *  projection. */
  continues?: string;
  /** On a scheduled run's `run.start`: the automation that fired it. */
  automation?: { id: string };
  /** On the `run.start` of a run a package's `on:` started: the write that
   *  fired it (`OnWriteMark`). */
  onWrite?: OnWriteMark;
  /** On `run.start`: who launched the run (`actor`) and who pays for it
   *  (`principal`) — see `StepContext`. Recorded so a resume bills the same
   *  person even if the workflow's owner has changed since. */
  actor?: string;
  principal?: string;
  /** On `run.start`: `actor` was handed on by a run whose own nobody here
   *  knows (`StepContext.unknownActor`), and this one's `origin` does not
   *  say so: a job it started, a package's `on:` run. Read back by a resume,
   *  when that run is long gone. */
  unknownActor?: true;
  /** On `run.start`: the job the run was launched under (plans/jobs.md §1),
   *  read back by a resume like `principal`. */
  job?: string;
  /** On `run.start`: the job whose budget the run spends, when not `job`
   *  (`StepContext.budgetJob`), read back by a resume. */
  budgetJob?: string;
  /** On `run.start`: the Concept branch the run is on (src/branches.ts),
   *  read back by a resume like `job`. */
  branch?: string;
  /** On `run.start`: the run is a trial (`RunTrial`), read back by a resume
   *  like `branch`. */
  trial?: RunTrial;
  /** On `run.start`: the APP the run was launched for (`origin: "app"`,
   *  plans/apps.md §5) — read back by a resume like `job`. */
  app?: AppRef;
  /** On `run.start`: the ORIGIN of the URL the launch asked to have the
   *  result POSTed to (`POST …/run { callback }`, src/callback.ts). The URL
   *  itself is the host's credential and never leaves the launch site. Or
   *  `{ room: true }`: delivered to the launching actor's room (src/rooms.ts). */
  callback?: { origin: string } | { room: true };
  /** On `run.start` / `run.resumed`: the caller's MCP servers
   *  (`POST …/run { mcp }`), by name and ORIGIN only — the URL's path and
   *  the credentials are the caller's, kept by the run store beside the log
   *  (`RunStore.setRunMcp`) and read by nothing that serves a request. */
  mcp?: Array<{ name: string; origin: string }>;
  /** On `run.start`: the files the launch attached (`POST …/run
   *  { attachments }`) — names, types, sizes and where the run's artifacts
   *  keep them, never the bytes. Read back by a resume. */
  attachments?: RunAttachment[];
  /** On `run.start`: the run's own cost cap in dollars, below the
   *  workflow's (a public run's, plans/paid-runs.md §7) — handed to every
   *  step as `ctx.maxCostUsd` and on to `llmAuth`. Read back by a resume. */
  maxCostUsd?: number;
  /** On a PRICED public run's `run.start` (plans/paid-runs.md §3 step 5,
   *  §6): the id of the credit token that paid for it — its sessions open
   *  under `public/<token id>/`. Read back by a resume. Never shown to a
   *  visitor (`PRIVATE_RUN_FIELDS`). */
  credit?: string;
  /** On a public run a VISITOR's app page launched (plans/paid-runs.md §10,
   *  item 10): the hash of the visit's secret its host sent
   *  (`x-strut-visit`, `visitorOfVisit`) — what lets that visit read its
   *  own run back, and nothing else. Never shown to a visitor
   *  (`PRIVATE_RUN_FIELDS`). Read back by a resume. */
  visitor?: string;
  /** On a PUBLIC run's `run.start`: how it came in (`PublicVia`), for the
   *  usage lines (src/usage.ts). Never shown to a visitor
   *  (`PRIVATE_RUN_FIELDS`). Read back by a resume. */
  via?: PublicVia;
  /** On a CHECK run's `run.start`: which check ran, over what. Lets the
   *  verify budget be computed from the run store alone (plans/claims.md
   *  §4.1): a subject's spend today is the cost of today's runs in its
   *  checks' buckets whose `verify.subject` is that subject. */
  verify?: { checkId: string; subject: string; sourceRunId: string; budgeted?: true };
  /** On a `subflow` step's `step.start`: the child workflow it is about to
   *  execute, as resolved at THAT moment — name, pinned version if any, and
   *  the content hash of the version that will run. A nested execution is an
   *  execution of the child workflow, and this is the only record of which
   *  version it was (the child resolves when the step runs, not at launch). */
  subflow?: { workflow: string; version?: string; hash?: string };
  /** Per-run param overrides, recorded on `run.start` so a durable resume
   *  re-executes steps with the SAME knob values the original run used. */
  params?: Record<string, unknown>;
  paramOverrides?: Record<string, Record<string, unknown>>;
  /** The launching run's id, recorded on `run.start` for a NESTED run (one
   *  attached under a parent controller — RUN_CONTROL_SPEC §2.2). Absent
   *  for a root run. Boot-time auto-resume (§5.3) resumes only roots: a
   *  parent re-executing its launching step relaunches its children. */
  parentRunId?: string;
  /** On a JOB run's `run.start`: the TURN that started it through
   *  `job/start` / `job/continue` (CALLBACKS.md §5) — the root run the host
   *  launched, and the `session` that launch named (the conversation). The
   *  job's `run.end` carries it, so a host hearing it on a per-person
   *  channel (a room) can find the conversation the job belongs to; a URL
   *  per conversation needs nothing. Absent when a host launched the job
   *  itself. */
  startedBy?: StartedBy;
  /** On `run.start`: the conversation (a session id) a HOST's launch named
   *  (`POST …/run { conversation }`, full scope): read wherever
   *  `startedBy.session` is, so a job turn the host launched itself wakes
   *  that conversation when it ends (src/wake.ts). Kept by a resume. */
  conversation?: string;
  /** On `run.start`: the host asked strut to wake this conversation when a
   *  job it started ends (`POST …/run { wake: true }`, full scope; src/wake.ts).
   *  Opt-in, so a host that still wakes on its own never gets two. Kept by a
   *  resume. */
  wakeAsked?: true;
  /** On a WAKE turn's `run.start` (src/wake.ts): the job run it woke on. */
  wake?: WakeMark;
  /** On a PREPARED turn's `run.start` (`conversation/start`,
   *  plans/package-seams.md §7): the job it starts with no model. Kept by a
   *  resume. */
  prepared?: PreparedJob;
  /** On `step.parked` and `run.waiting`: what the step or the run waits for
   *  (`<prefix>:<id>`, src/park.ts). */
  on?: string[];
  /** On a `run.resumed` a WAKE launched (src/park.ts): a parked run going on
   *  because what it waited for happened. Never counted as a restart by the
   *  boot-time crash-loop guard. */
  woken?: true;
  /** On a `run.resumed` boot's auto-resume launched after the process
   *  before STOPPED CLEANLY (a SIGTERM: an update, a backup; `markCleanStop`
   *  in createStrut.ts): the run was cut off by a planned restart, not a
   *  crash. Never counted by the boot-time crash-loop guard (§5.3). */
  planned?: true;
  /** On a `run.resumed` that UNPAUSED a live run (RUN_CONTROL_SPEC §4) —
   *  not a durable resume after a crash or a failure, which the boot-time
   *  crash-loop guard counts (§5.3). */
  live?: true;
  /** Graph nodes this step reported touching (the provenance convention,
   *  plans/generic-storage.md "v2") — lifted verbatim from the output's
   *  `_nodes` marker on `step.end`, exempt from any truncation. The graph
   *  projector turns them into `ACCESSED` edges. */
  nodes?: AccessedNode[];
  /** On an `agent` step's `step.end` (and a sub-agent's tool-call
   *  `step.end`): the whole session — system prompt, task prompt, every
   *  generated turn — as AI SDK model messages, untruncated. Lifted from
   *  the output's `withMessages` marker; never part of the output itself,
   *  so templates, parent agents and run.json stay slim. */
  messages?: unknown[];
  /** On a tool call's `step.start` / `step.end` / `step.error` (an agent's
   *  built-in or `agentTools`-granted tool, `wrapToolsWithEmit` in
   *  steps/core/agent.ts): the AI SDK's own id for that call, read from the
   *  tool's `execute(input, opts)` — the key that joins the event to the
   *  same call's `tool-result` part in the agent's transcript
   *  (`step.end.messages`), where the full result lives. Absent outside a
   *  tool call. */
  toolCallId?: string;
  /** On a tool call's `step.end`: the `artifacts` its result declared
   *  (`liftedArtifacts`, src/artifact-refs.ts) — the log keeps only a
   *  preview of a tool's result, and a page following the run reads its
   *  work products from here (plans/work-products.md §3). A workflow
   *  step's are in its `output`. */
  artifacts?: Record<string, unknown>[];
  /** On the `step.end` of a step that called a model — an `agent`, an
   *  `llm`, a sub-agent's tool call — or waited on a run that did
   *  (`meta/run-workflow`): what it spent, lifted from the output's
   *  `withUsage` marker. On a `step.error` too, when the step spent before
   *  it failed (the error is marked the same way), and on either, what its
   *  failed attempts before spent. A run's spend is the sum of these. */
  modelCalls?: number;
  usage?: TokenUsage;
  cost?: number;
}

// ── Provenance convention: which graph nodes did a step touch? ─────────────

/** One graph node a step read or wrote, by its stable `ref_id`. `name` is
 *  the node's label when the step touched it: the record outlives a rename
 *  and a delete, and a reader needs no graph to show it. */
export interface AccessedNode {
  ref_id: string;
  node_type?: string;
  name?: string;
  /** Set when the node is in ANOTHER strut's graph (plans/federation.md
   *  §2.2): the caller's id for that peer — the handle rule, never a URL.
   *  Absent: this strut's own graph. A `ref_id` means something only against
   *  the graph of the strut that recorded it, so no reader resolves a tagged
   *  ref locally: the projector writes no edge for it, the run flyout shows
   *  it under the peer. `strut/run-workflow` tags what a peer's run touched. */
  peer?: string;
  /** A Concept whose docs were opened (`graph/graph-get`, so `context/concept`
   *  too): the version that read returned (`graph/concept-version.ts`). It is
   *  what makes the run an observation of that Concept for the claims about
   *  it (`verify.ts`): recorded at the read, never looked up afterwards.
   *  Absent on a write, a traversal, and a node a launched run touched. */
  version?: string;
  /** Whole-tree version of a Concept's subtree (`readConceptTreeVersion`,
   *  Contract §2) recorded alongside `version` when the Concept was opened. */
  treeVersion?: string;
  /** True when this Concept is sourced from git (strut's own or a package's). */
  seeded?: true;
  /** Repository the seeded Concept comes from (`host/owner/name`), when known. */
  seededRepo?: string;
}

const ACCESSED_NAME_MAX = 200;

const ACCESSED_NODES_KEY = "_nodes";

/**
 * Mark a step's output with the graph nodes it touched. The marker is a
 * NON-enumerable own property of the output value (object or array), so it
 * rides along in-process — to the runner and `wrapToolsWithEmit`, which lift
 * it onto the `step.end` event of a workflow step and of an agent's tool call
 * — but never reaches the model, downstream `{{ }}` expressions, or a JSON
 * serializer. Refs are deduplicated by `ref_id`;
 * empty lists and non-object outputs (error strings) are left unmarked.
 *
 * WHAT to report: the nodes the caller NAMED — fetched by ref or by key,
 * expanded, created, edited, moved. Never what came back as a list (search
 * hits, the neighbors or children returned): a node an agent was shown is
 * not a node it chose to read.
 * Returns `output` for chaining: `return withAccessedNodes(result, refs)`.
 */
export function withAccessedNodes<T>(output: T, nodes: Array<AccessedNode | null | undefined>): T {
  if (output === null || typeof output !== "object") return output;
  const seen = new Set<string>();
  const list: AccessedNode[] = [];
  for (const n of nodes) {
    if (!n || typeof n.ref_id !== "string" || !n.ref_id || seen.has(n.ref_id)) continue;
    seen.add(n.ref_id);
    list.push({
      ref_id: n.ref_id,
      ...(typeof n.node_type === "string" && n.node_type ? { node_type: n.node_type } : {}),
      ...(typeof n.name === "string" && n.name.trim() ? { name: n.name.trim().slice(0, ACCESSED_NAME_MAX) } : {}),
      ...(typeof n.peer === "string" && n.peer.trim() ? { peer: n.peer.trim() } : {}),
      ...(typeof n.version === "string" && n.version ? { version: n.version } : {}),
      ...(typeof n.treeVersion === "string" && n.treeVersion ? { treeVersion: n.treeVersion } : {}),
      ...(n.seeded ? { seeded: true as const } : {}),
      ...(typeof n.seededRepo === "string" && n.seededRepo.trim() ? { seededRepo: n.seededRepo.trim() } : {}),
    });
  }
  if (list.length === 0) return output;
  Object.defineProperty(output, ACCESSED_NODES_KEY, { value: list, enumerable: false, configurable: true, writable: true });
  return output;
}

/** Fold one run event's `nodes` into `into`, one entry per ref_id carrying
 *  the latest call's type and name — how a step that launched another run
 *  reports what that run touched (`strut/run-workflow` over a peer's tail,
 *  `meta/run-workflow` over a child's log). `peer` tags a ref that carries no
 *  tag of its own; a ref already tagged keeps it, as it was recorded.
 *  For peer nodes, `version` is preserved for read-only remote provenance. */
export function foldAccessedNodes(into: Map<string, AccessedNode>, event: RunEvent, peer?: string): void {
  if (event.type !== "step.end" || !Array.isArray(event.nodes)) return;
  for (const n of event.nodes) {
    if (!n || typeof n.ref_id !== "string" || !n.ref_id) continue;
    const prev = into.get(n.ref_id);
    const node_type = n.node_type ?? prev?.node_type;
    const name = n.name ?? prev?.name;
    const tag = n.peer ?? peer;
    const version = tag ? (n.version ?? prev?.version) : undefined;
    const seeded = n.seeded || prev?.seeded ? (true as const) : undefined;
    const seededRepo = n.seededRepo ?? prev?.seededRepo;
    into.set(n.ref_id, {
      ref_id: n.ref_id,
      ...(node_type ? { node_type } : {}),
      ...(name ? { name } : {}),
      ...(tag ? { peer: tag } : {}),
      ...(version ? { version } : {}),
      ...(seeded ? { seeded } : {}),
      ...(seededRepo ? { seededRepo } : {}),
    });
  }
}

/** The nodes a step output was marked with (see `withAccessedNodes`), else
 *  undefined. */
export function accessedNodesOf(output: unknown): AccessedNode[] | undefined {
  if (output === null || typeof output !== "object") return undefined;
  const v = (output as Record<string, unknown>)[ACCESSED_NODES_KEY];
  return Array.isArray(v) && v.length > 0 ? (v as AccessedNode[]) : undefined;
}

// ── Transcript marker: what did an agent step's model see and say? ─────────

const MESSAGES_KEY = "_messages";

/**
 * Mark a step's output with the model session behind it (`RunEvent.messages`).
 * Same mechanism as `withAccessedNodes`: a NON-enumerable own property, so it
 * rides along in-process — to the runner, which lifts it onto the `step.end`
 * event — but never reaches `{{ }}` templates, a parent agent's tool result,
 * or a JSON serializer. Empty lists and non-object outputs are left unmarked.
 */
export function withMessages<T>(output: T, messages: unknown[] | undefined): T {
  if (output === null || typeof output !== "object" || !messages?.length) return output;
  Object.defineProperty(output, MESSAGES_KEY, { value: messages, enumerable: false, configurable: true, writable: true });
  return output;
}

/** The session a step output was marked with (see `withMessages`), else
 *  undefined. */
export function messagesOf(output: unknown): unknown[] | undefined {
  if (output === null || typeof output !== "object") return undefined;
  const v = (output as Record<string, unknown>)[MESSAGES_KEY];
  return Array.isArray(v) && v.length > 0 ? v : undefined;
}

// ── Media marker: what should the model SEE beside a tool-step's output? ────

/** One file a tool-step shows the model beside its output — a screenshot,
 *  most often. `data` is the raw bytes, or base64 when a string. */
export interface MediaPart {
  mediaType: string;
  data: string | Uint8Array;
  filename?: string;
}

const MEDIA_KEY = "_media";

/**
 * Mark a step's output with media the MODEL should see when the step runs as
 * an agent tool (`agentTools`): `buildRegistryTools` hands the model the
 * output as JSON text plus one file part per entry. Same mechanism as
 * `withAccessedNodes` / `withMessages`: a NON-enumerable own property, so it
 * rides along in-process but never reaches `{{ }}` templates, the event
 * log's output preview, `run.json`, or a JSON serializer — the bytes belong
 * in the run's artifacts; the marker is the model's view of them. Empty lists
 * and non-object outputs are left unmarked. Returns `output` for chaining.
 */
export function withMedia<T>(output: T, media: MediaPart[] | undefined): T {
  if (output === null || typeof output !== "object" || !media?.length) return output;
  Object.defineProperty(output, MEDIA_KEY, { value: media, enumerable: false, configurable: true, writable: true });
  return output;
}

/** The media a step output was marked with (see `withMedia`), else undefined. */
export function mediaOf(output: unknown): MediaPart[] | undefined {
  if (output === null || typeof output !== "object") return undefined;
  const v = (output as Record<string, unknown>)[MEDIA_KEY];
  return Array.isArray(v) && v.length > 0 ? (v as MediaPart[]) : undefined;
}

// ── Stop marker: a tool-step that ends the agent's turn ─────────────────────

const STOP_KEY = "_stop";

/**
 * Mark a step's output as ENDING THE TURN of the agent that ran it as a tool
 * (`agentTools`): a device that has not answered, an approval waiting on a
 * person. The loop runs no further tool round; one answer turn follows
 * (`src/steps/core/agent.ts`). Same mechanism as the markers above: a
 * NON-enumerable own property, so the model, `{{ }}` templates, the event
 * log and `run.json` see the plain output — and a step whose output happens
 * to carry a `stop` field means nothing by it. Non-object outputs are left
 * unmarked. Returns `output` for chaining: `return withStop({ status: "pending" })`.
 */
export function withStop<T>(output: T): T {
  if (output === null || typeof output !== "object") return output;
  Object.defineProperty(output, STOP_KEY, { value: true, enumerable: false, configurable: true, writable: true });
  return output;
}

/** Whether a step output was marked with `withStop`. */
export function stopOf(output: unknown): boolean {
  return output !== null && typeof output === "object" && (output as Record<string, unknown>)[STOP_KEY] === true;
}

// ── Usage marker: what did a step's model calls spend? ──────────────────────

/** What model calls spent: how many, their tokens, and their cost in dollars
 *  at aieo's list prices (an estimate, not the gateway's bill). */
export interface ModelUsage {
  modelCalls: number;
  usage: TokenUsage;
  cost: number;
}

const USAGE_KEY = "_usage";

/**
 * Mark a step's output with what its model calls spent. The runner and
 * `wrapToolsWithEmit` move it onto the step's `step.end` as `modelCalls`,
 * `usage` and `cost` — fields of their own, never cut with the output — and
 * TAKE it off the output as they do (`takeUsage`): a `pack`, a subflow or
 * `run.end` handing the same object on reports nothing a second time, so a
 * run's spend is the sum of its `step.end` events. The `agent` and `llm`
 * steps mark their outputs, and `meta/run-workflow` marks its result with
 * the totals of the run it waited on. Non-object outputs are left unmarked.
 * A step that FAILS after spending marks the error it throws the same way
 * (the `agent` step does), and the runner puts it on the `step.error`.
 */
export function withUsage<T>(output: T, spent: ModelUsage | undefined): T {
  if (output === null || typeof output !== "object" || !spent) return output;
  Object.defineProperty(output, USAGE_KEY, { value: spent, enumerable: false, configurable: true, writable: true });
  return output;
}

/** The spend a step output was marked with (see `withUsage`), else undefined. */
export function usageOf(output: unknown): ModelUsage | undefined {
  if (output === null || typeof output !== "object") return undefined;
  return (output as Record<string, unknown>)[USAGE_KEY] as ModelUsage | undefined;
}

/** The spend a step output was marked with, as `step.end` fields, taken
 *  off the output; `{}` when it carries none. */
export function takeUsage(output: unknown): Partial<ModelUsage> {
  const v = usageOf(output);
  if (!v) return {};
  delete (output as Record<string, unknown>)[USAGE_KEY];
  return { modelCalls: v.modelCalls, usage: v.usage, cost: v.cost };
}

/** Result of running a workflow. */
export interface RunResult {
  runId: string;
  /** `waiting`: the run PARKED (src/park.ts) — not an end; it goes on when
   *  a wake resumes it. */
  status: RunStatus;
  output?: unknown;
  /** `budget`: the budget that refused it, when one did (src/pulse.ts). */
  error?: { message: string; stack?: string; budget?: string };
  /** With `waiting`: what it waits for. */
  waitingOn?: string[];
}

/** How a run stands once its runner returned. */
export type RunStatus = "success" | "error" | "cancelled" | "waiting";

/** One part of a record in the archive (`src/run-archive.ts`): a run's
 *  event log today. */
export interface ArchivedPart {
  /** The object's key in the bucket, prefix included. */
  key: string;
  /** The part's size when it was uploaded. The object is this very log
   *  while the local one is exactly this long (a log only grows). */
  bytes: number;
  /** The object's size (the part gzipped). */
  size: number;
  /** When it was uploaded. */
  at: string;
}

/** Where one part of a record is (plans/retention.md). A part with no
 *  state is on this disk and has never been uploaded. */
export interface PartState {
  /** The bucket holds it. A resume drops the summary, and this with it, so
   *  a run that went on is uploaded again. */
  archive?: ArchivedPart;
  /** Retention took it off this disk then: to the bucket when `archive` is
   *  set (the next read restores it), else deleted. */
  evictedAt?: string;
  /** When a read last brought it back from the bucket; the sweep leaves it
   *  a day, then evicts it again. */
  restoredAt?: string;
}

/** The parts of a run that retention moves (plans/retention.md). */
export interface RunParts {
  /** The event log (`events.jsonl`), with everything else in the run's
   *  directory but `run.json`. */
  log?: PartState;
}

/** True when the run's log is not on this disk: deleted by retention, or
 *  in the bucket (`parts.log.archive`) until a read restores it. */
export function logEvicted(s: { parts?: RunParts } | null | undefined): boolean {
  return Boolean(s?.parts?.log?.evictedAt);
}

/** The summary with one part's state replaced. */
export function withPart<S extends { parts?: RunParts }>(s: S, part: keyof RunParts, state: PartState): S {
  return { ...s, parts: { ...s.parts, [part]: state } };
}

/** Run summary written to run.json. */
export interface RunSummary {
  /** Where the run's parts are once retention has moved them
   *  (`src/retention.ts`, plans/retention.md): `log` today. Absent: all
   *  here. */
  parts?: RunParts;
  /** The run died with its process and never wrote a summary; retention
   *  wrote this one when it evicted the log (`src/retention.ts`). */
  crashed?: boolean;
  /** The run's parent, when it was a child run. */
  parentRunId?: string;
  runId: string;
  workflow: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** `waiting`: the run PARKED (src/park.ts) and is not over — `finishedAt`
   *  is when it parked; a wake clears this summary and the run goes on. */
  status: RunStatus;
  /** With `waiting`: what it waits for (`<prefix>:<id>`). */
  waitingOn?: string[];
  input: unknown;
  output?: unknown;
  error?: { message: string; stack?: string };
  /** The automation that fired this run, if one did. On the SUMMARY (not
   *  only `run.start`) so "this automation's last successful run" is a scan
   *  of summaries, never of event logs (plans/automations.md §5). */
  automation?: { id: string };
  /** Who launched the run and who was billed for it (see `StepContext`). */
  actor?: string;
  principal?: string;
  /** The job the run was launched under (plans/jobs.md §1) — on the summary
   *  so a job's deliverables resolve from it alone (`…/runs/:runId/artifacts`). */
  job?: string;
  /** The Concept branch the run was on (src/branches.ts), as on `run.start`. */
  branch?: string;
  /** The run was a trial (`RunTrial`), as on `run.start`. */
  trial?: RunTrial;
  /** Who launched the run, when it was not a person or an API call (as on
   *  `run.start`) — on the summary so a run list can badge a scheduled, a
   *  peer's or an app's run without reading its log. */
  origin?: RunOrigin;
  /** The app the run was launched for (plans/apps.md §11) — on the summary
   *  so a fold by app is a summary scan; `origin: "app"` says who launched. */
  app?: AppRef;
  /** The visit a visitor's app page launched it from (as on `run.start`,
   *  plans/paid-runs.md §10) — on the summary so a visit's own runs are a
   *  summary scan. */
  visitor?: string;
  /** How a public run came in, as on `run.start`. */
  via?: PublicVia;
  /** Content hash of the workflow version the run executed (as on
   *  `run.start`) — on the summary so "runs per version" is a summary scan. */
  workflowHash?: string;
  /** Executions per step type in this run's whole log (subflows included —
   *  they log inline), so step usage is a scan of summaries, never of event
   *  logs (`step-stats.ts`). Always written by the runner; absent only on
   *  summaries written before it existed. See `countSteps`. */
  stepCounts?: StepCounts;
  /** What the run's model calls spent: the sum of its `step.end` events'
   *  `modelCalls` / `usage` / `cost` — sub-agents included, and a run it
   *  waited on (`meta/run-workflow`), so summing summaries counts such a
   *  child twice. Absent when nothing called a model. See `countUsage`. */
  totals?: ModelUsage;
}

/** Keyed by `stepType` as emitted — a step an agent called as a tool is
 *  `tool:<type>`. `step.end` = success, `step.error` = error (once per
 *  execution, after retries); `step.replayed` is not an execution. */
export type StepCounts = Record<string, { success: number; error: number; lastAt: string }>;

/** A step definition with erased generics, for use in the registry.
 *
 * The runtime is intentionally untyped over services — a registry can
 * hold steps from different consumers expecting different service
 * shapes, and the runner just hands each step whatever was passed in
 * via `RunOptions.services`. Type safety lives at `defineStep` time.
 */
export interface AnyStepDef {
  type: string;
  description?: string;
  /** See `StepDef.example`. */
  example?: string;
  /** Backend-only description, inputs and steps (see `StepDef.graphNotes`). */
  graphNotes?: GraphNotes;
  input: z.ZodTypeAny;
  output: z.ZodTypeAny;
  /** Optional source code for in-code steps (see `StepDef.source`). */
  source?: string;
  /** Sealed from the meta surface (see `StepDef.sealed`, `src/sealed.ts`). */
  sealed?: boolean;
  /** Secret names it reads (see `StepDef.secrets`). */
  secrets?: string[];
  /** Read or write (see `StepDef.effect`). */
  effect?: StepEffect;
  /** Config fields its run events never keep (see `StepDef.redact`). */
  redact?: readonly string[];
  /** Output fields only the run's launcher reads (see `StepDef.secretOutput`). */
  secretOutput?: readonly string[];
  /** Which pending proposals one of its own waits for (see `StepDef.after`). */
  after?: { step: string; when: (cfg: any, input: unknown) => boolean };
  /** The person's card's title and summary (see `StepDef.describe`). */
  describe?: (cfg: any, ctx: StepContext<any>) => Promise<ProposalDescription | undefined>;
  /** Map inline card edits back onto the step's input (see `StepDef.applyEdits`). */
  applyEdits?: (cfg: any, ctx: StepContext<any>, edits: Record<string, string>) => Promise<unknown> | unknown;
  /** What an applied proposal of it did, in a line (see `StepDef.outcome`). */
  outcome?: (output: any) => string | undefined;
  /** Its own answer to a gated call (see `StepDef.answerGated`). */
  answerGated?: (cfg: any, ctx: StepContext<any>) => Promise<unknown>;
  /** Who may accept a proposal of it (see `StepDef.approver`). */
  approver?: "admin" | ((cfg: any, ctx: StepContext<any>) => Promise<"admin" | undefined>);
  /** A worker's step (see `StepDef.worker`). */
  worker?: boolean;
  run: (cfg: any, ctx: StepContext<any>) => Promise<any>;
  /** What a replay puts back in memory (see `StepDef.onReplay`). */
  onReplay?: (cfg: any, ctx: StepContext<any>, output: any) => Promise<void>;
}

/** Step registry — maps step type names to their definitions. */
export type StepRegistry = Record<string, AnyStepDef>;

// ── Builder functions ──────────────────────────────────────────────────────

/**
 * Define a new step type. Used in step definition files.
 *
 * ```ts
 * export default defineStep({
 *   type: "http",
 *   input: z.object({ url: z.string() }),
 *   output: z.any(),
 *   async run(cfg, ctx) { ... },
 * });
 * ```
 */
export function defineStep<
  TType extends string,
  TInput extends z.ZodTypeAny,
  TOutput extends z.ZodTypeAny,
  TServices = unknown,
>(
  def: StepDef<TType, TInput, TOutput, TServices>,
): StepDef<TType, TInput, TOutput, TServices> {
  return def;
}

/** The run's workflow (`StepContext.workflow`). A context the runner did
 *  not build — a test, a host running a step itself, a proposal's apply —
 *  may not carry one: then its path's first segment, which is what every
 *  caller read before the field existed, and the workflow for any name
 *  without a `/`. A partial context with no path at all is `""`. */
export function workflowOf(ctx: Partial<Pick<StepContext<unknown>, "path" | "workflow">>): string {
  return ctx.workflow ?? (ctx.path ?? "").split("/")[0] ?? "";
}

/**
 * Create a step instance for use in a workflow's `steps` array.
 *
 * ```ts
 * step("check", "http", { url: "{{ input.url }}" })
 * step("check", "http", { url: "/health" }, { retry: { max: 3, delayMs: 1000 } })
 * ```
 */
export function step(
  id: string,
  type: string,
  config: Record<string, unknown>,
  options?: StepOptions & { depends?: string | string[]; when?: boolean },
): Step {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(id)) {
    throw new Error(
      `Invalid step id "${id}": must match [a-zA-Z_][a-zA-Z0-9_]*`,
    );
  }
  const { depends, when, ...opts } = options ?? {};
  const hasOpts = Object.keys(opts).length > 0;
  return {
    id,
    type,
    config,
    ...(depends != null ? { depends } : {}),
    ...(when != null ? { when } : {}),
    ...(hasOpts ? { options: opts } : {}),
  };
}

/**
 * Define a workflow.
 *
 * ```ts
 * export default flow("deploy", {
 *   input: z.object({ service: z.string() }),
 *   steps: [
 *     step("kick", "http", { url: "/deploy", method: "POST" }),
 *     step("done", "log", { message: "deployed {{ input.service }}" }),
 *   ],
 * });
 * ```
 */
export function flow(
  name: string,
  opts: { input: z.ZodTypeAny; steps: Step[]; params?: Record<string, unknown> },
): Flow {
  // Validate step id uniqueness within this flow
  const ids = new Set<string>();
  for (const s of opts.steps) {
    if (ids.has(s.id)) {
      throw new Error(
        `Duplicate step id "${s.id}" in flow "${name}"`,
      );
    }
    ids.add(s.id);
  }
  return {
    name,
    input: opts.input,
    steps: opts.steps,
    ...(opts.params != null ? { params: opts.params } : {}),
  };
}

/** LLMs sometimes pass an object-valued arg as a JSON *string* (e.g.
 *  run_workflow's `input`). The template engine then sees a string, so
 *  `{{ input.owner }}` resolves to undefined and every field fails validation.
 *  Defensively parse a JSON string back into the object/array it represents;
 *  leave anything else untouched. */
export function coerceJsonArg(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}
