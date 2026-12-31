import { z } from "zod";
import { workspaceAt } from "./branch-versions.js";
import { branchRecord } from "./branches.js";
import { stepHashesFor } from "./closure.js";
import { workflowOf, type AppRef, type Flow, type HostRef, type StepContext, type StepRegistry, type RunEvent, type RunResult, type RunSummary, type RunTrial } from "./core.js";
import type { ClaimsReader } from "./graph/claims.js";
import { runWorkflow, type RunCaller, type SubflowResolver } from "./runner.js";
import type { RunController } from "./run-control.js";
import { baseType } from "./step-ref.js";
import { resolveStep } from "./steps/registry.js";
import { packagePrefixOf, stepInPackage } from "./package-lookup.js";
import { MemoryRunStore, countSteps, generateRunId, stepRunKey, type RunStore } from "./store.js";
import {
  withCassette,
  loadCassette,
  saveCassette,
  type CassetteMode,
} from "./cassette.js";

/**
 * Run a SINGLE step in isolation — the tight inner loop for authoring adapters.
 *
 * Unlike a workflow run (detached, launch+tail), this is synchronous: it wraps
 * the step in an ad-hoc one-step flow, runs it to completion against an
 * in-memory store, and returns the output + events directly — so the chat agent
 * (or a developer) can author → run → fix without wiring anything into a
 * workflow.
 *
 * With `cassette`, external service calls go through the record/replay wrapper:
 *   - `record` — run live, capture every `ctx.services` call to the cassette
 *     file (secrets scrubbed), so the next iteration can…
 *   - `replay` — …serve those calls from the file: offline, deterministic, no
 *     rate limits, no cost, no side effects.
 */
/** Name of the ad-hoc one-step flow every single-step run executes as — its
 *  events' path root. Never a published workflow. */
export const RUN_STEP_FLOW = "__run_step__";

/** Is this call a PAGE's own: the single-step run the app door
 *  (`step_run`) started for `ctx.app` — never a run started from inside
 *  another (`ctx.nested`: meta/run-step's), whatever app it carries. */
export function pageCall(ctx: Partial<Pick<StepContext, "app" | "nested" | "path" | "workflow">>): boolean {
  return !!ctx.app && !ctx.nested && workflowOf(ctx) === RUN_STEP_FLOW;
}

/** Is this call a STEP OF A WORKFLOW's run (plans/place-posts.md §4): never
 *  an agent's tool call (`ctx.agentTool`), a single-step run (an app's or a
 *  host's `step_run`, `meta/run-step`, `POST /steps/:type/run`) or a
 *  proposal's apply (`ctx.proposal`). What a step only a workflow may call
 *  asks. */
export function workflowStep(ctx: Partial<Pick<StepContext, "agentTool" | "proposal" | "path" | "workflow">>): boolean {
  return !ctx.agentTool && !ctx.proposal && workflowOf(ctx) !== RUN_STEP_FLOW;
}

/** The id of that flow's one step: the step TYPE, slashes as dots (an id
 *  cannot hold a `/` — it would read as a nested path), the version pin
 *  dropped. So the event path — and the agent name the Mothership bills,
 *  `stepAgentName` of that path — names the step that ran:
 *  `__run_step__/clip.shout` → `__run_step__.clip.shout`, never
 *  `__run_step__/step`. */
