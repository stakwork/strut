import { join } from "node:path";
import { registryAt, workspaceAt } from "./branch-versions.js";
import { branchRecord } from "./branches.js";
import { withoutSealed } from "./ledger.js";
import { hiddenFrom, runsAsOf, workRuns, type TrialCaller } from "./runs.js";
import { coerceJsonArg, foldAccessedNodes, withAccessedNodes, withUsage, type AccessedNode, type ModelUsage, type AnyStepDef, type Flow, type McpServer, type RunEvent, type RunResult, type RunSummary, type RunTrial, type StepRegistry } from "./core.js";
import { buildRunView, type RunViewOptions } from "./run-view.js";
import { claimsBlockOf, flowFromYaml, provenance, publishedBy, workflowDisabled, workflowProvenance, type PublishedBy, type PublishOptions, type WorkflowBuildMetrics, type WorkflowMetadata, type WorkflowPublishedBy, type WorkspaceStore } from "./workspace.js";
import type { RunStore } from "./store.js";
import { countUsage, generateRunId, localRuns, stepRunKey, stepTypeOfRunKey } from "./store.js";
import { runWorkflow, type RunCaller } from "./runner.js";
import { runStep, cassettePath, RUN_STEP_FLOW, type RunStepResult } from "./run-step.js";
import { flowClosure, grantWidenedBy, stepHashesFor } from "./closure.js";
import { isSealedStep, sealedInClosure } from "./sealed.js";
import { reachRefusal, stepInReach, type BuilderReach } from "./reach.js";
import {
  mergeClaimSpecs,
  toSubjectRef,
  type ClaimsAuthoring,
  type CheckSpecInput,
  type ClaimActor,
  type ClaimSpecInput,
  type SubjectInput,
} from "./claims-authoring.js";
import { CLAIMS_OFF } from "./claims-schemas.js";
import { loadErrorOf, resolveStep, stepLoadError } from "./steps/registry.js";
import { baseType, parseStepRef } from "./step-ref.js";
import type { CassetteMode } from "./cassette.js";
import type { SecretInfo } from "./secret-store.js";
import { lsSteps, searchSteps, readStepSource } from "./ai/stepHelpers.js";
import { stepSchemas } from "./ai/schemaHelpers.js";
import { validateWorkflowYaml, type ValidationResult } from "./validate.js";
import { searchWorkflows } from "./search.js";
import { formatStepLint, lintStepSource } from "./step-lint.js";

/**
 * The AUTHORING core — the workspace's author/test/inspect operations, shared
 * by two consumers:
 *
 *   - the chat builder's AI tools (`ai/tools.ts`) — the human-supervised
 *     authoring surface; and
 *   - the `meta/*` lib steps — the same operations as REGISTRY STEPS, so an
 *     in-workflow agent (`agentTools: ["meta/*"]`) can author, test, and
 *     inspect candidate workflows from inside a run (EVOLVE_SPEC §5).
 *
 * The exported helpers are the shared MECHANISM (conflict checks, strict
 * load-verification, run-history reads). `buildAuthoringCapability` bakes in
 * the meta-surface POLICY on top (EVOLVE_SPEC §6): everything it publishes
 * is stamped `publisher: "ai"` — provenance, not an ownership line: it
 * publishes over any workflow and edits any custom step (ruled 2026-11-10);
 * what it may publish over, RUN, read the runs of, verify, or reach from a
 * publish is decided by SEALING (`src/sealed.ts`) — a grading harness
 * (`sealed: true` in its YAML) or a grader step (a sealed namespace, or
 * `sealed: true` on its def) is refused by name, and a publish whose closure
 * reaches one is refused. Any other workflow — a seeded `pod-pr`, a
 * person's — it edits, runs and inspects like its own: a harness's run log
 * records what its graders were handed, a job's does not.
 */

/** The provenance stamp for AI-authored artifacts (steps AND workflows). */
export const AI_PUBLISHER = "ai";

/**
 * Did the meta surface WRITE this version of a workflow — the one a run
 * executes (`which`: its label, or its content hash), else the active one?
 * The version's door says so (`source: "agent"`); a version that records no
 * door (written before 2026-10-06) counts as the AI's when the workflow is
 * stamped `ai`. What reach holds at run time (src/reach.ts) and what the
 * meta surface may schedule: since it may publish over any workflow, the
 * question is who wrote what runs. A seeded version put back at boot, or a
 * person's own version published after the AI's, is not the AI's.
 */
export function aiWroteVersion(
  meta: Pick<WorkflowMetadata, "publisher" | "active" | "versions">,
  which?: { version?: string; hash?: string },
): boolean {
  const byHash = which?.hash ? Object.values(meta.versions).find((v) => v.hash === which.hash) : undefined;
  const info = (which?.version ? meta.versions[which.version] : undefined) ?? byHash ?? meta.versions[meta.active];
  return aiWrote(info?.source, meta.publisher);
}

/** `aiWroteVersion`'s rule, for a reader holding the version's door and the
 *  workflow's stamp (meta/get-workflow's `source` and `publisher`). */
export const aiWrote = (source: string | undefined, publisher: string | undefined): boolean =>
  source ? source === "agent" : publisher === AI_PUBLISHER;

/** What a publish over a SEEDED workflow says (a version records `source:
 *  "seed"`): strut, or its host, publishes the seed again at every boot
 *  (seeds always match git), so the edit lasts until then. Undefined for
 *  any other workflow. */
export function seededNote(meta: Pick<WorkflowMetadata, "versions"> | null | undefined, name: string): string | undefined {
  if (!meta || !Object.values(meta.versions).some((v) => v.source === "seed")) return undefined;
  return (
    `"${name}" is seeded by this strut server: the next boot puts the seeded version back over this one. ` +
    `To keep the change, it has to go into the seed's source (strut's, or the host's that seeds it).`
  );
}

// ── Workflow reads (shared mechanism) ──────────────────────────────────────

/** How many workflows a listing returns when the caller names no limit. */
export const DEFAULT_WORKFLOW_LIST_LIMIT = 100;

/**
 * The workflows a builder can pick from: `name`, `description`, `category`,
 * `activeVersion` (and the `publisher` stamp) — never the version list or
 * the schedules, which are `readWorkflow`'s and the automations tools' and
 * once made a thousand
 * workflows a 100k-token tool result on the first turn of every chat.
 * `query` is the sidebar's matcher (`searchWorkflows`: every word must hit
 * the name, category or description; name hits rank first); `limit` cuts
 * the list, and a cut is in the result (`total` + `hint`), where the model
 * reads it.
 */
export async function listWorkflowEntries(
  workspace: Pick<WorkspaceStore, "listWorkflows">,
  query = "",
  limit = DEFAULT_WORKFLOW_LIST_LIMIT,
  origin?: Origin,
) {
  const matched = searchWorkflows(await workspace.listWorkflows(), query);
  const workflows = matched.slice(0, limit).map((w) => {
    // Where it comes from, worded as an app's (src/packages/origin.ts).
    const from = origin?.(w.name, w.activeSource === "seed");
    return {
      name: w.name,
      activeVersion: w.activeVersion,
      ...(w.description ? { description: w.description } : {}),
      ...(w.category ? { category: w.category } : {}),
      ...(w.publisher ? { publisher: w.publisher } : {}),
      ...(w.builderModel ? { builderModel: w.builderModel } : {}),
      ...(w.builderReasoning ? { builderReasoning: w.builderReasoning } : {}),
      ...(w.builderCostUsd !== undefined ? { builderCostUsd: w.builderCostUsd } : {}),
      ...(w.builderUsage ? { builderUsage: w.builderUsage } : {}),
      ...(from ? { origin: from } : {}),
    };
  });
  const total = matched.length;
  if (total <= workflows.length) return { workflows, total };
  const hint = query
    ? `Showing ${workflows.length} of ${total} workflows matching "${query}" — narrow the query (every word must hit the name, category or description) or raise limit.`
    : `Showing ${workflows.length} of ${total} workflows — pass query (keywords; every word must hit the name, category or description, name hits first) to find one, or raise limit.`;
  return { workflows, total, hint };
}

