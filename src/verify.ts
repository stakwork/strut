/**
 * The verify pass — how evidence is produced (`plans/claims.md` §4).
 *
 * A post-run consumer in the projector's mould: zero coupling to the hot
 * path, re-runnable, and idempotent by construction. It reads a finished
 * run's event log, rebuilds every SUBJECT the run observed (a step at a
 * path, one per loop iteration; a nested subflow as an execution of the
 * child workflow; the workflow itself), and for each active claim on that
 * subject runs each active check whose policy fires — writing one
 * `Evidence` per (check, run, path), or opening a planned slot for an
 * external check.
 *
 * What it will NOT do:
 *   - guess a version. Evidence is ABOUT the exact version observed
 *     (`run.start.stepHashes` / `workflowHash`, a subflow's recorded hash).
 *     No record → no evidence (`skipped: "unknown-version"`) — never "the
 *     active version", which would attribute old behaviour to new code;
 *   - read a broken check as a pass. A check that cannot run writes
 *     NOTHING and the claim stays `unknown` ("not evaluated, never fail");
 *   - verify its own runs. Checks run with `origin: "verify"`, and such runs
 *     are skipped by every trigger — a check workflow that has claims would
 *     otherwise verify its checks, whose checks verify theirs;
 *   - let a producer-visible check reach a grader: the sealed check is applied
 *     to the check CLOSURE again here, because a subflow child can be
 *     republished after the check was written;
 *   - overspend: a check presumed paid is skipped once a cap is hit, and any
 *     check that REPORTS cost is persisted under `check:<id>` and counted.
 *
 * A JOB is the third subject (plans/job-claims.md): a top-level run launched
 * under a job observes the job at the version that IS that run — the turn.
 * Its checks read the job's LIVE state from the index (`buildJobSubject`),
 * not the log, so only the newest turn is ever verified (`superseded`
 * otherwise); an explicit verify of the same turn (`verifyJob`: the agent
 * mid-turn through `meta/verify-job`, a person through `POST
 * /jobs/:id/verify`) APPENDS evidence at `job:<id>#<n>` instead of being a
 * no-op, and accepts a run still in flight.
 *
 * A CONCEPT is the fourth, and the one observed by a WORK, never by one run
 * (src/work.ts, plans/concept-evals.md rulings 5 and 9): a root run and every
 * run it caused — the jobs a turn started, the turns that reported on them,
 * the child runs each waited on. When a run ends, the pass asks the stores
 * whether that was the last of its work; once it was, the work observes
 * every Concept whose page any of its runs opened, at the version that read
 * returned — recorded on the run's log by the read itself
 * (`AccessedNode.version`, graph/graph-get), so this pass never asks the
 * graph what the Concept says now. A page the work's runs read at
 * different versions is observed at none (no version made the work). Its
 * checks read the ROOT run as a workflow's do, with the pages the work
 * opened and the work itself beside it (`work`); the standard judge reads
 * the work and its files through a capability on its bag
 * (`ctx.services.work`), which nothing but this pass sets. Evidence is ABOUT
 * the Concept, sourced to the root run. A work that never opened a page is
 * no observation of it: a claim that a page gets opened belongs on the page
 * that lists it. A work of one run is judged exactly as one run was before.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closureIncludes, flowClosure } from "./closure.js";
import type { RunEvent, RunSummary, RunTrial, StepRegistry } from "./core.js";
import { sealedInClosure, sealedStepPatterns } from "./sealed.js";
import type { GraphBackend } from "./graph/backend.js";
import {
  CLAIM_EDGES,
  ClaimsReader,
  DEFAULT_FRESHNESS_DAYS,
  EVIDENCE_TYPE,
  SEALED_CLAIMS_NAMESPACE,
  activeTurnOf,
  evidenceId,
  isExternalCheck,
  mapLimit,
  newEpistemicId,
  newestFirst,
  nodeOfSubject,
  subjectName,
  subjectOf,
  type CheckNotEvaluated,
  type CheckResult,
  type CheckRow,
  type ClaimRow,
  type ClaimTemplateRow,
  type ClaimsReaderDeps,
  type DelayedStageContext,
  type EvidenceMode,
  type EvidenceRow,
  type PublishCheckSubject,
  type RunCheckSubject,
  type SourceContext,
  type SubjectRef,
  type VersionRef,
} from "./graph/claims.js";
import {
  answersNothing,
  computeAggregateDownsideUsd,
  computeDelayedStageSchedule,
  computeEvidenceBudgetUsd,
  delayedStageEvidenceId,
  evaluateImpactGate,
  normalizeCollectorOutput,
  type ClaimImpactFields,
  type ClaimType,
  type CollectionStage,
  type CollectorWorkflowInput,
  type EvidenceItem,
  type EvidenceKind,
  type ImpactGateDecision,
  type ImpactTier,
  type NormalizedCollectorOutput,
  type TemplateImpactDefaults,
} from "./claim-templates.js";
import { readConceptTreeVersion, readConceptVersion } from "./graph/concept-version.js";
import { boundedName } from "./graph/claims-writer.js";
import type { EdgeInput } from "./graph/edge-writer.js";
import { buildJobSubject, type JobCheckSubject } from "./job-subject.js";
import type { AppCheckSubject } from "./journeys/claims.js";
import { journeyOfCheck } from "./claims-authoring.js";
import { budgetSpentMessage, jobRoot, type JobsCapability } from "./jobs.js";
import { buildLedger, withoutSealed, type Ledger, type LedgerClaim } from "./ledger.js";
import { runRef } from "./graph/projector.js";
import { PREVIEW_MAX_CHARS } from "./graph/strut-schemas.js";
import { hiddenRun, runDoorsAs, type RunsCapability } from "./runs.js";
import { RUN_STEP_FLOW, persistRunUnder, runSingleStep, type RunStepResult } from "./run-step.js";
import { RunLogUnreadableError, checkRunKey, generateRunId, localRuns, stepRunKey, stepTypeOfRunKey, type RunStore } from "./store.js";
import type { WorkspaceStore } from "./workspace.js";
import { bootEnv } from "./env.js";
import { executedWorkflowHash } from "./journal.js";
import { foldWork, membersOf, rootsOf, workCapability, workDone, workSubject, type RunRef, type WorkMember } from "./work.js";
import type { ArtifactsCapability } from "./capabilities.js";
import { addSpend, dropSpend, readSpend, spentOn, utcDay, writeSpend, type CheckSpend } from "./check-spend.js";

// ── What a run observed ─────────────────────────────────────────────────────

/** One thing a run observed: a subject, the version that executed, and what
 *  a check will read. */
export interface ObservedSubject {
  subject: SubjectRef;
  /** Content hash of the executed version; absent = never recorded. */
  version?: string;
  /** Event path (`wf/clip`; `wf/each#2` for a foreach body's third iteration); the workflow's own path for a workflow. */
  path: string;
  /** When the behaviour happened (the `step.end` / `run.end` timestamp) —
   *  the Evidence's `observed_at`, so backfilling an old run never makes old
   *  evidence look new. */
  at: string;
  /** What a check reads. For a JOB subject this is a stand-in — the turn's
   *  `runId` and `output`, no `input` — and the pass builds the real input
   *  from the job index at verify time (`buildJobSubject`): a job's product
   *  is its live state, never its log (plans/job-claims.md §3). */
  check: Omit<RunCheckSubject, "artifactsDir">;
  /** A CONCEPT subject: the node the run read. A subject is a name, and a
   *  Concept of that name in another namespace is not this graph's own. */
  ref?: string;
  /** A CONCEPT subject's whole-tree version (`readConceptTreeVersion`, Contract §2):
   *  the one its reads recorded (a trial's do), else read when a check on it
   *  is judged (`withTree`). `null`: the work read the page under more than
   *  one tree, so no one tree made it. */
  treeVersion?: string | null;
  /** Read-only provenance of remote peer Concepts accessed across the work
   *  (`"<peer>:<name>" -> "<version>"`, Contract §2). */
  remoteConcepts?: Record<string, string>;
}

const CONTAINER_STEPS = new Set(["subflow", "loop", "foreach"]);
/** The step that renders a Concept page into an agent's prompt (src/steps/lib/context/concept.ts). */
const CONTEXT_CONCEPT = "context/concept";
const isToolEvent = (e: RunEvent) => typeof e.stepType === "string" && e.stepType.startsWith("tool:");

/** A job subject's event path — `job:<id>`; its evidence is written at
 *  `job:<id>#<n>` (plans/job-claims.md §2). */
export const jobSubjectPath = (job: string) => `job:${job}`;

/** A Concept subject's event path — `concept:<name>`: one per Concept a run
 *  opened, apart from the run's own path (the workflow subject's). */
export const conceptSubjectPath = (name: string) => `concept:${name}`;

/** An app subject's path — `app:<name>`; its evidence is written at
 *  `app:<name>#<n>`, the n-th play of that version (plans/journey-claims.md). */
export const appSubjectPath = (name: string) => `app:${name}`;

/**
 * Rebuild the subjects from a run's event log alone (run events carry full
 * values; previews are a projector concern). Pure.
 *
 *   - a step at path `p`: `step.start.input` (its RESOLVED CONFIG) + `step.end.output`;
 *   - a loop / foreach body: the same, once per iteration (the path carries it);
 *   - a `subflow` step: an execution of the CHILD workflow, at the nested path;
 *   - the workflow itself: `run.start` input + params, `run.end` output;
 *   - a step / run that errored: `{ input, error }`, no output — so "fails
 *     loudly on a private video" is checkable;
 *   - `step.replayed` (resume): nothing executed, no subject;
 *   - an agent's tool calls (`tool:*`): not subjects — their logged output is truncated;
 *   - the JOB a top-level run was a turn of (`run.start.job`, no
 *     `parentRunId`): one subject at the version that is this run, once the
 *     run ENDED — a cancelled or failed turn moves the version (its evidence
 *     goes stale) and nothing is verified for it (plans/job-claims.md §8);
 *   - each CONCEPT whose page a workflow run opened (`step.end.nodes` with a
 *     `version`: graph/graph-get, as a workflow's step — `context/concept` —
 *     or an agent's tool call), at the version its last read returned. The
 *     check reads the run as the workflow subject's does, plus `concept` and
 *     `concepts` (every one opened, first opened first). A Concept the log
 *     gives no version for — written, traversed, touched by a run this one
 *     launched, another strut's — is not observed.
 */
export function subjectsOfRun(key: string, events: readonly RunEvent[]): ObservedSubject[] {
  const out: ObservedSubject[] = [];
  const launch = events.find((e) => e.type === "run.start");
  if (!launch) return out;
  const runId = launch.runId;
  const cassette = launch.cassette;
  const base = { runId, ...(cassette ? { cassette } : {}) };
  let stepHashes: Record<string, string> = launch.stepHashes ?? {};
  // The hashes in force when each step STARTED (a resume reloads steps).
  const starts = new Map<string, { event: RunEvent; stepHashes: Record<string, string> }>();
  // The Concepts whose docs the run opened, by name, first opened first.
  const opened = new Map<string, { ref: string; version: string; treeVersion?: string; rendered: boolean }>();
  // An agent's thread kept its first turn's system prompt, and this turn's
  // was another (agent.ts `keptSystem`): the pages `context/concept` rendered
  // into it were never read by the model. A page the agent opened itself
  // (a tool call) it did read.
  let keptSystem = false;

  const stepSubject = (start: { event: RunEvent; stepHashes: Record<string, string> }, end: RunEvent): ObservedSubject | null => {
    const type = end.stepType;
    if (!type) return null;
    const result = end.type === "step.error" ? { error: end.error ?? { message: "unknown error" } } : { output: end.output };
    if (type === "subflow") {
      const child = start.event.subflow;
      if (!child) return null;
      return {
        subject: { kind: "workflow", name: child.workflow },
        ...(child.hash ? { version: child.hash } : {}),
        path: end.path,
        at: end.ts,
        check: { ...base, input: start.event.input, path: end.path, ...result },
      };
    }
    if (CONTAINER_STEPS.has(type)) return null;
    // A pinned step ran the version on its own start event, not the active one.
    const version = start.event.stepVersion?.hash ?? start.stepHashes[type];
    return {
      subject: { kind: "step", type },
      ...(version ? { version } : {}),
      path: end.path,
      at: end.ts,
      check: { ...base, input: start.event.input, path: end.path, ...result },
    };
  };

  for (const e of events) {
    if (e.type === "run.resumed" && e.stepHashes) stepHashes = e.stepHashes;
    if (e.type === "step.end" && Array.isArray(e.nodes)) {
      for (const n of e.nodes) {
        if (n.node_type !== "Concept" || !n.name || !n.version || n.peer) continue;
        const rendered = e.stepType === CONTEXT_CONCEPT;
        // A read the model made itself stands, whatever a later rendering of the same Concept says.
        if (rendered && opened.get(n.name)?.rendered === false) continue;
        opened.set(n.name, { ref: n.ref_id, version: n.version, ...(n.treeVersion ? { treeVersion: n.treeVersion } : {}), rendered });
      }
    }
    if (e.type === "step.end" && e.stepType === "agent" && (e.output as { session?: { keptSystem?: unknown } } | undefined)?.session?.keptSystem === true) keptSystem = true;
    if (isToolEvent(e)) continue;
    if (e.type === "step.start") starts.set(e.path, { event: e, stepHashes });
    else if (e.type === "step.end" || e.type === "step.error") {
      const start = starts.get(e.path);
      if (!start) continue;
      // An error followed by a later success at the same path (a resumed run)
      // is superseded: keep one subject per path, the last outcome.
      const s = stepSubject(start, e);
      if (!s) continue;
      const prior = out.findIndex((o) => o.path === e.path && o.subject.kind === s.subject.kind && subjectName(o.subject) === subjectName(s.subject));
      if (prior >= 0) out.splice(prior, 1);
      out.push(s);
    }
  }

  // The workflow itself — not for a single-step / check bucket, whose "flow"
  // is the ad-hoc wrapper.
  if (!key.includes(":") && launch.path !== RUN_STEP_FLOW) {
    const end = [...events].reverse().find((e) => e.type === "run.end" || e.type === "run.error");
    const finishedOn = executedWorkflowHash(events);
    if (end) {
      const check = {
        ...base,
        input: launch.input,
        ...(launch.params ? { params: launch.params } : {}),
        path: launch.path,
        ...(end.type === "run.error" ? { error: end.error ?? { message: "unknown error" } } : { output: end.output }),
      };
      out.push({
        subject: { kind: "workflow", name: key },
        // The version that finished it: a resume may have moved it (§5.4).
        ...(finishedOn ? { version: finishedOn } : {}),
        path: launch.path,
        at: end.ts,
        check,
      });
      // The Concepts it opened: each reads the same run.
      if (keptSystem) for (const [name, read] of opened) if (read.rendered) opened.delete(name);
      const concepts = [...opened.keys()];
      for (const [name, read] of opened) {
        out.push({
          subject: { kind: "concept", name },
          version: read.version,
          ...(read.treeVersion ? { treeVersion: read.treeVersion } : {}),
          ref: read.ref,
          path: conceptSubjectPath(name),
          at: end.ts,
          check: { ...check, concept: name, concepts, ...(launch.job ? { job: launch.job } : {}) },
        });
      }
    }
  }
  // The job this run was a turn of.
  if (launch.job && !launch.parentRunId) {
    const end = [...events].reverse().find((e) => e.type === "run.end");
    if (end) {
      const path = jobSubjectPath(launch.job);
      out.push({ subject: { kind: "job", id: launch.job }, version: runId, path, at: end.ts, check: { runId, input: undefined, path, output: end.output } });
    }
  }
  return out;
}

/**
 * The Concepts whose page a run opened, by name, first opened first — what
 * `subjectsOfRun` observes, for a reader that wants the names alone (the
 * dream telling "the page was not opened" from "it was opened and not
 * followed"). Null when the log cannot say: no events, or it names Concepts
 * and records a version for none of them — a run from before reads recorded
 * one, which says nothing either way. Pure.
 */
export function conceptsOpenedIn(events: readonly RunEvent[]): string[] | null {
  if (events.length === 0) return null;
  const opened = new Set<string>();
  let named = false;
  for (const e of events) {
    if (e.type !== "step.end" || !Array.isArray(e.nodes)) continue;
    for (const n of e.nodes) {
      if (n.node_type !== "Concept" || !n.name || n.peer) continue;
      named = true;
      if (n.version) opened.add(n.name);
    }
  }
  return named && opened.size === 0 ? null : [...opened];
}

/**
 * Remote peer Concepts accessed during a run (`step.end.nodes` with `peer`,
 * `node_type === "Concept"`, `name`, and `version`), keyed `"<peer>:<name>" -> "<version>"`
 * in sorted key order (Contract §2, read-only provenance). Pure.
 */
export function remoteConceptsIn(events: readonly RunEvent[]): Record<string, string> {
  const remote = new Map<string, string>();
  for (const e of events) {
    if (e.type !== "step.end" || !Array.isArray(e.nodes)) continue;
    for (const n of e.nodes) {
      if (n.node_type !== "Concept" || !n.peer || !n.name || !n.version) continue;
      remote.set(`${n.peer}:${n.name}`, n.version);
    }
  }
  const out: Record<string, string> = {};
  for (const k of [...remote.keys()].sort()) out[k] = remote.get(k)!;
  return out;
}

// ── The check contract ──────────────────────────────────────────────────────

export type MappedCheck =
  | { kind: "evidence"; supports: boolean; content: string; locator?: CheckResult["locator"]; asserted?: boolean }
  /** `silent`: it ran, and answered without `supports` (the claim is not about this subject). */
  | { kind: "cannot-run"; reason: string; silent?: true };

