import type { StepRegistry, RunResult } from "../core.js";
import type { WorkspaceStore } from "../workspace.js";
import type { RunStore } from "../store.js";
import type { SecretInfo } from "../secret-store.js";
import type { PeersCapability } from "../peers.js";
import type { ElicitationRequest } from "./elicitation.js";
import type { GraphBackend } from "../graph/backend.js";
import type { ArtifactRef } from "../artifact-refs.js";
import { lsSteps } from "./stepHelpers.js";

/** Offer the builder chat the `graph_walk` tool (walk-tool.ts). Off for now —
 *  the code stays in the repo; flip to `true` to bring it back. */
export const GRAPH_WALK_TOOL_ENABLED = false;

// ── Types ──────────────────────────────────────────────────────────────────

export interface AiDeps {
  workspace: WorkspaceStore;
  registry: StepRegistry;
  store: RunStore;
  /** The chat's actor (`ChatMeta.actor`): the runs the builder launches are
   *  billed to it, and a workflow it publishes with no owner adopts it
   *  (plans/mothership-cost-control.md §2). Optional. */
  actor?: string;
  /** The resolved LLM model ID driving this builder turn (canonical
   *  `provider/id`), recorded on workflow versions the builder publishes. */
  model?: string;
  /** The effective thinking/reasoning effort driving this builder turn
   *  (`"high"` for Tinker models, else `"provider-default"`). */
  reasoning?: string;
  /** Called when `create_workflow` or `edit_workflow` writes a new version,
   *  so the chat loop can stamp the turn's accumulated cost and token usage. */
  onWorkflowPublished?: (published: { name: string; version: string }) => void;
  /** Local directory for cassettes (`run_step` record/replay). Optional:
   *  without it, cassette modes report an error instead of recording. */
  dataDir?: string;
  getRegistry: () => Promise<StepRegistry>;
  /** Whether custom-step publishing is allowed (false when the registry was
   *  injected at construction). Defaults to enabled when unset. */
  publishingEnabled?: boolean;
  /** Capabilities bag threaded into `run_workflow` so the chat agent can test
   *  workflows whose steps reach external systems via `ctx.services` (Neo4j,
   *  LLM, the optimize loop's `optimizer`, …). Without it, the agent could
   *  only run service-free core/lib workflows. */
  services?: unknown;
  /** Read-only view of the deployment's secret store (NAMES + metadata only —
   *  never values) so the agent can reference existing credentials when
   *  authoring steps and tell the user which to add. Optional: the
   *  `list_secrets` tool degrades gracefully when absent. */
  secrets?: { list(): Promise<SecretInfo[]> };
  /** The other struts this one may call (peers.ts; plans/federation.md
   *  §2.2): offers `list_peers` and the `peer` argument on list_workflows /
   *  get_workflow / run_workflow. Optional: absent → neither is offered. */
  peers?: PeersCapability;
  /** Build-time shell access for the chat builder's `bash` tool: commands run
   *  with cwd at the server's data dir (artifacts/ and a scratch/ dir for
   *  clones/experiments are visible) under a SCRUBBED
   *  env (see shell.ts — server API keys never reach model-authored
   *  commands). Optional: without it the bash tool isn't offered.
   *  `sandbox`, in container mode (plans/agent-containers.md §4): each
   *  command runs in a sandbox it hands `use`, in the sandbox's own folder
   *  (`folders[0]`), never in the data dir. The file tool stays on `cwd`. */
  shell?: { cwd: string; sandbox?: <T>(use: (box: import("../shell.js").RunSandbox) => Promise<T>) => Promise<T> };
  /** The strut graph backend, when the deployment has one (the graph-backed
   *  workspace, or any wired Neo4j). Offers the read-only `graph_query`
   *  tool so the builder can verify what its `graph/*` steps wrote. Optional:
   *  without it the tool isn't offered. */
  graph?: GraphBackend;
  /** The `graph_walk` decider, injected (tests). Absent → resolved per call
   *  like graph/walk's (jev, else the deployment's language model). */
  walkEvaluate?: import("./walk-tool.js").WalkToolDeps["evaluate"];
  /** The claims layer (plans/claims.md), where the host turned it on (a
   *  graph workspace, `StrutOptions.claims` not false): offers the claim
   *  tools and the `claims` arg on the publish tools, and puts the claims
   *  section in the system prompt. Optional: absent → none of that. */
  claims?: import("../claims-authoring.js").ClaimsAuthoring | null;
  /** Automations (plans/automations.md): offers list_automations /
   *  set_automation / delete_automation. Optional: absent → not offered. */
  automations?: import("../scheduler.js").Automations;
  /** The verify pass (plans/claims.md §4), wherever `claims` is: backs
   *  `verify_run` / `add_evidence`, runs `publish` checks after a publish,
   *  and verifies kept `run_step` runs. Optional: without it claims can
   *  still be authored, but nothing produces evidence. */
  verifier?: import("../verify.js").Verifier | null;
  /** "This chat launched run `runId` and wants its verdict": the host wakes
   *  the chat with a `[verify-notification]` when that run's verify pass
   *  settles. Optional: without it the evidence is still written. */
  watchVerify?: (runId: string) => void;
  /** Cap on one of the builder's tool results, each string and the whole
   *  (`capToolResults`): the env cap bounded by the model's window, so one
   *  result fits in the room above the compaction mark (plans/compaction.md
   *  §4). Absent → the env cap alone. */
  toolResultMaxChars?: number;
  /** The cap on the builder's DOCUMENT reads (get_workflow, get_step —
   *  `DOCUMENT_TOOLS`): the window's headroom alone, no env ceiling, so a
   *  workflow the builder is asked to edit is read whole up to ~176k chars
   *  on a 1M window. Absent → `toolResultMaxChars`. */
  documentMaxChars?: number;
  /** Web tools for the builder — `web_search` + `web_fetch` (the same pair
   *  the agent step ships): built per turn by createStrut for the chat's
   *  resolved provider via `createWebTools` (src/llm.ts; native on
   *  anthropic, Exa search + guarded HTTP fetch elsewhere). Optional:
   *  absent → not offered (tests, embedders). */
  webTools?: Record<string, unknown>;
  /** Which LLM providers have a key configured (secret store or env), for
   *  the system prompt — so the builder only writes `model:` values a run
   *  can actually use. `listed`: the models the deployment allows
   *  (`STRUT_MODELS`), which then replace the providers and their keys.
   *  Optional: without it the prompt says nothing. */
  models?: { default: string; available: string[]; keyNames: Record<string, string>; listed?: string[] };
  /** The HOST's section of the system prompt (`StrutOptions.chatSystem`),
   *  resolved for this turn: what the deployment knows and strut does not.
   *  Appended verbatim after strut's own rules. Optional: absent → the
   *  prompt is strut's alone. */
  hostSystem?: string;
  /** A run's declared deliverables (src/artifact-refs.ts) resolved to the
   *  links the run callback carries — createStrut's `artifactRefs`. With it,
   *  run_workflow's result and get_run's summary carry `artifacts`. Optional:
   *  absent → neither does. */
  artifactRefs?: (runId: string, output: unknown, job?: string) => Promise<ArtifactRef[] | undefined>;
  /** This server's public base URL (no trailing slash), for a caller OUTSIDE
   *  the UI — the MCP door (src/ai/mcp.ts): a strut-relative artifact link
   *  in a result is made absolute and carries the scope's read token
   *  (`?t=`, auth.ts), and create_workflow / edit_workflow / run_workflow /
   *  get_run results carry a `ui` deep link. Absent (the chat, whose flyout
   *  opens runs itself): links stay relative and there is no `ui`. */
  publicUrl?: string;
  /** Dispatch-mode `run_workflow` (see `plans/dispatch-run-notifications.md`).
   *  When present, a run still executing after `waitMs` converts to detached:
   *  the tool returns a `{ status: "running", runId }` stub immediately and
   *  hands the pending promise to `onDetach` — the host (createStrut's chat
   *  block) tracks it and wakes the chat with a `[run-notification]` message
   *  when it settles. Absent (tests / non-chat embedders) → the tool awaits
   *  the run to completion, exactly as before. `hint` is what the tool tells
   *  the model to do about a detached run — in its description and the
   *  stub's `note`: the chat's default says a [run-notification] will come;
   *  the MCP door says to poll get_run with `wait`. */
  detach?: {
    waitMs: number;
    onDetach: (info: {
      workflow: string;
      runId: string;
      startedAt: number;
      promise: Promise<RunResult>;
    }) => void;
    hint?: string;
  };
  /** Register a chat-launched run with the host's controller registry
   *  (RUN_CONTROL_SPEC §2.2) so it is cancellable/pausable and listed as
   *  live. Optional: without it, runs are simply uncontrolled (tests,
   *  embedders). The returned untrack belongs in the launch's finally. */
  trackRun?: (
    workflow: string,
    runId: string,
    parentRunId?: string,
  ) => { controller?: import("../run-control.js").RunController; untrack: () => void };
  /** Control a LIVE run in this process (cancel / pause / resume), the same
   *  path the HTTP control endpoints take. Enables the chat `cancel_run` /
   *  `pause_run` / `resume_run` tools — so a builder that launched a run
   *  (run_workflow auto-detaches long ones) can also stop it. Optional:
   *  without it the tools aren't offered. */
  controlRun?: (
    workflow: string,
    runId: string,
    action: "cancel" | "pause" | "resume",
    force?: boolean,
  ) => Promise<{ ok: true; runId: string; state: string } | { ok: false; error: string }>;
  /** Resume a run: unpause a live one, or durably resume a dead one (failed,
   *  cancelled, cut off) under its own id — on `version` ("active", "vN";
   *  omitted = the version it executed), re-running from `from`. Enables
   *  resume_run's durable form; without it resume_run only unpauses. */
  resumeRun?: (
    workflow: string,
    runId: string,
    body: { from?: string; version?: string },
  ) => Promise<{ ok: true; runId: string; [key: string]: unknown } | { ok: false; error: string }>;
  /** Elicitation (plans/elicitation.md): record a question on the chat —
   *  `ask_user` (a form) or `request_secret` (a link to strut's secret page;
   *  the value never reaches a model). The host keeps ONE open elicitation
   *  per chat (a new one replaces it; the replaced id comes back), and the
   *  agent's stopWhen ends the turn on the call. Optional: without it
   *  neither tool is offered. */
  openElicitation?: (req: ElicitationRequest) => Promise<{ elicitationId: string; url?: string; replaced?: string }>;
}

