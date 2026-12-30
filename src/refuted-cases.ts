/**
 * AUTOMATIC TIME-CUT TEST CASES FROM REFUTED EVIDENCE:
 * scans open, non-sealed refuted `Evidence` via Strut's typed `ClaimsReader`
 * (never raw Cypher, always `includeSealed: false`), resolves the failing job
 * behind each refuted verdict, builds a read-only time-cut `Case` via
 * `caseFromJob` (`src/job-case.ts`), deduplicates by canonical
 * `(workflow, input, params, cut)` hash (`testCaseId`), prioritizes the newest
 * and most diverse failures under a per-claim cap, and links each `TestCase`
 * via `TESTS` to its `Claim`.
 *
 * Read-only replay safety:
 * - Every generated `TestCase` carries `cut` (the failing job's start ISO
 *   timestamp) plus `read` / `pages`, so replaying it through `trials` or
 *   `runWorkflow(..., { trial: { cut, ... } })` holds the graph (`withCut`),
 *   jobs (`jobsAsOf`), runs (`runsAsOf`), conversations (`conversationsAsOf`),
 *   and publish doors (`doorsAsOf`) strictly to the cut with zero live writes.
 * - `RefutedCasesDeps.graph` exposes ONLY `nodes` and `edges` (never `query`),
 *   so all graph reads are structurally forced through `ClaimsReader` with
 *   `includeSealed: false`.
 */
import { caseSchema, type Case } from "./claims-schemas.js";
import type { RunEvent } from "./core.js";
import type { GraphBackend } from "./graph/backend.js";
import {
  CLAIM_EDGES,
  TESTCASE_TYPE,
  canonicalParams,
  testCaseId,
  type ClaimRow,
  type ClaimsReader,
  type EvidenceRow,
  type SubjectRef,
  type TestCaseRow,
} from "./graph/claims.js";
import { caseFromJob } from "./job-case.js";
import { isTrialJob } from "./jobs.js";
import type { RunStore } from "./store.js";

/** Subject kinds whose Claims are tested by `TestCase` runs (matching `caseRefusal` in `src/trials.ts`). */
export const TESTABLE_SUBJECT_KINDS = ["concept", "workflow", "step"] as const;
export type TestableSubjectKind = (typeof TESTABLE_SUBJECT_KINDS)[number];
export type TestableSubjectRef = Extract<SubjectRef, { kind: TestableSubjectKind }>;

/** Default cap on active `TestCase` nodes kept per Claim (aligned with `CASES_MAX`). */
export const DEFAULT_MAX_CASES_PER_CLAIM = 20;

export interface RefutedCasesDeps {
  /** Write surface ONLY (`nodes` + `edges`) — reads go strictly through `reader`. */
  graph: Pick<GraphBackend, "nodes" | "edges">;
  reader: Pick<
    ClaimsReader,
    "claimedSubjects" | "claimsFor" | "getClaim" | "subjectsOf" | "checksFor" | "evidenceFor" | "testCasesFor"
  >;
  dataDir: string;
  store: Pick<RunStore, "getRunEvents"> & Partial<Pick<RunStore, "getRunStart">>;
  /** Optional workflow existence check; jobs targeting missing workflows are skipped. */
  hasWorkflow?: (name: string) => boolean | Promise<boolean>;
  /** Optional params narrowing validator; jobs whose params fail validation are skipped. */
  validateParams?: (workflow: string, params: Record<string, unknown>) => Promise<string | null>;
}

export interface GenerateRefutedCasesOptions {
  /** Only inspect this Claim id (non-sealed only). */
  claim?: string;
  /** Only inspect Claims about this subject (`concept | workflow | step`). */
  subject?: TestableSubjectRef;
  /** Subject kinds to scan when neither `claim` nor `subject` is given (default: all three). */
  kinds?: readonly TestableSubjectKind[];
  /** Optional filter: only generate cases from refuted Evidence sourced to these job ids. */
  jobs?: readonly string[];
  /** Only inspect refuted Evidence observed at or after this time (ISO string or epoch ms). */
  since?: string | number;
  /** Cap on active `TestCase`s kept per Claim (default `DEFAULT_MAX_CASES_PER_CLAIM`). */
  maxCasesPerClaim?: number;
  /** Compute additions, deduplications, and evictions without writing to the graph. */
  dryRun?: boolean;
}