const tail = (s: string, n = PREVIEW_MAX_CHARS) => (s.length > n ? `…${s.slice(-(n - 1))}` : s);
const bound = (s: string, n = PREVIEW_MAX_CHARS) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function asCheckResult(v: unknown): CheckResult | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o["supports"] !== "boolean") return null;
  const content = typeof o["content"] === "string" ? o["content"] : o["content"] === undefined ? "" : JSON.stringify(o["content"]);
  const loc = o["locator"] && typeof o["locator"] === "object" ? (o["locator"] as CheckResult["locator"]) : undefined;
  return { supports: o["supports"], content, ...(loc ? { locator: loc } : {}), ...(o["asserted"] === true ? { asserted: true } : {}) };
}

/**
 * What a finished check run says (plans/claims.md §4, "The check contract").
 * Pure.
 *
 *   - `{ supports, content, locator?, asserted? }` — as the step's output, or
 *     under `object` (an `agent` with a schema), `json` (an `exec` with
 *     parseJson), or as JSON on an `exec`'s stdout; `asserted` when a model's
 *     judgment decided it (a journey's `judge`);
 *   - `{ notEvaluated: "<why>" }` — it ran and says nothing about the
 *     subject (a journey that never reached the app): cannot run, with why;
 *   - a bare `exec` (or a workflow that ends in one): exit 0 → supports,
 *     non-zero → refutes, content = the output tail. 126 / 127 (not executable / command not found), a kill,
 *     or a timeout is the CHECK failing, not the subject;
 *   - `{ content }` with no `supports`, or null — it ran, and the claim is not about
 *     this subject: nothing is written either, and `silent` says so;
 *   - anything else — the step threw, returned no verdict — cannot run:
 *     nothing is written, and the claim stays `unknown`.
 */
export function mapCheckResult(stepType: string, result: Pick<RunStepResult, "status" | "output" | "error">): MappedCheck {
  if (result.status !== "success") return { kind: "cannot-run", reason: bound(result.error?.message ?? `check run ${result.status}`, 300) };
  const out = result.output as Record<string, unknown> | null | undefined;
  const direct = asCheckResult(out) ?? asCheckResult(out?.["object"]) ?? asCheckResult(out?.["json"]);
  if (direct) return { kind: "evidence", ...direct, content: bound(direct.content) };
  if (out && typeof out === "object" && typeof out["notEvaluated"] === "string") return { kind: "cannot-run", reason: bound(out["notEvaluated"] as string, 300) };
  // Shape, not type: a `subflow` check whose child ENDS in an exec hands back
  // that exec's result, and it reads the same way.
  const execShaped = !!out && typeof out === "object" && typeof out["stdout"] === "string" && "code" in out;
  if ((stepType === "exec" || execShaped) && out && typeof out === "object") {
    const stdout = typeof out["stdout"] === "string" ? (out["stdout"] as string) : "";
    const stderr = typeof out["stderr"] === "string" ? (out["stderr"] as string) : "";
    try {
      const parsed = asCheckResult(JSON.parse(stdout.trim()));
      if (parsed) return { kind: "evidence", ...parsed, content: bound(parsed.content) };
    } catch {
      // Not JSON: fall through to the exit code.
    }
    const code = out["code"];
    if (code === 0) return { kind: "evidence", supports: true, content: tail((stdout || stderr).trim()) || "exit 0" };
    if (code === 126 || code === 127) return { kind: "cannot-run", reason: bound(`exit ${code}: ${(stderr || stdout).trim()}`, 300) };
    if (typeof code === "number") return { kind: "evidence", supports: false, content: tail((stderr || stdout).trim()) || `exit ${code}` };
    return { kind: "cannot-run", reason: "the check process was killed" };
  }
  return { kind: "cannot-run", reason: "the check returned no { supports, content }", ...(answersNothing(out) ? { silent: true } : {}) };
}

/** Cost a check run reported: `agent` / `llm`-style steps put `cost` in their
 *  OUTPUT, and custom steps using `withUsage` emit `cost` on `step.end`.
 *  Containers and tool calls are skipped — a subflow's output is its last
 *  step's, which would double count. */
export function reportedCost(events: readonly RunEvent[]): number {
  let total = 0;
  for (const e of events) {
    if (e.type !== "step.end" || isToolEvent(e) || CONTAINER_STEPS.has(e.stepType ?? "")) continue;
    const outputCost = (e.output as { cost?: unknown } | null | undefined)?.cost;
    const cost = typeof outputCost === "number" && Number.isFinite(outputCost) && outputCost > 0 ? outputCost : e.cost;
    if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) total += cost;
  }
  return total;
}

// ── Policy ──────────────────────────────────────────────────────────────────

/** Deterministic in (check, run, path), so re-verifying a run samples the
 *  same way — idempotence survives `sample`. */
export function sampleFires(checkId: string, runId: string, path: string, rate: number): boolean {
  const n = parseInt(createHash("sha256").update(`sample|${checkId}|${runId}|${path}`).digest("hex").slice(0, 8), 16);
  return n / 0xffffffff < rate;
}

export interface PolicyInput {
  check: Pick<CheckRow, "id" | "policy" | "freshness_days" | "sample_rate">;
  /** THIS check's collected evidence for (claim, subject), any version. */
  evidence: readonly EvidenceRow[];
  /** The version the run under verification executed. */
  version: string;
  /** What the check would run as now (`<type>@<hash>`). */
  checkVersion: string;
  runId: string;
  path: string;
  /** `verify_run` / `meta/verify-run` (a job's: `meta/verify-job`, `POST
   *  /jobs/:id/verify`): fires `manual` checks too. */
  explicit: boolean;
  now: number;
}

/** Does a `run` check fire on this subject? (plans/claims.md §4.1). Each
 *  decision reads THAT check's evidence only. Pure. */
export function policyFires(p: PolicyInput): boolean {
  const policy = p.check.policy ?? "always";
  if (policy === "always") return true;
  if (policy === "manual") return p.explicit;
  if (policy === "sample") return sampleFires(p.check.id, p.runId, p.path, p.check.sample_rate ?? 0);
  // on_change — and any value we do not know reads as the careful one.
  const latest = [...p.evidence].sort(newestFirst)[0];
  if (!latest) return true;
  if (latest.about?.content_hash !== p.version) return true;
  if ((latest.source?.context?.checkVersion ?? p.checkVersion) !== p.checkVersion) return true;
  const days = p.check.freshness_days ?? DEFAULT_FRESHNESS_DAYS;
  return p.now / 1000 - (latest.observed_at ?? 0) > days * 86_400;
}

// ── Results ─────────────────────────────────────────────────────────────────

/** `superseded`: a job subject at a turn that is not the job's newest — a
 *  job check reads the live app, which would be filed under the wrong turn
 *  (plans/job-claims.md §2). Nothing about a job is backfilled. */
export type SkipReason = "policy" | "budget" | "cannot-launch" | "unknown-version" | "denied" | "superseded";
export type LastVerify = { pending: true } | { ran: true } | { skipped: SkipReason; reason?: string; /** It ran, and the claim is not about this subject. */ silent?: true } | { planned: string };

export interface VerifiedCheck {
  subject: SubjectRef;
  path: string;
  claimId: string;
  checkId: string;
  lastVerify: LastVerify;
  /** True when the Claim lives in `SEALED_CLAIMS_NAMESPACE` (so AI-facing doors can strip it). */
  sealed?: true;
}

export interface VerifyResult {
  key: string;
  runId: string;
  /** The whole pass was a no-op, and why. */
  skipped?: "verify-origin" | "unknown-run" | "unfinished" | "unknown-job" | "unknown-node" | "log-unreadable";
  /** Why, for `log-unreadable` or `unknown-node`. */
  reason?: string;
  /** Subjects the run observed that carry claims. */
  subjects: SubjectRef[];
  checks: VerifiedCheck[];
  /** Evidence nodes written / slots opened by THIS pass. */
  evidence: number;
  slots: number;
  /** What this pass's checks reported spending. */
  costUsd: number;
  /** The Concept branch the observed run (a work: its root) was on: where
   *  its Concepts' status is read (`ledger`). Absent: main. */
  branch?: string;
}

export interface DelayedSweepItem {
  evidenceId: string;
  claimId: string;
  stage: string;
  status: "collected" | "skipped" | "cannot-run";
  evidenceCount?: number;
  costUsd?: number;
  reason?: string;
}

export interface DelayedSweepResult {
  due: number;
  collected: number;
  skipped: number;
  cannotRun: number;
  costUsd: number;
  items: DelayedSweepItem[];
}

export function formatImpactGateSkipReason(
  decision: Extract<ImpactGateDecision, { allowed: false }>,
  detail: { downside?: number | null; minImpact?: number; spent?: number; est?: number; budget?: number | null },
): string {
  if (decision.reason === "below_min_impact") {
    const d = typeof detail.downside === "number" ? `$${detail.downside.toFixed(2)}` : "unknown";
    const m = typeof detail.minImpact === "number" ? `$${detail.minImpact.toFixed(2)}` : "min";
    return `impact gate: below_min_impact (downside ${d} < min ${m})`;
  }
  const s = typeof detail.spent === "number" ? `$${detail.spent.toFixed(4)}` : "$0";
  const e = typeof detail.est === "number" ? `$${detail.est.toFixed(4)}` : "$0";
  const b = typeof detail.budget === "number" ? `$${detail.budget.toFixed(4)}` : "cap";
  return `impact gate: budget_exceeded (spent ${s} + est ${e} > budget ${b})`;
}

function evidenceNodeFields(
  item: EvidenceItem,
  opts: {
    paidInClosure: boolean;
    observedAt: string;
    defaultEvidenceKind?: string;
    fallbackCostUsd?: number;
    defaultConfidenceInterval?: number;
  },
): { node: Record<string, unknown>; costUsd: number } {
  const mode: EvidenceMode = opts.paidInClosure || item.asserted === true ? "asserted" : "observed";
  const kind = item.evidence_kind ?? opts.defaultEvidenceKind;
  const cost =
    typeof item.collection_cost_usd === "number" && Number.isFinite(item.collection_cost_usd) && item.collection_cost_usd >= 0
      ? item.collection_cost_usd
      : typeof opts.fallbackCostUsd === "number" && Number.isFinite(opts.fallbackCostUsd) && opts.fallbackCostUsd >= 0
        ? opts.fallbackCostUsd
        : undefined;
  const ci =
    typeof item.confidence_interval === "number" && Number.isFinite(item.confidence_interval) && item.confidence_interval >= 0 && item.confidence_interval <= 1
      ? item.confidence_interval
      : typeof opts.defaultConfidenceInterval === "number" && Number.isFinite(opts.defaultConfidenceInterval) && opts.defaultConfidenceInterval >= 0 && opts.defaultConfidenceInterval <= 1
        ? opts.defaultConfidenceInterval
        : undefined;
  const node: Record<string, unknown> = {
    content: item.content,
    evidence_mode: mode,
    evidence_status: "collected",
    observed_at: opts.observedAt,
    ...(kind ? { evidence_kind: kind } : {}),
    ...(cost !== undefined ? { collection_cost_usd: cost } : {}),
    ...(ci !== undefined ? { confidence_interval: ci } : {}),
  };
  return { node, costUsd: cost ?? 0 };
}

/** What a check on a package-owned node subject reads (`verifyNode`). */
export interface NodeCheckSubject extends Record<string, unknown> {
  node: string;
  version: string;
  runId: string;
}

/** Options to `verifier.verifyNode(node, opts)` (Contract §5). */
export interface NodeVerifyOptions {
  version: string;
  input: Record<string, unknown>;
  claims?: readonly string[];
  explicit?: boolean;
  /** Enclosing verifying run identity (for `HAS_SOURCE -> StrutRun`). */
  key?: string;
  runId?: string;
  job?: string;
  budgetJob?: string;
  principal?: string;
  includeSealed?: boolean;
}

/** What `verifyNode` returns: the pass over the node subject and its ledger. */
export interface NodeVerifyResult extends VerifyResult {
  node: string;
  version: string;
  claims: LedgerClaim[];
}

/** What `verifyJob` returns (plans/job-claims.md §5): the pass over the job
 *  subject alone — `runId` is the TURN verified — and the job's ledger,
 *  each check's `lastVerify` from this pass. */
export interface JobVerifyResult extends VerifyResult {
  job: string;
  claims: LedgerClaim[];
}

/** What `verifyApp` returns: the pass over the app alone, the version it
 *  played (its label), and the app's ledger — each check's `lastVerify`
 *  from this pass. */
export interface AppVerifyResult extends VerifyResult {
  app: string;
  version?: string;
  claims: LedgerClaim[];
}

/** One play of a NODE's journeys (plans/workspace-journey-claims.md), as
 *  strut's web runner measured it: what `recordNodePlay` writes. */
export interface NodePlay {
  /** The run that played them (its run-store key and id): the evidence's
   *  source. */
  key: string;
  runId: string;
  /** What was played: a hash of `commits` (`journeys/claims.ts`
   *  `nodeVersion`), recorded on the source. */
  version: string;
  commits?: Record<string, string>;
  mode: "free" | "full";
  /** The job whose files hold the walkthroughs, when it ran under one. */
  job?: string;
  /** Each journey played, by its file's name, read as its check
   *  (`journeyCheckResult`). */
  results: ReadonlyArray<{ journey: string; check: CheckResult | CheckNotEvaluated }>;
}

/** What `recordNodePlay` returns: what it wrote, and the node's ledger —
 *  each check's `lastVerify` from this play. */
export interface NodePlayRecorded extends VerifyResult {
  node: string;
  claims: LedgerClaim[];
}

export interface AddEvidenceInput {
  claim: string;
  /** Run-store key: a workflow name, or `step:<type>`. Optional with `job`:
   *  the run is found on the job's record. */
  name?: string;
  runId: string;
  /** A JOB subject's evidence (plans/job-claims.md §7): about this turn of
   *  the job. The run named must carry the job, else refused. */
  job?: string;
  supports: boolean;
  content: string;
  /** Needed only when the run executed several of the claim's subjects. */
  subject?: SubjectRef;
  /** Fill THIS planned slot (the panel passes it; otherwise an open slot
   *  for (claim, run) is found). */
  slot?: string;
  /** Who vouches: `ai`, `person`, a chat / session id. */
  by: string;
  /** `observed` only for an unstamped harness; everything a model or a
   *  person says is `asserted` (fixed point 3). */
  mode?: EvidenceMode;
  /** Allow recording evidence against a sealed Claim (person/harness doors only). */
  includeSealed?: boolean;
}

export interface VerifierDeps extends ClaimsReaderDeps {
  /** The job index the reader needs, `budget` (when a job's own `budgetUsd`
   *  governs spend instead of the static fallback caps), and `notify`:
   *  evidence written about a job, and a job's pass ending, reach the job's
   *  host as they happen (plans/live-artifacts.md §3). */
  jobs?: Pick<JobsCapability, "get" | "runs" | "notify" | "budget">;
  graph: GraphBackend;
  store: RunStore;
  workspace: WorkspaceStore;
  /** FRESH registry per pass: a step published this generation is visible to its checks. */
  getRegistry(): Promise<StepRegistry>;
  /** The services bag checks run with (a getter: createStrut builds it late).
   *  Its `dataDir` places a job's directory for a job check's input. */
  services: () => unknown;
  env?: Record<string, string | undefined>;
  /** A DETACHED pass settled — always called, no-op passes included, so a
   *  listener waiting on that run can stop waiting. */
  onSettled?: (result: VerifyResult) => void;
  /** Is the run still in flight in this process (createStrut's
   *  controllers)? A work is not done while one of its runs is: a run's
   *  summary is written before strut decides whether its end wakes a
   *  conversation (src/work.ts `workDone`). */
  isLive?: (workflow: string, runId: string) => boolean;
}

/** An `always` check fires at most once this often (seconds) on one version of a subject (`alwaysFired`). */
const DEFAULT_ALWAYS_EVERY_S = 60;
const DEFAULT_BUDGET_USD = 10;
const DEFAULT_BUDGET_USD_PER_DAY = 100;
export const DEFAULT_VERIFY_CONCURRENCY = 6;
/** The run a person's node verify is kept as (`verifyNode` with no run around it): one of the `node/verify` step. */
const NODE_VERIFY_RUN_KEY = stepRunKey("node/verify");
const MAX_VERIFY_CONCURRENCY = 32;
const AI_STAMP = "ai";
const PAID_STEP_TYPES = ["agent", "llm", "image", "decide", "context/memory", "context/pages"];