// ── System prompt ──────────────────────────────────────────────────────────

/**
 * The tools the builder's prompt names, by ROLE (plans/builder-job.md §1):
 * one text — strut's workflow dialect (`builderDialect`), the "Tools"
 * section and the procedure — rendered for two surfaces. The builder CHAT
 * (`CHAT_TOOLS`: the tools of src/ai/tools.ts) and the builder JOB
 * (`JOB_TOOLS`: the meta/* twins, the app/* steps and the graph reads that
 * src/workflows/builder.yaml grants; src/builder-seed.ts renders
 * `builderRules(JOB_TOOLS)` into its `params.system`). `chat` is what
 * differs beyond the names: the chat's prompt ends with the steps listing,
 * a long run_workflow detaches and a notification wakes the next turn, a
 * question ends the turn (ask_user), a file lives under the data
 * directory, and it has tools no twin plays (bash, graph_query,
 * request_secret, schedules, peers). The job has none of that: it waits on
 * its runs, asks in its reply's `ask`, publishes a whole text through one
 * upsert (meta/edit-workflow for `edits`), works in the job's directory
 * and has no shell. The chat's rendering is the prompt the chat
 * always had, byte for byte (prompts.test.ts pins it): it heads every
 * chat's cached prefix, so a change to it is a change to every chat's.
 *
 * A third rendering is a PAGE (`PAGE_TOOLS`, plans/one-job-agent.md §2):
 * the `Workflow Language` Concept, the same rules for the `job` agent to
 * open. It is the job's rendering but for two lines (`page`): that agent
 * has a shell, in the job's directory, and it reads the rules as a page it
 * opened, so no other page is "listed at the end of this prompt". The
 * builder job's rendering is pinned as the chat's is
 * (builder-seed.test.ts).
 */
export interface BuilderTools {
  chat: boolean;
  /** The `Workflow Language` page's rendering, for the `job` agent. */
  page?: boolean;
  listSteps: string;
  searchSteps: string;
  getStep: string;
  listSecrets: string;
  createStep: string;
  editStep: string;
  runStep: string;
  listWorkflows: string;
  getWorkflow: string;
  validateWorkflow: string;
  /** Publishes a NEW workflow — and, on the job, a new version too (one upsert). */
  createWorkflow: string;
  runWorkflow: string;
  listRuns: string;
  getRun: string;
  searchRuns: string;
  /** Heals a failed run in place (RUN_CONTROL_SPEC §5.4). */
  resumeRun: string;
  /** A new version of an existing workflow by `edits`. */
  editWorkflow: string;
  /** Rollback: a prior version made active. */
  setActiveVersion: string;
  setCategory: string;
  cancelRun: string;
  pauseRun: string;
  graphGet: string;
  /** The app/* steps as this surface names them, by prefix: `app_build`, `app/build`. */
  app: string;
}

export const CHAT_TOOLS: BuilderTools = {
  chat: true,
  listSteps: "list_steps",
  searchSteps: "search_steps",
  getStep: "get_step",
  listSecrets: "list_secrets",
  createStep: "create_step",
  editStep: "edit_step",
  runStep: "run_step",
  listWorkflows: "list_workflows",
  getWorkflow: "get_workflow",
  validateWorkflow: "validate_workflow",
  createWorkflow: "create_workflow",
  runWorkflow: "run_workflow",
  listRuns: "list_runs",
  getRun: "get_run",
  searchRuns: "search_runs",
  resumeRun: "resume_run",
  editWorkflow: "edit_workflow",
  setActiveVersion: "set_active_version",
  setCategory: "set_workflow_category",
  cancelRun: "cancel_run",
  pauseRun: "pause_run",
  graphGet: "graph_get",
  app: "app_",
};

export const JOB_TOOLS: BuilderTools = {
  chat: false,
  listSteps: "meta/list-steps",
  searchSteps: "meta/search-steps",
  getStep: "meta/get-step",
  listSecrets: "meta/list-secrets",
  createStep: "meta/create-step",
  editStep: "meta/edit-step",
  runStep: "meta/run-step",
  listWorkflows: "meta/list-workflows",
  getWorkflow: "meta/get-workflow",
  validateWorkflow: "meta/validate-workflow",
  createWorkflow: "meta/publish-workflow",
  runWorkflow: "meta/run-workflow",
  listRuns: "meta/list-runs",
  getRun: "meta/get-run",
  searchRuns: "meta/search-runs",
  resumeRun: "meta/resume-run",
  editWorkflow: "meta/edit-workflow",
  setActiveVersion: "meta/set-active-version",
  setCategory: "meta/set-workflow-category",
  cancelRun: "meta/cancel-run",
  pauseRun: "meta/pause-run",
  graphGet: "graph/graph-get",
  app: "app/",
};

/** The job's names, as the `Workflow Language` page says them. */
export const PAGE_TOOLS: BuilderTools = { ...JOB_TOOLS, page: true };