export interface SkippedFailure {
  claimId: string;
  evidenceId?: string;
  job?: string;
  reason: string;
}

export interface ClaimCaseGenerationResult {
  claimId: string;
  /** Newly created/linked `TestCase` ids. */
  added: string[];
  /** Candidate `TestCase` ids already linked to this Claim or duplicated within the pass. */
  deduplicated: string[];
  /** Previously linked time-cut `TestCase` ids unlinked from this Claim due to cap prioritization. */
  evicted: string[];
  /** Candidate failures skipped for missing or non-deterministic replay context. */
  skipped: SkippedFailure[];
  /** Active `TestCase` ids on this Claim after the pass. */
  active: string[];
}

export interface GenerateRefutedCasesResult {
  claimsScanned: number;
  added: number;
  deduplicated: number;
  evicted: number;
  skipped: SkippedFailure[];
  claims: ClaimCaseGenerationResult[];
  dryRun: boolean;
}

export interface CandidateCase {
  id: string;
  case: Case;
  /** Epoch ms for recency ordering (newest first). */
  observedAtMs: number;
  checkId?: string;
  reason?: string;
  job: string;
  evidenceId: string;
}

export interface PrioritizedSelection {
  toAdd: CandidateCase[];
  toEvict: TestCaseRow[];
  deduplicated: string[];
  active: string[];
}

/** Canonical `TestCase` id from `(workflow, input, params, cut, start, person)`. */
export function canonicalCaseId(c: Case): string {
  return testCaseId(c.workflow, c.input, c.params, c.cut, c.start, c.person);
}

/** Whether an `EvidenceRow` is an open, main-line, non-trial refuted verdict eligible for TestCase generation. */
export function isOpenRefutedEvidence(
  e: EvidenceRow,
  activeCheckIds?: ReadonlySet<string>,
  sinceMs?: number,
): boolean {
  if (e.evidence_status !== "collected") return false;
  if (typeof e.strength !== "number" || e.strength >= 0) return false;
  // Never learn from branch trials or trial replays — only live main runs.
  if (e.source?.context?.branch) return false;
  if (e.source?.context?.trial === true) return false;
  // If the evidence came from a check, require that check to still be active.
  if (activeCheckIds && e.check_id && !activeCheckIds.has(e.check_id)) return false;
  if (sinceMs !== undefined) {
    const atMs = evidenceTimeMs(e);
    if (atMs < sinceMs) return false;
  }
  return true;
}

/** Epoch ms when an `EvidenceRow` was observed (falling back to `created_at`). */
export function evidenceTimeMs(e: Pick<EvidenceRow, "observed_at" | "created_at">): number {
  if (typeof e.observed_at === "number" && Number.isFinite(e.observed_at)) return e.observed_at * 1000;
  if (typeof e.created_at === "number" && Number.isFinite(e.created_at)) return e.created_at;
  return 0;
}

/** Normalize a short text snippet for failure-mode bucketing (collapse whitespace, hex/UUIDs, and numbers). */
function normalizeBucketText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "#")
    .replace(/\b[0-9a-f]{12,}\b/g, "#")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

/** Deterministic failure-mode bucket used to preserve diverse failures under a per-claim cap. */
export function diversityBucket(c: Pick<Case, "workflow" | "input">, meta?: { checkId?: string; reason?: string }): string {
  const kind = typeof c.input["kind"] === "string" ? c.input["kind"].trim().toLowerCase() : "";
  const prompt = typeof c.input["prompt"] === "string" ? c.input["prompt"] : "";
  const sig = normalizeBucketText(meta?.reason?.trim() ? meta.reason : prompt);
  return `${meta?.checkId ?? ""}::${c.workflow}::${kind}::${sig}`;
}