export function runStepId(type: string): string {
  return baseType(type).replace(/\//g, ".");
}

export interface RunStepOptions {
  /** Held to the host's reach as a workflow the AI published is (src/reach.ts). */
  aiAuthored?: boolean;
  /** The step's config (same shape as a workflow step's `config`). Templates
   *  like `{{ input.* }}` / `{{ params.* }}` are resolved, unless
   *  `literalConfig`. */
  config?: Record<string, unknown>;
  /** The config is data, never a template (`RunOptions.literalConfig`): a
   *  page's call with no `input`. */
  literalConfig?: boolean;
  /** Workflow input, referenced in config via `{{ input.* }}`. */
  input?: unknown;
  /** Params knobs, referenced via `{{ params.* }}`. */
  params?: Record<string, unknown>;
  /** Record/replay external service calls against a cassette file. */
  cassette?: { mode: CassetteMode; path: string };
  /** Subflow resolver — only needed if the step itself is a `subflow`. */
  workspace?: SubflowResolver;
  /** Recorded on `run.start` (see `RunEvent.stepHashes`). `runStep` fills it
   *  from the workspace; pass it yourself only when calling this directly. */
  stepHashes?: Record<string, string>;
  /** `"verify"` when the verify pass runs a check through here; `"public"`
   *  for a public tool's call (src/public-tools.ts). */
  origin?: "verify" | "public";
  /** The run's id; minted here when absent. A public tool's call passes the
   *  id its ledger hold names. */
  runId?: string;
  /** The run's own cost cap in dollars (`RunOptions.maxCostUsd`): a public
   *  tool's call carries its item's. */
  maxCostUsd?: number;
  /** Run control (`RunOptions.controller`): a public tool's call is
   *  force-cancelled past its time. */
  controller?: RunController;
  /** Recorded on the check run's `run.start` (see `RunEvent.verify`). */
  verify?: NonNullable<RunEvent["verify"]>;
  /** The job the run is launched under (`RunOptions.job`): a JOB check
   *  (plans/job-claims.md §4), or `meta/run-step` in a job's run, runs with
   *  the job's id so what it writes lands in the job's directory — recorded
   *  on `run.start`, never on the job's run list (`offJobList`), no hold
   *  taken. */
  job?: string;
  /** The job whose budget the run spends (`RunOptions.budgetJob`): a check
   *  of a run that spent a job's budget spends it too. */
  budgetJob?: string;
  /** The Concept branch the step runs on (src/branches.ts): the calling run's. */
  branch?: string;
  /** The calling run is a trial (`RunTrial`): so is this step's run. */
  trial?: RunTrial;
  /** The APP the step runs for (plans/apps.md §5): the app door's
   *  (`step_run`) stamp, the twin of `job` — `ctx.app` for the step, `app`
   *  on the kept run's summary. */
  app?: AppRef;
  /** The package the step runs in when no app says (`RunOptions.package`):
   *  strut's own call of a package's step (src/human-provider.ts). */
  package?: string;
  /** The HOST whose call this is (plans/people-and-hosts.md §3): `ctx.host`
   *  for the step, set by the host's door alone. */
  host?: HostRef;
  /** Who launched the run and who pays (see `RunOptions`). */
  actor?: string;
  principal?: string;
  /** The run this one is started from inside (meta/run-step, `RunCaller`):
   *  its origin, app and cost cap, so the step is held where the caller's
   *  own steps are. The run is `nested`: never a page's own call. */
  caller?: RunCaller;
}

export interface RunStepResult {
  /** Id of the (in-memory) run — the id it keeps if it is persisted. */
  runId: string;
  status: "success" | "error" | "cancelled";
  output?: unknown;
  /** `budget`: the budget that refused it, when one did (src/pulse.ts). */
  error?: { message: string; stack?: string; budget?: string };
  /** Every event the step emitted (start/end/error, plus nested for containers). */
  events: RunEvent[];
  /** Number of recorded service calls (present when a cassette was used). */
  recorded?: number;
}

/** The package a single-step run looks names up in first: the app's, for
 *  the app door (src/package-lookup.ts) — so a page in a package calls its
 *  package's steps and workflows by their bare names. */
const packageOfRun = (opts: Pick<RunStepOptions, "app" | "package">) => opts.package ?? (opts.app ? packagePrefixOf(opts.app.name) : undefined);

export async function runSingleStep(
  named: string,
  registry: StepRegistry,
  services: unknown,
  opts: RunStepOptions = {},
): Promise<RunStepResult> {
  const pkg = packageOfRun(opts);
  const type = stepInPackage(pkg, named, (t) => !!registry[t]);
  const runId = opts.runId ?? generateRunId();
  if (!(await resolveStep(registry, type).catch(() => null))) {
    return {
      runId,
      status: "error",
      error: { message: `Step type "${type}" not found` },
      events: [],
    };
  }

  const flow: Flow = {
    name: RUN_STEP_FLOW,
    input: z.any(),
    steps: [{ id: runStepId(type), type, config: opts.config ?? {} }],
    ...(opts.params != null ? { params: opts.params } : {}),
  };

  const cassette = opts.cassette ? await loadCassette(opts.cassette.path) : null;
  const runServices =
    opts.cassette && cassette
      ? withCassette(services as Record<string, unknown>, {
          mode: opts.cassette.mode,
          cassette,
        })
      : services;

  const events: RunEvent[] = [];
  const result: RunResult = await runWorkflow(flow, opts.input ?? {}, registry, {
    ...(opts.caller ? { ...opts.caller, nested: true } : {}),
    runId,
    store: new MemoryRunStore(),
    services: runServices,
    workspace: opts.workspace,
    ...(opts.stepHashes ? { stepHashes: opts.stepHashes } : {}),
    ...(opts.cassette ? { cassette: opts.cassette.mode } : {}),
    ...(opts.origin ? { origin: opts.origin } : {}),
    ...(opts.verify ? { verify: opts.verify } : {}),
    ...(opts.actor ? { actor: opts.actor } : {}),
    ...(opts.principal ? { principal: opts.principal } : {}),
    ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
    ...(opts.controller ? { controller: opts.controller } : {}),
    ...(opts.job ? { job: opts.job } : {}),
    ...(opts.budgetJob ? { budgetJob: opts.budgetJob } : {}),
    ...(opts.branch ? { branch: opts.branch } : {}),
    ...(opts.trial ? { trial: opts.trial } : {}),
    ...(opts.app ? { app: opts.app } : {}),
    ...(opts.host ? { hostCall: opts.host } : {}),
    ...(pkg ? { package: pkg } : {}),
    ...(opts.aiAuthored ? { aiAuthored: true } : {}),
    ...(opts.literalConfig ? { literalConfig: true } : {}),
    // Run under a job, never one of its runs: the log is not kept as one.
    offJobList: true,
    // Nothing would wake it: a single-step run is not kept to be resumed
    // (src/park.ts), so a step that parks fails here instead.
    noPark: "a single-step run cannot wait — run the step in a workflow",
    onEvent: (e) => {
      events.push(e);
    },
  });

  // Persist newly-captured calls only when recording.
  if (opts.cassette?.mode === "record" && cassette) {
    await saveCassette(opts.cassette.path, cassette);
  }

  return {
    runId,
    // `noPark` above: never "waiting".
    status: result.status === "waiting" ? "error" : result.status,
    output: result.output,
    error: result.error,
    events,
    ...(cassette ? { recorded: cassette.entries.length } : {}),
  };
}

/** The most of one string field a single-step run's events carry. */
const EVENT_FIELD_MAX = 64 * 1024;

/** A copy of `e` for runStep's caller: input / output, or their top-level
 *  fields, longer than EVENT_FIELD_MAX replaced by their size, so a step that
 *  takes or returns a file as base64 does not come back in the events too. The result's `output`
 *  and the events a kept run stores (what verify reads) stay whole. */
export function slimEvent(e: RunEvent): RunEvent {
  const long = (f: unknown) => (typeof f === "string" && f.length > EVENT_FIELD_MAX ? `[${f.length} chars not logged]` : f);
  const cut = (v: unknown): unknown =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, f]) => [k, long(f)])) : long(v);
  const out = { ...e } as RunEvent & { input?: unknown; output?: unknown };
  if ("input" in out) out.input = cut(out.input);
  if ("output" in out) out.output = cut(out.output);
  return out;
}