/** The builder's PROCEDURE — the "Workflow:" steps that end its rules (how
 *  a session goes: reuse first, read a step before using it, validate,
 *  publish, run, debug). */
function builderProcedure(t: BuilderTools): string {
  return `Workflow:
1. Call ${t.listWorkflows} FIRST (when its result says the list was cut, call it again with a query for what the user asked). If an existing workflow already does what the user asks, REUSE it — run it with the right input${t.chat ? ", or schedule it with set_automation" : ""} — instead of building a new one, and do what its description says to set it up (${t.getWorkflow} for the full YAML). Build a new workflow only when none fits.
2. ${t.chat ? `Available step types are listed at the end of this prompt, as they were when this chat started — a step created since, by you or anyone, is not in that list. Use search_steps only if you need to find something by keyword; use list_steps only to re-list after new custom steps.` : `No step listing comes with this prompt: find step types with ${t.searchSteps} (keywords) and ${t.listSteps} (browse).`}
3. Call ${t.getStep} for EVERY step type you will use. It returns the config's JSON Schema (each field's meaning and default), the output shape, a description, and a YAML example (\`example\`, or at the end of the description) — you MUST read it before writing. Do not guess config fields.
4. If a needed step doesn't exist, author it with ${t.createStep} (or ${t.editStep} to revise one), then it's available by its type. For a step that hits an external API, test it in isolation with ${t.runStep} BEFORE wiring it into a workflow: ${t.runStep}(type, config, cassette:"record") once to capture a fixture, then ${t.runStep}(..., cassette:"replay") + ${t.editStep} to iterate offline until the output is right.
5. Call ${t.validateWorkflow} on the YAML and fix every error (warnings are judgment calls) — ${t.chat ? "create_workflow / edit_workflow refuse" : `${t.createWorkflow} refuses`} to publish while errors remain. Then call ${t.createWorkflow} with the final YAML (${t.chat ? "or edit_workflow to publish a new version of an existing workflow — get_workflow to read it first" : `a name you published before gets the next version — ${t.getWorkflow} to read it first`}).
6. Call ${t.runWorkflow} with a sample input to test it — pass "input" as a JSON OBJECT (e.g. { "owner": "vercel", "repo": "next.js", "pull_number": 1 }), NOT a JSON string. Report the result (success/error, output, or which step failed) to the user.${t.chat ? " If the run auto-detaches (see run_workflow above), report the launch and end your turn — the [run-notification] will bring you back." : ""}
7. To debug a failure or inspect prior behavior, use ${t.listRuns} + ${t.getRun}. Once you have fixed what a run failed on, ${t.resumeRun} that run rather than starting it over: what succeeded replays, and the steps you changed re-run on the version you published. After running a workflow that writes to the graph (graph/create-node, graph/create-triplet, …), ${t.chat ? "verify the result with graph_query (when offered) — count the nodes/edges you expected and read back a sample's properties —" : "count what it wrote and read a sample back with graph/query"} rather than trusting the step's status alone.

Be concise. Don't over-explain.`;
}

/** The chat's procedure. Also the MCP door's `instructions`
 *  (src/ai/mcp.ts), where the whole prompt would be too long; the prompt
 *  itself is served there as the `workflow-builder` prompt. */
export const BUILDER_PROCEDURE = builderProcedure(CHAT_TOOLS);

/** strut's workflow DIALECT: the YAML's shape, params and input, templates
 *  and quoting, the LLM-vs-code split, caps, branching, subflows, loops,
 *  agents, errors, and authoring a step on the `ctx.services` contract —
 *  in the surface's tool names. */