/**
 * Cap and prioritize active `TestCase`s for one Claim:
 * 1. Hand-authored static cases (those without `cut`) are always preserved first up to `maxCases`.
 * 2. Remaining slots are filled from `[existingTimeCut, ...newCandidates]` using round-robin
 *    across failure-mode diversity buckets (newest bucket first, newest case first within each bucket),
 *    so repeated failures of one kind cannot crowd out other distinct failure modes.
 */
export function prioritizeCases(
  existing: readonly TestCaseRow[],
  candidates: readonly CandidateCase[],
  maxCases: number = DEFAULT_MAX_CASES_PER_CLAIM,
): PrioritizedSelection {
  const cap = Math.max(0, Math.floor(maxCases));
  const staticCases = existing.filter((t) => !t.cut);
  const existingCut = existing.filter((t) => !!t.cut);
  const existingById = new Map(existing.map((t) => [t.id, t]));

  // Deduplicate incoming candidates by canonical id (keeping the newest observation per id).
  const uniqueCandidates = new Map<string, CandidateCase>();
  const deduplicatedSet = new Set<string>();
  for (const cand of candidates) {
    if (existingById.has(cand.id)) {
      deduplicatedSet.add(cand.id);
      continue;
    }
    const prev = uniqueCandidates.get(cand.id);
    if (prev) {
      deduplicatedSet.add(cand.id);
      if (cand.observedAtMs > prev.observedAtMs) uniqueCandidates.set(cand.id, cand);
    } else {
      uniqueCandidates.set(cand.id, cand);
    }
  }

  const remaining = Math.max(0, cap - staticCases.length);
  type PoolItem = {
    id: string;
    ts: number;
    bucket: string;
    candidate?: CandidateCase;
    existing?: TestCaseRow;
  };

  const pool: PoolItem[] = [
    ...existingCut.map((t) => {
      const cutMs = t.cut ? Date.parse(t.cut) : NaN;
      const ts = Number.isFinite(cutMs) ? Math.max(cutMs, t.created_at) : t.created_at;
      return { id: t.id, ts, bucket: diversityBucket({ workflow: t.workflow, input: t.input }), existing: t };
    }),
    ...[...uniqueCandidates.values()].map((c) => ({
      id: c.id,
      ts: c.observedAtMs,
      bucket: diversityBucket(c.case, { checkId: c.checkId, reason: c.reason }),
      candidate: c,
    })),
  ];

  // Group into diversity buckets, newest first within each bucket.
  const buckets = new Map<string, PoolItem[]>();
  for (const item of pool) {
    const list = buckets.get(item.bucket) ?? [];
    list.push(item);
    buckets.set(item.bucket, list);
  }
  for (const list of buckets.values()) {
    list.sort((a, b) => b.ts - a.ts || a.id.localeCompare(b.id));
  }

  // Order buckets by their newest failure timestamp descending (tie-break deterministically by bucket key).
  const orderedBuckets = [...buckets.entries()]
    .sort(([ka, a], [kb, b]) => b[0]!.ts - a[0]!.ts || ka.localeCompare(kb))
    .map(([, list]) => list);

  // Round-robin pick newest across distinct buckets until cap is reached.
  const selected: PoolItem[] = [];
  let round = 0;
  while (selected.length < remaining) {
    let pickedAny = false;
    for (const list of orderedBuckets) {
      if (selected.length >= remaining) break;
      const item = list[round];
      if (!item) continue;
      selected.push(item);
      pickedAny = true;
    }
    if (!pickedAny) break;
    round++;
  }

  const selectedIds = new Set(selected.map((s) => s.id));
  const toAdd = selected.flatMap((s) => (s.candidate ? [s.candidate] : []));
  const toEvict = existingCut.filter((t) => !selectedIds.has(t.id));
  const active = [...staticCases.slice(0, cap).map((t) => t.id), ...selected.map((s) => s.id)];

  return {
    toAdd,
    toEvict,
    deduplicated: [...deduplicatedSet].sort(),
    active,
  };
}