// ── run_step: single-step runs that leave a record ───────────────────────────

export interface RunStepDeps {
  /** The REAL run store — never the throwaway one the step executes against. */
  store: RunStore;
  /** Source of `run.start.stepHashes`; also the subflow resolver. */
  workspace?: SubflowResolver & { getActiveStepHashes(): Promise<Record<string, string>> };
  /** The claims layer — null/absent on a filesystem workspace. */
  claims?: Pick<ClaimsReader, "claimsFor"> | null;
  /** Called once a run was persisted: the verify trigger (a single-step
   *  run only reaches the real store here, after `runWorkflow` returned). */
  onKept?: (key: string, runId: string) => void;
}

export interface KeptRunStepResult extends RunStepResult {
  /** The run-store key the run was persisted under (`step:<type>`) — read it
   *  back with `list_runs` / `get_run` on that key. Absent = not kept. */
  kept?: string;
}

/**
 * `runSingleStep` for the `run_step` surfaces (chat tool, `meta/run-step`,
 * `POST /steps/:type/run`), plus the two things that make a single-step run
 * usable as evidence (plans/claims.md §3):
 *
 *   - BEFORE: whether the run will be KEPT is settled — the caller asked
 *     (`keep: true`), or the step has an active claim and so can become
 *     evidence (one graph read) — and the active hash of every workspace
 *     step in reach goes on `run.start.stepHashes`, the only record of
 *     which version executed;
 *   - AFTER: the run still executes in memory exactly as before, and is then
 *     copied into the real store under `step:<type>` ONLY when it is kept.
 *     A step with a contract keeps its test runs; a scratch step leaves
 *     nothing behind.
 *
 * `events: false` is for a caller that reads the result alone — the app
 * door, on every call a page makes. The events come back empty, and a run
 * that will not be kept skips the read of the step hashes: with no kept
 * run and no events handed back, nothing would read them.
 *
 * `step:<type>` is a store key, never a workflow: no workflow listing, and no
 * workflow's `list_runs` / `search_runs`, can see these runs.
 */