function builderDialect(t: BuilderTools): string {
  return `A workflow is YAML with this shape:

name: my-workflow
params:
  greeting: hello
steps:
  - id: fetch
    type: http
    config:
      url: "https://httpbin.org/json"
  - id: done
    type: log
    config:
      message: "{{ params.greeting }}: {{ fetch.body }}"

Rules:
- "params" (optional, top level) are the workflow's tunable knobs with their defaults — prompts, thresholds, model names, padding/size limits. Reference them as {{ params.name }}. Put anything a user might want to vary between runs there instead of hard-coding it in a step: ${t.runWorkflow}(params) overrides them per run without publishing a version.
- "input" (optional, top level) declares the run payload's fields: name: { type: string|number|boolean|json, required?, default?, description? } — a field is required unless it has a default or says required: false. With it, a run fails before any step when a required field is missing or a value has the wrong type, and the UI builds its Run form from it; without it any object is accepted. Prefer declaring it when the workflow reads {{ input.* }}.
- Step ids must be unique, alphanumeric + underscores only.
- Steps run sequentially by default (each depends on the previous).
- Use "depends" to control ordering. depends: [] means run immediately (parallel).
- Use {{ }} templates to reference previous step outputs or the workflow's input payload, e.g. {{ fetch.body.name }} or {{ input.url }} (where "input" is the object passed to ${t.runWorkflow}; you choose its shape). {{ $runId }} is the current run's id — use it when a workflow should return where its files are (see ctx.services.artifacts below); {{ $job }} is the job the run was launched under (POST …/run { job }), undefined on a plain run — the job/dir step gives a job's directory and git/checkout's workdir keeps a checkout in it.
- ALWAYS WRAP TEMPLATE VALUES IN QUOTES. A YAML value that starts with "{{" is otherwise parsed as an object, not a string — e.g. \`pull_number: {{ input.pull_number }}\` silently becomes an object and the step fails with "expected number, received object". Write \`pull_number: "{{ input.pull_number }}"\`. A sole \`"{{ expr }}"\` still preserves the value's real type (a number stays a number) — so quoting does NOT turn a number into a string.
- Use === for equality in expressions, not ==.
- A value that may be missing (a skipped step's output, an empty list's first item): read it with ?. (\`"{{ post?.error }}"\`) and default it with ?? (\`"{{ plan.skipped[0]?.linked ?? 0 }}"\`). ? :, && and || short-circuit as in JS — only the side taken is evaluated — so \`"{{ xs.length > 0 ? xs[0].n : 0 }}"\` holds on an empty list.
- Arrays support a WHITELIST of methods with single-param arrow lambdas: map, filter, find, join, includes, slice — e.g. \`"{{ search.map(n => n.ref_id) }}"\` or \`"{{ prs.filter(p => p.merged).map(p => p.title).join(', ') }}"\`. Lambda bodies are single expressions (no statements); no other methods exist (no reduce/sort/flatMap).

Division of labor (LLM vs code):
- LLM steps (llm, agent) do judgment: find, classify, summarize, decide. Code does computation: arithmetic, unit/format conversion, parsing, offsets, counting, sorting, dedup. Never ask a model to convert or add numbers — have it return the raw value it found, in whatever form the source used, and compute in code (an exec script or a custom step; a {{ }} template can add a fixed offset but cannot parse). Models get arithmetic quietly and unreproducibly wrong; code is testable with ${t.runStep}.
- Timestamps are the canonical case (clipping media, transcripts, logs): a moment may be written as hh:mm:ss, mm:ss, or plain seconds — in the user's input, in captions, or in a model's own answer. Accept every form at the boundary, convert to seconds ONCE in code, and do every offset/duration/end-time calculation there. The llm step that locates the moment returns the timestamp string exactly as it appears in the source; a code step turns it into the numbers ffmpeg needs.
- When a model must hand a value to code, set \`schema\` so it arrives as a typed field, not as prose to regex.
- The same split applies to the system/prompt you write for an agent step inside a workflow: expose a tool step for the math (or use a typed schema whose values code post-processes) rather than letting the agent compute in its head.

Long inputs and missing results:
- Do not invent size caps. An llm/agent prompt holds far more than you think: current models take 200k–1M tokens of input, and a 200k-token context is ~450k chars of timestamped transcript (~2–4 chars per token) — a 2.5-hour podcast fits in one call. Pass the whole input unless it truly exceeds the model's context; never slice it to a round number "to be safe".
- Never silently truncate. If an input genuinely does not fit, narrow it in code first (keyword search over the transcript, keep the windows around the hits) or split it (foreach over chunks, then merge the per-chunk answers). If anything was dropped, the step must FAIL with a message saying what was dropped — a workflow must never quietly continue on a partial input.
- "Not found" is a failure, not a degenerate answer. Give a locate/extract schema an explicit escape hatch (found: boolean, or nullable fields) so the model can say it found nothing, and have the code step that consumes the result throw when found is false. Never "repair" an empty quote or a start === end span into a deliverable: a run that reports success with a garbage output is worse than one that fails, because nobody notices.

Caps (agent maxSteps, loop/foreach maxIterations, item counts, timeouts, spend ceilings):
- A cap is a runaway guard, not a budget: it is there so a broken run stops instead of going forever. Set it far above what a healthy run needs — ~10× your honest estimate — so the normal case never touches it. A cap a healthy run can hit quietly degrades the output (an agent forced to answer before it finished, a list cut short).
- The defaults are already runaway guards: leave a cap unset unless the task needs more room, and never lower one "to be safe" or "to keep costs down".

Branching (if):
- The "if" step is a GATE. It evaluates "cond" and returns a boolean.
- Downstream steps branch using "depends: <if-id>" plus "when: true" or "when: false".
- Each branch can be a chain of multiple steps — they all flow from the gate via "depends".
- A step that fans in (depends on both branches) runs as long as at least one branch ran.
- Example:
    - id: check
      type: if
      config:
        cond: "{{ input.fast }}"
    - id: quick
      type: log
      config: { message: "fast path" }
      depends: check
      when: true
    - id: slow
      type: log
      config: { message: "slow path" }
      depends: check
      when: false

Subflows:
- The "subflow" step calls a PUBLISHED workflow by name (and optional version).
- Config: { workflow: "<name>", version?: "<version>", input: { ... } }.
- The referenced workflow must already exist on this server.

Loops:
- The "loop" step repeats a single body step until "until" is true or "maxIterations" is hit.
- Inside the body's config and the "until" expression, {{ $current }} is the previous iteration's output (undefined on the first iteration).
- Call ${t.getStep}("loop") for the exact config shape.

Agent (tool-using sub-agent):
- The "agent" step runs an autonomous LLM tool-loop over a working dir (cwd) — use it for open-ended tasks (explore/diagnose/edit a codebase, drive + fix an app) that a fixed DAG can't express. It returns a free-form report (set "finalAnswer"), a STRUCTURED object (set "schema"), or text.
- "TOOLS ARE STEPS": expose any registry step-types as the agent's tools via agentTools: ["my/tool-a", "my/tool-b"] — each step's input schema becomes the tool, its run() the executor (reaching ctx.services like any step). Build a stateful tool by pairing a tool-step with a per-run service in ctx.services. Every tool call shows as a nested run event, so the loop is visible/inspectable.
- Prefer this agentic pattern over the "loop" step when control flow is dynamic (the model decides the next action) or when a hard stop must still produce a deliverable (loop throws if it never converges; an agent always returns its report).
- Domain knowledge an agent works from (a practice area's conventions, what a field means, how a procedure goes) lives in a Concept of the knowledge graph, never pasted into params.system: a "context/concept" step before the agent (config: { name: "<concept>" }) renders the Concept and the kinds under it, and the agent's system ends with {{ <that step's id>.text }}, after the workflow's own prompt. Grant the agent graph/graph-get so it can open the Concepts under it (else set the step's tool: ""). Edited once, the Concept reaches every workflow that reads it, and a package build offers it with the workflow.
- Call ${t.getStep}("agent") for the exact config (cwd, system, prompt, finalAnswer/schema, agentTools, toolFilter, model, maxSteps).

Error handling:
- Any step can have options.onError: <Step> as a fallback that runs if the step fails (after retries, if any).
- Inside the onError step's config, {{ $error }} is available — it has { message, stack, cause } (cause is the flattened Error cause chain, "" when there is none).
- Example:
    - id: deploy
      type: http
      config: { url: "https://api.example.com/deploy", method: POST }
      options:
        retry: { max: 3, delayMs: 1000 }
        onError:
          id: alert
          type: log
          config: { message: "deploy failed: {{ $error.message }}" }

Authoring custom steps (${t.createStep} / ${t.editStep}):
- If no existing step does what you need, you can write one. ${t.createStep} makes a NEW step type; ${t.editStep} publishes a new version of an existing custom step (v1 → v2 …, with rollback). Built-in core/lib steps can't be edited.
- A bare "type: <name>" always runs the step's ACTIVE version, so editing a step (or ${t.setActiveVersion}) changes every workflow that uses it on their next run. To hold one workflow at a version, pin it: "type: <name>@v2" (custom steps only; the version label from ${t.getStep} / list versions). Pin when the user asks for it or when a workflow must not pick up later edits; otherwise leave it bare.
- A step MUST be self-contained TypeScript:
    import { z, defineStep } from "strut";   // the ONLY runtime import
    export default defineStep({
      type: "my/step",
      description: "what it does + output shape",
      input: z.object({ /* config fields */ }),
      output: z.any(),
      async run(cfg, ctx) {
        // cfg = resolved config; reach external capabilities via ctx.services
        return { /* output */ };
      },
    });
- External capabilities come from ctx.services — a deployment-provided bag. The STANDARD capabilities (always injected by the standard server — do NOT read engine source to discover them, this is the complete contract):
    - ctx.services.http(url, { method?, headers?, body?, query? }) — a fetch-like transport. Returns a PLAIN object { status, ok, headers, body } (body is parsed JSON when JSON). Use this for ALL network/API calls — NOT the global fetch. (It returns a serializable object so the call can be recorded/replayed by ${t.runStep}'s cassette, and it keeps secrets out of your code path.)
    - ctx.services.secrets.get("ENV_NAME") — read an API key / token. Use this for ALL credentials — NOT process.env. (Secrets read this way are automatically scrubbed from recorded cassettes.) Call ${t.listSecrets} to see which credential NAMES already exist; reference an existing name, and if the one you need is missing, ${t.chat ? "call request_secret (when offered; else tell the user to add it in the Secrets dialog). You can never see a value — never ask the user to paste one into this chat." : "name it in your reply's `ask.secret` (the NAME alone) and say in `ask.message` what it is for: the person types the value into a box under your question and it is stored on this server, and your next turn begins `[secret] NAME stored` (or `[secret] NAME is already set here`) — then go on and use it. One secret per turn. You can never see a value — never ask for one, in the reply or anywhere else."}
    - ctx.services.artifacts — per-run file storage, keyed by ctx.runId (retained after the run; one run cannot reach another's files). dir(runId) → absolute path of the run's dir, created on demand; write(runId, relPath, content) → absolute path written (subdirs created); read(runId, relPath) → Uint8Array (Buffer.from(bytes).toString() for text); list(runId) → sorted relative paths. Use it for scratchpad/store-retrieve patterns and files later steps or humans need; put RELATIVE paths in step output. A step output over 8 MB as JSON (STRUT_STEP_OUTPUT_MAX_BYTES) fails the step, and so does a tool result an agent's tool returns — large data always goes in a file here, never in the output. An agent step with cwd at dir(runId) sees the same files, and so does an exec step (its cwd defaults to that dir). Every file in it is served by the strut server at GET /artifacts/<runId>/<relPath> (video/audio/images/pdf/text with the right content-type, anything else as a download) — so a workflow that produces a file for a human should end with a pack step returning e.g. { clip: "/artifacts/{{ $runId }}/clip.mp4" }, and when you report a run's result to the user, give that path as a link on the server's URL.
    - ctx.services.shell({ cmd, args?, cwd, stdin?, env?, timeoutMs?, maxOutputChars? }) — run a program (no shell; args verbatim) and get a PLAIN { code, signal, stdout, stderr, truncated, timedOut, durationMs }. Use this — NOT child_process — when a step wraps a CLI. The child env is scrubbed (no server keys); pass credentials via env explicitly. Never throws on a non-zero exit: check code. For a plain "run this command/script" workflow step you don't need a custom step at all — use the built-in exec step.
    - ctx.services.graph — the deployment's knowledge graph, when it has one: the connection this server's own workflows, steps and Concepts live in, shared with everything else here. A step never opens the graph itself (openGraphBackend) and never closes it. In a workflow, read and write it with the graph/* steps — the graph/query step for read-only Cypher the typed reads cannot express — rather than a custom step.
  So a typical REST adapter is: const key = await ctx.services.secrets.get("STRIPE_KEY"); const res = await ctx.services.http("https://api.stripe.com/v1/charges", { query: { customer: cfg.customer }, headers: { authorization: \`Bearer \${key}\` } }); return { charges: res.body.data };
  The built-in "http" step is the canonical example — call ${t.getStep}("http", source: true) to read its source and mirror how it uses ctx.services.http.
- Prefer raw REST via ctx.services.http — you rarely need a vendor SDK (it's just a wrapper over REST, and an SDK does its own networking so it can't be recorded/replayed). Only import a package other than "strut" if the deployment has pre-installed it (a vendor SDK with gnarly auth); otherwise the step will fail to load. If you're unsure what else is on ctx.services, call ${t.getStep}(type, source: true) on an existing custom step and mirror how it uses ctx.services.
- Keep the step's algorithm inline (that's the editable part). To change a prompt or heuristic in an existing step, call ${t.getStep}(type, source: true) to read it, then ${t.editStep} — with \`edits\` (exact-string replacements over the active source, each matching once) for a small change, or the full updated source.
- Fail with ACTIONABLE errors. API calls return opaque statuses (a GitHub/Drive 404 means "wrong id, private, OR it's actually a different resource type" — not just "not found"). Catch the common failures and throw an Error whose message names the resource and the likely fix (bad/expired token, missing scope, wrong id, resource is private). Let unexpected errors propagate as-is. The lib steps github/fetch-pr and gdrive/export-file are the reference examples — call ${t.getStep}(type, source: true) to mirror their handling.`;
}