/** Label a `TestCase` node identically to `src/trials.ts`. */
function labelOf(c: Case): string {
  const strings = Object.values(c.input).filter((v): v is string => typeof v === "string" && !!v.trim());
  const prompt = typeof c.input["prompt"] === "string" && c.input["prompt"].trim() ? (c.input["prompt"] as string) : undefined;
  const line = (prompt ?? (strings.length === 1 ? strings[0]! : JSON.stringify(c.input))).replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** Build the graph node payload for a `TestCase` (matches `src/trials.ts` `caseNode`). */
function caseNode(c: Case) {
  const p = canonicalParams(c.params);
  return {
    type: TESTCASE_TYPE,
    data: {
      id: canonicalCaseId(c),
      name: labelOf(c),
      case_workflow: c.workflow,
      case_input: JSON.stringify(c.input),
      ...(p ? { case_params: p } : {}),
      ...(c.cut ? { case_cut: c.cut } : {}),
      ...(c.pages?.length ? { case_pages: JSON.stringify(c.pages) } : {}),
      ...(c.read ? { case_read: JSON.stringify(c.read) } : {}),
      ...(c.start ? { case_start: JSON.stringify(c.start) } : {}),
      ...(c.person ? { case_person: JSON.stringify(c.person) } : {}),
    },
  };
}

function subjectRefOf(kind: TestableSubjectKind, name: string): TestableSubjectRef {
  return kind === "step" ? { kind: "step", type: name } : { kind, name };
}

function isTestableSubjects(subjects: ReadonlyArray<{ subject: SubjectRef }>): boolean {
  return subjects.length > 0 && subjects.every((s) => (TESTABLE_SUBJECT_KINDS as readonly string[]).includes(s.subject.kind));
}

function parseSinceMs(since: string | number | undefined): number | undefined {
  if (since === undefined) return undefined;
  if (typeof since === "number") return Number.isFinite(since) ? since : undefined;
  const ms = Date.parse(since);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Resolve the failing job id behind a refuted `EvidenceRow`, returning either
 * `{ job }` or `{ skipReason }` when the evidence is not from a live replayable job.
 */
async function resolveJobForEvidence(
  e: EvidenceRow,
  store: RefutedCasesDeps["store"],
  runStartCache: Map<string, RunEvent | null>,
): Promise<{ job: string } | { skipReason: string }> {
  const ctxJob = e.source?.context?.job;
  if (typeof ctxJob === "string" && ctxJob.trim()) {
    const job = ctxJob.trim();
    if (isTrialJob(job)) return { skipReason: `trial job "${job}" is not a live failing job` };
    return { job };
  }
  const runKey = e.source?.run_key;
  const runId = e.source?.run_id;
  if (!runKey || !runId) {
    return { skipReason: "refuted evidence has no source run or job id" };
  }
  const cacheKey = `${runKey}\n${runId}`;
  let start = runStartCache.get(cacheKey);
  if (start === undefined) {
    if (store.getRunStart) {
      start = await store.getRunStart(runKey, runId).catch(() => null);
    } else {
      const events = await store.getRunEvents(runKey, runId).catch(() => [] as RunEvent[]);
      start = events.find((ev) => ev.type === "run.start") ?? null;
    }
    runStartCache.set(cacheKey, start);
  }
  if (!start) return { skipReason: `source run "${runKey}/${runId}" not found in run store` };
  if (start.trial) return { skipReason: `source run "${runKey}/${runId}" is a trial replay` };
  const job = typeof start.job === "string" ? start.job.trim() : "";
  if (!job) return { skipReason: `source run "${runKey}/${runId}" has no associated job` };
  if (isTrialJob(job)) return { skipReason: `trial job "${job}" is not a live failing job` };
  return { job };
}

/**
 * Scan open, non-sealed refuted `Evidence` via typed `ClaimsReader` (`includeSealed: false`)
 * and generate deduplicated, prioritized, read-only time-cut `TestCase` nodes linked via
 * `TESTS` to their `Claim`s.
 */
export async function generateRefutedTestCases(
  deps: RefutedCasesDeps,
  opts: GenerateRefutedCasesOptions = {},
): Promise<GenerateRefutedCasesResult> {
  const dryRun = opts.dryRun === true;
  const maxCases = opts.maxCasesPerClaim ?? DEFAULT_MAX_CASES_PER_CLAIM;
  const sinceMs = parseSinceMs(opts.since);
  const jobFilter = opts.jobs?.length ? new Set(opts.jobs) : null;

  // Always force `includeSealed: false` on every single ClaimsReader call.
  const OPEN_ONLY = { includeSealed: false } as const;

  const targetClaims = new Map<string, ClaimRow>();
  const topSkipped: SkippedFailure[] = [];

  if (opts.claim) {
    const claim = await deps.reader.getClaim(opts.claim, OPEN_ONLY);
    if (!claim || claim.belief_valid_to !== undefined || claim.sealed === true) {
      topSkipped.push({ claimId: opts.claim, reason: "claim not found, retired, or sealed" });
    } else {
      const subjects = await deps.reader.subjectsOf(claim.id, OPEN_ONLY);
      if (!isTestableSubjects(subjects)) {
        topSkipped.push({ claimId: claim.id, reason: "claim subject does not support replay TestCases" });
      } else {
        targetClaims.set(claim.id, claim);
      }
    }
  } else if (opts.subject) {
    if (!(TESTABLE_SUBJECT_KINDS as readonly string[]).includes(opts.subject.kind)) {
      return { claimsScanned: 0, added: 0, deduplicated: 0, evicted: 0, skipped: [], claims: [], dryRun };
    }
    const claims = await deps.reader.claimsFor(opts.subject, { includeRetired: false, includeSealed: false });
    for (const c of claims) {
      if (c.sealed !== true && c.belief_valid_to === undefined) targetClaims.set(c.id, c);
    }
  } else {
    const kinds = opts.kinds?.length ? opts.kinds : TESTABLE_SUBJECT_KINDS;
    for (const kind of kinds) {
      const names = await deps.reader.claimedSubjects(kind, OPEN_ONLY);
      for (const name of names) {
        const claims = await deps.reader.claimsFor(subjectRefOf(kind, name), { includeRetired: false, includeSealed: false });
        for (const c of claims) {
          if (c.sealed !== true && c.belief_valid_to === undefined) targetClaims.set(c.id, c);
        }
      }
    }
  }

  const getRunEvents = deps.store.getRunEvents.bind(deps.store);
  const runStartCache = new Map<string, RunEvent | null>();
  const jobCaseCache = new Map<string, Case | { error: string }>();

  const claimResults: ClaimCaseGenerationResult[] = [];
  let totalAdded = 0;
  let totalDeduplicated = 0;
  let totalEvicted = 0;
  const allSkipped: SkippedFailure[] = [...topSkipped];

  for (const claim of targetClaims.values()) {
    // Double-check subject eligibility when scanning broadly (a claim attached to both a concept and a job is skipped).
    const subjects = await deps.reader.subjectsOf(claim.id, OPEN_ONLY);
    if (!isTestableSubjects(subjects)) continue;

    const [activeChecks, evidence, existingCases] = await Promise.all([
      deps.reader.checksFor(claim.id, { includeRetired: false, includeSealed: false }),
      deps.reader.evidenceFor(claim.id, opts.subject, OPEN_ONLY),
      deps.reader.testCasesFor(claim.id, OPEN_ONLY),
    ]);
    const activeCheckIds = new Set(activeChecks.map((k) => k.id));

    const openRefuted = evidence.filter((e) => isOpenRefutedEvidence(e, activeCheckIds, sinceMs));
    const skipped: SkippedFailure[] = [];
    const candidates: CandidateCase[] = [];

    for (const ev of openRefuted) {
      const resolved = await resolveJobForEvidence(ev, deps.store, runStartCache);
      if ("skipReason" in resolved) {
        skipped.push({ claimId: claim.id, evidenceId: ev.id, reason: resolved.skipReason });
        continue;
      }
      const { job } = resolved;
      if (jobFilter && !jobFilter.has(job)) continue;

      let made = jobCaseCache.get(job);
      if (!made) {
        made = await caseFromJob({ dataDir: deps.dataDir, getRunEvents }, job);
        jobCaseCache.set(job, made);
      }
      if ("error" in made) {
        skipped.push({ claimId: claim.id, evidenceId: ev.id, job, reason: made.error });
        continue;
      }
      // Deterministic replay context checks: valid cut timestamp, non-blank prompt, schema, available workflow, valid params.
      if (!made.cut || Number.isNaN(Date.parse(made.cut))) {
        skipped.push({ claimId: claim.id, evidenceId: ev.id, job, reason: "case lacks a valid ISO cut timestamp" });
        continue;
      }
      if (typeof made.input["prompt"] !== "string" || !made.input["prompt"].trim()) {
        skipped.push({ claimId: claim.id, evidenceId: ev.id, job, reason: "job request prompt is blank" });
        continue;
      }
      const parsed = caseSchema.safeParse(made);
      if (!parsed.success) {
        skipped.push({ claimId: claim.id, evidenceId: ev.id, job, reason: "job case failed schema validation" });
        continue;
      }
      if (deps.hasWorkflow && !(await deps.hasWorkflow(parsed.data.workflow))) {
        skipped.push({ claimId: claim.id, evidenceId: ev.id, job, reason: `workflow "${parsed.data.workflow}" is not available on this server` });
        continue;
      }
      if (parsed.data.params && Object.keys(parsed.data.params).length && deps.validateParams) {
        const widened = await deps.validateParams(parsed.data.workflow, parsed.data.params);
        if (widened) {
          skipped.push({ claimId: claim.id, evidenceId: ev.id, job, reason: `invalid params: ${widened}` });
          continue;
        }
      }

      const id = canonicalCaseId(parsed.data);
      candidates.push({
        id,
        case: parsed.data,
        observedAtMs: Math.max(evidenceTimeMs(ev), Date.parse(parsed.data.cut ?? made.cut)),
        ...(ev.check_id ? { checkId: ev.check_id } : {}),
        ...(ev.content ? { reason: ev.content } : {}),
        job,
        evidenceId: ev.id,
      });
    }

    const selection = prioritizeCases(existingCases, candidates, maxCases);

    if (!dryRun) {
      // Unlink only displaced time-cut TESTS edges for this claim (node and other claims stay intact).
      for (const evict of selection.toEvict) {
        await deps.graph.edges.delete({ ref_id: evict.edge_ref_id, edge: CLAIM_EDGES.TESTS });
      }
      if (selection.toAdd.length > 0) {
        const nodes = selection.toAdd.map((c) => caseNode(c.case));
        const written = await deps.graph.nodes.writeMany(nodes, "create");
        // Keep pages/read fresh if an existing TestCase node predates them (matching trials.ts `notePages`).
        const withPages = selection.toAdd.filter((c) => c.case.pages?.length || c.case.read?.length);
        if (withPages.length > 0) {
          await deps.graph.nodes.writeMany(withPages.map((c) => caseNode(c.case)), "upsert");
        }
        await deps.graph.edges.writeMany(
          written.map((w) => ({
            edge: CLAIM_EDGES.TESTS,
            source_ref_id: w.ref_id,
            target_ref_id: claim.ref_id,
          })),
        );
      }
    }

    const addedIds = selection.toAdd.map((c) => c.id);
    const evictedIds = selection.toEvict.map((t) => t.id);
    totalAdded += addedIds.length;
    totalDeduplicated += selection.deduplicated.length;
    totalEvicted += evictedIds.length;
    allSkipped.push(...skipped);

    claimResults.push({
      claimId: claim.id,
      added: addedIds,
      deduplicated: selection.deduplicated,
      evicted: evictedIds,
      skipped,
      active: selection.active,
    });
  }

  return {
    claimsScanned: claimResults.length,
    added: totalAdded,
    deduplicated: totalDeduplicated,
    evicted: totalEvicted,
    skipped: allSkipped,
    claims: claimResults,
    dryRun,
  };
}