export async function runStep(
  named: string,
  registry: StepRegistry,
  services: unknown,
  opts: RunStepOptions & { keep?: boolean; events?: false },
  deps: RunStepDeps,
): Promise<KeptRunStepResult> {
  const { keep, events, ...runOpts } = opts;
  // Kept, verified and hashed as the step that runs: a package's own first.
  const type = stepInPackage(packageOfRun(runOpts), named, (t) => !!registry[t]);
  let wanted = keep === true;
  if (!wanted && deps.claims) {
    try {
      wanted = (await deps.claims.claimsFor({ kind: "step", type }, { includeSealed: true })).length > 0;
    } catch (err) {
      // The run's result must not depend on the graph being reachable.
      console.error(`[run-step] could not read claims for ${type} — run not kept:`, err);
    }
  }
  const flowSteps = [{ id: runStepId(type), type, config: runOpts.config ?? {} }];
  const hashed = wanted || events !== false;
  const workspace = deps.workspace && workspaceAt(deps.workspace, await branchRecord(services, runOpts.branch));
  const stepHashes = runOpts.stepHashes ?? (hashed ? await stepHashesFor(workspace, { steps: flowSteps }) : undefined);
  const result = await runSingleStep(type, registry, services, {
    ...runOpts,
    workspace: runOpts.workspace ?? deps.workspace,
    ...(stepHashes ? { stepHashes } : {}),
  });
  if (result.events.length === 0) return result; // never ran (unknown type)
  const out: RunStepResult = { ...result, events: events === false ? [] : result.events.map(slimEvent) };
  if (!wanted) return out;
  const kept = await persistStepRun(deps.store, type, result);
  // Now that it is in the real store it can be verified — detached, never awaited.
  deps.onKept?.(kept, result.runId);
  return { ...out, kept };
}

/** Copy a finished single-step run (events + summary) into `store` under
 *  `step:<type>`. Returns the key. */
export async function persistStepRun(store: RunStore, type: string, result: RunStepResult): Promise<string> {
  return persistRunUnder(store, stepRunKey(baseType(type)), result);
}

/** Copy a finished in-memory single-step run into `store` under any key —
 *  `step:<type>` for `run_step`, `check:<id>` for a paid check run. */
export async function persistRunUnder(store: RunStore, key: string, result: RunStepResult): Promise<string> {
  for (const e of result.events) await store.append(key, result.runId, e);
  const first = result.events[0]!;
  const last = result.events[result.events.length - 1]!;
  const start = result.events.find((e) => e.type === "run.start");
  const summary: RunSummary = {
    runId: result.runId,
    workflow: key,
    startedAt: first.ts,
    finishedAt: last.ts,
    durationMs: Date.parse(last.ts) - Date.parse(first.ts),
    status: result.status,
    input: start?.input,
    // Who ran it and for what (plans/apps.md §9): a kept step run is a
    // record, so the actor and the app ride on its summary as on a
    // workflow run's.
    ...(start?.actor ? { actor: start.actor } : {}),
    ...(start?.principal ? { principal: start.principal } : {}),
    ...(start?.job ? { job: start.job } : {}),
    ...(start?.app ? { app: start.app } : {}),
    ...(result.output !== undefined ? { output: result.output } : {}),
    ...(result.error ? { error: result.error } : {}),
    stepCounts: countSteps(result.events),
  };
  await store.finalize(key, result.runId, summary);
  return key;
}

/** Default on-disk location for a step's cassette, under the server's local
 *  data dir (`dataDir` — the workspace root for file-backed deployments). */
export function cassettePath(dataDir: string, name: string): string {
  // `name` may contain slashes (namespaced step types) — they become subdirs.
  return `${dataDir}/steps/_cassettes/${name}.json`;
}