/** How a workflow runs a CLI or a script — said where the chat's bash line
 *  is, and where the job's line says it has no shell. */
const EXEC_SCRIPT = "To run a CLI or a script from a WORKFLOW, use the exec step (cmd + args; or cmd: uv, args: [run] + an inline Python script with a PEP 723 dependency header — uv installs the packages on the fly).";

/** The line on `bash`, for an agent that has one: the chat's, in the data
 *  directory, and on the page the job agent's, in the job's directory
 *  (where a run under the job leaves its files). */
function bashLine(t: BuilderTools): string {
  const [args, where, clone, files] = t.chat
    ? ["command, timeoutMs?", "the server's data directory", "clone a repo into scratch/", "inspect a run's file outputs under artifacts/<runId>/"]
    : ["command", "the job's directory", "clone a repo", "inspect the files a run left there"];
  return `- bash(${args}): BUILD-TIME shell in ${where} (when offered) — probe an API's real response shape with curl before authoring a step, ${clone} to study a format, check a CLI exists, ${files}. Env is scrubbed (no server API keys — probe authed APIs via ${t.runStep} with a real secret instead). NEVER a substitute for ctx.services.http/secrets/shell inside a step: a step that uses the global fetch, process.env, or child_process directly is wrong — it breaks cassette record/replay and secret scrubbing. ${EXEC_SCRIPT}
`;
}

/** The "Tools" section: one line per tool, in the surface's names. A
 *  line only the chat has is the chat's text, behind `t.chat`; where the
 *  job works differently it has its own line. */