/** Where an item comes from, by its name (src/packages/origin.ts `originResolver`). */
export type Origin = (name: string, seeded?: boolean) => string | undefined;

export interface RecentWorkflow {
  name: string;
  description?: string;
  /** Where it comes from when it is not made here: a package's, or a repo's. */
  origin?: string;
  /** The person owns it: they published its first version. */
  mine: boolean;
  /** Its newest run, epoch ms. */
  lastRunAt?: number;
}

/** See `AuthoringCapability.recentWorkflows`. */
export async function recentWorkflows(
  workspace: Pick<WorkspaceStore, "listWorkflows">,
  store: Pick<RunStore, "lastRunAt">,
  actor: string | undefined,
  limit: number,
  origin?: Origin,
): Promise<RecentWorkflow[]> {
  const listed = (await workspace.listWorkflows()).filter((w) => w.activeSource !== "seed" && !w.disabled);
  const rows = await Promise.all(
    listed.map(async (w): Promise<RecentWorkflow> => {
      const last = await store.lastRunAt(w.name).catch(() => null);
      const from = origin?.(w.name);
      return {
        name: w.name,
        ...(w.description ? { description: w.description } : {}),
        ...(from ? { origin: from } : {}),
        mine: !!actor && w.owner === actor,
        ...(last != null ? { lastRunAt: last } : {}),
      };
    }),
  );
  rows.sort((a, b) => Number(b.mine) - Number(a.mine) || (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0) || a.name.localeCompare(b.name));
  return rows.slice(0, limit);
}

/** One workflow's YAML + version metadata — from its metadata record, one
 *  read, never a listing (a thousand workflows made this a full scan). */
export async function readWorkflow(
  workspace: Pick<WorkspaceStore, "getWorkflowMetadata" | "getWorkflowSource">,
  name: string,
  version?: string,
) {
  const meta = await workspace.getWorkflowMetadata(name);
  if (!meta) return { error: `Workflow "${name}" not found` };
  const versions = Object.keys(meta.versions);
  const resolved = version ?? meta.active;
  let yaml: string;
  try {
    yaml = await workspace.getWorkflowSource(name, resolved);
  } catch {
    return { error: `Version "${resolved}" not found for "${name}". Available: ${versions.join(", ")}` };
  }
  return {
    name,
    version: resolved,
    activeVersion: meta.active,
    versions,
    description: meta.versions[meta.active]?.description,
    ...(meta.publisher ? { publisher: meta.publisher } : {}),
    // Which door wrote this version (`seed`, `agent`, `ui`, …), who, the
    // run and job that made it, and the builder model when recorded.
    ...workflowProvenance(meta.versions[resolved]),
    yaml,
  };
}

// ── Run-history reads (shared mechanism) ───────────────────────────────────

/** List a workflow's recent runs (newest first) as slim summaries. A
 *  trial's runs are left out but for `trials` and the asking trial's own
 *  sample's (`workRuns`, src/runs.ts). */
export async function listRunSummaries(
  store: Pick<RunStore, "listRuns" | "getRunSummary" | "getRunEvents">,
  name: string,
  limit: number,
  by?: TrialCaller,
  trials?: boolean,
) {
  const ids = await workRuns(store, name, await store.listRuns(name), limit, by, trials);
  return Promise.all(
    ids.map(async (runId) => {
      const s = await store.getRunSummary(name, runId);
      return {
        runId,
        status: s?.status,
        startedAt: s?.startedAt,
        durationMs: s?.durationMs,
        ...(s?.error ? { error: s.error } : {}),
      };
    }),
  );
}

/** Read one run as the builder's VIEW (src/run-view.ts): its summary, the
 *  deepest errors first, and its event log folded into the step tree — one
 *  level open (`path` picks which), everything below rolled up, cut to a char
 *  budget. Never the log itself: that grows with the execution. An agent's
 *  transcript (`step.end.messages`) is not in it at any zoom. */
export async function readRun(
  store: Pick<RunStore, "listRuns" | "getRunSummary" | "getRunEvents">,
  name: string,
  runId: string,
  opts: RunViewOptions = {},
  by?: TrialCaller,
) {
  const [summary, events] = await Promise.all([store.getRunSummary(name, runId), store.getRunEvents(name, runId)]);
  if ((!summary && events.length === 0) || hiddenFrom(summary ?? startOf(events), by)) {
    return { error: `Run "${runId}" not found for workflow "${name}".` };
  }
  return buildRunView(name, runId, events, summary, opts);
}

const startOf = (events: readonly RunEvent[]): RunEvent | undefined => events.find((e) => e.type === "run.start");

// ── Run search (shared mechanism) ──────────────────────────────────────────

export interface RunSearchOptions {
  /** Explicit run ids to search (e.g. one eval batch). Default: newest `runLimit` runs. */
  runIds?: string[];
  /** How many recent runs to scan when `runIds` is absent. Default 20. */
  runLimit?: number;
  /** Cap on returned match entries; scanning stops once reached. Default 50. */
  maxMatches?: number;
  /** Case-insensitive matching. Default true (signature hunting favors recall). */
  ignoreCase?: boolean;
  /** The newest runs include a trial's (`workRuns`): left out without it. */
  trials?: boolean;
  /** The asking run, when a trial's: its own sample's runs are searched. */
  by?: TrialCaller;
}

/** One matching event from a run search. */
export interface RunSearchMatch {
  runId: string;
  path: string;
  type: string;
  stepType?: string;
  /** Matches within this one event (the snippet shows the first). */
  count: number;
  /** The matched text with surrounding context from the event's JSON. */
  snippet: string;
}

const SNIPPET_BEFORE = 80;
const SNIPPET_AFTER = 160;

/**
 * Grep across a workflow's run event logs — the cross-run question the
 * per-run `readRun` can't answer without N calls and N payloads ("which runs
 * hit `ModuleNotFoundError`, and how often?" — EVOLVE_SPEC §4.2 capture).
 * Each event is matched as its JSON line (the same shape events.jsonl holds),
 * so input/output/error payloads are all searchable; matches come back as
 * (runId, event path, snippet) tuples plus a per-run frequency summary.
 * Scanning stops at `maxMatches` (`truncated: true`) — narrow the pattern or
 * the run window rather than raising the cap.
 */