const nonNegative = (raw: string | undefined, fallback: number) => {
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** Bounded concurrency for parallel check execution (`STRUT_VERIFY_CONCURRENCY`:
 *  integer 1..32, default 6; positive integers > 32 clamp to 32). */
export function verifyConcurrency(raw: string | undefined): number {
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 ? Math.min(MAX_VERIFY_CONCURRENCY, n) : DEFAULT_VERIFY_CONCURRENCY;
}

const sameSubject = (a: SubjectRef, b: SubjectRef) => a.kind === b.kind && subjectName(a) === subjectName(b);
const subjectKey = (s: SubjectRef) => `${s.kind}:${subjectName(s)}`;

export type Verifier = ReturnType<typeof createVerifier>;

export function createVerifier(deps: VerifierDeps) {
  const { graph, store, workspace } = deps;
  const reader = new ClaimsReader(graph, { jobs: deps.jobs, ...(deps.branches ? { branches: deps.branches } : {}) });
  const env = () => deps.env ?? bootEnv();
  const inflight = new Map<string, { explicit: boolean; promise: Promise<VerifyResult> }>();
  /** Explicit job passes in flight, by job: a second one joins the first. */
  const inflightJobs = new Map<string, Promise<JobVerifyResult>>();
  /** Passes over a work in flight, by its root run: a second one joins. */
  const inflightWorks = new Map<string, { explicit: boolean; promise: Promise<VerifyResult | null> }>();
  /** The passes `schedule` started, from the moment it was called until
   *  each settles: what `close` waits for, with the maps above. */
  const detached = new Set<Promise<void>>();
  /** `close` was called: `schedule` starts nothing more. */
  let closed = false;
  /** App passes in flight (`verifyApp`) and node plays being recorded
   *  (`recordNodePlay`): `close` waits for them too. */
  const inflightApps = new Set<Promise<unknown>>();
  /** Periodic delayed-stage sweep in flight (`runDueDelayedChecks`): single-flighted and awaited in `close`. */
  let inflightDelayed: Promise<DelayedSweepResult> | null = null;
  const dataDir = () => (deps.services() as { dataDir?: string } | undefined)?.dataDir ?? join(tmpdir(), "strut");

  /** Each check's spend tally (src/check-spend.ts) is read and written one
   *  thing at a time: a recount and a kept run's add never interleave. */
  const spendQueue = new Map<string, Promise<unknown>>();
  function withSpend<T>(checkId: string, fn: () => Promise<T>): Promise<T> {
    const next = (spendQueue.get(checkId) ?? Promise.resolve()).then(fn, fn);
    const tail = next.catch(() => {});
    spendQueue.set(checkId, tail);
    void tail.then(() => spendQueue.get(checkId) === tail && spendQueue.delete(checkId));
    return next;
  }

  /** A check's tally, from its run bucket: each kept run's `reportedCost`,
   *  by the subject its `run.start` names, on the day it ran. Read run by
   *  run (restoring an archived log), once per check: its first tally. */
  async function recountSpend(checkId: string): Promise<CheckSpend> {
    const bucket = checkRunKey(checkId);
    let spend: CheckSpend = {};
    for (const id of await store.listRuns(bucket)) {
      const events = await store.getRunEvents(bucket, id);
      const start = events.find((e) => e.type === "run.start");
      const cost = reportedCost(events);
      if (start?.verify?.subject && cost > 0) spend = addSpend(spend, start.verify.subject, cost, Date.parse(start.ts) || Number(id), !start.verify.budgeted);
    }
    return spend;
  }
  /** The check's tally; recounted and written where there is none. Call
   *  inside `withSpend`. */
  async function tallyOf(checkId: string): Promise<CheckSpend> {
    const have = await readSpend(dataDir(), checkId);
    if (have) return have;
    const spend = await recountSpend(checkId);
    await writeSpend(dataDir(), checkId, spend);
    return spend;
  }
  /** Keep a paid check run, and add its cost to the check's tally. The tally
   *  is made BEFORE the run is in the bucket, so a recount never counts it
   *  twice. A tally that cannot be made or written is left absent (dropped),
   *  and the next read recounts — the run itself is kept either way. */
  function keepPaidRun(checkId: string, subject: string, run: RunStepResult, cost: number, capped: boolean): Promise<void> {
    return withSpend(checkId, async () => {
      const spend = await tallyOf(checkId).catch((err) => {
        console.error(`[verify] check ${checkId}: its spend could not be tallied:`, err);
        return null;
      });
      await persistRunUnder(store, checkRunKey(checkId), run);
      if (!spend) return;
      await writeSpend(dataDir(), checkId, addSpend(spend, subject, cost, Date.now(), capped)).catch(async (err) => {
        console.error(`[verify] check ${checkId}: its spend tally was not written, and is recounted next:`, err);
        await dropSpend(dataDir(), checkId).catch(() => {});
      });
    });
  }

  /** What the check would execute as right now: `exec`, `clip/judge@<hash>`,
   *  `fuzzy-match@<hash>` — recorded on the Evidence, and what `on_change`
   *  compares to notice a republished instrument under a frozen Check node. */
  async function resolveCheckVersion(check: CheckRow, config: Record<string, unknown>, stepHashes: Record<string, string>): Promise<string> {
    const type = check.step_type!;
    if (type === "subflow" && typeof config["workflow"] === "string") {
      const v = typeof config["version"] === "string" ? (config["version"] as string) : undefined;
      const hash = await workspace.getWorkflowHash(config["workflow"] as string, v).catch(() => null);
      return `${config["workflow"]}@${hash ?? v ?? "unknown"}`;
    }
    return stepHashes[type] ? `${type}@${stepHashes[type]}` : type;
  }

  /** One pass's shared state. Lazy reads cache their in-flight Promise so
   *  concurrent checks share one lookup without duplicate writes or races. */
  function newPass(key: string, runId: string, explicit: boolean) {
    return {
      key,
      runId,
      explicit,
      /** Set by `verifyJob` only: the job's `manual` checks fire, and its
       *  evidence appends (plans/job-claims.md §5, door three — a run's
       *  explicit verify says "this run", never "the job"). */
      explicitJob: false,
      result: { key, runId, subjects: [], checks: [], evidence: 0, slots: 0, costUsd: 0 } as VerifyResult,
      claims: new Map<string, Promise<ClaimRow[]>>(),
      checks: new Map<string, Promise<CheckRow[]>>(),
      evidence: new Map<string, Promise<EvidenceRow[]>>(),
      /** Linked ClaimTemplate per claim (`DERIVED_FROM`), single-flighted once per pass. */
      templates: new Map<string, Promise<ClaimTemplateRow | null>>(),
      /** Historical cumulative `collection_cost_usd` per claim, single-flighted before writes. */
      claimSpendBase: new Map<string, Promise<number>>(),
      /** Additional evidence spend incurred by THIS pass per claim (synchronous increments). */
      claimSpendDelta: new Map<string, number>(),
      /** Historical UTC-day spend per subject, single-flighted before any
       *  `keepPaidRun` in this pass writes to disk. */
      spentTodayBase: new Map<string, Promise<number>>(),
      /** Spend incurred by THIS pass per subject (synchronous increments). */
      spentTodayDelta: new Map<string, number>(),
      runRefPromise: undefined as Promise<string | null> | undefined,
      /** `null` once looked up and absent. */
      artifactsDirPromise: undefined as Promise<string | null> | undefined,
      /** A job check's input, built once per pass; `null` = not on file. */
      jobInput: new Map<string, Promise<JobCheckSubject | null>>(),
      activeTurn: new Map<string, Promise<string | null>>(),
      /** A Concept's whole-tree version by its node, read once a pass (`withTree`). */
      trees: new Map<string, Promise<string | null>>(),
      activeStepHashesPromise: undefined as Promise<Record<string, string>> | undefined,
      registryPromise: undefined as Promise<StepRegistry> | undefined,
      // The source run's principal: its checks are billed to the same person
      // (plans/mothership-cost-control.md §2).
      principal: undefined as string | undefined,
      /** The job whose budget the source run spent (its `run.start`'s
       *  `budgetJob`, else its `job`): its checks spend it too, so a trial's
       *  judging counts against the experiment that asked for it. */
      budgetJob: undefined as string | undefined,
      /** Paid checks run one at a time in a pass, in the order their turns
       *  were taken (`laneTurn`, `runCheck`). */
      paidLane: Promise.resolve() as Promise<unknown>,
      /** The source run's `run.start`, when it is a hidden task's (`checkServices`). */
      hidden: undefined as RunEvent | undefined,
      /** The claims a trial is judged by (`trialClaimsOf`), once a pass. */
      trialClaims: undefined as Promise<ReadonlySet<string>> | undefined,
      /** A NODE subject's check input (`verifyNode`): what its verify was given. */
      nodeInput: undefined as NodeCheckSubject | undefined,
      /** The bag checks run with, when not the deployment's: a pass over a
       *  work adds the work (`ctx.services.work`, src/work.ts). */
      services: undefined as unknown,
      /** An APP pass's caller's job: its checks run under it, so a journey's
       *  frames land in the job's files (plans/journey-claims.md). */
      job: undefined as string | undefined,
      /** Where a Concept is read on the run's branch: its page's ref_id and
       *  when the branch was made (`reader.scopeOf`), by name. */
      pages: new Map<string, Promise<string | null>>(),
      scopePromise: undefined as Promise<{ branch?: string; since?: number }> | undefined,
      /** The work's root is a TRIAL (`RunTrial`, src/trials.ts): every claim
       *  its case tests judges it whatever its checks' policy, and every
       *  evidence the work is the source of says so. */
      trial: undefined as RunTrial | undefined,
    };
  }
  /** The run's branch (a work: its root's), stamped on every evidence it is the source of. */
  const setBranch = (pass: Pass, branch: string | undefined) => {
    if (branch) pass.result.branch = branch;
  };
  type Pass = ReturnType<typeof newPass>;

  const registryOf = (pass: Pass): Promise<StepRegistry> => (pass.registryPromise ??= deps.getRegistry());
  const activeStepHashesOf = (pass: Pass): Promise<Record<string, string>> =>
    (pass.activeStepHashesPromise ??= workspace.getActiveStepHashes().catch(() => ({})));

  /** When each `always` check last fired on a version of a subject, in this
   *  process: it fires at most once per `STRUT_VERIFY_ALWAYS_EVERY_S` there.
   *  A step an app page polls is verified on every read, and each firing runs
   *  the check and writes an Evidence ABOUT that one version node; on peel
   *  (2026-12-09) a call canvas read its transcript every 6 s per viewer, and
   *  those writes and evidence walks took Neo4j, and every route with it.
   *  Decided before the check's evidence is read, so a held-back pass reads none. */
  const alwaysFired = new Map<string, number>();
  const alwaysEveryMs = () => nonNegative(env()["STRUT_VERIFY_ALWAYS_EVERY_S"], DEFAULT_ALWAYS_EVERY_S) * 1000;
  /** The key an `always` check is held back by, or none: another policy, an
   *  explicit verify, a trial, or the knob at 0 fires as before. */
  const alwaysKey = (pass: Pass, o: ObservedSubject, check: CheckRow, explicit: boolean, every: number): string | null =>
    every > 0 && (check.policy ?? "always") === "always" && !explicit && !pass.trial ? [check.id, subjectKey(o.subject), o.version ?? "", pass.result.branch ?? ""].join("\0") : null;
  const markFired = (key: string, every: number) => {
    const now = Date.now();
    if (alwaysFired.size >= 10_000) for (const [k, at] of alwaysFired) if (now - at >= every) alwaysFired.delete(k);
    alwaysFired.set(key, now);
  };

  /** The claims a trial's run is judged by, whatever their checks' policy:
   *  the open ones its launch named, and the sealed ones its case tests,
   *  which a trial's log never names (src/trials.ts). Read once a pass, and
   *  only for a trial. */
  const trialClaimsOf = (pass: Pass): Promise<ReadonlySet<string>> =>
    (pass.trialClaims ??= (async () => {
      const t = pass.trial;
      if (!t) return new Set<string>();
      if (typeof t.case !== "string") return new Set(t.claims);
      const [all, open] = await Promise.all([reader.claimsOfTestCase(t.case, { includeSealed: true }), reader.claimsOfTestCase(t.case)]);
      const shut = new Set(open);
      return new Set([...t.claims, ...all.filter((id) => !shut.has(id))]);
    })());

  /** Where the run's artifacts are — a step check's `cwd` of choice. */
  async function artifactsDirOf(pass: Pass): Promise<{ artifactsDir?: string }> {
    if (!pass.artifactsDirPromise) {
      const artifacts = (deps.services() as { artifacts?: { dir(runId: string): Promise<string> } } | undefined)?.artifacts;
      pass.artifactsDirPromise = artifacts ? artifacts.dir(pass.runId).catch(() => null) : Promise.resolve(null);
    }
    const dir = await pass.artifactsDirPromise;
    return dir ? { artifactsDir: dir } : {};
  }

  /** A job check's input (plans/job-claims.md §3): the job's STATE from the
   *  index — directory, repositories, current deliverables, holds and their
   *  urls, the turn's output — about the turn the pass verifies. Null when
   *  the job is not on file (or there is no index). */
  async function jobInputOf(pass: Pass, job: string, output: unknown): Promise<JobCheckSubject | null> {
    let p = pass.jobInput.get(job);
    if (!p) {
      p = (async () => {
        const view = await deps.jobs?.get?.(job, { threads: false });
        return view ? buildJobSubject(view, { runId: pass.runId, dir: jobRoot(dataDir(), job), ...(output !== undefined ? { output } : {}) }) : null;
      })();
      pass.jobInput.set(job, p);
    }
    return p;
  }

  /** The job's active turn — once per pass. */
  async function activeTurn(pass: Pass, job: string): Promise<string | null> {
    let p = pass.activeTurn.get(job);
    if (!p) {
      p = reader.activeVersion({ kind: "job", id: job });
      pass.activeTurn.set(job, p);
    }
    return p;
  }

  /** `HAS_SOURCE.context` for a subject: a step's path (and cassette); a
   *  job's TURN — its path is unused (plans/job-claims.md §2); a Concept's
   *  VERSION, which no node holds. Every one carries the source run's
   *  Concept BRANCH when it was on one (plans/concept-evals.md item d):
   *  what a Concept's status per branch reads. */
  const contextOf = (o: ObservedSubject, branch: string | undefined): SourceContext => ({
    ...(o.subject.kind === "job"
      ? { turn: o.version! }
      : {
          path: o.path,
          ...(o.subject.kind === "node" ? { version: o.version! } : {}),
          ...(o.subject.kind === "concept"
            ? {
                version: o.version!,
                ...(o.treeVersion ? { treeVersion: o.treeVersion } : {}),
                ...(o.remoteConcepts && Object.keys(o.remoteConcepts).length ? { remoteConcepts: o.remoteConcepts } : {}),
              }
            : {}),
          ...(o.check.cassette ? { cassette: o.check.cassette } : {}),
        }),
    ...(branch ? { branch } : {}),
  });

  /** A Concept subject with its whole-tree version, when its reads recorded
   *  none (an ordinary run's graph/graph-get pays nothing for it): read here,
   *  once a pass, so only a turn a check judges pays for it. What the page
   *  of a tree counts its checks by (`trials.checks`, `byTree`). */
  const withTree = async (pass: Pass, o: ObservedSubject): Promise<ObservedSubject> => {
    if (o.subject.kind !== "concept" || o.treeVersion !== undefined || !o.ref) return o;
    const ref = o.ref;
    let read = pass.trees.get(ref);
    if (!read) {
      read = readConceptTreeVersion(graph, ref).catch(() => null);
      pass.trees.set(ref, read);
    }
    const treeVersion = await read;
    return treeVersion ? { ...o, treeVersion } : o;
  };

  /** The page a run on `branch` (none: main) opens by a claim's Concept
   *  name: main's own, or the branch's of that name. Once per pass. */
  const pageOf = async (pass: Pass, name: string, branch: string | undefined): Promise<string | null> => {
    const k = `${branch ?? ""}|${name}`;
    let p = pass.pages.get(k);
    if (!p) {
      p = branch ? reader.pageOn(name, branch) : reader.subjectRefId({ kind: "concept", name });
      pass.pages.set(k, p);
    }
    return p;
  };

  /** Is the Concept a run opened the page a claim is about, where the run
   *  was? Claims are about the Concept of that name in the backend's
   *  namespace, and follow it onto a branch by name (item d): a run on main
   *  must have read main's page, a run on a branch the branch's. A run may
   *  have read one of the same name elsewhere. Every other subject: yes. */
  const ours = async (pass: Pass, o: ObservedSubject, branch: string | undefined): Promise<boolean> =>
    o.subject.kind !== "concept" || (!!o.ref && o.ref === (await pageOf(pass, subjectName(o.subject), branch)));

  const claimsOf = (pass: Pass, s: SubjectRef): Promise<ClaimRow[]> => {
    const k = subjectKey(s);
    let p = pass.claims.get(k);
    if (!p) {
      p = reader.claimsFor(s, { includeSealed: true });
      pass.claims.set(k, p);
    }
    return p;
  };
  const checksOf = (pass: Pass, claimId: string): Promise<CheckRow[]> => {
    let p = pass.checks.get(claimId);
    if (!p) {
      p = reader.checksFor(claimId, { includeSealed: true });
      pass.checks.set(claimId, p);
    }
    return p;
  };
  /** What a pass reads of a claim's evidence about a subject: every open
   *  slot and each check's newest measurement (`statusEvidence`), never the
   *  history. A Concept's on the pass's side only — main's on main, a
   *  branch's on it since it was made — so `on_change` asks about THIS
   *  side's page, and a branch copy at main's version is still measured.
   *  Once per pass, and again after a write (`wrote`). */
  const evidenceOf = (pass: Pass, claimId: string, s: SubjectRef): Promise<EvidenceRow[]> => {
    const k = `${claimId}|${subjectKey(s)}`;
    let p = pass.evidence.get(k);
    if (!p) {
      p = (async () => {
        const checks = (await checksOf(pass, claimId)).map((c) => c.id);
        const side = s.kind === "concept" ? await (pass.scopePromise ??= reader.scopeOf(pass.result.branch)) : undefined;
        return reader.statusEvidence(claimId, s, { checks, activeVersion: null, ...(side ? { side } : {}), includeSealed: true });
      })();
      pass.evidence.set(k, p);
    }
    return p;
  };
  const wrote = (pass: Pass, claimId: string, s: SubjectRef) => pass.evidence.delete(`${claimId}|${subjectKey(s)}`);

  /** Historical UTC-day verify spend for `s`, single-flighted once per subject
   *  per pass BEFORE any `keepPaidRun` in this pass writes to disk. */
  function spentTodayBase(pass: Pass, s: SubjectRef): Promise<number> {
    const k = subjectKey(s);
    let p = pass.spentTodayBase.get(k);
    if (!p) {
      p = (async () => {
        const today = utcDay(Date.now());
        let total = 0;
        for (const claim of await claimsOf(pass, s)) {
          for (const check of await reader.checksFor(claim.id, { includeRetired: true, includeSealed: true })) {
            if (check.step_type) total += spentOn((await withSpend(check.id, () => tallyOf(check.id)))[k], today);
          }
        }
        return total;
      })();
      pass.spentTodayBase.set(k, p);
    }
    return p;
  }

  /** A subject's verify spend so far today (UTC): its pre-pass tally baseline
   *  plus every dollar spent by checks in this pass. Race-free under parallel
   *  check execution. */
  async function spentToday(pass: Pass, s: SubjectRef): Promise<number> {
    return (await spentTodayBase(pass, s)) + (pass.spentTodayDelta.get(subjectKey(s)) ?? 0);
  }

  const templateOf = (pass: Pass, claimId: string): Promise<ClaimTemplateRow | null> => {
    let p = pass.templates.get(claimId);
    if (!p) {
      p = reader.templateForClaim(claimId, { includeSealed: true }).catch(() => null);
      pass.templates.set(claimId, p);
    }
    return p;
  };

  const claimSpendBaseOf = (pass: Pass, claimId: string): Promise<number> => {
    let p = pass.claimSpendBase.get(claimId);
    if (!p) {
      p = reader.claimEvidenceSpend(claimId, { includeSealed: true }).catch(() => 0);
      pass.claimSpendBase.set(claimId, p);
    }
    return p;
  };

  async function claimSpent(pass: Pass, claimId: string): Promise<number> {
    return (await claimSpendBaseOf(pass, claimId)) + (pass.claimSpendDelta.get(claimId) ?? 0);
  }

  async function recordClaimSpend(pass: Pass, claimId: string, usd: number): Promise<void> {
    if (!Number.isFinite(usd) || usd <= 0) return;
    await claimSpendBaseOf(pass, claimId);
    pass.claimSpendDelta.set(claimId, (pass.claimSpendDelta.get(claimId) ?? 0) + usd);
  }

  const claimImpactFieldsOf = (claim: ClaimRow): ClaimImpactFields => ({
    impact_unit_usd: claim.impact_unit_usd ?? null,
    impact_frequency: claim.impact_frequency ?? null,
    impact_total_usd: claim.impact_total_usd ?? null,
    impact_tier: (claim.impact_tier as ImpactTier | undefined) ?? null,
    evidence_budget_usd: claim.evidence_budget_usd ?? null,
  });

  const templateImpactDefaultsOf = (tpl: ClaimTemplateRow | null): TemplateImpactDefaults | null =>
    tpl
      ? {
          default_impact_tier: (tpl.default_impact_tier as ImpactTier | undefined) ?? null,
          budget_ratio: tpl.budget_ratio ?? null,
        }
      : null;

  /** Pre-run impact cost gate (`plans/claim-templates.md` §7): never spend more
   *  than a claim's evidence budget cap or run a stage below `min_impact_usd`.
   *  Legacy claims with no impact/budget fields and no template pass through
   *  with zero extra graph reads. */
  async function checkImpactGate(
    pass: Pass,
    claim: ClaimRow,
    stage: { estimated_cost_usd?: number; min_impact_usd?: number },
    paidInClosure: boolean,
  ): Promise<
    | { allowed: true; budgetRemainingUsd: number | null; aggregateDownsideUsd: number | null; evidenceBudgetUsd: number | null; cumulativeSpentUsd: number }
    | { allowed: false; reason: string; budgetRemainingUsd: number | null }
  > {
    const hasClaimImpact =
      claim.impact_total_usd !== undefined ||
      (claim.impact_unit_usd !== undefined && claim.impact_frequency !== undefined) ||
      claim.impact_tier !== undefined ||
      claim.evidence_budget_usd !== undefined;
    const tpl = await templateOf(pass, claim.id);
    if (!hasClaimImpact && !tpl) {
      return { allowed: true, budgetRemainingUsd: null, aggregateDownsideUsd: null, evidenceBudgetUsd: null, cumulativeSpentUsd: 0 };
    }
    const claimFields = claimImpactFieldsOf(claim);
    const tplDefaults = templateImpactDefaultsOf(tpl);
    const aggregateDownsideUsd = computeAggregateDownsideUsd(claimFields, tplDefaults);
    const evidenceBudgetUsd = computeEvidenceBudgetUsd(claimFields, tplDefaults);
    if (aggregateDownsideUsd === null && evidenceBudgetUsd === null) {
      return { allowed: true, budgetRemainingUsd: null, aggregateDownsideUsd: null, evidenceBudgetUsd: null, cumulativeSpentUsd: 0 };
    }
    const cumulativeSpentUsd = await claimSpent(pass, claim.id);
    const est = typeof stage.estimated_cost_usd === "number" && Number.isFinite(stage.estimated_cost_usd) && stage.estimated_cost_usd >= 0 ? stage.estimated_cost_usd : 0;
    // Paid check without an explicit estimated_cost_usd is still gated once the budget is exhausted.
    if (paidInClosure && stage.estimated_cost_usd === undefined && evidenceBudgetUsd !== null && cumulativeSpentUsd >= evidenceBudgetUsd) {
      const decision: Extract<ImpactGateDecision, { allowed: false }> = { allowed: false, reason: "budget_exceeded", budgetRemainingUsd: 0 };
      return {
        allowed: false,
        reason: formatImpactGateSkipReason(decision, { spent: cumulativeSpentUsd, est: 0, budget: evidenceBudgetUsd }),
        budgetRemainingUsd: 0,
      };
    }
    const decision = evaluateImpactGate({
      aggregateDownsideUsd,
      evidenceBudgetUsd,
      cumulativeSpentUsd,
      stage: {
        estimated_cost_usd: est,
        ...(stage.min_impact_usd !== undefined ? { min_impact_usd: stage.min_impact_usd } : {}),
      },
    });
    if (!decision.allowed) {
      return {
        allowed: false,
        reason: formatImpactGateSkipReason(decision, {
          downside: aggregateDownsideUsd,
          minImpact: stage.min_impact_usd,
          spent: cumulativeSpentUsd,
          est,
          budget: evidenceBudgetUsd,
        }),
        budgetRemainingUsd: decision.budgetRemainingUsd,
      };
    }
    return { allowed: true, budgetRemainingUsd: decision.budgetRemainingUsd, aggregateDownsideUsd, evidenceBudgetUsd, cumulativeSpentUsd };
  }

  /** The `StrutRun` evidence points at. A workflow run is projected when it
   *  ends (createStrut), so this finds its node; a kept STEP run is
   *  projected here, on first need — one that produced no evidence never
   *  reaches the graph. Single-flighted across concurrent checks. */
  async function runRefOf(pass: Pass): Promise<string | null> {
    pass.runRefPromise ??= runRef(graph, store, pass.key, pass.runId);
    return pass.runRefPromise;
  }

  async function writeEvidence(input: {
    id: string;
    claim: ClaimRow;
    check?: CheckRow;
    version: VersionRef;
    sourceRef: string;
    node: Record<string, unknown>;
    strength?: number;
    context: SourceContext;
    locator?: CheckResult["locator"];
  }): Promise<"written" | "unknown-version"> {
    const versionRef = await reader.versionRefId(input.version);
    if (!versionRef) return "unknown-version";
    const sealed = input.claim.sealed === true;
    const edgeNs = sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {};
    const loc = input.locator ?? {};
    const context: SourceContext = { ...input.context, ...(typeof loc.path === "string" ? { file: loc.path } : {}) };
    {
      const node = await graph.nodes.write(
        { type: EVIDENCE_TYPE, data: { id: input.id, name: boundedName(input.claim.claim_text), ...input.node } },
        "create",
        sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined,
      );
      const edges: EdgeInput[] = [
        { edge: CLAIM_EDGES.ABOUT, source_ref_id: node.ref_id, target_ref_id: versionRef, ...edgeNs },
        ...(input.check ? [{ edge: CLAIM_EDGES.PRODUCED_BY, source_ref_id: node.ref_id, target_ref_id: input.check.ref_id, ...edgeNs }] : []),
        {
          edge: CLAIM_EDGES.HAS_SOURCE,
          source_ref_id: node.ref_id,
          target_ref_id: input.sourceRef,
          ...edgeNs,
          properties: {
            context: JSON.stringify(context),
            ...(typeof loc.start_time === "number" ? { start_time: loc.start_time } : {}),
            ...(typeof loc.end_time === "number" ? { end_time: loc.end_time } : {}),
            ...(typeof loc.url === "string" ? { post_url: loc.url } : {}),
          },
        },
        // Last: this is the edge that makes the evidence count.
        { edge: CLAIM_EDGES.EVIDENCED_BY, source_ref_id: input.claim.ref_id, target_ref_id: node.ref_id, ...edgeNs, ...(input.strength !== undefined ? { properties: { strength: input.strength } } : {}) },
      ];
      await graph.edges.writeMany(edges);
    }
    if (input.version.kind === "job" && !sealed) {
      const planned = input.node["evidence_status"] === "planned";
      // Keyed by the evidence's own id: two checks of one claim are two things.
      deps.jobs?.notify?.(input.version.name, {
        kind: "evidence",
        id: input.id,
        title: boundedName(input.claim.claim_text),
        state: planned ? "planned" : input.strength === undefined ? "collected" : input.strength > 0 ? "supported" : "refuted",
        ...(typeof loc.url === "string" ? { url: loc.url } : {}),
        detail: { claim: input.claim.id, ...(input.check ? { check: input.check.id } : {}) },
      });
    }
    return "written";
  }

  /** Write one or more normalized `EvidenceItem`s from a check or collector run.
   *  Preserves the exact deterministic `baseId` for single-item outputs, and uses
   *  deterministic `idForIndex(i)` + shared `context.batch = baseId` when a
   *  collector returns multiple `evidence[]` items. */
  async function writeEvidenceItems(input: {
    pass: Pass;
    baseId: string;
    idForIndex: (index: number) => string;
    claim: ClaimRow;
    check?: CheckRow;
    version: VersionRef;
    sourceRef: string;
    items: readonly EvidenceItem[];
    paidInClosure: boolean;
    actualCost: number;
    observedAt: string;
    context: SourceContext;
    defaultEvidenceKind?: string;
    defaultEstimatedCostUsd?: number;
    defaultConfidenceInterval?: number;
    /** True when `spendAndRun` already accounted for this check's spend inside `paidLane`. */
    spendAlreadyAccounted?: boolean;
  }): Promise<"written" | "unknown-version"> {
    const multi = input.items.length > 1;
    const perItemFallbackCost =
      input.actualCost > 0
        ? input.actualCost / input.items.length
        : typeof input.defaultEstimatedCostUsd === "number" && Number.isFinite(input.defaultEstimatedCostUsd) && input.defaultEstimatedCostUsd >= 0
          ? input.defaultEstimatedCostUsd / input.items.length
          : undefined;
    let totalRecordedCost = 0;
    for (let i = 0; i < input.items.length; i++) {
      const item = input.items[i]!;
      const id = i === 0 ? input.baseId : input.idForIndex(i);
      const { node, costUsd } = evidenceNodeFields(item, {
        paidInClosure: input.paidInClosure,
        observedAt: input.observedAt,
        defaultEvidenceKind: input.defaultEvidenceKind ?? input.check?.evidence_kind,
        fallbackCostUsd: perItemFallbackCost,
        defaultConfidenceInterval: input.defaultConfidenceInterval ?? input.check?.reliability_error_bar,
      });
      const written = await writeEvidence({
        id,
        claim: input.claim,
        check: input.check,
        version: input.version,
        sourceRef: input.sourceRef,
        node,
        strength: item.supports ? 1 : -1,
        context: multi ? { ...input.context, batch: input.baseId } : input.context,
        locator: item.locator,
      });
      if (written !== "written") return "unknown-version";
      input.pass.result.evidence++;
      totalRecordedCost += costUsd;
    }
    if (totalRecordedCost > 0 && !input.spendAlreadyAccounted) {
      await recordClaimSpend(input.pass, input.claim.id, totalRecordedCost);
    }
    return "written";
  }

  /** Run one step check over a subject. Decides deny / impact-gate / budget,
   *  runs it in memory, keeps the run only if it reported cost — or, on a job,
   *  left a file behind (plans/job-claims.md §4). */
  async function runCheck(
    pass: Pass,
    claim: ClaimRow,
    check: CheckRow,
    subject: SubjectRef,
    input: RunCheckSubject | PublishCheckSubject | JobCheckSubject | AppCheckSubject | NodeCheckSubject,
    turn: LaneTurn = laneTurn(pass),
  ): Promise<
    | { skipped: SkipReason; reason?: string }
    | { normalized: NormalizedCollectorOutput; paidInClosure: boolean; actualCost: number; checkVersion: string; model?: string; checkRun?: string }
  > {
    let paid = false;
    try {
      let config: Record<string, unknown>;
      try {
        config = check.step_config ? (JSON.parse(check.step_config) as Record<string, unknown>) : {};
      } catch {
        return { skipped: "cannot-launch", reason: "step_config is not JSON" };
      }
      const registry = await registryOf(pass);
      const type = check.step_type!;
      if (!registry[type]) return { skipped: "cannot-launch", reason: `step type "${type}" is not in the registry` };

      const closure = await flowClosure({ steps: [{ id: "check", type, config }] }, workspace);
      if (check.publisher === AI_STAMP) {
        if (!closure.resolvable) return { skipped: "denied", reason: "the check's closure cannot be resolved" };
        const grader = sealedInClosure(closure, registry, sealedStepPatterns(env()));
        if (grader) return { skipped: "denied", reason: `reaches a sealed ${grader}` };
      }
      const paidInClosure = !closure.resolvable || PAID_STEP_TYPES.some((t) => closureIncludes(closure, t));
      paid = paidInClosure || (typeof check.estimated_cost_usd === "number" && check.estimated_cost_usd > 0);
      // Paid checks (or checks with estimated_cost_usd > 0) run one at a time in
      // a pass, in their turns' order, the cap read and the spend counted in the
      // lane: checks in parallel would each read the cap before any reported its
      // cost, and spend past it together. A free check gives its turn up at once.
      if (!paid) {
        turn.done();
        return await spendAndRun(pass, claim, check, subject, input, type, config, registry, false);
      }
      await turn.ahead;
      return await spendAndRun(pass, claim, check, subject, input, type, config, registry, paidInClosure);
    } finally {
      turn.done();
    }
  }

  /** The bag a check runs with. One that judges a hidden task's run asks for
   *  runs as that sample, whose run is there for it (src/runs.ts
   *  `hiddenFrom`); a run it launches is its own, no trial's. */
  function checkServices(pass: Pass): unknown {
    const bag = pass.services ?? deps.services();
    const start = pass.hidden;
    if (!start || !bag || typeof bag !== "object") return bag;
    const { runs } = bag as { runs?: RunsCapability };
    const doors = runDoorsAs(bag, { trial: { case: start.trial!.case, claims: [] }, trialJob: start.job });
    return { ...bag, ...doors, ...(runs ? { runs: { ...doors.runs, launch: runs.launch } } : {}) };
  }

  /** A check's place in its pass's paid lane, taken when the check is
   *  queued (`verifySubject` takes them in the claims' order, before any
   *  check starts): `ahead` settles once every earlier turn is done, `done`
   *  gives this one up (a free check at once, a paid one when it has run). */
  type LaneTurn = { ahead: Promise<unknown>; done: () => void };
  function laneTurn(pass: Pass): LaneTurn {
    let done!: () => void;
    const mine = new Promise<void>((resolve) => (done = resolve));
    const ahead = pass.paidLane;
    pass.paidLane = Promise.all([ahead, mine]);
    return { ahead, done };
  }

  async function spendAndRun(
    pass: Pass,
    claim: ClaimRow,
    check: CheckRow,
    subject: SubjectRef,
    input: RunCheckSubject | PublishCheckSubject | JobCheckSubject | AppCheckSubject | NodeCheckSubject,
    type: string,
    config: Record<string, unknown>,
    registry: StepRegistry,
    paidInClosure: boolean,
  ): Promise<
    | { skipped: SkipReason; reason?: string }
    | { normalized: NormalizedCollectorOutput; paidInClosure: boolean; actualCost: number; checkVersion: string; model?: string; checkRun?: string }
  > {
    // Pre-run impact cost gate (`plans/claim-templates.md` §7): enforce the
    // claim's aggregate downside / evidence budget cap before launching.
    const impactGate = await checkImpactGate(
      pass,
      claim,
      { estimated_cost_usd: check.estimated_cost_usd },
      paidInClosure,
    );
    if (!impactGate.allowed) return { skipped: "budget", reason: impactGate.reason };

    // A paid check spends the job's budget when the run spends one and a
    // budget was READ for it (src/jobs.ts `budgetUsd`); otherwise the fixed
    // caps hold, failing closed: a job with no budget, or one whose budget
    // cannot be read, is held to them like a run with no job.
    let budgeted = false;
    if (paidInClosure) {
      const jobBudget = pass.budgetJob ? await deps.jobs?.budget?.(pass.budgetJob).catch(() => undefined) : undefined;
      if (jobBudget) {
        if (jobBudget.leftUsd <= 0) return { skipped: "budget", reason: budgetSpentMessage(pass.budgetJob!, jobBudget) };
        budgeted = true;
      } else {
        const perRun = nonNegative(env()["STRUT_VERIFY_BUDGET_USD"], DEFAULT_BUDGET_USD);
        const perDay = nonNegative(env()["STRUT_VERIFY_BUDGET_USD_PER_DAY"], DEFAULT_BUDGET_USD_PER_DAY);
        if (pass.result.costUsd >= perRun) return { skipped: "budget", reason: `this run's verify budget ($${perRun}) is spent` };
        if ((await spentToday(pass, subject)) >= perDay) return { skipped: "budget", reason: `today's verify budget for this subject ($${perDay}) is spent` };
      }
    }

    const activeStepHashes = await activeStepHashesOf(pass);
    const checkVersion = await resolveCheckVersion(check, config, activeStepHashes);
    const run = await runSingleStep(type, registry, checkServices(pass), {
      // A failed assertion is a result, not a crash: let `exec` return its exit code.
      config: type === "exec" && config["allowFailure"] === undefined ? { ...config, allowFailure: true } : config,
      input,
      workspace,
      origin: "verify",
      // A budgeted run says so on its `run.start`: a recount of the check's
      // tally keeps its cost out of the day's capped spend, as `keepPaidRun` does.
      verify: { checkId: check.id, subject: subjectKey(subject), sourceRunId: pass.runId, ...(budgeted ? { budgeted: true as const } : {}) },
      // A job check runs UNDER the job (plans/job-claims.md §4): what it
      // writes — a screenshot — lands in the job's directory, served and
      // swept with it. `origin: verify` keeps it off the job's run list; it
      // takes no hold. An app's runs under the job of whoever asked, when
      // there is one: a journey's walkthrough is that job's file.
      ...(subject.kind === "job" ? { job: subject.id } : subject.kind === "app" && pass.job ? { job: pass.job } : {}),
      ...(pass.budgetJob ? { budgetJob: pass.budgetJob } : {}),
      ...(activeStepHashes[type] ? { stepHashes: { [type]: activeStepHashes[type]! } } : {}),
      ...(pass.principal ? { principal: pass.principal } : {}),
    });
    const normalized = normalizeCollectorOutput(type, run);
    const cost = reportedCost(run.events);
    // A job check that left a file behind (its evidence points into the
    // job's files) is kept too, so `context.checkRun` names a record a person
    // can open when the screenshot looks wrong. Still never a turn. So is an
    // app's: a journey's walkthrough is in its job's files, or its own.
    const leftFiles =
      (subject.kind === "job" || subject.kind === "app") &&
      normalized.kind === "evidence" &&
      normalized.items.some((i) => typeof i.locator?.path === "string");
    let checkRun: string | undefined;
    if (cost > 0) {
      const k = subjectKey(subject);
      // The day's tally before this pass is read before this run's spend is
      // written to it, so a check running beside it never counts it twice.
      if (!budgeted) {
        await spentTodayBase(pass, subject);
        pass.spentTodayDelta.set(k, (pass.spentTodayDelta.get(k) ?? 0) + cost);
      }
      // On record exactly like any agent step — and counted against the caps,
      // which is how a presumed-free check that turns out to cost money is caught.
      pass.result.costUsd += cost;
      await keepPaidRun(check.id, k, run, cost, !budgeted);
    } else if (leftFiles) {
      await persistRunUnder(store, checkRunKey(check.id), run);
    }
    if (cost > 0 || leftFiles) checkRun = run.runId;
    // Account for this check's evidence spend INSIDE `paidLane` so a sibling
    // check queued right behind it on the same claim immediately sees the
    // updated cumulative spend before evaluating `evaluateImpactGate`.
    let claimCostToAccount = cost;
    if (normalized.kind === "evidence") {
      const perItemFallback =
        cost > 0
          ? cost / normalized.items.length
          : typeof check.estimated_cost_usd === "number" && Number.isFinite(check.estimated_cost_usd) && check.estimated_cost_usd >= 0
            ? check.estimated_cost_usd / normalized.items.length
            : 0;
      let itemSum = 0;
      for (const item of normalized.items) {
        itemSum +=
          typeof item.collection_cost_usd === "number" && Number.isFinite(item.collection_cost_usd) && item.collection_cost_usd >= 0
            ? item.collection_cost_usd
            : perItemFallback;
      }
      claimCostToAccount = Math.max(cost, itemSum);
    }
    if (claimCostToAccount > 0) await recordClaimSpend(pass, claim.id, claimCostToAccount);
    const model = typeof config["model"] === "string" && !config["model"].includes("{{") ? (config["model"] as string) : undefined;
    return {
      normalized,
      paidInClosure,
      actualCost: cost,
      checkVersion,
      ...(model ? { model } : {}),
      ...(checkRun ? { checkRun } : {}),
    };
  }

  /** Open (or keep) the ONE planned slot an external check may have per
   *  subject; `mine` holds the check's open slots (`evidenceOf`). */
  async function openSlot(pass: Pass, o: ObservedSubject, claim: ClaimRow, check: CheckRow, id: string, mine: readonly EvidenceRow[]): Promise<LastVerify> {
    const runRef = await runRefOf(pass);
    if (!runRef) return { skipped: "cannot-launch", reason: "the run could not be projected" };
    const version: VersionRef = { kind: o.subject.kind, name: subjectName(o.subject), content_hash: o.version! };
    const preview = o.check.error ? `error: ${o.check.error.message}` : bound(typeof o.check.output === "string" ? o.check.output : (JSON.stringify(o.check.output) ?? ""), 300);
    const where = o.subject.kind === "job" ? `job "${o.subject.id}", turn ${pass.runId} (a run of ${pass.key})` : `run ${pass.runId} of ${pass.key}, ${o.path}`;
    const written = await writeEvidence({
      id,
      claim,
      check,
      version,
      sourceRef: runRef,
      node: {
        evidence_status: "planned",
        description: bound(`${check.description ?? check.name}\n\nLook at: ${where}. It produced: ${preview}`),
      },
      context: contextOf(o, pass.result.branch),
    });
    if (written !== "written") return { skipped: "unknown-version" };
    // A slot about an older run is a question whose answer would be born
    // stale: retire it (the node holds no observation) — one open slot per check.
    const oldSlots = mine.filter((e) => e.evidence_status === "planned" && e.id !== id);
    for (const old of oldSlots) {
      await graph.nodes.retirePlannedEvidence(old.ref_id, claim.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {});
    }
    pass.result.slots++;
    return { planned: id };
  }

  /** Persist a restart-safe delayed observation window as a planned `Evidence`
   *  node (`plans/claim-templates.md` §8). Idempotent by deterministic ID
   *  `delayedStageEvidenceId(claim.id, version, stage)`. */
  async function scheduleDelayedStage(input: {
    pass: Pass;
    claim: ClaimRow;
    check?: CheckRow;
    subject: SubjectRef;
    version: string;
    baseAtIso: string;
    sourceRef: string;
    stage: Pick<CollectionStage, "stage" | "evidence_kind" | "trigger" | "delay_hours" | "window_hours" | "estimated_cost_usd" | "reliability_error_bar" | "min_impact_usd" | "workflow_input">;
    baseContext: SourceContext;
    templateId?: string;
    workflow?: string;
  }): Promise<LastVerify> {
    const schedule = computeDelayedStageSchedule(input.baseAtIso, input.stage);
    if (!schedule) return { skipped: "cannot-launch", reason: "delayed stage requires delay_hours > 0" };
    const delayedId = delayedStageEvidenceId(input.claim.id, input.version, input.stage.stage);
    const existing = await reader.evidenceStatus(input.claim.id, input.subject, delayedId, { includeSealed: true });
    if (existing !== null) return existing === "planned" ? { planned: delayedId } : { ran: true };

    const gate = await checkImpactGate(
      input.pass,
      input.claim,
      { estimated_cost_usd: input.stage.estimated_cost_usd, min_impact_usd: input.stage.min_impact_usd },
      input.stage.estimated_cost_usd > 0,
    );
    if (!gate.allowed) return { skipped: "budget", reason: gate.reason };

    const delayedMeta: DelayedStageContext = {
      stage: input.stage.stage,
      dueAt: schedule.dueAt,
      windowStart: schedule.windowStart,
      windowEnd: schedule.windowEnd,
      subject: { kind: input.subject.kind, name: subjectName(input.subject) },
      version: input.version,
      ...(input.check ? { checkId: input.check.id } : {}),
      ...(input.templateId ? { templateId: input.templateId } : {}),
      ...(input.workflow ? { workflow: input.workflow } : {}),
      evidenceKind: input.stage.evidence_kind,
      estimatedCostUsd: input.stage.estimated_cost_usd,
      reliabilityErrorBar: input.stage.reliability_error_bar,
      ...(input.stage.min_impact_usd !== undefined ? { minImpactUsd: input.stage.min_impact_usd } : {}),
      delayHours: input.stage.delay_hours,
      ...(input.stage.window_hours !== undefined ? { windowHours: input.stage.window_hours } : {}),
      ...(input.stage.workflow_input ? { workflowInput: input.stage.workflow_input } : {}),
    };
    const version: VersionRef = { kind: input.subject.kind, name: subjectName(input.subject), content_hash: input.version };
    const written = await writeEvidence({
      id: delayedId,
      claim: input.claim,
      check: input.check,
      version,
      sourceRef: input.sourceRef,
      node: {
        evidence_status: "planned",
        evidence_kind: input.stage.evidence_kind,
        observed_at: schedule.dueAt,
        description: bound(
          `Delayed stage "${input.stage.stage}" for ${input.subject.kind} "${subjectName(input.subject)}" (window ${schedule.windowStart} .. ${schedule.windowEnd}, due ${schedule.dueAt})`,
        ),
      },
      context: { ...input.baseContext, delayedStage: delayedMeta },
    });
    if (written !== "written") return { skipped: "unknown-version" };
    input.pass.result.slots++;
    return { planned: delayedId };
  }

  /** Enqueue any `trigger: "delayed"` stages declared on a claim's linked
   *  `ClaimTemplate` (`DERIVED_FROM`) once an immediate verify pass runs. */
  async function enqueueTemplateDelayedStages(pass: Pass, o: ObservedSubject, claim: ClaimRow): Promise<void> {
    if (!o.version) return;
    const tpl = await templateOf(pass, claim.id);
    if (!tpl) return;
    const delayedStages = tpl.collection_stages.filter((s) => s.trigger === "delayed" && s.delay_hours > 0);
    if (delayedStages.length === 0) return;
    const runRef = await runRefOf(pass);
    if (!runRef) return;
    const judged = await withTree(pass, o);
    for (const stage of delayedStages) {
      let lastVerify: LastVerify;
      try {
        lastVerify = await scheduleDelayedStage({
          pass,
          claim,
          subject: o.subject,
          version: o.version,
          baseAtIso: o.at,
          sourceRef: runRef,
          stage,
          baseContext: contextOf(judged, pass.result.branch),
          templateId: tpl.id,
          workflow: tpl.workflow,
        });
      } catch (err) {
        lastVerify = { skipped: "cannot-launch", reason: bound(err instanceof Error ? err.message : String(err), 300) };
      }
      pass.result.checks.push({
        subject: o.subject,
        path: o.path,
        claimId: claim.id,
        checkId: `stage:${stage.stage}`,
        lastVerify,
        ...(claim.sealed ? { sealed: true as const } : {}),
      });
    }
  }

  async function verifyOne(pass: Pass, o: ObservedSubject, claim: ClaimRow, check: CheckRow, input: RunCheckSubject | JobCheckSubject | NodeCheckSubject, turn: LaneTurn): Promise<LastVerify> {
    if (!o.version) return { skipped: "unknown-version" };
    // A job's or a node's state is measured, not a log: an explicit verify appends.
    const job = o.subject.kind === "job" || o.subject.kind === "node";
    const explicit = o.subject.kind === "job" ? pass.explicitJob : pass.explicit;
    // Delayed Check (`collect_delay_hours > 0`): gate and schedule as a durable
    // planned Evidence node instead of running immediately.
    if (!isExternalCheck(check) && typeof check.collect_delay_hours === "number" && check.collect_delay_hours > 0) {
      const runRef = await runRefOf(pass);
      if (!runRef) return { skipped: "cannot-launch", reason: "the run could not be projected" };
      const judged = await withTree(pass, o);
      return scheduleDelayedStage({
        pass,
        claim,
        check,
        subject: o.subject,
        version: o.version,
        baseAtIso: o.at,
        sourceRef: runRef,
        stage: {
          stage: check.id,
          evidence_kind: (check.evidence_kind as EvidenceKind | undefined) ?? "delayed_derived",
          trigger: "delayed",
          delay_hours: check.collect_delay_hours,
          ...(typeof check.observation_window_hours === "number" && check.observation_window_hours > 0 ? { window_hours: check.observation_window_hours } : {}),
          estimated_cost_usd: typeof check.estimated_cost_usd === "number" && check.estimated_cost_usd >= 0 ? check.estimated_cost_usd : 0,
          reliability_error_bar: typeof check.reliability_error_bar === "number" && check.reliability_error_bar >= 0 && check.reliability_error_bar <= 1 ? check.reliability_error_bar : 0,
        },
        baseContext: contextOf(judged, pass.result.branch),
      });
    }
    // A job's evidence path is `job:<id>#<n>` (plans/job-claims.md §2): the
    // automatic pass writes #0 and is idempotent as every pass is; an
    // explicit verify of the same turn APPENDS — n counts this check's
    // evidence on the turn — so a pod that answered a 500 mid-restart and is
    // up now can be measured again, and `newestFirst` picks the new one.
    const path = job ? `${o.path}#${explicit ? await reader.evidenceCount(claim.id, o.subject, { check: check.id, version: o.version, includeSealed: true }) : 0}` : o.path;
    const id = evidenceId(check.id, pass.runId, path);
    const existing = await reader.evidenceStatus(claim.id, o.subject, id, { includeSealed: true });
    if (existing !== null) return existing === "planned" ? { planned: id } : { ran: true };
    const every = alwaysEveryMs();
    const held = alwaysKey(pass, o, check, explicit, every);
    if (held && Date.now() - (alwaysFired.get(held) ?? -Infinity) < every) return { skipped: "policy" };
    // What this check measured on this side: the policy reads its newest, a slot retires its open ones.
    const seen = (await evidenceOf(pass, claim.id, o.subject)).filter((e) => e.check_id === check.id);

    const config = (() => {
      try {
        return check.step_config ? (JSON.parse(check.step_config) as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    })();
    const activeStepHashes = await activeStepHashesOf(pass);
    // A trial is judged by every claim its case tests, every sample, whatever
    // the claim is on: a Concept, a workflow, a step (src/trials.ts).
    const replayed = (await trialClaimsOf(pass)).has(claim.id);
    const fires = replayed || policyFires({
      check,
      evidence: seen.filter((e) => e.evidence_status === "collected"),
      version: o.version,
      checkVersion: isExternalCheck(check) ? "external" : await resolveCheckVersion(check, config, activeStepHashes),
      runId: pass.runId,
      path,
      explicit,
      now: Date.now(),
    });
    if (!fires) return { skipped: "policy" };
    if (held) markFired(held, every);
    // What it was judged on: a Concept's whole tree too, read only now that a check fires.
    const judged = await withTree(pass, o);
    if (isExternalCheck(check)) {
      return openSlot(pass, judged, claim, check, id, seen);
    }

    const ran = await runCheck(pass, claim, check, o.subject, input, turn);
    if ("skipped" in ran) return ran;
    if (ran.normalized.kind === "cannot-run") return { skipped: "cannot-launch", reason: ran.normalized.reason, ...(ran.normalized.silent ? { silent: true } : {}) };
    const runRef = await runRefOf(pass);
    if (!runRef) return { skipped: "cannot-launch", reason: "the run could not be projected" };
    const written = await writeEvidenceItems({
      pass,
      baseId: id,
      idForIndex: (i) => evidenceId(check.id, pass.runId, `${path}[${i}]`),
      claim,
      check,
      version: { kind: o.subject.kind, name: subjectName(o.subject), content_hash: o.version },
      sourceRef: runRef,
      items: ran.normalized.items,
      paidInClosure: ran.paidInClosure,
      actualCost: ran.actualCost,
      observedAt: o.at,
      defaultEstimatedCostUsd: check.estimated_cost_usd,
      spendAlreadyAccounted: true,
      context: {
        ...contextOf(judged, pass.result.branch),
        ...(pass.trial ? { trial: true as const, ...(replayed && typeof pass.trial.case === "string" ? { case: pass.trial.case } : {}) } : {}),
        checkVersion: ran.checkVersion,
        ...(ran.model ? { model: ran.model } : {}),
        ...(ran.checkRun ? { checkRun: ran.checkRun } : {}),
      },
    });
    if (written !== "written") return { skipped: "unknown-version" };
    return { ran: true };
  }

  /** Every active claim on one observed subject, every runnable check — the
   *  loop `runPass` and `verifyJob` share. `only` narrows to claim ids. */
  async function verifySubject(pass: Pass, o: ObservedSubject, only?: readonly string[], preset?: LastVerify): Promise<void> {
    const claims = (await claimsOf(pass, o.subject)).filter((c) => !only || only.includes(c.id));
    if (claims.length === 0 || !(await ours(pass, o, pass.result.branch))) return;
    if (!pass.result.subjects.some((s) => sameSubject(s, o.subject))) pass.result.subjects.push(o.subject);

    let input: RunCheckSubject | JobCheckSubject | NodeCheckSubject | null = null;
    let skip: LastVerify | undefined = preset;
    if (skip) {
      // Decided before any check runs (a work that read the page at more than one version).
    } else if (o.subject.kind === "job") {
      // Only the newest turn is ever verified (plans/job-claims.md §2): a job
      // check reads the LIVE app, and would file what it sees under an older turn.
      const active = await activeTurn(pass, o.subject.id);
      if (active !== o.version) {
        skip = { skipped: "superseded", reason: active ? `turn ${active} is the job's newest — ${o.version} is not verified` : "the job is not on file" };
      } else {
        input = await jobInputOf(pass, o.subject.id, o.check.output);
        if (!input) skip = { skipped: "cannot-launch", reason: "the job could not be read from the index" };
      }
    } else if (o.subject.kind === "node") {
      input = pass.nodeInput ?? null;
      if (!input) skip = { skipped: "cannot-launch", reason: "a node is verified with the input its verify was given" };
    } else if (o.subject.kind === "concept") {
      // The run's files: its job's directory while it still exists, as job/dir
      // hands a job's agent; else its retained artifacts (e.g. after a trial
      // job closed and copied its deliverables into `artifacts/<runId>/`).
      const files = await artifactsDirOf(pass);
      const jobDir = o.check.job ? jobRoot(dataDir(), o.check.job) : undefined;
      const dir = jobDir && existsSync(jobDir) ? jobDir : files.artifactsDir;
      input = { ...o.check, ...files, ...(dir ? { dir } : {}) };
    } else {
      input = { ...o.check, ...(await artifactsDirOf(pass)) };
    }

    const items: Array<{ claim: ClaimRow; check: CheckRow }> = [];
    for (const claim of claims) {
      for (const check of await checksOf(pass, claim.id)) {
        if ((check.run_when ?? "run") !== "run") continue;
        items.push({ claim, check });
      }
    }
    if (!items.length) return;

    if (skip) {
      for (const { claim, check } of items) {
        pass.result.checks.push({ subject: o.subject, path: o.path, claimId: claim.id, checkId: check.id, lastVerify: skip, ...(claim.sealed ? { sealed: true as const } : {}) });
      }
      return;
    }

    // A job's checks run under the job (`spendAndRun`): in its directory and
    // against its pod, so one that builds, checks a branch out or writes a
    // file would race another. They take turns; any other subject's checks
    // each run in their own run's folder, side by side.
    const concurrency = o.subject.kind === "job" ? 1 : verifyConcurrency(env()["STRUT_VERIFY_CONCURRENCY"]);
    const dirtied = new Set<string>();
    // Each check's turn in the paid lane, in the claims' order, whichever
    // check reaches its spend first: the cap stops the same checks at any
    // concurrency.
    const turns = items.map(() => laneTurn(pass));
    const outcomes = await mapLimit(items.map((item, i) => ({ ...item, turn: turns[i]! })), concurrency, async ({ claim, check, turn }) => {
      let lastVerify: LastVerify;
      try {
        lastVerify = await verifyOne(pass, o, claim, check, input!, turn);
        if ("ran" in lastVerify || "planned" in lastVerify) dirtied.add(claim.id);
      } catch (err) {
        // One broken check must not cost the others their evidence.
        lastVerify = { skipped: "cannot-launch", reason: bound(err instanceof Error ? err.message : String(err), 300) };
      } finally {
        // A check that never reached the lane (skipped by policy, or a slot) gives its turn up.
        turn.done();
      }
      return { subject: o.subject, path: o.path, claimId: claim.id, checkId: check.id, lastVerify, ...(claim.sealed ? { sealed: true as const } : {}) };
    });
    // Invalidate `pass.evidence` AFTER the concurrent wave finishes so sibling
    // checks on the same claim share one deterministic `statusEvidence` read
    // while a subsequent `verifySubject` in the same pass (e.g. a later foreach
    // iteration) sees the newly written evidence.
    for (const claimId of dirtied) wrote(pass, claimId, o.subject);
    pass.result.checks.push(...outcomes);
    // Enqueue any delayed stages declared on a claim's linked ClaimTemplate.
    if (o.version) {
      for (const claim of claims) await enqueueTemplateDelayedStages(pass, o, claim);
    }
  }

  /** The runs a pass reads. One someone asked for reads the store, which
   *  restores an archived log (plans/run-archive.md); the pass strut makes
   *  by itself when a run ends reads this disk only, so a work with old
   *  members cannot page their logs back in at every turn's end. */
  const runsFor = (explicit: boolean): RunStore => (explicit ? store : localRuns(store));

  async function runPass(key: string, runId: string, explicit: boolean, root?: string, services?: unknown): Promise<VerifyResult> {
    const pass = newPass(key, runId, explicit);
    if (services) pass.services = services;
    let events: RunEvent[];
    try {
      events = await runsFor(explicit).getRunEvents(key, runId);
    } catch (err) {
      if (!(err instanceof RunLogUnreadableError)) throw err;
      console.warn(`[verify] ${key}/${runId}: ${err.message}`);
      return { ...pass.result, skipped: "log-unreadable", reason: err.message };
    }
    const launch = events.find((e) => e.type === "run.start");
    if (!launch) return { ...pass.result, skipped: "unknown-run" };
    if (launch.origin === "verify" || key.startsWith("check:")) return { ...pass.result, skipped: "verify-origin" };
    pass.principal = launch.principal;
    pass.budgetJob = launch.budgetJob ?? launch.job;
    setBranch(pass, launch.branch);
    // A trial's run is judged by every claim its case tests, on the workflow
    // and the steps it ran as on the pages its work opened (`verifyWork`).
    if (launch.trial) pass.trial = launch.trial;
    if (hiddenRun(launch)) pass.hidden = launch;
    if (!events.some((e) => e.type === "run.end" || e.type === "run.error" || e.type === "run.cancelled")) return { ...pass.result, skipped: "unfinished" };

    // A Concept is observed by the run's WORK, never by the run alone.
    for (const o of subjectsOfRun(key, events)) if (o.subject.kind !== "concept") await verifySubject(pass, o);
    for (const w of await workPasses(key, runId, explicit, root, services)) {
      for (const s of w.subjects) if (!pass.result.subjects.some((x) => sameSubject(x, s))) pass.result.subjects.push(s);
      pass.result.checks.push(...w.checks);
      pass.result.evidence += w.evidence;
      pass.result.slots += w.slots;
      pass.result.costUsd += w.costUsd;
    }
    return pass.result;
  }

  // ── A work (src/work.ts): the Concepts it opened, judged once it is done ──

  /** The passes over the work(s) the run belongs to, each run only when the
   *  work is done: a run that was not the last of its work adds nothing. A
   *  child run asks nothing (its parent's end does), nor does a single-step
   *  or check run. No claim on any Concept: nothing is read. */
  async function workPasses(key: string, runId: string, explicit: boolean, page?: string, services?: unknown): Promise<VerifyResult[]> {
    if (key.includes(":")) return [];
    if (!(await reader.claimedSubjects("concept", { includeSealed: true })).length) return [];
    const ended: RunRef = { workflow: key, runId };
    const roots = await rootsOf(runsFor(explicit), ended);
    if (!roots) return [];
    const out: VerifyResult[] = [];
    for (const root of roots) {
      const r = await verifyWorkOnce(root, explicit, ended, page, services);
      if (r) out.push(r);
    }
    return out;
  }

  /** One pass per work at a time; an explicit one after an automatic one
   *  goes again, for its `manual` checks, and one told a `page` for that page
   *  (as `verifyRun`). */
  async function verifyWorkOnce(root: RunRef, explicit: boolean, ended: RunRef, page?: string, services?: unknown): Promise<VerifyResult | null> {
    const running = inflightWorks.get(root.runId);
    if (running) {
      const first = await running.promise.catch(() => null);
      if (!page && (!explicit || running.explicit)) return first;
    }
    const promise = verifyWork(root, explicit, ended, page, services).finally(() => {
      if (inflightWorks.get(root.runId)?.promise === promise) inflightWorks.delete(root.runId);
    });
    inflightWorks.set(root.runId, { explicit, promise });
    return promise;
  }

  /** Where a run's files are: its job's directory while it still exists, else
   *  its own retained artifacts when it left any (e.g. after a trial job closed). */
  async function filesDirOf(runId: string, job: string | undefined): Promise<string | undefined> {
    if (job) {
      const dir = jobRoot(dataDir(), job);
      if (existsSync(dir)) return dir;
    }
    const artifacts = (deps.services() as { artifacts?: ArtifactsCapability } | undefined)?.artifacts;
    if (!artifacts) return undefined;
    const files = await artifacts.list(runId).catch(() => [] as string[]);
    return files.length ? artifacts.dir(runId).catch(() => undefined) : undefined;
  }

  /**
   * The pass over one WORK, null while it is not done. The work observes
   * each Concept with claims that any of its runs opened, at the version
   * their reads returned (each run's last read, as one run always did); a
   * page the runs read at different versions is observed at none. Each
   * check reads the root run (`input`, `params`, `output` or `error`), the
   * pages the work opened (`concepts`), the root's job and files, and the
   * work (`work`); its bag carries the work for the standard judge.
   */
  async function verifyWork(root: RunRef, explicit: boolean, ended: RunRef, page?: string, services?: unknown): Promise<VerifyResult | null> {
    const members = await membersOf(dataDir(), root);
    const runs = runsFor(explicit);
    const state = await workDone({ store: runs, dataDir: dataDir(), ...(deps.isLive ? { isLive: deps.isLive } : {}) }, members, ended);
    if (!state.done) return null;
    const claimed = new Set(await reader.claimedSubjects("concept", { includeSealed: true }));
    const pass = newPass(root.workflow, root.runId, explicit);
    const folded: WorkMember[] = [];
    const reads = new Map<string, Array<{ ref?: string; version: string; treeVersion?: string }>>();
    const remoteMap = new Map<string, string>();
    let rootCheck: ObservedSubject["check"] | undefined;
    let endedAt = "";
    for (const m of members) {
      const [events, summary] = await Promise.all([runs.getRunEvents(m.workflow, m.runId), runs.getRunSummary(m.workflow, m.runId)]);
      const start = events.find((e) => e.type === "run.start");
      // A child cut off by a crash and relaunched by its parent did nothing that finished.
      if (!start || !summary || !["success", "error", "cancelled"].includes(summary.status)) continue;
      const observed = subjectsOfRun(m.workflow, events);
      const pages = observed.filter((o) => o.subject.kind === "concept");
      for (const o of pages) {
        const name = subjectName(o.subject);
        reads.set(name, [...(reads.get(name) ?? []), { ...(o.ref ? { ref: o.ref } : {}), version: o.version!, ...(o.treeVersion ? { treeVersion: o.treeVersion } : {}) }]);
      }
      for (const [k, v] of Object.entries(remoteConceptsIn(events))) remoteMap.set(k, v);
      const end = [...events].reverse().find((e) => e.type === "run.end" || e.type === "run.error" || e.type === "run.cancelled");
      if (end && end.ts > endedAt) endedAt = end.ts;
      if (m.runId === root.runId) {
        pass.principal = start.principal;
        pass.budgetJob = start.budgetJob ?? start.job;
        // The work is on its root's branch: every run it starts is (ruling 10).
        setBranch(pass, start.branch);
        if (start.trial) pass.trial = start.trial;
        if (hiddenRun(start)) pass.hidden = start;
        rootCheck = observed.find((o) => o.subject.kind === "workflow" && o.path === start.path)?.check ?? {
          runId: root.runId,
          input: start.input,
          path: start.path,
          error: { message: summary.status === "cancelled" ? "the run was cancelled" : (summary.error?.message ?? "unknown error") },
        };
      }
      const dir = await filesDirOf(m.runId, start.job);
      folded.push({ ref: m, start, summary, concepts: pages.map((o) => subjectName(o.subject)), ...(dir ? { dir } : {}) });
    }
    if (!rootCheck) return null;
    // Routing-miss coverage (Contract §2): when a trial names a target Concept
    // `root`, always observe it at its active `(version, treeVersion)` on the
    // run's side even if the solver never opened it or missed a new child Concept.
    // A sealed claim's root is in no log: the trial hands it over (`page`).
    const targetRoot = pass.trial?.root ?? page;
    if (targetRoot && claimed.has(targetRoot)) {
      const ref = await pageOf(pass, targetRoot, pass.result.branch);
      if (ref) {
        const existing = (reads.get(targetRoot) ?? []).filter((r) => r.ref === ref);
        if (!existing.length) {
          const [version, treeVersion] = await Promise.all([readConceptVersion(graph, ref), readConceptTreeVersion(graph, ref)]);
          if (version) {
            reads.set(targetRoot, [...(reads.get(targetRoot) ?? []), { ref, version, ...(treeVersion ? { treeVersion } : {}) }]);
          }
        }
      }
    }
    const remoteConcepts: Record<string, string> = {};
    for (const k of [...remoteMap.keys()].sort()) remoteConcepts[k] = remoteMap.get(k)!;
    const hasRemote = Object.keys(remoteConcepts).length > 0;
    const work = foldWork(root, folded);
    pass.services = { ...((services ?? deps.services()) as object), work: workCapability(work) };
    const rootJob = work.runs[0]?.job;
    const check = { ...rootCheck, concepts: work.concepts, ...(rootJob ? { job: rootJob } : {}), work: workSubject(work) };
    for (const [name, rs] of reads) {
      if (!claimed.has(name)) continue;
      const subject: SubjectRef = { kind: "concept", name };
      // The Concept the claims follow by name where the work ran: main's, or its
      // branch's (item d). A read of a Concept of that name elsewhere (another
      // namespace, another branch) is not it.
      const ref = await pageOf(pass, name, pass.result.branch);
      const matched = ref ? rs.filter((r) => r.ref === ref) : [];
      const versions = [...new Set(matched.map((r) => r.version))];
      if (!ref || !versions.length) continue;
      const recordedTrees = [...new Set(matched.map((r) => r.treeVersion).filter((v): v is string => !!v))];
      // The whole-tree version a tree's test, and the checks of a page with
      // pages under it, count by: what the reads recorded, else read when a
      // check is judged (`withTree`), so a turn no check judges pays nothing for it.
      const treeVersion = recordedTrees.length === 1 ? recordedTrees[0] : recordedTrees.length > 1 ? null : undefined;
      const o: ObservedSubject = {
        subject,
        version: versions[0]!,
        ...(treeVersion !== undefined ? { treeVersion } : {}),
        ...(hasRemote ? { remoteConcepts } : {}),
        ref,
        path: conceptSubjectPath(name),
        at: endedAt,
        check: { ...check, concept: name },
      };
      await verifySubject(
        pass,
        o,
        undefined,
        versions.length > 1 ? { skipped: "unknown-version", reason: `the work read this Concept at ${versions.length} versions: no one version made it` } : undefined,
      );
    }
    return pass.result;
  }

  /**
   * Verify one finished run. Idempotent per (check, run, path): `Evidence.id`
   * is deterministic and written in `create` mode, so a second pass writes
   * nothing and only runs checks that have no Evidence for that (run, path)
   * yet — exactly what "re-verify after adding a check" needs. Two passes on
   * one run are single-flighted: the second awaits the first. `root`: the page
   * a sealed claim's trial is on, which the run's log does not name
   * (src/trials.ts); it is observed whether or not the run opened it.
   */
  /** `services`: the bag its checks run with, in place of this server's — a
   *  fresh sample's, made in a throwaway strut its checks run on
   *  (specs/EVAL_SPEC.md §3), its runs kept here. */
  async function verifyRun(key: string, runId: string, opts: { explicit?: boolean; root?: string; services?: unknown } = {}): Promise<VerifyResult> {
    const explicit = opts.explicit === true;
    const running = inflight.get(runId);
    if (running) {
      const first = await running.promise;
      // `manual` checks fire only for an explicit caller, and the automatic
      // pass knows no `root` — go again for them.
      if (!opts.root && (!explicit || running.explicit)) return first;
    }
    const promise = runPass(key, runId, explicit, opts.root, opts.services).finally(() => {
      if (inflight.get(runId)?.promise === promise) inflight.delete(runId);
    });
    inflight.set(runId, { explicit, promise });
    return promise;
  }

  /**
   * Verify a JOB now (plans/job-claims.md §5): an explicit pass over the job
   * subject alone, with `runId` as the version when given — the agent's own
   * run, from `meta/verify-job` mid-turn; a run still in flight is accepted,
   * its record line exists — else the job's newest turn (`POST
   * /jobs/:id/verify`, a person). A child run's id resolves to the turn it
   * descends from. `manual` checks fire, and evidence on an already
   * verified turn APPENDS. Returns the pass and the job's ledger. Serialized
   * behind a run pass over the same turn (the automatic one writes `#0`
   * first); a second explicit job pass joins the first.
   */
  async function verifyJob(job: string, opts: { claims?: readonly string[]; runId?: string } = {}): Promise<JobVerifyResult> {
    const subject: SubjectRef = { kind: "job", id: job };
    const noop = (runId: string, key: string, skipped: VerifyResult["skipped"], claims: LedgerClaim[] = []): JobVerifyResult => ({
      key, runId, job, skipped, subjects: [], checks: [], evidence: 0, slots: 0, costUsd: 0, claims,
    });
    const runs = await deps.jobs?.runs?.(job);
    if (!runs) return noop(opts.runId ?? "", "", "unknown-job");
    let turn = opts.runId;
    for (let line = turn ? runs.find((r) => r.runId === turn) : undefined; line?.parentRunId; line = runs.find((r) => r.runId === line!.parentRunId)) turn = line.parentRunId;
    turn ??= activeTurnOf(runs) ?? undefined;
    const line = turn ? runs.find((r) => r.runId === turn) : undefined;
    if (!turn || !line) return noop(turn ?? "", "", "unknown-run", (await jobLedger(job, { known: true })) ?? []);

    const key = line.workflow;
    const prior = inflight.get(turn);
    if (prior) await prior.promise.catch(() => undefined);
    const running = inflightJobs.get(job);
    if (running) return running;
    const promise = (async (): Promise<JobVerifyResult> => {
      const pass = newPass(key, turn, true);
      pass.explicitJob = true;
      let events: RunEvent[];
      try {
        events = await store.getRunEvents(key, turn);
      } catch (err) {
        if (!(err instanceof RunLogUnreadableError)) throw err;
        console.warn(`[verify] ${key}/${turn}: ${err.message}`);
        return { ...noop(turn, key, "log-unreadable", (await jobLedger(job, { known: true })) ?? []), reason: err.message };
      }
      const launch = events.find((e) => e.type === "run.start");
      pass.principal = launch?.principal;
      pass.budgetJob = launch?.budgetJob ?? launch?.job ?? job;
      setBranch(pass, launch?.branch);
      const output = (await store.getRunSummary(key, turn))?.output ?? [...events].reverse().find((e) => e.type === "run.end")?.output;
      const path = jobSubjectPath(job);
      const o: ObservedSubject = { subject, version: turn, path, at: new Date().toISOString(), check: { runId: turn, input: undefined, path, ...(output !== undefined ? { output } : {}) } };
      await verifySubject(pass, o, opts.claims);
      const claims = (await jobLedger(job, { result: pass.result, known: true })) ?? [];
      deps.jobs?.notify?.(job, {
        kind: "verify",
        state: "done",
        runId: turn,
        detail: { evidence: pass.result.evidence, slots: pass.result.slots, claims: claims.map((c) => ({ id: c.id, status: c.status })) },
      });
      return { ...pass.result, job, claims };
    })().finally(() => {
      if (inflightJobs.get(job) === promise) inflightJobs.delete(job);
    });
    inflightJobs.set(job, promise);
    return promise;
  }

  /** A job's ledger alone (plans/job-claims.md §6) — what `GET
   *  /jobs/:id/claims`, `claims` on `GET /jobs/:id` and `job/get` carry.
   *  Null when the job is not on file (`known` skips that read). */
  async function jobLedger(job: string, opts: { result?: VerifyResult; known?: boolean } = {}): Promise<LedgerClaim[] | null> {
    if (!opts.known && !(await deps.jobs?.runs?.(job))) return null;
    return (await buildLedger(reader, [{ kind: "job", id: job }], opts.result ? { result: opts.result } : {}))[job] ?? [];
  }

  /**
   * Check an APP now (plans/journey-claims.md): an explicit pass over the app
   * at its live version — each of its claims (its journeys; `journeys` names
   * some) plays its journey in `mode`, `manual` checks included, since nothing
   * runs an app and a journey is played when someone asks. Evidence is ABOUT
   * that version and sourced to it, as a publish check's is; a second play of
   * one version APPENDS (`app:<name>#<n>`), so the newest decides. Each check
   * runs under `job` when given (a journey's frames are then that job's
   * files), billed to `principal`. A play that never reached the app writes
   * nothing and says why. Returns the pass and the app's ledger.
   */
  function verifyApp(name: string, opts: { mode?: "free" | "full"; journeys?: readonly string[]; job?: string; principal?: string } = {}): Promise<AppVerifyResult> {
    const pass = appPass(name, opts).finally(() => inflightApps.delete(pass));
    inflightApps.add(pass);
    return pass;
  }

  async function appPass(name: string, opts: { mode?: "free" | "full"; journeys?: readonly string[]; job?: string; principal?: string }): Promise<AppVerifyResult> {
    const subject: SubjectRef = { kind: "app", name };
    const mode = opts.mode ?? "free";
    const record = await workspace.getApp(name).catch(() => null);
    const pass = newPass(appSubjectPath(name), `app:${record?.hash ?? "none"}`, true);
    pass.job = opts.job;
    pass.budgetJob = opts.job;
    pass.principal = opts.principal;
    const done = async (skipped?: VerifyResult["skipped"]): Promise<AppVerifyResult> => ({
      ...pass.result,
      ...(skipped ? { skipped } : {}),
      app: name,
      ...(record ? { version: record.version } : {}),
      claims: (await buildLedger(reader, [subject], { result: pass.result }))[name] ?? [],
    });
    if (!record) return done("unknown-run");
    const version: VersionRef = { kind: "app", name, content_hash: record.hash };
    const versionRef = await reader.versionRefId(version);
    const path = appSubjectPath(name);
    const input: AppCheckSubject = { app: name, version: record.version, hash: record.hash, mode };
    for (const claim of await claimsOf(pass, subject)) {
      for (const check of await checksOf(pass, claim.id)) {
        const journey = journeyOfCheck(check);
        if (opts.journeys && (!journey || !opts.journeys.includes(journey))) continue;
        if (!pass.result.subjects.length) pass.result.subjects.push(subject);
        let lastVerify: LastVerify;
        try {
          if (!versionRef) lastVerify = { skipped: "unknown-version", reason: `${name} ${record.version} is not in the graph` };
          else if (isExternalCheck(check)) lastVerify = { skipped: "cannot-launch", reason: "an app's check is a journey: a step" };
          else {
            const ran = await runCheck(pass, claim, check, subject, input);
            if ("skipped" in ran) lastVerify = ran;
            else if (ran.normalized.kind === "cannot-run") lastVerify = { skipped: "cannot-launch", reason: ran.normalized.reason };
            else {
              const at = `${path}#${await reader.evidenceCount(claim.id, subject, { check: check.id, version: record.hash })}`;
              const written = await writeEvidenceItems({
                pass,
                baseId: evidenceId(check.id, record.hash, at),
                idForIndex: (i) => evidenceId(check.id, record.hash, `${at}[${i}]`),
                claim,
                check,
                version,
                sourceRef: versionRef,
                items: ran.normalized.items,
                paidInClosure: ran.paidInClosure,
                actualCost: ran.actualCost,
                observedAt: new Date().toISOString(),
                defaultEstimatedCostUsd: check.estimated_cost_usd,
                spendAlreadyAccounted: true,
                context: { path: at, checkVersion: ran.checkVersion, mode, ...(opts.job ? { job: opts.job } : {}), ...(ran.model ? { model: ran.model } : {}), ...(ran.checkRun ? { checkRun: ran.checkRun } : {}) },
              });
              lastVerify = written === "written" ? { ran: true } : { skipped: "unknown-version" };
            }
          }
        } catch (err) {
          lastVerify = { skipped: "cannot-launch", reason: bound(err instanceof Error ? err.message : String(err), 300) };
        }
        pass.result.checks.push({ subject, path, claimId: claim.id, checkId: check.id, lastVerify, ...(claim.sealed ? { sealed: true as const } : {}) });
      }
    }
    return done();
  }

  /**
   * Record a play of a NODE's journeys (plans/workspace-journey-claims.md):
   * what strut's web runner measured against what a package runs, each
   * journey's result written as its claim's evidence ABOUT the node (`node`,
   * `<Type>/<name>`), sourced to the run that played it, with the version
   * and the commits on that source — a Concept's shape. A journey with no
   * claim (none recorded) writes nothing, nor does a result that says
   * nothing (`notEvaluated`: it never reached the app). Nothing is run here:
   * strut records only what it played. Returns what was written and the
   * node's ledger.
   */
  function recordNodePlay(node: string, play: NodePlay): Promise<NodePlayRecorded> {
    const recording = nodePlay(node, play).finally(() => inflightApps.delete(recording));
    inflightApps.add(recording);
    return recording;
  }

  async function nodePlay(node: string, play: NodePlay): Promise<NodePlayRecorded> {
    const subject: SubjectRef = { kind: "node", name: node };
    const pass = newPass(play.key, play.runId, true);
    pass.job = play.job;
    const played = new Map(play.results.map((r) => [r.journey, r.check]));
    for (const claim of await claimsOf(pass, subject)) {
      for (const check of await checksOf(pass, claim.id)) {
        const journey = journeyOfCheck(check);
        const result = journey ? played.get(journey) : undefined;
        if (!journey || !result) continue;
        if (!pass.result.subjects.length) pass.result.subjects.push(subject);
        const path = `node:${node}/${journey}`;
        let lastVerify: LastVerify;
        try {
          if ("notEvaluated" in result) lastVerify = { skipped: "cannot-launch", reason: result.notEvaluated };
          else {
            const sourceRef = await runRefOf(pass);
            if (!sourceRef) lastVerify = { skipped: "cannot-launch", reason: `the run that played it (${play.key} ${play.runId}) is not on record` };
            else {
              const written = await writeEvidence({
                id: evidenceId(check.id, play.runId, path),
                claim,
                check,
                version: { kind: "node", name: node, content_hash: play.version },
                sourceRef,
                node: { content: bound(result.content), evidence_mode: result.asserted ? "asserted" : "observed", evidence_status: "collected", observed_at: new Date().toISOString() },
                strength: result.supports ? 1 : -1,
                context: { path, version: play.version, ...(play.commits ? { commits: play.commits } : {}), mode: play.mode, ...(play.job ? { job: play.job } : {}) },
                locator: result.locator,
              });
              if (written === "written") pass.result.evidence++;
              lastVerify = written === "written" ? { ran: true } : { skipped: "unknown-version", reason: `${node} is not in the graph` };
            }
          }
        } catch (err) {
          lastVerify = { skipped: "cannot-launch", reason: bound(err instanceof Error ? err.message : String(err), 300) };
        }
        pass.result.checks.push({ subject, path, claimId: claim.id, checkId: check.id, lastVerify, ...(claim.sealed ? { sealed: true as const } : {}) });
      }
    }
    return { ...pass.result, node, claims: (await buildLedger(reader, [subject], { result: pass.result }))[node] ?? [] };
  }

  /**
   * Verify a package-owned NODE now (Contract §5): run every executable check
   * on the node's active claims (optionally narrowed by `opts.claims`),
   * passing `{ ...opts.input, node, version, runId }` as the check's input.
   * Evidence is written `ABOUT` the node with `SourceContext.version = version`
   * and `HAS_SOURCE → StrutRun` of the verifying run, matching `recordNodePlay`'s
   * exact graph shape. Returns the pass result and the node's ledger.
   */
  function verifyNode(node: string, opts: NodeVerifyOptions): Promise<NodeVerifyResult> {
    const pass = nodePass(node, opts).finally(() => inflightApps.delete(pass));
    inflightApps.add(pass);
    return pass;
  }

  async function nodePass(node: string, opts: NodeVerifyOptions): Promise<NodeVerifyResult> {
    if (!nodeOfSubject(node)) {
      throw new Error(`a node is named <Type>/<name> of a package's type, not "${node}"`);
    }
    const subject: SubjectRef = { kind: "node", name: node };
    // A verify no run surrounds (a person's, at the HTTP door) is kept as a
    // run of its own, so its evidence names a run that is on record.
    const own = !opts.key || !opts.runId;
    const key = own ? NODE_VERIFY_RUN_KEY : opts.key!;
    const runId = own ? generateRunId() : opts.runId!;
    const startedAt = new Date().toISOString();
    const runInput = { node, version: opts.version, input: opts.input, ...(opts.claims ? { claims: opts.claims } : {}) };
    if (own) {
      await store.append(key, runId, { ts: startedAt, runId, path: key, type: "run.start", input: runInput, ...(opts.principal ? { principal: opts.principal } : {}) } as RunEvent);
    }
    const pass = newPass(key, runId, opts.explicit ?? true);
    pass.job = opts.job;
    pass.budgetJob = opts.budgetJob ?? opts.job;
    pass.principal = opts.principal;
    pass.nodeInput = { ...opts.input, node, version: opts.version, runId };
    let result: NodeVerifyResult | undefined;
    try {
      const known = !!(await reader.subjectRefId(subject));
      if (known) {
        const path = `node:${node}`;
        await verifySubject(pass, { subject, version: opts.version, path, at: startedAt, check: { input: opts.input, runId, path } }, opts.claims);
      }
      result = {
        ...pass.result,
        ...(known ? {} : { skipped: "unknown-node" as const, reason: `${node} is not in the graph` }),
        node,
        version: opts.version,
        claims: (await buildLedger(reader, [subject], { result: pass.result, ...(opts.includeSealed ? { includeSealed: true } : {}) }))[node] ?? [],
      };
      return result;
    } finally {
      if (own) {
        const ts = new Date().toISOString();
        const output = result ? (({ claims: _ledger, ...rest }) => withoutSealed(rest))(result) : undefined;
        await store.append(key, runId, { ts, runId, path: key, type: "run.end", ...(output ? { output } : {}) } as RunEvent);
        await store.finalize(key, runId, {
          runId,
          workflow: key,
          startedAt,
          finishedAt: ts,
          durationMs: Date.parse(ts) - Date.parse(startedAt),
          status: result ? "success" : "error",
          input: runInput,
          ...(opts.principal ? { principal: opts.principal } : {}),
        } as RunSummary);
      }
    }
  }

  /** A node's ledger alone: its claims (its journeys) and their status. */
  async function nodeLedger(node: string, opts: { includeSealed?: boolean } = {}): Promise<LedgerClaim[]> {
    return (await buildLedger(reader, [{ kind: "node", name: node }], opts))[node] ?? [];
  }

  /** An app's ledger alone: its claims (its journeys) and their status on
   *  the live version — what the app's claims card reads. */
  async function appLedger(name: string): Promise<LedgerClaim[]> {
    return (await buildLedger(reader, [{ kind: "app", name }]))[name] ?? [];
  }

  /** The trigger: a DETACHED pass — `run_workflow` / `run_step` return
   *  exactly when they did before and never wait for it. */
  function schedule(key: string, runId: string): void {
    if (closed) return;
    const pass: Promise<void> = new Promise<void>((next) => setImmediate(next))
      .then(() => verifyRun(key, runId))
      .catch((err): VerifyResult => {
        console.error(`[verify] pass over ${key}/${runId} failed:`, err);
        return { key, runId, skipped: "unknown-run", subjects: [], checks: [], evidence: 0, slots: 0, costUsd: 0 };
      })
      .then((r) => deps.onSettled?.(r))
      .finally(() => detached.delete(pass));
    detached.add(pass);
  }

  /** Start no more passes, and wait for every one in flight (a detached one,
   *  a person's, a job's, a work's): `strut.close()` calls it first, so a
   *  closed strut leaves no check running and no Evidence still to write. A
   *  pass that outlived its strut was still writing when the next test wiped
   *  the graph, and the wipe deadlocked (dream.test.ts in CI, 2026-12-05). */
  async function close(): Promise<void> {
    closed = true;
    const running = (): Promise<unknown>[] => [
      ...detached,
      ...[...inflight.values(), ...inflightWorks.values()].map((p) => p.promise),
      ...inflightJobs.values(),
      ...inflightApps,
      ...(inflightDelayed ? [inflightDelayed] : []),
    ];
    for (let left = running(); left.length; left = running()) await Promise.allSettled(left);
  }

  /**
   * `run_when: publish` checks, over the new version's source. There is no
   * run: the Evidence is ABOUT the new version and its source IS that
   * version node. (Lints: "no step reads process.env directly".)
   */
  async function verifyPublish(subject: SubjectRef): Promise<VerifyResult> {
    const hash = await reader.activeVersion(subject);
    const name = subjectName(subject);
    const pass = newPass(`publish:${name}`, `publish:${hash ?? "none"}`, true);
    const claims = await claimsOf(pass, subject);
    if (!hash || claims.length === 0) return pass.result;
    const version: VersionRef = { kind: subject.kind, name, content_hash: hash };
    const versionRef = await reader.versionRefId(version);
    let input: PublishCheckSubject | null = null;
    for (const claim of claims) {
      for (const check of await checksOf(pass, claim.id)) {
        if (check.run_when !== "publish" || isExternalCheck(check)) continue;
        if (!pass.result.subjects.length) pass.result.subjects.push(subject);
        const id = evidenceId(check.id, pass.runId, "publish");
        let lastVerify: LastVerify;
        try {
          if (!versionRef) lastVerify = { skipped: "unknown-version" };
          else if (typeof check.collect_delay_hours === "number" && check.collect_delay_hours > 0) {
            lastVerify = await scheduleDelayedStage({
              pass,
              claim,
              check,
              subject,
              version: hash,
              baseAtIso: new Date().toISOString(),
              sourceRef: versionRef,
              stage: {
                stage: check.id,
                evidence_kind: (check.evidence_kind as EvidenceKind | undefined) ?? "delayed_derived",
                trigger: "delayed",
                delay_hours: check.collect_delay_hours,
                ...(typeof check.observation_window_hours === "number" && check.observation_window_hours > 0 ? { window_hours: check.observation_window_hours } : {}),
                estimated_cost_usd: typeof check.estimated_cost_usd === "number" && check.estimated_cost_usd >= 0 ? check.estimated_cost_usd : 0,
                reliability_error_bar: typeof check.reliability_error_bar === "number" && check.reliability_error_bar >= 0 && check.reliability_error_bar <= 1 ? check.reliability_error_bar : 0,
              },
              baseContext: { path: "publish" },
            });
          } else if ((await reader.evidenceStatus(claim.id, subject, id, { includeSealed: true })) !== null) lastVerify = { ran: true };
          else {
            input ??= subject.kind === "step"
              ? { source: (await workspace.getStepSource(subject.type))?.code ?? "" }
              : { yaml: await workspace.getWorkflowSource(name, (await workspace.getWorkflowMetadata(name))?.active ?? "") };
            const ran = await runCheck(pass, claim, check, subject, input);
            if ("skipped" in ran) lastVerify = ran;
            else if (ran.normalized.kind === "cannot-run") lastVerify = { skipped: "cannot-launch", reason: ran.normalized.reason };
            else {
              const written = await writeEvidenceItems({
                pass,
                baseId: id,
                idForIndex: (i) => evidenceId(check.id, pass.runId, `publish[${i}]`),
                claim,
                check,
                version,
                sourceRef: versionRef,
                items: ran.normalized.items,
                paidInClosure: ran.paidInClosure,
                actualCost: ran.actualCost,
                observedAt: new Date().toISOString(),
                defaultEstimatedCostUsd: check.estimated_cost_usd,
                spendAlreadyAccounted: true,
                context: { path: "publish", checkVersion: ran.checkVersion, ...(ran.model ? { model: ran.model } : {}), ...(ran.checkRun ? { checkRun: ran.checkRun } : {}) },
              });
              lastVerify = written === "written" ? { ran: true } : { skipped: "unknown-version" };
            }
          }
        } catch (err) {
          lastVerify = { skipped: "cannot-launch", reason: bound(err instanceof Error ? err.message : String(err), 300) };
        }
        pass.result.checks.push({ subject, path: "publish", claimId: claim.id, checkId: check.id, lastVerify, ...(claim.sealed ? { sealed: true as const } : {}) });
      }
    }
    return pass.result;
  }

  /**
   * Someone's own observation (`add_evidence`): `asserted`, sourced to the
   * run, with NO `PRODUCED_BY` — no check produced it. When an open slot
   * exists for (claim, run) — or `slot` names one — it FILLS that slot
   * instead of writing a second node: the same node becomes `collected`,
   * its edge gets a strength, and `by` is recorded on the source.
   */
  async function addEvidence(input: AddEvidenceInput): Promise<{ ok: true; evidence: string; filled: boolean; subject: SubjectRef } | { error: string }> {
    const content = input.content?.trim();
    if (!content) return { error: "content is empty — say WHAT you observed, and with which tool" };
    const includeSealed = input.includeSealed === true;
    const claim = await reader.getClaim(input.claim, { includeSealed });
    if (!claim) return { error: `claim "${input.claim}" not found` };
    if (claim.belief_valid_to !== undefined) return { error: `claim "${input.claim}" is retired or superseded — list_claims shows the active ones` };
    // A job subject (plans/job-claims.md §7): the run is one of the job's
    // turns, found on its record; `job` also narrows the subject.
    let name = input.name;
    let subject = input.subject;
    if (input.job) {
      const line = (await deps.jobs?.runs?.(input.job))?.find((r) => r.runId === input.runId);
      if (!line) return { error: `run ${input.runId} does not carry job "${input.job}" — cite one of the job's turns` };
      name ??= line.workflow;
      subject ??= { kind: "job", id: input.job };
    }
    if (!name) return { error: "name (the run's workflow, or `step:<type>`) or job is required" };
    let events: RunEvent[];
    try {
      events = await store.getRunEvents(name, input.runId);
    } catch (err) {
      if (!(err instanceof RunLogUnreadableError)) throw err;
      return { error: `run ${input.runId} of "${name}": ${err.message}` };
    }
    if (events.length === 0) return { error: `run ${input.runId} of "${name}" not found` };
    const launch = events.find((e) => e.type === "run.start");
    if (launch?.origin === "verify") return { error: "that is a check run — cite the run it verified" };
    if (input.job && launch?.job !== input.job) return { error: `run ${input.runId} does not carry job "${input.job}"` };

    const about = (await reader.subjectsOf(claim.id, { includeSealed })).map((s) => s.subject);
    // The run's branch: a person's word about a run on a branch is that
    // branch's evidence, like every other (item d).
    const pass = newPass(name, input.runId, true);
    setBranch(pass, launch?.branch);
    const observed: ObservedSubject[] = [];
    for (const o of subjectsOfRun(name, events)) {
      if (o.version && about.some((s) => sameSubject(s, o.subject)) && (!subject || sameSubject(subject, o.subject)) && (await ours(pass, o, pass.result.branch))) observed.push(o);
    }
    const distinct = [...new Map(observed.map((o) => [subjectKey(o.subject), o])).values()];
    if (distinct.length === 0) {
      return { error: `run ${input.runId} did not execute a subject of this claim with a recorded version (${about.map(subjectKey).join(", ") || "no subjects"}) — evidence must be about a version that actually ran` };
    }
    if (distinct.length > 1) return { error: `that run executed several of this claim's subjects (${distinct.map((o) => subjectKey(o.subject)).join(", ")}) — pass \`subject\`` };
    const o = distinct[0]!;
    const mode: EvidenceMode = input.mode ?? "asserted";
    const strength = input.supports ? 1 : -1;
    const now = new Date().toISOString();

    const slot = await reader.openSlotOf(claim.id, o.subject, input.slot ? { id: input.slot } : { runId: input.runId }, { includeSealed });
    if (input.slot && !slot) return { error: `"${input.slot}" is not an open slot on this claim` };
    if (slot) {
      await graph.nodes.update(slot.ref_id, { set: { content: bound(content), evidence_status: "collected", evidence_mode: mode, observed_at: now } });
      await graph.edges.update({ ref_id: slot.edge_ref_id! }, { set: { strength } });
      if (slot.source) {
        await graph.edges.update(
          { edge: CLAIM_EDGES.HAS_SOURCE, source_ref_id: slot.ref_id, target_ref_id: slot.source.ref_id },
          { set: { context: JSON.stringify({ ...(slot.source.context ?? {}), by: input.by }) } },
        );
      }
      return { ok: true, evidence: slot.id, filled: true, subject: o.subject };
    }

    const sourceRef = await runRef(graph, store, name, input.runId);
    if (!sourceRef) return { error: `run ${input.runId} could not be projected into the graph` };
    const id = newEpistemicId();
    const written = await writeEvidence({
      id,
      claim,
      version: { kind: o.subject.kind, name: subjectName(o.subject), content_hash: o.version! },
      sourceRef,
      node: { content: bound(content), evidence_mode: mode, evidence_status: "collected", observed_at: now },
      strength,
      context: { ...contextOf(o, pass.result.branch), by: input.by },
    });
    if (written !== "written") return { error: `the version that run executed (${o.version}) is not in the graph` };
    return { ok: true, evidence: id, filled: false, subject: o.subject };
  }

  /**
   * What keeping this subject's claims true has cost, all time: every kept
   * (paid) check run of the checks on its claims, retired ones included,
   * that verified this subject — read off each check's tally
   * (src/check-spend.ts), never its runs. Read on every `GET /claims`, so a
   * check with no tally yet is recounted OFF the request, and counts from
   * the next read on. Cost is a constraint, not telemetry (EVOLVE_SPEC §7):
   * the builder, a person and the evolve loop all read the same number.
   */
  async function costOf(subject: SubjectRef): Promise<number> {
    const k = subjectKey(subject);
    let total = 0;
    for (const claim of await reader.claimsFor(subject, { includeRetired: true, includeSealed: true })) {
      for (const check of await reader.checksFor(claim.id, { includeRetired: true, includeSealed: true })) {
        if (!check.step_type) continue; // an external check runs nothing
        const spend = await readSpend(dataDir(), check.id);
        if (spend) total += spend[k]?.usd ?? 0;
        else void withSpend(check.id, () => tallyOf(check.id)).catch((err) => console.error(`[verify] check ${check.id}: its spend could not be recounted:`, err));
      }
    }
    return total;
  }

  /**
   * Sweep due delayed-stage planned `Evidence` nodes (`observed_at <= now`)
   * whose Claim is still active (`plans/claim-templates.md` §8).
   *
   * Restart-safe: all due timestamps and stage metadata live on the planned
   * `Evidence` node in the graph. For each due node:
   *  1. Re-evaluates `evaluateImpactGate` against the claim's current spend.
   *  2. If gated out, retires the planned node with the gate reason so it never
   *     re-fires.
   *  3. Otherwise runs the delayed Check (or linked ClaimTemplate collector
   *     workflow) and records all returned `evidence[]` items as `collected`,
   *     closing the planned slot in place.
   */
  function runDueDelayedChecks(opts: { now?: number; limit?: number } = {}): Promise<DelayedSweepResult> {
    if (inflightDelayed) return inflightDelayed;
    const p = sweepDelayed(opts).finally(() => {
      if (inflightDelayed === p) inflightDelayed = null;
    });
    inflightDelayed = p;
    return p;
  }

  async function sweepDelayed(opts: { now?: number; limit?: number }): Promise<DelayedSweepResult> {
    const nowMs = opts.now ?? Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const nowIso = new Date(nowMs).toISOString();
    const result: DelayedSweepResult = { due: 0, collected: 0, skipped: 0, cannotRun: 0, costUsd: 0, items: [] };
    const due = await reader.dueDelayedEvidence(nowSec, { limit: opts.limit, includeSealed: true });
    result.due = due.length;
    if (due.length === 0) return result;

    const pass = newPass("delayed-sweep", `delayed:${nowSec}`, true);
    const registry = await registryOf(pass);

    for (const row of due) {
      const meta = row.evidence.source?.context?.delayedStage;
      if (!meta) continue;
      const subject = subjectOf(meta.subject.kind, meta.subject.name);
      const tpl = await templateOf(pass, row.claim.id);
      const estCost = meta.estimatedCostUsd ?? row.check?.estimated_cost_usd;
      const gate = await checkImpactGate(
        pass,
        row.claim,
        { estimated_cost_usd: estCost, min_impact_usd: meta.minImpactUsd },
        (estCost ?? 0) > 0,
      );
      if (!gate.allowed) {
        const desc = bound(`${row.evidence.description ?? `Delayed stage "${meta.stage}"`}\n\n[skipped: ${gate.reason}]`);
        await graph.nodes.update(row.evidence.ref_id, { set: { description: desc } }).catch(() => {});
        await graph.nodes.retirePlannedEvidence(row.evidence.ref_id, row.claim.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {});
        result.skipped++;
        result.items.push({ evidenceId: row.evidence.id, claimId: row.claim.id, stage: meta.stage, status: "skipped", reason: gate.reason });
        continue;
      }

      let normalized: NormalizedCollectorOutput;
      let paidInClosure = false;
      let actualCost = 0;
      let checkVersion: string | undefined;
      let checkRun: string | undefined;

      try {
        if (row.check && row.check.step_type) {
          const checkInput = {
            windowStart: meta.windowStart,
            windowEnd: meta.windowEnd,
            dueAt: meta.dueAt,
            stage: meta.stage,
            budgetRemainingUsd: gate.budgetRemainingUsd,
            version: meta.version,
            subject: { kind: meta.subject.kind, name: meta.subject.name, version: meta.version },
            claim: { id: row.claim.id, text: row.claim.claim_text },
            ...(meta.workflowInput ?? {}),
          } as unknown as RunCheckSubject;
          const ran = await runCheck(pass, row.claim, row.check, subject, checkInput);
          if ("skipped" in ran) {
            if (ran.skipped === "budget" || ran.skipped === "denied") {
              const reason = ran.reason ?? ran.skipped;
              const desc = bound(`${row.evidence.description ?? `Delayed stage "${meta.stage}"`}\n\n[skipped: ${reason}]`);
              await graph.nodes.update(row.evidence.ref_id, { set: { description: desc } }).catch(() => {});
              await graph.nodes.retirePlannedEvidence(row.evidence.ref_id, row.claim.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {});
              result.skipped++;
              result.items.push({ evidenceId: row.evidence.id, claimId: row.claim.id, stage: meta.stage, status: "skipped", reason });
            } else {
              result.cannotRun++;
              result.items.push({ evidenceId: row.evidence.id, claimId: row.claim.id, stage: meta.stage, status: "cannot-run", reason: ran.reason ?? ran.skipped });
            }
            continue;
          }
          normalized = ran.normalized;
          paidInClosure = ran.paidInClosure;
          actualCost = ran.actualCost;
          checkVersion = ran.checkVersion;
          checkRun = ran.checkRun;
        } else {
          const workflowName = meta.workflow ?? tpl?.workflow;
          if (!workflowName) {
            result.cannotRun++;
            result.items.push({ evidenceId: row.evidence.id, claimId: row.claim.id, stage: meta.stage, status: "cannot-run", reason: "no check or collector workflow configured for delayed stage" });
            continue;
          }
          const collectorInput: CollectorWorkflowInput = {
            claim: {
              id: row.claim.id,
              text: row.claim.claim_text,
              ...(row.claim.claim_type ? { claim_type: row.claim.claim_type as ClaimType } : {}),
              ...(gate.aggregateDownsideUsd !== null ? { impact_total_usd: gate.aggregateDownsideUsd } : {}),
              ...(row.claim.impact_tier ? { impact_tier: row.claim.impact_tier as ImpactTier } : {}),
              ...(gate.evidenceBudgetUsd !== null ? { evidence_budget_usd: gate.evidenceBudgetUsd } : {}),
            },
            subject: {
              kind: meta.subject.kind,
              name: meta.subject.name,
              version: meta.version,
            },
            stage: {
              stage: meta.stage,
              evidence_kind: (meta.evidenceKind as EvidenceKind | undefined) ?? "delayed_derived",
              trigger: "delayed",
              delay_hours: meta.delayHours ?? 0,
              ...(meta.windowHours !== undefined ? { window_hours: meta.windowHours } : {}),
              estimated_cost_usd: meta.estimatedCostUsd ?? 0,
              reliability_error_bar: meta.reliabilityErrorBar ?? 0,
            },
            budgetRemainingUsd: gate.budgetRemainingUsd,
            context: {
              windowStart: meta.windowStart,
              windowEnd: meta.windowEnd,
              ...(meta.workflowInput ?? {}),
            },
          };
          const config = { workflow: workflowName, input: collectorInput };
          const closure = await flowClosure({ steps: [{ id: "check", type: "subflow", config }] }, workspace);
          paidInClosure = !closure.resolvable || PAID_STEP_TYPES.some((t) => closureIncludes(closure, t));
          const run = await runSingleStep("subflow", registry, deps.services(), {
            config,
            input: collectorInput,
            workspace,
            origin: "verify",
            verify: { checkId: `stage:${meta.stage}`, subject: subjectKey(subject), sourceRunId: pass.runId },
          });
          normalized = normalizeCollectorOutput("subflow", run);
          actualCost = reportedCost(run.events);
          if (actualCost > 0) {
            await persistRunUnder(store, checkRunKey(`stage:${meta.stage}`), run);
            checkRun = run.runId;
          }
          const hash = await workspace.getWorkflowHash(workflowName).catch(() => null);
          checkVersion = `${workflowName}@${hash ?? "unknown"}`;
        }
      } catch (err) {
        result.cannotRun++;
        result.items.push({ evidenceId: row.evidence.id, claimId: row.claim.id, stage: meta.stage, status: "cannot-run", reason: bound(err instanceof Error ? err.message : String(err), 300) });
        continue;
      }

      if (normalized.kind === "cannot-run") {
        result.cannotRun++;
        result.items.push({ evidenceId: row.evidence.id, claimId: row.claim.id, stage: meta.stage, status: "cannot-run", reason: normalized.reason });
        continue;
      }

      const items = normalized.items;
      const multi = items.length > 1;
      const perItemFallbackCost =
        actualCost > 0
          ? actualCost / items.length
          : typeof estCost === "number" && Number.isFinite(estCost) && estCost >= 0
            ? estCost / items.length
            : undefined;
      const defaultKind = meta.evidenceKind ?? row.check?.evidence_kind ?? "delayed_derived";
      const defaultCi = meta.reliabilityErrorBar ?? row.check?.reliability_error_bar;

      // Fill the planned Evidence slot in place for items[0].
      const first = evidenceNodeFields(items[0]!, {
        paidInClosure,
        observedAt: nowIso,
        defaultEvidenceKind: defaultKind,
        fallbackCostUsd: perItemFallbackCost,
        defaultConfidenceInterval: defaultCi,
      });
      await graph.nodes.update(row.evidence.ref_id, { set: first.node });
      if (row.evidence.edge_ref_id) {
        await graph.edges.update({ ref_id: row.evidence.edge_ref_id }, { set: { strength: items[0]!.supports ? 1 : -1 } });
      }
      const nextContext: SourceContext = {
        ...(row.evidence.source?.context ?? {}),
        collectedAt: nowIso,
        ...(checkVersion ? { checkVersion } : {}),
        ...(checkRun ? { checkRun } : {}),
        ...(multi ? { batch: row.evidence.id } : {}),
        ...(typeof items[0]!.locator?.path === "string" ? { file: items[0]!.locator.path } : {}),
      };
      if (row.evidence.source) {
        await graph.edges.update(
          { edge: CLAIM_EDGES.HAS_SOURCE, source_ref_id: row.evidence.ref_id, target_ref_id: row.evidence.source.ref_id },
          {
            set: {
              context: JSON.stringify(nextContext),
              ...(typeof items[0]!.locator?.url === "string" ? { post_url: items[0]!.locator.url } : {}),
            },
          },
        );
      }

      let totalRecordedCost = first.costUsd;
      // Write any additional items[1..N-1] from multi-evidence collector output.
      if (multi && row.evidence.source) {
        const version: VersionRef = row.evidence.about ?? { kind: meta.subject.kind, name: meta.subject.name, content_hash: meta.version };
        for (let i = 1; i < items.length; i++) {
          const item = items[i]!;
          const extra = evidenceNodeFields(item, {
            paidInClosure,
            observedAt: nowIso,
            defaultEvidenceKind: defaultKind,
            fallbackCostUsd: perItemFallbackCost,
            defaultConfidenceInterval: defaultCi,
          });
          await writeEvidence({
            id: `${row.evidence.id}i${i}`,
            claim: row.claim,
            check: row.check ?? undefined,
            version,
            sourceRef: row.evidence.source.ref_id,
            node: extra.node,
            strength: item.supports ? 1 : -1,
            context: nextContext,
            locator: item.locator,
          });
          totalRecordedCost += extra.costUsd;
        }
      }

      if (totalRecordedCost > 0) await recordClaimSpend(pass, row.claim.id, totalRecordedCost);
      const itemCost = Math.max(actualCost, totalRecordedCost);
      result.costUsd += itemCost;
      result.collected++;
      result.items.push({
        evidenceId: row.evidence.id,
        claimId: row.claim.id,
        stage: meta.stage,
        status: "collected",
        evidenceCount: items.length,
        costUsd: itemCost,
      });
    }

    return result;
  }

  /** The ledger a settled pass produced: computed statuses + per-check lastVerify. */
  const ledger = (result: VerifyResult): Promise<Ledger> => buildLedger(reader, result.subjects, { result, ...(result.branch ? { branch: result.branch } : {}) });
  /** The contract of what a launch can execute, every runnable check `pending`. */
  const pendingLedger = (subjects: readonly SubjectRef[]): Promise<Ledger> => buildLedger(reader, subjects, { pending: true });

  return { reader, verifyRun, verifyJob, jobLedger, verifyApp, appLedger, recordNodePlay, verifyNode, nodeLedger, verifyPublish, addEvidence, runDueDelayedChecks, schedule, close, ledger, pendingLedger, costOf };
}

/** `step:<type>` for a step subject's kept runs; the workflow name otherwise. */
export function runKeySubject(key: string): SubjectRef {
  const type = stepTypeOfRunKey(key);
  return type ? { kind: "step", type } : { kind: "workflow", name: key };
}