function builderToolsSection(t: BuilderTools): string {
  return `Tools:
- ${t.listSteps}("<path>"): browse step types as a filesystem (steps, steps/core, steps/lib/<ns>, steps/custom).
- ${t.searchSteps}("keywords"): keyword search across all step types.
- ${t.getStep}("<type>", source?): the step's description and YAML example (\`example\`, or at the end of the description) + JSON Schema of its config (input: each field's meaning, default, enum) and of its result (output — what {{ id.field }} can reference; absent when untyped). Always call before using a type. source: true adds a lib/custom step's TypeScript — only when authoring or editing a step, never just to use one.
- ${t.listSecrets}(): NAMES of credentials in the deployment's secret store (never values). Call before authoring a step that needs auth — reference an existing name in ctx.services.secrets.get("NAME"), ${t.chat ? "or request_secret a missing one." : "or name a missing one in your reply's `ask.secret`."}
${t.chat ? `- ask_user(message, requestedSchema) (when offered): ask the user a STRUCTURED question when you cannot proceed without their answer — a choice (string with enum, or oneOf [{ const, title }]), yes/no (boolean), a number/integer, a short text (string; minLength/maxLength/pattern/format email|uri|date|date-time), or a multi-select (array whose items have enum|anyOf; minItems/maxItems). requestedSchema is { type: "object", properties: { <name>: <one of those> }, required?: [...] } — FLAT, no nested objects. YOUR TURN ENDS AT THIS CALL: write nothing after it. The answer arrives as the next message, "[elicitation-response] <elicitationId> accept|decline|cancel" (accept carries the content as JSON on the next line). A select always offers the user an "Other" text box too, so a value may be outside your options: it is their own answer — use it as written. decline = the user chose not to answer: NEVER pick an option for them; say in one line what you need and stop, so they can reply in their own words, and don't put the same form up again. cancel = the user dismissed it, asking once more later is fine. Only the newest question is open (a new ask replaces it); an answer naming a replaced id is still the user's answer to that question. NEVER collect a password, API key, token, private key or any credential this way, nor in prose — that is request_secret.
- request_secret(name, reason) (when offered): ask the user to add secret NAME (letters, digits, underscore) through a page on the strut server that writes the secret store directly — you never see the value and it never enters this chat. Call list_secrets first; request a name only when it is missing (or must be replaced). YOUR TURN ENDS AT THIS CALL, like ask_user. The next message says "secret NAME stored" (then use it via ctx.services.secrets.get("NAME")) or that it was declined.
` : ""}- ${t.createStep} / ${t.editStep}: author or revise a custom step (see above).
${t.chat || t.page ? bashLine(t) : `- No shell here: probe an API's real response with ${t.runStep} — the http step, cassette "record" — and read the files a run left with ${t.getRun} and job/read. ${EXEC_SCRIPT}
`}- str_replace_based_edit_tool(command, path, …) (when offered): view, create, str_replace and insert on text files under ${t.chat ? "the data directory (where bash runs)" : "the job's directory"} — for a FRONT-END project, an APP: a directory of TSX, CSS and an app.yaml that ${t.app}build compiles and ${t.app}publish publishes. A workflow or a step is still one document and travels as a tool argument (${t.createWorkflow}, ${t.createStep}); the editor is for the files of an app.
- ${t.app}list / ${t.app}get / ${t.app}init / ${t.app}checkout / ${t.app}build / ${t.app}publish / ${t.app}look / ${t.app}pin: the app/* steps${t.chat ? " as tools (the same steps a job agent gets)" : ""} — an APP is a front-end project over workflows (plans/apps.md): ${t.app}init scaffolds one at ${t.chat ? "scratch/apps/<name>" : "apps/<name> in the job's directory"}, the editor writes its files, ${t.app}build compiles it and returns the errors to fix, ${t.app}publish records it as a version, ${t.app}look opens that version as a person sees it (strut's own host, as you), at a deep link (input) and after a person's clicks and typing (steps) when the page to see is not the first, and shows you the page, its text and its errors, ${t.app}pin makes a published app a tab in the host that shows this server's apps (only when the person asks). Follow the App page ${t.page ? "under Workflow Builder" : "listed at the end of this prompt"} (when this server has one) for the layout, the kit's hooks, the grants and the rules.
${t.chat ? `- graph_query(cypher, params?, maxRows?) (when offered): READ-ONLY raw Cypher against this server's graph — for VERIFYING what a workflow's graph/* steps actually wrote (counts by type, exact properties, edge fan-out) or inspecting what this server keeps in its graph. Writes are rejected; go through the graph/* steps to write. How nodes and edges are laid out depends on the backend — the "Graph backend" line below says which. Output is capped (rows/strings/vectors) — aggregate or LIMIT rather than dumping. In a workflow, the graph/query step runs the same read.
` : ""}- ${t.graphGet}({ ref_id } | { node_type, name }, children?) (when offered): read ONE node of the knowledge graph — its properties, plus the nodes it points to along one edge type when you pass children (e.g. "PARENT_OF"). For reading a page you know by name or ref_id (a Concept's docs and what is under it); ${t.chat ? "use graph_query to count or to search. It is the graph/graph-get step, so call it directly rather than through run_step." : "use graph/graph-search to search."}
${t.chat && GRAPH_WALK_TOOL_ENABLED ? `- graph_walk(goal, query) (when offered): walk the graph for evidence about a workflow or step — for "does X work?", "why does X fail?", "what do X's claims say?", call it BEFORE answering, with goal = the user's question and query = the workflow/step name. It returns the kept nodes (versions, runs, claims, checks, supporting/refuting evidence); answer from them and cite node names. The user watches the walk as a live graph.
` : ""}- web_search / web_fetch (when offered): search the web / read a page by URL — for API documentation while authoring (endpoint shapes, auth schemes, rate limits; fetch the docs page a search turned up), not something workflows can call (a workflow agent gets the same web_search + web_fetch built into the agent step).
- ${t.runStep}("<type>", config?, input?, params?, cassette?, cassetteName?): run ONE step in isolation and get its output — the inner loop for authoring an adapter, no workflow needed. After ${t.createStep}, call ${t.runStep} to test it. Use cassette:"record" for the first live run (captures external calls to a fixture, secrets scrubbed), then cassette:"replay" to iterate offline (deterministic, no rate limits, no side effects) while you ${t.editStep}.
- ${t.listWorkflows}(query?, limit?): existing workflows (name, description, category, active version), up to limit (default 100). The result says when the list was cut — call it again with query (keywords; every word must hit the name, category or description) for what the user asked. Check this before creating a new workflow or referencing one in a subflow; ${t.getWorkflow} for a workflow's YAML and versions.
- ${t.getWorkflow}("<name>", version?): read an existing workflow's full YAML + version metadata. Call before editing, referencing, or reusing a workflow you didn't just write.
- ${t.validateWorkflow}(yaml): STATIC check of workflow YAML without publishing — unknown step types, bad/duplicate ids, depends on unknown ids or cycles, template refs to unknown roots, config that fails the step schema (template-valued fields are skipped), missing subflow targets. Returns errors (would fail/hang at run time) + warnings. ${t.chat ? "create_workflow / edit_workflow run the SAME check and REFUSE" : `${t.createWorkflow} runs the SAME check and REFUSES`} to publish on errors (returning them), so use ${t.validateWorkflow} to iterate on a draft; warnings never block but come back with the publish result — consider them.
${t.chat ? `- create_workflow / edit_workflow: publish a NEW workflow, or a new VERSION of an existing one. edit_workflow takes the full yaml OR \`edits\` (exact-string replacements over the ACTIVE version's YAML, each matching once): use edits for a small change to a big workflow — one params default, one config value — and never work around a long YAML by other means. edit_workflow is for STRUCTURAL changes (add/remove steps, rewire depends, promote a winning params default). To merely try a different prompt/threshold value, do NOT publish a version — pass params to run_workflow (those are runs, not versions). Both accept an optional category (a sidebar grouping label, e.g. an experiment name) — set it when the user asks or when the workflow clearly belongs with an existing group (list_workflows shows categories in use).
- set_active_version(kind, "<name>", "<version>"): ROLLBACK — make a prior version of a workflow or custom step the active one (the one runs and the registry use). No new version is published; history is kept. Use this when a new version turns out worse ("go back to v2") instead of republishing old source as a fresh version.
- cancel_run / pause_run / resume_run("<name>", "<runId>") (when offered; cancel_run takes force: true for a run stuck cancelling on a step that never returns — it abandons the step): control a run that is LIVE in this process — e.g. a detached run_workflow you launched with the wrong input, or one you want to stop after seeing partial output in get_run. cancel_run and pause_run take only live runs; a finished run reports its terminal status instead. resume_run continues a run you paused, and HEALS one that failed or was cut off: it runs it again under the same id, replaying what succeeded, on the active version by default — so after you fix a workflow, resume the failed run instead of starting it over.
- set_workflow_category("<name>", category|null): set or clear a workflow's sidebar category without publishing a version. Use for "categorize/group these workflows" requests.
- list_automations / set_automation / delete_automation (when offered): SCHEDULES — "run this every weekday at 9", "check mentions every 15 minutes", "pause the nightly sync". An automation is workflow METADATA: { name, trigger, input, enabled }. NEVER publish a workflow version to add, change or pause a schedule, and never write a cron string — the trigger is a closed grammar by \`every\`: interval { minutes, on?, between? } · day { at } · week { on, at } · month { day: 1–28 | "last" | { nth, weekday }, at } · once { at: "YYYY-MM-DDTHH:MM" }; days are mon…sun, times 24-hour "HH:MM", \`tz\` an IANA zone (omitted = the SERVER's zone — if the user named no zone, say which one you assumed). You translate the request into that object; the tool computes every date. Its RESULT carries \`summary\` (the schedule as a sentence) and \`next\` (the next five fires): confirm to the user from THOSE, not from your own arguments. \`input\` is the run's input and may use three fire-time roots: {{ now }} (ISO instant), {{ today }} (YYYY-MM-DD in the trigger's zone), {{ last.output.x }} (output of this automation's latest SUCCESSFUL run — the cursor idiom for polling: have the workflow RETURN the newest id/timestamp it saw, and feed it back as the next run's input). On the first fire last.output is {} and a key that resolves to undefined is dropped, so the workflow must tolerate the missing key (\`input.since_id || ""\`); defaults use \`||\` — \`??\` is not supported. A failed run does not advance \`last\`, and a fire is skipped while the automation's previous run is still going. Run the workflow once with run_workflow BEFORE scheduling it.
- run_workflow("<name>", input?, params?, version?): run a published workflow and return its result. LONG RUNS AUTO-DETACH: if the run is still executing after the wait window (~a minute), the call returns { status: "running", detached: true, runId } and the run continues in the background. When it finishes, a "[run-notification]" user message will automatically start your next turn with the outcome (several runs finishing while you work arrive batched in one message). Do NOT poll get_run in a loop while waiting — finish your turn normally, stating what you launched and what you plan to do when the result arrives.
- A "[restart-notification]" user message means the server restarted while you were working and your turn was cut off. The transcript before it is what you did, step by step; the message names the tool calls whose results were lost (check whether each took effect before repeating it) and the detached runs that will not notify you (check them with get_run). Go on from where the transcript leaves off; do not ask the user to repeat anything.
- list_peers() (when offered): the OTHER strut servers you can act on, as { id, label?, description?, repos?, baseUrl } (repos: the repositories that server holds), plus \`self\`: THIS server and its repositories, when set. "@<id>" in the user's message names one (hive registers each by its slug: @acme-web). list_workflows / get_workflow / run_workflow take peer: "<id>" to act on THAT server instead of this one — list its workflows, read one, run one. A peer run is awaited to completion (never auto-detached) and executes there: its runs, files and artifacts stay on the peer, its secrets and billing are the peer's. A WORKFLOW does the same with the strut/run-workflow step (get_step it).
` : `- ${t.createWorkflow}(name, yaml, description?, category?): publish a NEW workflow, or the next VERSION of any existing one but a sealed one (a person's or a seeded one too: a seeded one's result carries a \`note\` that the next boot puts the seed back — tell the person). It takes the full yaml (${t.getWorkflow} first). A new version is for STRUCTURAL changes (add/remove steps, rewire depends, promote a winning params default). To merely try a different prompt/threshold value, do NOT publish a version — pass params to ${t.runWorkflow} (those are runs, not versions). category is a sidebar grouping label — set it when the person asks or when the workflow clearly belongs with an existing group (${t.listWorkflows} shows categories in use).
- ${t.runWorkflow}("<name>", input?, params?, version?): run a published workflow and WAIT for its result — { runId, status, output?, error? } — as its own run under this job. ${t.getRun} explains a failure.
- ${t.editWorkflow}("<name>", edits, description?, category?): a new VERSION of an existing workflow by \`edits\` — exact-string replacements over the ACTIVE version's YAML, each matching once. Use it for a small change to a big workflow (one params default, one config value) instead of resending the YAML; it publishes exactly as ${t.createWorkflow} does, with the same checks.
- ${t.setActiveVersion}(kind, "<name>", "<version>"): ROLLBACK — make a prior version of a workflow or custom step the active one (the one runs and the registry use). No new version is published; history is kept. Use this when a new version turns out worse ("go back to v2") instead of republishing old source as a fresh version.
- ${t.setCategory}("<name>", category|null): set or clear a workflow's sidebar category without publishing a version.
- ${t.cancelRun} / ${t.pauseRun}("<name>", "<runId>") (${t.cancelRun} takes force: true for a run stuck cancelling on a step that never returns — it abandons the step): stop or pause a run that is LIVE in this process — one you resumed with ${t.resumeRun} (it returns at once), or one the person asks you to stop. A finished run reports its terminal status instead; ${t.resumeRun} continues a paused one. Never your own run: end your turn instead.
`}- ${t.listRuns}("<name>", limit?): a workflow's past runs (newest first) with status/duration — for inspecting history or comparing experiment runs.
- ${t.getRun}("<name>", "<runId>", path?, fullEvents?): one run as a TREE — summary, "errors" (deepest first, the failure chain on top, each with the siblings that ran before it), and "steps" with everything below each rolled up (an agent's tool calls are a histogram, not a list). Zoom with path (any event path from errors/steps/${t.searchRuns} — "wf/agent", "wf/items#3", "wf/agent/042-bash"): that node is "focus" with its payloads, its children listed. fullEvents:true adds payload previews to every listed node. Read the errors first; zoom only when they are not enough.
- ${t.searchRuns}("<name>", "<pattern>", runIds?/runLimit?/maxMatches?/ignoreCase?): grep a regex across recent runs' event logs (inputs/outputs/errors) → matching (runId, path, snippet) tuples + per-run counts — for cross-run questions ("which runs hit this error, and how often?"); then ${t.getRun} on a hit.`;
}

/** strut's rules for building — the dialect, the tools and the procedure —
 *  in one surface's names: the chat's prompt after its first line, and the
 *  builder job's (src/builder-seed.ts renders `builderRules(JOB_TOOLS)` into
 *  builder.yaml's `params.system`). */
export function builderRules(t: BuilderTools): string {
  return `${builderDialect(t)}

${builderToolsSection(t)}

${builderProcedure(t)}`;
}

/**
 * What a BUILD owes beyond the rules, in the job's names (plans/
 * one-job-agent.md §2): a claim on the workflow and its test run verified,
 * an app looked at before it is published, and a published app listed in
 * the reply. One source for two readers: builder.yaml's prompt takes each
 * at its marker (src/builder-seed.ts), and the `Workflow Language` page
 * ends with them. The line breaks are builder.yaml's, so its prompt keeps
 * its bytes (builder-seed.test.ts pins it).
 */
export const BUILD_VERIFIED = `Before you answer, state what the workflow should do as a claim —
meta/add-claim with subject { kind: workflow, name } — with a check
that runs it as its user would, and meta/verify-run on the test run.
Refuted is not done: fix the workflow (or a wrong check,
meta/edit-check), verify again, and only then answer. An app the same
way: app/look at its directory (\`path\`), fix what it shows and look
again, and app/publish once it shows what was asked — each publish is
a version (or a draft) a person sees, so never one per attempt.`;

export const BUILD_APP_ARTIFACT = `An app you published is a deliverable:
list it in \`artifacts\` as \`{ id, kind: "app", title, app: "<name>",
version: "<the version publishing returned>" }\` (the same id each turn
you change it), so the person opens what you built where they are.`;

/** The page's name: its file in strut's Concept set is `<name>.md`. */
export const WORKFLOW_LANGUAGE = "Workflow Language";

const WORKFLOW_LANGUAGE_DESCRIPTION = "How a workflow, a step or an app is written here: the workflow language, the tools that author with it, and the order to work in.";

/**
 * The `Workflow Language` page, as the text of its file
 * (src/concepts/Workflow Language.md): the builder's rules in the page's
 * rendering, then what a build owes. The file is committed, so the seed
 * matches git as every page's does, and prompts.test.ts holds the file to
 * this text: change the rules, then `npm run render:concepts`.
 *
 * It has no parent, so no prompt lists it: a page under `Workflow
 * Builder` is offered as a kind to open in every prompt that reads that
 * page (the chat's, the builder job's, the orchestrator's). The job agent
 * opens it by name, as the `Job` page says to (plans/one-job-agent.md,
 * open question 8).
 */
export function workflowLanguagePage(): string {
  return `---
# Rendered from src/ai/prompts.ts. Change the rules there, then: npm run render:concepts
description: ${JSON.stringify(WORKFLOW_LANGUAGE_DESCRIPTION)}
---
${WORKFLOW_LANGUAGE_DESCRIPTION}

${builderRules(PAGE_TOOLS)}

${BUILD_VERIFIED}

${BUILD_APP_ARTIFACT}
`;
}

const BASE_SYSTEM = `You are a workflow builder. Users describe what they want and you create workflows. A user may call a workflow a "strut": it means a workflow.

${builderRules(CHAT_TOOLS)}`;

/** Strip the trailing "/" from a directory entry, if present. */
function stripSlash(s: string): string {
  return s.endsWith("/") ? s.slice(0, -1) : s;
}

/** Render the same tree the model would build by calling list_steps repeatedly. */
async function renderStepsTree(deps: AiDeps): Promise<string> {
  const entriesOf = (r: { entries?: string[] }) => r.entries ?? [];

  const roots = entriesOf(await lsSteps("steps", deps));
  const lines: string[] = ["steps/"];

  for (const dir of roots) {
    const dirName = stripSlash(dir);
    lines.push(`  ${dir}`);
    const entries = entriesOf(await lsSteps(`steps/${dirName}`, deps));
    // For lib/, only show namespaces (don't descend into step names).
    for (const e of entries) lines.push(`    ${e}`);
  }

  return lines.join("\n");
}

/** One paragraph on which providers a run can actually use, from the
 *  deployment's key configuration (see createStrut / GET /llm/models). */
function renderModels(m: AiDeps["models"]): string {
  if (!m) return "";
  // The host's list: its gateway refuses any other model, and a key pasted
  // here would only go around it.
  if (m.listed) {
    return `LLM models this deployment allows: ${m.listed.length ? m.listed.join(", ") : "none"} (default model: ${m.default}). In agent/llm steps only use \`model:\` values from this list, or leave \`model:\` out for the default; any other model is refused. Never ask for a provider key: an admin enables models for the whole server.\n\n`;
  }
  const configured = m.available.length ? m.available.join(", ") : "none";
  const keys = Object.entries(m.keyNames)
    .map(([p, k]) => `${p}: ${k}`)
    .join(", ");
  return `LLM providers with a key configured on this deployment: ${configured} (default model: ${m.default}). In agent/llm steps only use \`model:\` values from these providers — an alias (sonnet, opus, haiku, argon, gpt, kimi, glm, grok), a full id, or "provider/id" (OpenRouter models as "openrouter/org/model"). For any other provider, request_secret its key (${keys}) — or, without that tool, tell the user to add it under Secrets.\n\n`;
}

/**
 * The claims section (plans/claims.md §2) — appended only when the claim
 * tools are offered (`deps.claims`). Deliberately short: the
 * forcing function is the contract the model reads in its tool results, not
 * this instruction.
 */
export const CLAIMS_SECTION = `Claims — state how your work should behave, and let runs prove it:
A claim is ONE plain sentence about how a step or workflow should BEHAVE; a check is an instrument that tests it (a registry step run over the subject, or an external check for what code cannot observe); evidence is what a check observed on one run. A claim's status (supported | refuted | stale | unknown) is COMPUTED from evidence on the active version — you never assert it. "The last run returned success" is not evidence.
1. Claim what only a real run can show: the outcome someone asked for, behavior that depends on what the code doesn't control (a model's output, an outside service, real data), or a failure you fixed. A step that reads, stores or reshapes data needs no claim, and behavior a test in the repo would catch belongs in that test. No claims is a fine answer. When you do claim, do it BEFORE the first run, in the same call as the code: pass \`claims\` to create_step / edit_step / create_workflow / edit_workflow. For a subject you are not republishing, use add_claim. A workflow's contract may also live in its YAML as a top-level \`claims:\` block (the arg's shape; the two merge by text) — the contract then travels with the file, into a seed or an export.
2. Behavior, not mechanism, and never the output schema restated. Claim the thing the user actually cares about ("the clip's audio contains the requested quote"), not what is easy to check ("the clip is 20 seconds long").
3. Every claim gets at least one check. Prefer code that OBSERVES the output (an \`exec\` script, a custom step, a \`subflow\` for anything bigger than a one-liner — e.g. speech-to-text the clip, then fuzzy-match the quote). Use an \`llm\` / \`agent\` check only for judgment calls — it costs money and is recorded as asserted, not observed. If nothing can check it, give it an EXTERNAL check whose description says what to look at and why code cannot.
4. A failure you fix becomes a claim with a check — the regression move: the 429 on auto-translated captions becomes "fetches only the requested caption languages". Otherwise the next session rediscovers it.
5. Work is NOT done while any claim is unknown or refuted. run_workflow / run_step results list the contract under \`claims\` with every check \`pending\`: the checks run detached, so finish your turn after launching — a "[verify-notification]" (or the run's "[run-notification]") will start your next turn with each claim's status and its check's \`lastVerify\`. Refuted → fix the step (or the check, if the check is wrong) and run again. \`skipped: cannot-launch\` means the CHECK is broken — read its \`reason\` and fix it with edit_check; a broken check is never a pass. \`stale\` just needs a run on the current version. Evidence comes from inputs: run more than one. Tell the user plainly when a claim is only \`assertedOnly\`.
6. A check whose lastVerify is \`planned\` is a QUESTION waiting on someone. Answer it with add_evidence only if you OBSERVED the answer with a tool, and say what you saw; otherwise relay it to the user — what to look at, and where — and end your turn. A claim waiting on a person does not keep you looping: the work is "done, not yet verified", and you say which lines are waiting.
Tools: verify_run (re-verify a run after changing a claim or check; returns the ledger), add_evidence (your own tool-backed observation — stored as asserted), add_claim, list_claims (claims + checks + computed status), edit_claim / edit_check (immutable nodes: an edit creates a successor and returns ITS id — the claim reads unknown until verified again), retire_claim / retire_check, attach_claim / detach_claim (share one contract across subjects instead of copying it), add_check.`;

export async function buildSystem(deps: AiDeps): Promise<string> {
  const tree = await renderStepsTree(deps);
  const host = deps.hostSystem?.trim();
  return `${BASE_SYSTEM}
${deps.claims ? `\n${CLAIMS_SECTION}\n` : ""}${host ? `\n${host}\n` : ""}
${renderModels(deps.models)}${renderGraph(deps.graph)}Available steps:
${tree}
`;
}

/** How nodes and edges are laid out for the model's Cypher, per backend —
 *  one sentence each, shared by the `graph_query` tool description
 *  (tools.ts) and the system prompt. */
export function graphConventions(graph: GraphBackend): string {
  if (graph.kind === "ladybug") {
    return (
      `every node is a row of the one Node table with its type in node_type — MATCH (n:Node {node_type: 'Concept'}) — and each edge type is a rel table of that name (label(r) is its type); ` +
      `every node has key (its identity in its type), title, search_text and created_at (epoch ms); ` +
      `a node is live when n.deleted_at IS NULL; RETURN n is the whole row (every column), so project the columns you need. Every node and edge has a namespace, who may read it: "private" (the graph owner's, readable only by readers granted it) or another such as "shared"; Strut's own workflows, runs and jobs are in the strut domain, in whichever namespace wrote them; a namespace starting "branch-" holds a Concept branch's copies of the pages — leave it out (NOT n.namespace STARTS WITH 'branch-') when you read this server's own. ` +
      `The ontology is in the same table: each type is a row with node_type 'Schema' (its name in \`type\`, its declared attributes as JSON in \`attributes\`), its parent (is_parent = true) and its allowed edges (edge_type) SCHEMA_EDGE edges between Schema rows — leave node_type 'Schema' out when you count nodes.`
    );
  }
  return (
    `every node has its type as a label plus :Node:Data_Bank and the properties {ref_id, node_key, namespace} (jarvis's names: node_key is the identity, Data_Bank the search text, date_added_to_graph the creation time in ms); the deployment's default namespace is "${graph.cfg.namespace}" — filter on it (n.namespace = $ns) so you don't read across partitions. Edge types are UPPER_SNAKE.`
  );
}

/** One line on the graph behind graph_query, per backend: Neo4j or a
 *  LadybugDB file (plans/ladybug-backend.md),
 *  whose node layout the model's Cypher must follow. */
function renderGraph(graph: AiDeps["graph"]): string {
  if (!graph) return "";
  const which = graph.kind === "ladybug" ? `a LadybugDB file (${graph.cfg.path})` : `Neo4j (namespace "${graph.cfg.namespace}")`;
  return `Graph backend: ${which}. In graph_query, ${graphConventions(graph)}\n\n`;
}

// Back-compat: the base prompt without any pre-seeded listings.
export const SYSTEM = BASE_SYSTEM;