export async function searchRunEvents(
  store: Pick<RunStore, "listRuns" | "getRunSummary" | "getRunEvents">,
  name: string,
  pattern: string,
  opts: RunSearchOptions = {},
) {
  const { runLimit = 20, maxMatches = 50, ignoreCase = true } = opts;
  let re: RegExp;
  try {
    re = new RegExp(pattern, ignoreCase ? "gi" : "g");
  } catch (err) {
    return { error: `Invalid pattern: ${err instanceof Error ? err.message : String(err)}` };
  }

  // Runs named are read whatever they are, less a hidden task's (`hiddenFrom`); the newest are a trial's only when asked for (`workRuns`).
  const runIds = opts.runIds?.length
    ? opts.runIds
    : await workRuns(store, name, await store.listRuns(name), runLimit, opts.by, opts.trials);
  // Named runs are read whole, an archived log restored. The default, the
  // newest `runLimit`, is a scan: it reads this disk only.
  const runs = opts.runIds?.length ? store : localRuns(store);

  const matches: RunSearchMatch[] = [];
  const perRun: { runId: string; matchingEvents: number }[] = [];
  let runsScanned = 0;
  let truncated = false;

  for (const runId of runIds) {
    if (truncated) break;
    const events = await runs.getRunEvents(name, runId);
    if (hiddenFrom(startOf(events), opts.by)) continue;
    runsScanned++;
    let matchingEvents = 0;
    for (const e of events) {
      const line = JSON.stringify(e);
      re.lastIndex = 0;
      const first = re.exec(line);
      if (!first) continue;
      matchingEvents++;
      let count = 1;
      while (re.exec(line) !== null) count++;
      matches.push({
        runId,
        path: e.path,
        type: e.type,
        ...(e.stepType ? { stepType: e.stepType } : {}),
        count,
        snippet: line.slice(
          Math.max(0, first.index - SNIPPET_BEFORE),
          first.index + first[0].length + SNIPPET_AFTER,
        ),
      });
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
    }
    if (matchingEvents > 0) perRun.push({ runId, matchingEvents });
  }

  return {
    workflow: name,
    pattern,
    runsScanned,
    runsWithMatches: perRun,
    matches,
    ...(truncated
      ? { truncated: true, note: "Match cap reached — narrow the pattern or run window." }
      : {}),
  };
}

// ── Targeted edits (shared mechanism) ──────────────────────────────────────

/** One exact-string replacement — the `edits` arg of edit_workflow / edit_step. */
export interface TextEdit {
  old: string;
  new: string;
}

/**
 * Apply `edits` in order to a workflow's YAML or a step's source: each `old`
 * must occur exactly once in the text as it stands when that edit is
 * applied. This is what lets the builder change one line of a 50k-char
 * workflow without resending it — a document that size is cut by the tool
 * result cap, so "read it whole, send it back whole" could not work. An
 * error names the edit and, for a repeated match, every line it matched, so
 * the model adds context rather than guessing; nothing is published on one.
 */
export function applyEdits(text: string, edits: TextEdit[], what: string): { text: string } | { error: string } {
  for (const [i, e] of edits.entries()) {
    const at: number[] = [];
    for (let j = text.indexOf(e.old); j !== -1; j = text.indexOf(e.old, j + 1)) at.push(j);
    if (at.length === 0) {
      return {
        error:
          `Edit ${i + 1}: no match for the text to replace — it must match the current ${what} exactly, ` +
          `whitespace and indentation included. Nothing was published. Copy the text verbatim from the source.`,
      };
    }
    if (at.length > 1) {
      const lines = [...new Set(at.map((j) => text.slice(0, j).split("\n").length))];
      return {
        error:
          `Edit ${i + 1}: the text to replace matches ${at.length} times (lines ${lines.join(", ")}) — ` +
          `include more surrounding text so it matches exactly once. Nothing was published.`,
      };
    }
    text = text.slice(0, at[0]) + e.new + text.slice(at[0] + e.old.length);
  }
  return { text };
}

// ── Step publishing (shared mechanism) ─────────────────────────────────────

// coerceJsonArg lives in core.ts (peers.ts needs it without this module).
export { coerceJsonArg };

/** What both publish paths need. The chat builder's `AiDeps` satisfies it
 *  structurally; the authoring capability builds its own. `getRegistry` must
 *  return a FRESH registry (re-scanned from the workspace). */
export interface StepPublishDeps {
  workspace: WorkspaceStore;
  getRegistry(): Promise<StepRegistry>;
  publishingEnabled?: boolean;
}

export interface StepPublishResult {
  ok?: true;
  error?: string;
  type?: string;
  version?: string;
  changed?: boolean;
  /** Whether the published source actually loaded into the registry. */
  loaded?: boolean;
  /** The import/shape error when `loaded` is false (§5.3.4: a broken step
   *  otherwise fails silently — `loadStepFile` warns and returns null, so the
   *  step simply doesn't exist). */
  loadError?: string;
}

/** Verify a just-published step actually loads; surface the error if not. */
async function verifyLoaded(
  deps: StepPublishDeps,
  name: string,
): Promise<{ loaded: boolean; loadError?: string }> {
  const fresh = await deps.getRegistry();
  if (fresh[name]) return { loaded: true };
  // Container mode: the registry read it in a sandbox and kept why; never
  // imported here.
  const known = loadErrorOf(fresh, name);
  if (known !== undefined) return { loaded: false, loadError: known };
  const err = await stepLoadError(
    join(await deps.workspace.materializeCustomSteps(), `${name}.ts`),
  );
  return {
    loaded: false,
    loadError:
      err ??
      "step did not appear in the registry — check the source imports only 'strut' and has a valid defineStep default export",
  };
}

/** Author a NEW custom step (the chat `create_step` / `meta/create-step`
 *  mechanism): refuses existing names and built-in collisions, publishes as
 *  v1, then load-verifies the source and hands any import error back. */
export async function publishNewStep(
  deps: StepPublishDeps,
  name: string,
  code: string,
  description?: string,
  publisher?: string,
  opts?: PublishOptions,
): Promise<StepPublishResult> {
  if (deps.publishingEnabled === false) {
    return { error: "Step publishing is disabled (the registry was injected at construction)." };
  }
  const customs = await deps.workspace.listSteps();
  if (customs.some((s) => s.type === name)) {
    return { error: `Step "${name}" already exists. Use edit_step to publish a new version.` };
  }
  if ((await deps.getRegistry())[name]) {
    return { error: `"${name}" conflicts with a built-in (core/lib) step. Choose another name.` };
  }
  const leaks = lintStepSource(code);
  if (leaks.length) return { error: `Nothing was published — the step reaches past ctx.services (src/step-lint.ts):\n${formatStepLint(leaks)}` };
  let result;
  try {
    result = await deps.workspace.publishStep(name, code, description, publisher, opts);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, type: name, version: result.version, ...(await verifyLoaded(deps, name)) };
}

/** Publish a NEW VERSION of an existing custom step (the chat `edit_step` /
 *  `meta/edit-step` mechanism). Any custom step, whoever published it; the
 *  step keeps its `publisher` stamp (a service's step stays the service's
 *  to clean up and publish again). */
export async function publishStepVersion(
  deps: StepPublishDeps,
  type: string,
  code: string,
  description?: string,
  opts?: PublishOptions,
): Promise<StepPublishResult> {
  if (deps.publishingEnabled === false) {
    return { error: "Step publishing is disabled (the registry was injected at construction)." };
  }
  const customs = await deps.workspace.listSteps();
  const existing = customs.find((s) => s.type === type);
  if (!existing) {
    return {
      error: (await deps.getRegistry())[type]
        ? `"${type}" is a built-in step and can't be edited. Use create_step with a new name.`
        : `Step "${type}" not found. Use create_step to author a new step.`,
    };
  }
  const leaks = lintStepSource(code);
  if (leaks.length) return { error: `Nothing was published — the step reaches past ctx.services (src/step-lint.ts):\n${formatStepLint(leaks)}` };
  let result;
  try {
    result = await deps.workspace.publishStep(type, code, description, undefined, opts);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  return {
    ok: true,
    type,
    version: result.version,
    changed: result.changed,
    ...(await verifyLoaded(deps, type)),
  };
}

// ── The capability ─────────────────────────────────────────────────────────

export interface RunStepArgs {
  config?: Record<string, unknown>;
  input?: unknown;
  params?: Record<string, unknown>;
  cassette?: CassetteMode;
  cassetteName?: string;
  /** Persist the run under `step:<type>` even when the step has no claims. */
  keep?: boolean;
  /** The calling run's Concept branch (`ctx.branch`, src/branches.ts): the
   *  step runs on it. */
  branch?: string;
  /** The calling run is a trial (`ctx.trial`, src/trials.ts): so is the step's run. */
  trial?: RunTrial;
  /** The calling run (`ctx.runId`): the step's run is tracked under it, as
   *  meta/run-workflow's child is (RUN_CONTROL_SPEC §2.2). A cancel of the
   *  caller reaches it, and what reads a run's tree reads the caller's: the
   *  conversation a proposal it makes shows in, whether its person is an
   *  admin, a public or peer tree's holds. */
  parentRunId?: string;
  /** The calling run's job, the job whose budget it spends, its person and
   *  who pays (`ctx.job`, `ctx.budgetJob`, `ctx.actor`, `ctx.principal`):
   *  the step runs as that run's tool call would, its secrets and model
   *  grants bound to the person, its files in the job's directory, and a
   *  proposal it makes is theirs (`proposerOf`). */
  job?: string;
  budgetJob?: string;
  actor?: string;
  principal?: string;
  /** The calling run's origin, app and cost cap (`RunCaller`): the step's
   *  run is held where that run's own steps are, and is never a page's own
   *  call. The runner sets it (`bindAuthoring`), over whatever a step sends. */
  caller?: RunCaller;
}

/**
 * The authoring capability injected as `services.authoring` — what the
 * `meta/*` lib steps are thin plumbing over. Auto-provided by `createStrut`
 * (like `http` / `secrets` / `artifacts`); embedders can inject their own.
 */
export interface AuthoringCapability {
  listSteps(path?: string): Promise<unknown>;
  searchSteps(query: string): Promise<unknown>;
  /** Description + JSON Schema of config/result; `source: true` adds a
   *  lib/custom step's TypeScript (for editing or mirroring it). */
  getStep(type: string, opts?: { source?: boolean }): Promise<unknown>;
  /** `claims` (here and on `editStep` / `publishWorkflow`): the contract,
   *  authored with the code. Additive and idempotent by exact text; invalid
   *  claims block the publish (plans/claims.md §2, door one). `by` (the
   *  same three): who publishes and the run and job they publish from
   *  (`publishedFrom`), recorded on the version. */
  createStep(name: string, code: string, description?: string, claims?: ClaimSpecInput[], by?: PublishedBy): Promise<StepPublishResult>;
  /** `code` is the full source, or `{ edits }` over the active version's
   *  (`applyEdits`). */
  editStep(type: string, code: string | { edits: TextEdit[] }, description?: string, claims?: ClaimSpecInput[], by?: PublishedBy): Promise<StepPublishResult>;
  runStep(type: string, args?: RunStepArgs): Promise<RunStepResult | { error: string }>;
  /** Slim entries, `query`-filtered and cut at `limit` (default 100) with
   *  `total` + a `hint` when cut — `listWorkflowEntries`. */
  listWorkflows(query?: string, limit?: number): Promise<unknown>;
  /** The workflows a person most likely means (`meta/recent-workflows`,
   *  plans/recent-work.md): theirs first (`owner`), then the rest, newest
   *  run first. Strut's own seeds and disabled ones are left out. */
  recentWorkflows(actor: string | undefined, limit: number): Promise<RecentWorkflow[]>;
  getWorkflow(name: string, version?: string): Promise<unknown>;
  /** Static check of workflow YAML WITHOUT publishing — the chat builder's
   *  `validate_workflow`, for in-run authors (`meta/validate-workflow`). */
  validateWorkflow(yaml: string, name?: string): Promise<ValidationResult>;
  publishWorkflow(
    name: string,
    yaml: string,
    description?: string,
    category?: string,
    claims?: ClaimSpecInput[],
    by?: WorkflowPublishedBy,
  ): Promise<unknown>;
  /** `publishWorkflow` of the active version's YAML with `edits` applied
   *  (`applyEdits`): a small change without resending the whole YAML. */
  editWorkflow(
    name: string,
    edits: TextEdit[],
    description?: string,
    category?: string,
    claims?: ClaimSpecInput[],
    by?: WorkflowPublishedBy,
  ): Promise<unknown>;
  /** Record build cost and token usage on a workflow version after the LLM
   *  step that published it finishes. */
  recordWorkflowBuildMetrics?(name: string, version: string, metrics: WorkflowBuildMetrics): Promise<void>;
  /** ROLLBACK: make an existing version the active one; nothing is
   *  published. A workflow's target version is held to what a publish of it
   *  would be (sealed, peers, reach); a step's is code, refused under a
   *  reach. */
  setActiveVersion(kind: "workflow" | "step", name: string, version: string): Promise<unknown>;
  /** Set or clear a workflow's sidebar category; nothing is published. */
  setWorkflowCategory(name: string, category: string | null): Promise<unknown>;
  /** Cancel or pause a run LIVE in this process (RUN_CONTROL_SPEC §4).
   *  Refused for a sealed workflow, and for a run billed to someone other
   *  than `caller.principal`. */
  controlRun(
    name: string,
    runId: string,
    action: "cancel" | "pause",
    caller?: { principal?: string; force?: boolean },
  ): Promise<unknown>;
  runWorkflow(
    name: string,
    input?: unknown,
    params?: Record<string, unknown>,
    version?: string,
    /** `parentRunId` = the calling step's `ctx.runId`, linking the nested
     *  run's controller under the launching run's (subtree control).
     *  `actor` / `principal`: the launching step's — a nested run is billed
     *  like the run that launched it. `job`: the launching run's job
     *  (plans/jobs.md §4) — stamped on the child, so its `{{ $job }}`,
     *  `job/dir` and `workdir` resolve to the directory the parent holds,
     *  which it shares (`holdJob`). `budgetJob`: the job whose budget the
     *  launching run spends (`ctx.budgetJob`), the child's too. `mcp`: the
     *  launching run's caller's MCP servers (`ctx.mcp`), so the child's
     *  agents reach the same caller. `caller`: the launching run's origin,
     *  app and cost cap (`RunCaller`), so the child is held where that run's
     *  own steps are — set by the runner (`bindAuthoring`), over whatever a
     *  step sends. */
    opts?: { parentRunId?: string; actor?: string; principal?: string; job?: string; budgetJob?: string; mcp?: McpServer[]; branch?: string; caller?: RunCaller },
  ): Promise<RunResult | { error: string }>;
  /** `by` (here and on the two below): the trial that asks, set by the runner
   *  (`bindTrial`). With a `cut`, the runs of then and its own (`runsAsOf`).
   *  A hidden task's run is only its own sample's (`hiddenFrom`). */
  /** A trial's runs too with `trials` (`workRuns`): left out without it. */
  listRuns(name: string, limit?: number, by?: TrialCaller, trials?: boolean): Promise<unknown>;
  getRun(name: string, runId: string, opts?: RunViewOptions, by?: TrialCaller): Promise<unknown>;
  searchRuns(name: string, pattern: string, opts?: RunSearchOptions, by?: TrialCaller): Promise<unknown>;
  /** Resume a run (RUN_CONTROL_SPEC §5): unpause a live one, or heal a dead
   *  one — failed, cancelled, cut off — under its own id, replaying what
   *  succeeded, on `version` ("active", "vN"; omitted = the version it
   *  executed), re-running from `from`. Refused for a sealed workflow, and
   *  for a run billed to someone other than `caller.principal`. */
  resumeRun(
    name: string,
    runId: string,
    body: { from?: string; version?: string },
    caller?: { principal?: string },
  ): Promise<unknown>;
  listSecrets(): Promise<unknown>;

  // ── Claims (plans/claims.md §2, door two) ──
  // Publisher-scoped (fixed point 1): only claims / checks stamped `ai`,
  // only subjects it published; its checks may never reach anything sealed
  // (fixed point 2). On a filesystem workspace each returns `{ error }`.
  addClaim(input: { subjects: SubjectInput[]; text: string; checks: CheckSpecInput[] }): Promise<unknown>;
  editClaim(id: string, text: string): Promise<unknown>;
  retireClaim(id: string): Promise<unknown>;
  listClaims(subject: SubjectInput): Promise<unknown>;
  attachClaim(id: string, subject: SubjectInput): Promise<unknown>;
  detachClaim(id: string, subject: SubjectInput): Promise<unknown>;
  addCheck(claimId: string, check: CheckSpecInput): Promise<unknown>;
  editCheck(id: string, patch: CheckSpecInput): Promise<unknown>;
  retireCheck(id: string): Promise<unknown>;
  /** Verify a finished run NOW and return per-check outcomes. Synchronous —
   *  a harness calls it before digesting, because the detached pass races it
   *  (single-flighted: whichever starts second awaits the first). */
  verifyRun(name: string, runId: string): Promise<unknown>;
  /** Verify a JOB now (plans/job-claims.md §5, door one): an explicit pass
   *  over the job's claims with `runId` — the calling turn's own run, mid-
   *  turn — as the version, else the job's newest turn. Returns the pass
   *  and the job's ledger. `claims` narrows to ids. */
  verifyJob(job: string, opts?: { claims?: string[]; runId?: string }): Promise<unknown>;
  /**
   * Record an observation about a claim on a run. `caller` decides how much
   * it is worth (fixed point 3): ONLY a step of a workflow this surface did
   * not publish — a seeded harness writing its graders' verdicts — records
   * `observed`. An `ai`-published workflow, or ANY agent tool call (even
   * inside a seeded harness), records `asserted`, whatever it says. With
   * `job`, the run is one of that job's turns and the evidence is about the
   * job (`name` may then be omitted).
   */
  addEvidence(
    input: { claim: string; name?: string; runId: string; job?: string; supports: boolean; content: string; subject?: SubjectInput; slot?: string },
    caller?: { workflow?: string; runId?: string; agentTool?: boolean },
  ): Promise<unknown>;
}

export interface AuthoringDeps extends StepPublishDeps {
  store: RunStore;
  /** Where items come from — a package installed or opened here as a repo,
   *  strut's own — read once per listing (src/packages/origin.ts). Absent:
   *  no listing says. */
  origins?: () => Promise<Origin>;
  /** Local directory for step cassettes (`runStep` record/replay). Optional:
   *  without it, cassette modes report an error instead of recording. */
  dataDir?: string;
  /** Capabilities bag threaded into `runWorkflow` / `runStep` so authored
   *  steps reach `ctx.services` (http, secrets, and any consumer services). */
  services?: unknown;
  /** Read-only view of the deployment's secret store (NAMES only — never
   *  values). Optional: `listSecrets` degrades gracefully when absent. */
  secrets?: { list(): Promise<SecretInfo[]> };
  /** Register a nested run as in-flight, creating its RunController —
   *  attached to the launching run's controller when `parentRunId` is given,
   *  so cancelling/pausing the parent reaches this run (RUN_CONTROL_SPEC
   *  §2.2 tree linkage). Also drives the runs listing ("running" vs
   *  "stale"). Optional: embedders without a live server need not care.
   *  `job` is the job the child shares, shown on its row while it runs. */
  trackRun?: (
    workflow: string,
    runId: string,
    parentRunId?: string,
    job?: { id: string; title?: string },
    /** The Concept branch the run is on (src/branches.ts): the parent's,
     *  when there is one, and no other. */
    branch?: string,
  ) => { controller?: import("./run-control.js").RunController; untrack: () => void };
  /** The claims layer (plans/claims.md), built once by `createStrut` where
   *  it is on (a graph workspace, `StrutOptions.claims` not false). Null /
   *  absent → no contract is accepted or recorded, and the claim operations
   *  answer `CLAIMS_OFF`. */
  claims?: ClaimsAuthoring | null;
  /** The verify pass, wherever `claims` is. */
  verifier?: import("./verify.js").Verifier | null;
  /** The host's `builder.reach` (src/reach.ts): a workflow publish or a
   *  test run outside it is refused, and so is every step publish. Absent:
   *  no limit beyond the sealed gate. */
  reach?: BuilderReach;
  /** createStrut's resume (the `POST …/resume` route's core). Optional:
   *  without it `resumeRun` answers that this host cannot resume. */
  resumeRun?: (
    name: string,
    runId: string,
    body: { from?: string; version?: string },
  ) => Promise<{ ok: boolean; status?: number; [key: string]: unknown }>;
  /** createStrut's run control (the cancel / pause routes' core). Optional:
   *  without it `controlRun` answers that this host cannot. */
  controlRun?: (
    name: string,
    runId: string,
    action: "cancel" | "pause",
    force: boolean,
  ) => Promise<{ ok?: boolean; status?: number; [key: string]: unknown }>;
}

export function buildAuthoringCapability(deps: AuthoringDeps): AuthoringCapability {
  const { workspace, store } = deps;

  /** Where each item comes from, read once per listing (src/packages/origin.ts). */
  const originOf = async (): Promise<Origin | undefined> => deps.origins?.().catch(() => undefined);
  const explorerDeps = async () => {
    const origin = await originOf();
    return { workspace, registry: await deps.getRegistry(), ...(origin ? { origin: (type: string) => origin(type) } : {}) };
  };

  const claims = deps.claims ?? null;
  const actor: ClaimActor = { publisher: AI_PUBLISHER, scoped: true };
  const claimsOff = { error: CLAIMS_OFF };
  /** Blocks a publish on an invalid contract; a contract passed where there
   *  is no claims layer is an error too — silently dropping it would read as
   *  "contract recorded". */
  /** `run_when: publish` checks fire at the end of a publish. */
  const publishChecks = async (kind: "step" | "workflow", name: string) => {
    if (!claims || !deps.verifier) return {};
    const r = await deps.verifier.verifyPublish(kind === "step" ? { kind, type: name } : { kind, name }).catch(() => null);
    return r && r.checks.length ? { publishChecks: r.checks.map((k) => ({ claim: k.claimId, check: k.checkId, lastVerify: k.lastVerify })) } : {};
  };
  const claimsGate = async (arg: ClaimSpecInput[] | undefined): Promise<string | null> => {
    if (!arg || arg.length === 0) return null;
    if (!claims) return CLAIMS_OFF;
    return (await claims.validateClaimsArg(arg, actor))?.error ?? null;
  };

  /** A workflow's metadata record (one read, never a listing) — for its
   *  publisher stamp and its versions' doors; undefined when there is no
   *  such workflow. */
  const findWorkflow = async (name: string) => (await workspace.getWorkflowMetadata(name)) ?? undefined;

  /** The sealed gate (EVOLVE_SPEC §6; `src/sealed.ts`): a run-store key the
   *  meta surface may not touch — a workflow whose YAML says `sealed: true`
   *  (a grading harness), or `step:<type>` of a sealed step (a grader; the
   *  kept single-step runs of plans/claims.md §3). An error message, or
   *  null when it exists and is open. */
  const sealedGate = async (name: string, verb: string): Promise<string | null> => {
    const stepType = stepTypeOfRunKey(name);
    if (stepType) return isSealedStep(stepType, await deps.getRegistry()) ? sealedStep(stepType, verb) : null;
    let flow: Flow;
    try {
      flow = await workspace.getWorkflow(name);
    } catch {
      return `Workflow "${name}" not found`;
    }
    return flow.sealed ? sealedWorkflow(name, verb) : null;
  };
  const sealedWorkflow = (name: string, verb: string) =>
    `Workflow "${name}" is sealed (a grading harness: its run log records what its graders were handed) — the meta surface may not ${verb}.`;
  const sealedStep = (type: string, verb: string) => `Step "${type}" is sealed (a grader) — the meta surface may not ${verb}.`;
  // Under a reach the AI writes workflows, never step code: a step is code
  // in this process, past any scope (src/reach.ts).
  const noStepCode = (type: string) =>
    `Nothing was published — "${type}": this strut server does not let the AI publish step code (builder.reach). Build the workflow from the steps it has.`;
  /** A run someone else pays for is theirs to resume, cancel or pause. */
  const billedElsewhere = async (name: string, runId: string, principal: string | undefined, verb: string) => {
    const start = await store.getRunStart(name, runId);
    const payer = start?.principal ?? start?.actor;
    return payer && payer !== principal ? `run ${runId} is billed to ${payer}, not to this run's principal — only they ${verb} it` : null;
  };

  const cap: AuthoringCapability = {
    async listSteps(path = "steps") {
      return lsSteps(path, await explorerDeps());
    },

    async searchSteps(query) {
      return searchSteps(query, await explorerDeps());
    },

    async getStep(type, opts) {
      const d = await explorerDeps();
      let def: AnyStepDef | undefined;
      try {
        def = (await resolveStep(d.registry, type))?.def;
      } catch (e) {
        return { error: (e as Error).message };
      }
      if (!def) return { error: `Step type "${type}" not found` };
      const recentRuns = (await store.listRuns(stepRunKey(baseType(type)))).length;
      // A custom step's version, and what published it.
      const ref = parseStepRef(type);
      const custom = await workspace.getStepMetadata(ref.type).catch(() => null);
      const version = ref.version ?? custom?.active;
      const info = version ? custom?.versions[version] : undefined;
      return {
        type,
        ...(info ? { version, ...publishedBy(info) } : {}),
        description: def.description,
        ...(def.example ? { example: def.example } : {}),
        ...stepSchemas(def),
        ...(opts?.source ? { source: (await readStepSource(type, d)) ?? null } : {}),
        ...(recentRuns ? { recentRuns } : {}),
      };
    },

    async createStep(name, code, description, contract, by) {
      if (deps.reach) return { error: noStepCode(name) };
      if (isSealedStep(name)) return { error: `"${name}" is in a sealed namespace (a grader's) — author candidates under another name.` };
      const invalid = await claimsGate(contract);
      if (invalid) return { error: `Nothing was published — fix the claims first. ${invalid}` };
      const published = await publishNewStep(deps, name, code, description, AI_PUBLISHER, { source: "agent", ...by });
      const result = published.ok && claims ? { ...published, claims: await claims.applyClaimsArg({ kind: "step", name }, contract, actor), ...(await publishChecks("step", name)) } : published;
      // For the in-workflow author a broken publish is a FAILURE, not a
      // warning — §5.3.4: hand the import error back loudly.
      if (result.ok && result.loaded === false) {
        return {
          ...result,
          ok: undefined,
          error: `Published as ${result.version} but the step failed to load: ${result.loadError}`,
        };
      }
      return result;
    },

    async editStep(type, given, description, contract, by) {
      if (deps.reach) return { error: noStepCode(type) };
      let code: string;
      if (typeof given === "string") code = given;
      else {
        const current = await workspace.getStepSource(type);
        if (!current) return { error: `Step "${type}" not found. Use meta/create-step to author a new step.` };
        const r = applyEdits(current.code, given.edits, "step source");
        if ("error" in r) return r;
        code = r.text;
      }
      const invalid = await claimsGate(contract);
      if (invalid) return { error: `Nothing was published — fix the claims first. ${invalid}` };
      // A grader is sealed on its def: editing it could unseal it.
      if (isSealedStep(type, await deps.getRegistry())) return { error: sealedStep(type, "edit it") };
      const published = await publishStepVersion(deps, type, code, description, { source: "agent", ...by });
      const result = published.ok && claims ? { ...published, claims: await claims.applyClaimsArg({ kind: "step", name: type }, contract, actor), ...(await publishChecks("step", type)) } : published;
      if (result.ok && result.loaded === false) {
        return {
          ...result,
          ok: undefined,
          error: `Published as ${result.version} but the step failed to load: ${result.loadError}. Prior versions are retained — fix and edit again, or roll back.`,
        };
      }
      return result;
    },

    async runStep(type, args = {}) {
      // FRESH registry: a step authored earlier in this same run must be
      // runnable here — the run's own `ctx.registry` is a start-of-run
      // snapshot and would not contain it (EVOLVE_SPEC §5.3.1).
      const live = await deps.getRegistry();
      let registry = live;
      try {
        registry = await registryAt(live, await branchRecord(deps.services, args.branch));
        if (!(await resolveStep(registry, type))) return { error: `Step type "${type}" not found` };
      } catch (e) {
        return { error: (e as Error).message };
      }
      // On a branch that names another version, sealed if either is.
      if ([live, registry].some((r) => isSealedStep(baseType(type), r))) return { error: sealedStep(type, "run it") };
      // With a reach, a test run is held to it as a publish is: the model
      // wrote the config (src/reach.ts).
      if (deps.reach && !stepInReach(baseType(type), deps.reach)) {
        return { error: `Nothing was run — "${type}" is outside what this strut server lets the AI run (builder.reach).` };
      }
      if (args.cassette && !deps.dataDir) {
        return { error: "Cassette record/replay is unavailable (no local data dir configured)." };
      }
      // Tracked under the calling run, as meta/run-workflow's child is.
      const runId = generateRunId();
      let tracked: ReturnType<NonNullable<typeof deps.trackRun>> | undefined;
      try {
        tracked = args.parentRunId ? deps.trackRun?.(RUN_STEP_FLOW, runId, args.parentRunId, args.job ? { id: args.job } : undefined, args.branch) : undefined;
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
      try {
        const result = await runStep(
          type,
          registry,
          deps.services,
          {
            runId,
            config: coerceJsonArg(args.config) as Record<string, unknown> | undefined,
            input: coerceJsonArg(args.input),
            params: coerceJsonArg(args.params) as Record<string, unknown> | undefined,
            workspace,
            keep: args.keep === true,
            ...(tracked?.controller ? { controller: tracked.controller } : {}),
            ...(args.job ? { job: args.job } : {}),
            ...(args.budgetJob ? { budgetJob: args.budgetJob } : {}),
            ...(args.actor ? { actor: args.actor } : {}),
            ...(args.principal ? { principal: args.principal } : {}),
            ...(args.branch ? { branch: args.branch } : {}),
            ...(args.trial ? { trial: args.trial } : {}),
            ...(args.caller ? { caller: args.caller } : {}),
            ...(deps.reach ? { aiAuthored: true } : {}),
            ...(args.cassette
              ? {
                  cassette: {
                    mode: args.cassette,
                    path: cassettePath(deps.dataDir!, args.cassetteName ?? type),
                  },
                }
              : {}),
          },
          { store, workspace, claims: claims?.reader ?? null, onKept: (key, runId) => deps.verifier?.schedule(key, runId) },
        );
        // A child's cost is its parent's (the runner writes a top-level
        // run's alone): what its model calls spent rides on this step's
        // `step.end`, as meta/run-workflow's does.
        if (!tracked?.controller?.parent) return result;
        const spent = countUsage(result.events);
        return withUsage(result, spent.modelCalls || spent.cost ? spent : undefined);
      } finally {
        tracked?.untrack();
      }
    },

    async listWorkflows(query, limit) {
      return listWorkflowEntries(workspace, query, limit, await originOf());
    },

    async recentWorkflows(actor, limit) {
      return recentWorkflows(workspace, store, actor, limit, await originOf());
    },

    async getWorkflow(name, version) {
      return readWorkflow(workspace, name, version);
    },

    async validateWorkflow(yaml, name) {
      const workflows = await workspace.listWorkflows().catch(() => []);
      return validateWorkflowYaml(yaml, {
        registry: await deps.getRegistry(),
        workflows: workflows.map((w) => ({ name: w.name, versions: w.versions })),
        name,
      });
    },

    async publishWorkflow(name, yaml, description, category, contractArg, by) {
      // The YAML's own `claims:` block is the same contract as the arg
      // (merged by text) — read only where a claims layer can record it; on
      // a filesystem workspace the block stays in the file, nothing is dropped.
      let contract = contractArg;
      if (claims) {
        try {
          contract = mergeClaimSpecs(claimsBlockOf(yaml), contractArg);
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }
      const invalid = await claimsGate(contract);
      if (invalid) return { error: `Nothing was published — fix the claims first. ${invalid}` };
      const entry = await findWorkflow(name);
      // Any workflow but a sealed one (a grading harness): a version over it
      // could drop the seal and open its run log. An active version that no
      // longer loads is read as text.
      if (entry) {
        const sealed = await workspace
          .getWorkflow(name)
          .then((f) => f.sealed === true)
          .catch(async () => /^sealed:\s*true\s*$/m.test(await workspace.getWorkflowSource(name, entry.active).catch(() => "")));
        if (sealed) return { error: sealedWorkflow(name, "publish over it") };
      }
      // What the candidate can EXECUTE is read off its definition: it may
      // not seal itself, and nothing in its closure may be sealed — the
      // step by type, a harness through a subflow, a grader in a grant.
      let candidate: Flow;
      try {
        candidate = flowFromYaml(name, "candidate", yaml);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
      if (candidate.sealed) {
        return { error: `Nothing was published — "${name}" declares \`sealed: true\`. Only a seeded grading harness is sealed; drop the key.` };
      }
      // Nor open itself to peers: what another strut may launch here is a
      // person's call (plans/federation.md §3), never an agent's in a run.
      if (candidate.peer) {
        return { error: `Nothing was published — "${name}" declares \`peer: ${candidate.peer}\`. Only a person opens a workflow to other struts; drop the key (over a workflow open to peers, your version closes it to them until a person opens it again).` };
      }
      const reached = sealedInClosure(await flowClosure(candidate, workspace), await deps.getRegistry());
      if (reached) {
        return { error: `Nothing was published — "${name}" reaches a sealed ${reached}: a candidate may never run, subflow, or grant a grader (EVOLVE_SPEC §6).` };
      }
      if (deps.reach) {
        const outside = await reachRefusal(candidate, deps.reach, await deps.getRegistry(), workspace);
        if (outside) return { error: `Nothing was published — "${name}": ${outside}.` };
      }
      try {
        const result = await workspace.publishWorkflowByContent(
          name,
          yaml,
          description,
          category,
          AI_PUBLISHER,
          { source: "agent", ...by },
        );
        // A workflow with no owner is adopted by the first actor who
        // publishes it, as the HTTP routes and the chat builder do: its runs
        // (a standing type's, an automation's) then have someone to bill.
        if (by?.actor) {
          const meta = await workspace.getWorkflowMetadata(name).catch(() => null);
          if (meta && !meta.owner) await workspace.setWorkflowOwner(name, by.actor).catch(() => {});
        }
        return {
          ok: true,
          name,
          version: result.version,
          changed: result.changed,
          created: !entry,
          ...(result.changed && seededNote(entry, name) ? { note: seededNote(entry, name) } : {}),
          ...(claims ? { claims: await claims.applyClaimsArg({ kind: "workflow", name }, contract, actor), ...(await publishChecks("workflow", name)) } : {}),
        };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },

    async runWorkflow(name, input, params, version, opts) {
      const gate = await sealedGate(name, "run it");
      if (gate) return { error: gate };
      let flow;
      let at = workspace;
      try {
        at = workspaceAt(workspace, await branchRecord(deps.services, opts?.branch));
        flow = version
          ? await at.getWorkflowVersion(name, version)
          : await at.getWorkflow(name);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
      // The seal is read off the version that would run, too.
      if (flow.sealed) return { error: sealedWorkflow(name, "run it") };
      const disabled = await workflowDisabled(workspace, name);
      if (disabled) return { error: disabled };
      // FRESH registry, same reason as runStep: steps published mid-run are
      // invisible to the enclosing run's registry snapshot.
      const registry = await deps.getRegistry();
      // Its params may narrow what its agents are granted, never widen it.
      const widened = grantWidenedBy(flow, (coerceJsonArg(params) ?? {}) as Record<string, unknown>, registry);
      if (widened) {
        return { error: `params may not widen what the workflow "${name}" allows — more tools, or fewer approvals: ${widened}. Run it with its own params, fewer tools, or more approvals.` };
      }
      const runId = generateRunId();
      // Tree linkage: attach this nested run's controller to the launching
      // run's (opts.parentRunId = the calling step's ctx.runId), so controls
      // on the parent reach it (RUN_CONTROL_SPEC §2.2).
      // Registration refuses a new top-level run while the deployment drains
      // (src/drain.ts); a child of a run in flight still starts.
      let tracked: ReturnType<NonNullable<typeof deps.trackRun>> | undefined;
      try {
        tracked = deps.trackRun?.(flow.name, runId, opts?.parentRunId, opts?.job ? { id: opts.job } : undefined, opts?.branch);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
      try {
        const result = await runWorkflow(flow, coerceJsonArg(input) ?? {}, registry, {
          // Held where the launching run's own steps are: its origin, app
          // and cost cap (`RunCaller`), and never a page's own call.
          ...(opts?.caller ? { ...opts.caller, nested: true } : {}),
          runId,
          store,
          workspace,
          services: deps.services,
          params: coerceJsonArg(params) as Record<string, unknown> | undefined,
          controller: tracked?.controller,
          workflowHash:
            (await at.getWorkflowHash(flow.name, version)) ?? undefined,
          stepHashes: await stepHashesFor(at, flow),
          ...(opts?.actor ? { actor: opts.actor } : {}),
          ...(opts?.principal ? { principal: opts.principal } : {}),
          ...(opts?.job ? { job: opts.job } : {}),
          ...(opts?.budgetJob ? { budgetJob: opts.budgetJob } : {}),
          ...(opts?.mcp?.length ? { mcp: opts.mcp } : {}),
          // The parent's Concept branch, or the one it named from main (trackRun).
          ...((tracked?.controller?.branch ?? opts?.branch) ? { branch: (tracked?.controller?.branch ?? opts?.branch)! } : {}),
          // A trial's child is a trial (src/trials.ts): the parent's, from trackRun.
          ...(tracked?.controller?.trial ? { trial: tracked.controller.trial } : {}),
        });
        // The graph nodes the child run touched, off its log — what its
        // steps and agents' tool calls reported (`step.end.nodes`), so the
        // launching step reports them too and a reader of THIS run (the run
        // flyout, hive's run graph) sees what the whole tree read or wrote.
        // A ref the child got from a peer keeps its peer tag. A log that
        // cannot be read leaves the result unmarked.
        // What the child's model calls spent rides the same way
        // (`withUsage`), so the launching step's `step.end` carries it and
        // this run's totals include the run it waited on.
        const touched = new Map<string, AccessedNode>();
        let spent: ModelUsage | undefined;
        try {
          const events = await store.getRunEvents(flow.name, runId);
          for (const e of events) foldAccessedNodes(touched, e);
          const totals = countUsage(events);
          if (totals.modelCalls || totals.cost) spent = totals;
        } catch {
          // the result stands without them
        }
        return withUsage(withAccessedNodes(result, [...touched.values()]), spent);
      } finally {
        tracked?.untrack();
      }
    },

    async listRuns(name, limit = 20, by, trials) {
      const gate = await sealedGate(name, "read its runs");
      if (gate) return { error: gate };
      return { workflow: name, runs: await listRunSummaries(runsAsOf(store, by), name, limit, by, trials) };
    },

    async getRun(name, runId, opts = {}, by) {
      const gate = await sealedGate(name, "read its runs");
      if (gate) return { error: gate };
      return readRun(runsAsOf(store, by), name, runId, opts, by);
    },

    async searchRuns(name, pattern, opts, by) {
      const gate = await sealedGate(name, "read its runs");
      if (gate) return { error: gate };
      return searchRunEvents(runsAsOf(store, by), name, pattern, { ...opts, ...(by ? { by } : {}) });
    },

    async resumeRun(name, runId, body, caller = {}) {
      if (!deps.resumeRun) return { error: "this server cannot resume runs" };
      const gate = await sealedGate(name, "resume its runs");
      if (gate) return { error: gate };
      // A resumed run is billed to whoever its launch was billed to.
      const theirs = await billedElsewhere(name, runId, caller.principal, "resume");
      if (theirs) return { error: theirs };
      const { status: _status, ...out } = await deps.resumeRun(name, runId, body);
      return out;
    },

    async controlRun(name, runId, action, caller = {}) {
      if (!deps.controlRun) return { error: `this server cannot ${action} runs` };
      const gate = await sealedGate(name, `${action} its runs`);
      if (gate) return { error: gate };
      const theirs = await billedElsewhere(name, runId, caller.principal, action);
      if (theirs) return { error: theirs };
      const { status: _status, ...out } = await deps.controlRun(name, runId, action, caller.force === true);
      return out;
    },

    async editWorkflow(name, edits, description, category, contract, by) {
      const meta = await findWorkflow(name);
      if (!meta) return { error: `Workflow "${name}" not found. Use meta/publish-workflow to author a new one.` };
      const r = applyEdits(await workspace.getWorkflowSource(name, meta.active), edits, "workflow YAML");
      if ("error" in r) return r;
      return cap.publishWorkflow(name, r.text, description, category, contract, by);
    },

    async recordWorkflowBuildMetrics(name, version, metrics) {
      await workspace.setWorkflowVersionBuildMetrics?.(name, version, metrics);
    },

    async setActiveVersion(kind, name, version) {
      if (kind === "step") {
        if (deps.reach) return { error: `Nothing was changed — "${name}": this strut server does not let the AI change step code (builder.reach).` };
        if (deps.publishingEnabled === false) return { error: "Step versioning is disabled in this deployment (the registry is provided in code)." };
        if (isSealedStep(name, await deps.getRegistry())) return { error: sealedStep(name, "roll it back") };
        try {
          await workspace.setActiveStepVersion(name, version);
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
        await deps.getRegistry();
        return { ok: true, kind, name, active: version };
      }
      const gate = await sealedGate(name, "roll it back");
      if (gate) return { error: gate };
      let active: Flow;
      let target: Flow;
      try {
        active = await workspace.getWorkflow(name);
        target = await workspace.getWorkflowVersion(name, version);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
      // The version that becomes active is held to what a publish of it
      // would be: nothing sealed, not opened to peers (unless it already
      // is), within the reach.
      if (target.sealed) return { error: sealedWorkflow(`${name}@${version}`, "make it active") };
      if (target.peer && target.peer !== active.peer) {
        return { error: `Nothing was changed — ${version} of "${name}" says \`peer: ${target.peer}\` and the active version does not. Only a person opens a workflow to other struts.` };
      }
      const reached = sealedInClosure(await flowClosure(target, workspace), await deps.getRegistry());
      if (reached) return { error: `Nothing was changed — ${version} of "${name}" reaches a sealed ${reached} (EVOLVE_SPEC §6).` };
      if (deps.reach) {
        const outside = await reachRefusal(target, deps.reach, await deps.getRegistry(), workspace);
        if (outside) return { error: `Nothing was changed — ${version} of "${name}": ${outside}.` };
      }
      try {
        await workspace.setActiveVersion(name, version);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
      return { ok: true, kind, name, active: version };
    },

    async setWorkflowCategory(name, category) {
      const gate = await sealedGate(name, "recategorize it");
      if (gate) return { error: gate };
      try {
        await workspace.setWorkflowCategory(name, category);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
      return { ok: true, name, category };
    },

    async listSecrets() {
      if (!deps.secrets) {
        return { error: "Secret store is not available in this deployment." };
      }
      const secrets = await deps.secrets.list();
      return { secrets: secrets.map((s) => ({ name: s.name, updatedAt: s.updatedAt })) };
    },

    // ── Claims — every call goes through the SCOPED actor ────────────────
    addClaim: async (input) => (claims ? claims.addClaim(input, actor) : claimsOff),
    editClaim: async (id, text) => (claims ? claims.editClaim(id, text, actor) : claimsOff),
    retireClaim: async (id) => (claims ? claims.retireClaim(id, actor) : claimsOff),
    listClaims: async (subject) => (claims ? claims.listClaims(subject) : claimsOff),
    attachClaim: async (id, subject) => (claims ? claims.attachClaim(id, subject, actor) : claimsOff),
    detachClaim: async (id, subject) => (claims ? claims.detachClaim(id, subject, actor) : claimsOff),
    addCheck: async (claimId, check) => (claims ? claims.addCheck(claimId, check, actor) : claimsOff),
    editCheck: async (id, patch) => (claims ? claims.editCheck(id, patch, actor) : claimsOff),
    retireCheck: async (id) => (claims ? claims.retireCheck(id, actor) : claimsOff),

    async verifyRun(name, runId) {
      if (!claims || !deps.verifier) return claimsOff;
      const gate = await sealedGate(name, "verify its runs");
      if (gate) return { error: gate };
      return withoutSealed(await deps.verifier.verifyRun(name, runId, { explicit: true }));
    },

    async verifyJob(job, opts = {}) {
      if (!claims || !deps.verifier) return claimsOff;
      return withoutSealed(await deps.verifier.verifyJob(job, opts));
    },

    async addEvidence(input, caller) {
      if (!claims || !deps.verifier) return claimsOff;
      const root = caller?.workflow ? await findWorkflow(caller.workflow) : undefined;
      const harness = !caller?.agentTool && !!root && root.publisher !== AI_PUBLISHER;
      return deps.verifier.addEvidence({
        claim: input.claim,
        ...(input.name ? { name: input.name } : {}),
        ...(input.job ? { job: input.job } : {}),
        runId: input.runId,
        supports: input.supports,
        content: input.content,
        ...(input.subject ? { subject: toSubjectRef(input.subject) } : {}),
        ...(input.slot ? { slot: input.slot } : {}),
        by: harness ? caller!.workflow! : `${AI_PUBLISHER}${caller?.runId ? `:${caller.runId}` : ""}`,
        mode: harness ? "observed" : "asserted",
        includeSealed: harness,
      });
    },
  };
  return cap;
}
