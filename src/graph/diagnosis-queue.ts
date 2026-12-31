/**
 * Epistemic Graph diagnosis intake queue (Milestone 2):
 * passive, read-only, sealed-safe polling of open failure signals for 5 Whys
 * Cause diagnosis.
 *
 * Signal sources:
 *   1. Open refuted `Evidence` (`listOpenRefutedEvidence` from `causes.ts`)
 *   2. Unresolved `Error` nodes (`listOpenErrors`, `fixed_at IS NULL`)
 *   3. Human corrections: rejected `StrutProposal` nodes with human feedback
 *      and explicit human corrections captured from Jamie / Peel turns.
 *
 * Invariants:
 *   1. Sealed boundary: unconditionally enforces `namespace <> 'sealed'` on
 *      every graph read and excludes any explicit human correction targeting
 *      a node in `namespace = 'sealed'`.
 *   2. Idempotency across scheduled sweeps: by default (`excludeDiagnosed: true`)
 *      skips any item that already has an incoming live `(:Cause)-[:CAUSED]->`
 *      edge, while NEVER treating `(:StrutJob)-[:CAUSED]->(:Error)` or
 *      `(:StrutArtifact)-[:CAUSED]->(:Error)` as already diagnosed.
 *   3. Passive intake: performs zero writes and leaves existing `dream` and
 *      Claim/Evidence automated workflows completely uninterrupted.
 *
 * Type-only engine imports: never loads neo4j-driver by itself.
 */
import { createHash } from "node:crypto";
import {
  CAUSE_EDGES,
  listOpenErrors,
  listOpenRefutedEvidence,
  type CauseBackend,
  type OpenDiagnosisError,
  type OpenRefutedEvidence,
} from "./causes.js";
import { SEALED_CLAIMS_NAMESPACE, isSealedNamespace } from "./claims.js";
import type { Dialect } from "./engine.js";
import { CAUSE_TYPE } from "./seed-types.js";
import { typeLabelOf } from "./strut-schemas.js";

// ── Types ───────────────────────────────────────────────────────────────────

export const DIAGNOSIS_SIGNAL_KINDS = ["evidence", "error", "human_correction"] as const;
export type DiagnosisSignalKind = (typeof DIAGNOSIS_SIGNAL_KINDS)[number];

/**
 * Hard recursion depth cap on feedback-triggered re-diagnosis chains.
 * Depth 1 and depth 2 feedback signals trigger re-diagnosis; depth > 2
 * stops cleanly and is never queued for re-diagnosis.
 */
export const MAX_FEEDBACK_DEPTH = 2;

/** `Cause.cause_type` values for recorded Cause review learning signals. */
export const CAUSE_FEEDBACK_ALL_TYPES = [
  "review_approve",
  "review_feedback",
  "review_reject",
  "review_rollback",
] as const;

/** `Cause.cause_type` values that can trigger re-diagnosis when `signal_depth <= MAX_FEEDBACK_DEPTH`. */
export const CAUSE_FEEDBACK_REDIAGNOSE_TYPES = [
  "review_feedback",
  "review_reject",
  "review_rollback",
] as const;

/** Explicit human correction captured from a Jamie / Peel conversation turn or review. */
export interface HumanCorrectionInput {
  /** Optional graph `ref_id` of the corrected node (`StrutAgentSession`, `StrutTurn`, `StrutRun`, `StrutProposal`, …). */
  target_ref_id?: string;
  /** Conversation / session ID from Jamie or Peel. */
  session_id?: string;
  /** 0-based turn number in the session. */
  turn?: number;
  /** Originating run ID, if known. */
  run_id?: string;
  /** Originating workflow name, if known. */
  workflow_name?: string;
  /** Source surface (e.g. `"jamie"`, `"peel"`, `"proposal"`). */
  channel?: string;
  /** Person who issued the correction. */
  corrected_by?: string;
  /** The person's correction text. */
  correction_text: string;
  /** Prior assistant reply or action summary, if available. */
  assistant_reply?: string;
  /** Epoch seconds when the correction happened (default: now). */
  observed_at?: number;
  /** Meta-feedback recursion depth (default 0). */
  signal_depth?: number;
}

/** Normalized human correction signal stored in the diagnosis queue. */
export interface HumanCorrectionSignal {
  /** `"proposal_rejection"` for graph `StrutProposal` rejections, `"turn_correction"` for Jamie/Peel turns, `"cause_feedback"` for Cause review decisions. */
  origin: "proposal_rejection" | "turn_correction" | "cause_feedback";
  /** Graph `ref_id` of the corrected node, when backed by a live non-sealed graph node. */
  target_ref_id?: string;
  target_type?: string;
  proposal_id?: string;
  cause_id?: string;
  decision?: "approve" | "feedback" | "reject" | "rollback";
  rung?: { ref_id?: string; why_level?: number; name?: string };
  step?: string;
  title?: string;
  session_id?: string;
  turn?: number;
  run_id?: string;
  job_id?: string;
  workflow_name?: string;
  channel?: string;
  corrected_by?: string;
  correction_text: string;
  assistant_reply?: string;
  observed_at: number;
  signal_depth: number;
}

/** Unified item in the Epistemic Graph diagnosis intake queue. */
export interface DiagnosisQueueItem {
  /** Stable deterministic queue key for deduplication across sweeps. */
  signal_id: string;
  kind: DiagnosisSignalKind;
  /** Graph `ref_id` to anchor `Symptom Cause -[:CAUSED]-> target`, when backed by a graph node. */
  target_ref_id?: string;
  /** Epoch seconds when the signal was observed/seen. */
  observed_at: number;
  /** Concise human-readable summary of the failure or correction. */
  summary: string;
  /** Optional provenance source for `Symptom Cause -[:HAS_SOURCE]->`. */
  source?: {
    ref_id?: string;
    type?: string;
    run_id?: string;
    session_id?: string;
    context?: string;
  };
  evidence?: OpenRefutedEvidence;
  error?: OpenDiagnosisError;
  correction?: HumanCorrectionSignal;
}

export interface DiagnosisQueueOptions {
  /** Only include signals observed/seen at or after this epoch-second timestamp. */
  since?: number;
  /** Maximum total items to return in the merged queue (default 100, capped at 500). */
  limit?: number;
  /** Per-source fetch cap before merging (default = `limit`). */
  perSourceLimit?: number;
  /** Skip signals that already have an incoming live `(:Cause)-[:CAUSED]->` edge (default true). */
  excludeDiagnosed?: boolean;
  /** Include retired/superseded Claims when polling refuted Evidence (default false). */
  includeRetiredClaims?: boolean;
  /** Include fixed Error nodes (default false). */
  includeFixedErrors?: boolean;
  /** Signal kinds to include (default all three). */
  kinds?: readonly DiagnosisSignalKind[];
  /** Include rejected `StrutProposal` nodes as human corrections (default true). */
  includeRejectedProposals?: boolean;
  /** Explicit human corrections from Jamie / Peel turns to merge into the queue. */
  humanCorrections?: readonly HumanCorrectionInput[];
}

export interface DiagnosisQueueCounts {
  total: number;
  evidence: number;
  error: number;
  human_correction: number;
  skipped_diagnosed: number;
  skipped_sealed: number;
  skipped_depth_capped: number;
}

export interface DiagnosisQueueResult {
  items: DiagnosisQueueItem[];
  counts: DiagnosisQueueCounts;
}

export type DiagnosisQueueBackend = Pick<CauseBackend, "query" | "namespace" | "dialect">;

// ── Internal Helpers ────────────────────────────────────────────────────────

const PROPOSAL_TYPE = "StrutProposal";
const SESSION_TYPE = "StrutAgentSession";
const RUN_TYPE = "StrutRun";
const PROPOSAL_FIELDS = [
  "ref_id",
  "proposal_id",
  "step",
  "title",
  "rationale",
  "summary",
  "workflow_name",
  "run_id",
  "job_id",
  "session_id",
  "conversation_id",
  "decided_by",
  "decided_at",
  "proposed_at",
  "reason",
] as const;

const clampLimit = (limit?: number) => Math.max(1, Math.min(limit ?? 100, 500));
const nowSeconds = () => Math.trunc(Date.now() / 1000);
const normalizeText = (s: string) => s.trim().replace(/\s+/g, " ");

function anyNode(d: Dialect, alias: string, propExpr?: string): string {
  const label = d.kind === "ladybug" ? "Node" : "Data_Bank";
  return propExpr ? `(${alias}:${label} {${propExpr}})` : `(${alias}:${label})`;
}

function resolveNodeType(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw) return raw;
  if (Array.isArray(raw)) return typeLabelOf(raw as string[]);
  return undefined;
}

function compact<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) if (v !== null && v !== undefined) out[k] = v;
  return out as T;
}

/**
 * Returns the subset of `targetRefs` that already have an incoming live
 * `(:Cause)-[:CAUSED]->(target)` edge in any non-sealed namespace.
 * Specifically checks `:Cause` so `(:StrutJob)-[:CAUSED]->(:Error)` and
 * `(:StrutArtifact)-[:CAUSED]->(:Error)` never suppress diagnosis intake.
 */
export async function findCauseDiagnosedTargets(
  b: DiagnosisQueueBackend,
  targetRefs: readonly string[],
): Promise<Set<string>> {
  if (targetRefs.length === 0 || isSealedNamespace(b.namespace)) return new Set();
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE)}-[r:\`${CAUSE_EDGES.CAUSED}\`]->${anyNode(d, "t")}
     WHERE t.ref_id IN $refs
       AND c.namespace <> $sealed AND t.namespace <> $sealed
       AND ${d.live("c")} AND ${d.edgeLive("r")} AND ${d.live("t")}
     RETURN DISTINCT t.ref_id AS ref`,
    { refs: [...new Set(targetRefs)], sealed: SEALED_CLAIMS_NAMESPACE },
  );
  return new Set(rows.map((r) => String(r["ref"])));
}

interface TargetHeader {
  ref_id: string;
  type?: string;
  namespace?: string;
}

async function readTargetHeaders(
  b: DiagnosisQueueBackend,
  refIds: readonly string[],
): Promise<Map<string, TargetHeader>> {
  const map = new Map<string, TargetHeader>();
  const unique = [...new Set(refIds.filter((r) => r.trim().length > 0))];
  if (unique.length === 0) return map;
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${anyNode(d, "n")}
     WHERE n.ref_id IN $refs AND ${d.live("n")}
     RETURN n.ref_id AS ref_id, ${d.typeOf("n")} AS t, n.namespace AS ns`,
    { refs: unique },
  );
  for (const row of rows) {
    const refId = String(row["ref_id"]);
    map.set(refId, {
      ref_id: refId,
      type: resolveNodeType(row["t"]),
      namespace: typeof row["ns"] === "string" ? row["ns"] : undefined,
    });
  }
  return map;
}

/** Resolves a `StrutAgentSession` (or `StrutRun` fallback) node for a turn correction when no explicit `target_ref_id` was given. */
async function resolveSessionTarget(
  b: DiagnosisQueueBackend,
  input: Pick<HumanCorrectionInput, "run_id" | "session_id" | "turn">,
): Promise<TargetHeader | null> {
  const d = b.dialect;
  if (input.run_id?.trim()) {
    const runId = input.run_id.trim();
    const sessionRows = await b.query(
      `MATCH ${d.node("s", SESSION_TYPE, { run_id: "$run_id" })}
       WHERE ${d.live("s")}
       RETURN s.ref_id AS ref_id, ${d.typeOf("s")} AS t, s.namespace AS ns LIMIT 1`,
      { run_id: runId },
    );
    const sRow = sessionRows[0];
    if (sRow) {
      return {
        ref_id: String(sRow["ref_id"]),
        type: resolveNodeType(sRow["t"]),
        namespace: typeof sRow["ns"] === "string" ? sRow["ns"] : undefined,
      };
    }
    const runRows = await b.query(
      `MATCH ${d.node("r", RUN_TYPE, { run_id: "$run_id" })}
       WHERE ${d.live("r")}
       RETURN r.ref_id AS ref_id, ${d.typeOf("r")} AS t, r.namespace AS ns LIMIT 1`,
      { run_id: runId },
    );
    const rRow = runRows[0];
    if (rRow) {
      return {
        ref_id: String(rRow["ref_id"]),
        type: resolveNodeType(rRow["t"]),
        namespace: typeof rRow["ns"] === "string" ? rRow["ns"] : undefined,
      };
    }
  }
  if (input.session_id?.trim() && input.turn !== undefined) {
    const rows = await b.query(
      `MATCH ${d.node("s", SESSION_TYPE, { session_id: "$session_id" })}
       WHERE ${d.live("s")} AND s.session_turn = $turn
       RETURN s.ref_id AS ref_id, ${d.typeOf("s")} AS t, s.namespace AS ns LIMIT 1`,
      { session_id: input.session_id.trim(), turn: input.turn },
    );
    const row = rows[0];
    if (row) {
      return {
        ref_id: String(row["ref_id"]),
        type: resolveNodeType(row["t"]),
        namespace: typeof row["ns"] === "string" ? row["ns"] : undefined,
      };
    }
  }
  return null;
}

/** Deterministic queue key for a turn correction lacking a graph `target_ref_id`. */
export function humanCorrectionSignalId(input: {
  target_ref_id?: string;
  channel?: string;
  session_id?: string;
  turn?: number;
  run_id?: string;
  correction_text: string;
}): string {
  if (input.target_ref_id?.trim()) return `correction:${input.target_ref_id.trim()}`;
  const digest = createHash("sha256")
    .update(
      [
        (input.channel ?? "").trim().toLowerCase(),
        (input.session_id ?? "").trim(),
        input.turn !== undefined ? String(input.turn) : "",
        (input.run_id ?? "").trim(),
        normalizeText(input.correction_text).toLowerCase(),
      ].join("\0"),
      "utf8",
    )
    .digest("hex")
    .slice(0, 24);
  return `correction:turn:${digest}`;
}

// ── Human Corrections Reader ────────────────────────────────────────────────

/**
 * Safe diagnosis read: fetches rejected `StrutProposal` nodes in the active
 * non-sealed namespace (human rejections with optional reason/feedback),
 * excluding any already linked by `(:Cause)-[:CAUSED]->(:StrutProposal)`.
 */
export async function listOpenHumanCorrections(
  b: DiagnosisQueueBackend,
  opts: { since?: number; limit?: number; excludeDiagnosed?: boolean } = {},
): Promise<{ items: HumanCorrectionSignal[]; skipped_diagnosed: number }> {
  if (isSealedNamespace(b.namespace)) return { items: [], skipped_diagnosed: 0 };
  const d = b.dialect;
  const limit = clampLimit(opts.limit);
  const excludeDiagnosed = opts.excludeDiagnosed ?? true;

  const rows = await b.query(
    `MATCH ${d.node("p", PROPOSAL_TYPE)}
     WHERE p.namespace = $ns AND p.namespace <> $sealed
       AND ${d.live("p")}
       AND p.proposal_status = 'rejected'
     RETURN ${d.project("p", PROPOSAL_FIELDS)} AS p`,
    { ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE },
  );

  let signals: HumanCorrectionSignal[] = rows.map((row) => {
    const p = compact<Record<string, unknown>>(row["p"] as Record<string, unknown>);
    const decidedAt = typeof p["decided_at"] === "number" ? p["decided_at"] : undefined;
    const proposedAt = typeof p["proposed_at"] === "number" ? p["proposed_at"] : undefined;
    const observedAt = decidedAt ?? proposedAt ?? 0;
    const title = typeof p["title"] === "string" ? p["title"] : undefined;
    const step = typeof p["step"] === "string" ? p["step"] : undefined;
    const reason = typeof p["reason"] === "string" && p["reason"].trim() ? p["reason"].trim() : undefined;
    const correctionText = reason ?? `Rejected proposal${title ? `: ${title}` : step ? ` (${step})` : ""}`;
    const sessionId =
      typeof p["conversation_id"] === "string"
        ? p["conversation_id"]
        : typeof p["session_id"] === "string"
          ? p["session_id"]
          : undefined;
    return {
      origin: "proposal_rejection",
      target_ref_id: String(p["ref_id"]),
      target_type: PROPOSAL_TYPE,
      ...(typeof p["proposal_id"] === "string" ? { proposal_id: p["proposal_id"] } : {}),
      ...(step ? { step } : {}),
      ...(title ? { title } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(typeof p["run_id"] === "string" ? { run_id: p["run_id"] } : {}),
      ...(typeof p["job_id"] === "string" ? { job_id: p["job_id"] } : {}),
      ...(typeof p["workflow_name"] === "string" ? { workflow_name: p["workflow_name"] } : {}),
      channel: "proposal",
      ...(typeof p["decided_by"] === "string" ? { corrected_by: p["decided_by"] } : {}),
      correction_text: correctionText,
      ...(typeof p["summary"] === "string" ? { assistant_reply: p["summary"] } : {}),
      observed_at: observedAt,
      signal_depth: 0,
    };
  });

  if (opts.since !== undefined) {
    const since = opts.since;
    signals = signals.filter((s) => s.observed_at >= since);
  }

  // Cause-driven rejected proposals that already have a structured Cause
  // feedback learning signal (`(:Cause { cause_type: 'review_*' })-[:HAS_SOURCE]->(p)`)
  // are surfaced exclusively by `listOpenCauseFeedbackCorrections` so their
  // `signal_depth` cap is enforced and they are never duplicated.
  const causeProposalRefs = signals
    .filter((s) => s.target_ref_id && typeof s.step === "string" && s.step.startsWith("cause/"))
    .map((s) => s.target_ref_id!);
  if (causeProposalRefs.length > 0) {
    const trackedRows = await b.query(
      `MATCH ${d.node("f", CAUSE_TYPE)}-[r:\`${CAUSE_EDGES.HAS_SOURCE}\`]->${d.node("p", PROPOSAL_TYPE)}
       WHERE p.ref_id IN $refs
         AND f.cause_type IN $types
         AND f.namespace <> $sealed AND p.namespace <> $sealed
         AND ${d.live("f")} AND ${d.edgeLive("r")} AND ${d.live("p")}
       RETURN DISTINCT p.ref_id AS ref`,
      {
        refs: [...new Set(causeProposalRefs)],
        types: [...CAUSE_FEEDBACK_ALL_TYPES],
        sealed: SEALED_CLAIMS_NAMESPACE,
      },
    );
    const tracked = new Set(trackedRows.map((r) => String(r["ref"])));
    if (tracked.size > 0) {
      signals = signals.filter((s) => !s.target_ref_id || !tracked.has(s.target_ref_id));
    }
  }

  signals.sort(
    (a, bItem) =>
      bItem.observed_at - a.observed_at || (a.target_ref_id ?? "").localeCompare(bItem.target_ref_id ?? ""),
  );

  let skippedDiagnosed = 0;
  if (excludeDiagnosed && signals.length > 0) {
    const diagnosed = await findCauseDiagnosedTargets(
      b,
      signals.flatMap((s) => (s.target_ref_id ? [s.target_ref_id] : [])),
    );
    const before = signals.length;
    signals = signals.filter((s) => !s.target_ref_id || !diagnosed.has(s.target_ref_id));
    skippedDiagnosed = before - signals.length;
  }

  return { items: signals.slice(0, limit), skipped_diagnosed: skippedDiagnosed };
}

/**
 * Safe diagnosis read: fetches recorded Cause review feedback learning signals
 * (`review_feedback`, `review_reject`, `review_rollback`) in the active
 * non-sealed namespace whose `signal_depth <= MAX_FEEDBACK_DEPTH` and
 * `re_diagnose === true`, excluding any already linked by an incoming live
 * `(:Cause)-[:CAUSED]->(feedback)`.
 */
async function listOpenCauseFeedbackCorrections(
  b: DiagnosisQueueBackend,
  opts: { since?: number; limit?: number; excludeDiagnosed?: boolean } = {},
): Promise<{ items: HumanCorrectionSignal[]; skipped_diagnosed: number; skipped_depth_capped: number }> {
  if (isSealedNamespace(b.namespace)) return { items: [], skipped_diagnosed: 0, skipped_depth_capped: 0 };
  const d = b.dialect;
  const limit = clampLimit(opts.limit);
  const excludeDiagnosed = opts.excludeDiagnosed ?? true;

  const rows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE)}
     WHERE c.namespace = $ns AND c.namespace <> $sealed
       AND ${d.live("c")}
       AND c.cause_type IN $types
     RETURN ${d.project("c", ["ref_id", "name", "description", "mechanism", "cause_type", "created_at"])} AS c`,
    {
      ns: b.namespace,
      sealed: SEALED_CLAIMS_NAMESPACE,
      types: [...CAUSE_FEEDBACK_REDIAGNOSE_TYPES],
    },
  );

  let skippedDepthCapped = 0;
  let signals: HumanCorrectionSignal[] = [];

  for (const row of rows) {
    const c = compact<Record<string, unknown>>(row["c"] as Record<string, unknown>);
    const mechRaw = typeof c["mechanism"] === "string" ? c["mechanism"] : "";
    let payload: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(mechRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = null;
    }
    if (!payload || payload["kind"] !== "cause_feedback") continue;

    const signalDepth =
      typeof payload["signal_depth"] === "number" && Number.isFinite(payload["signal_depth"])
        ? Math.max(0, Math.trunc(payload["signal_depth"]))
        : 0;
    const reDiagnose = payload["re_diagnose"] === true;
    const capped = payload["capped"] === true || signalDepth > MAX_FEEDBACK_DEPTH;

    if (capped || !reDiagnose) {
      if (capped) skippedDepthCapped++;
      continue;
    }

    const decidedAt =
      typeof payload["decided_at"] === "number" && Number.isFinite(payload["decided_at"])
        ? Math.trunc(payload["decided_at"])
        : typeof c["created_at"] === "number"
          ? Math.floor(c["created_at"] / 1000)
          : 0;
    if (opts.since !== undefined && decidedAt < opts.since) continue;

    const decision = payload["decision"] as "feedback" | "reject" | "rollback" | undefined;
    const note = typeof payload["note"] === "string" && payload["note"].trim() ? payload["note"].trim() : undefined;
    const desc = typeof c["description"] === "string" && c["description"].trim() ? c["description"].trim() : undefined;
    const name = typeof c["name"] === "string" && c["name"].trim() ? c["name"].trim() : undefined;
    const rungRaw =
      payload["rung"] && typeof payload["rung"] === "object" && !Array.isArray(payload["rung"])
        ? (payload["rung"] as Record<string, unknown>)
        : undefined;
    const rung = rungRaw
      ? {
          ...(typeof rungRaw["ref_id"] === "string" ? { ref_id: rungRaw["ref_id"] } : {}),
          ...(typeof rungRaw["why_level"] === "number" ? { why_level: rungRaw["why_level"] } : {}),
          ...(typeof rungRaw["name"] === "string" ? { name: rungRaw["name"] } : {}),
        }
      : undefined;

    signals.push({
      origin: "cause_feedback",
      target_ref_id: String(c["ref_id"]),
      target_type: CAUSE_TYPE,
      ...(typeof payload["proposal_id"] === "string" ? { proposal_id: payload["proposal_id"] } : {}),
      ...(typeof payload["cause_id"] === "string" ? { cause_id: payload["cause_id"] } : {}),
      ...(decision ? { decision } : {}),
      ...(rung && Object.keys(rung).length > 0 ? { rung } : {}),
      channel: "cause_review",
      ...(typeof payload["decided_by"] === "string" ? { corrected_by: payload["decided_by"] } : {}),
      correction_text: note ?? desc ?? name ?? `Cause review ${decision ?? "feedback"}`,
      observed_at: decidedAt,
      signal_depth: signalDepth,
    });
  }

  signals.sort(
    (a, bItem) =>
      bItem.observed_at - a.observed_at || (a.target_ref_id ?? "").localeCompare(bItem.target_ref_id ?? ""),
  );

  let skippedDiagnosed = 0;
  if (excludeDiagnosed && signals.length > 0) {
    const diagnosed = await findCauseDiagnosedTargets(
      b,
      signals.flatMap((s) => (s.target_ref_id ? [s.target_ref_id] : [])),
    );
    const before = signals.length;
    signals = signals.filter((s) => !s.target_ref_id || !diagnosed.has(s.target_ref_id));
    skippedDiagnosed = before - signals.length;
  }

  return {
    items: signals.slice(0, limit),
    skipped_diagnosed: skippedDiagnosed,
    skipped_depth_capped: skippedDepthCapped,
  };
}

// ── Queue Item Formatters ───────────────────────────────────────────────────

function evidenceToQueueItem(ev: OpenRefutedEvidence): DiagnosisQueueItem {
  const observedAt =
    ev.observed_at ?? (ev.created_at !== undefined ? Math.floor(ev.created_at / 1000) : 0);
  const summary = `Refuted claim "${ev.claim_text}"${ev.content ? `: ${normalizeText(ev.content).slice(0, 200)}` : ""}`;
  return {
    signal_id: `evidence:${ev.evidence_ref_id}`,
    kind: "evidence",
    target_ref_id: ev.evidence_ref_id,
    observed_at: observedAt,
    summary,
    ...(ev.source ? { source: ev.source } : {}),
    evidence: ev,
  };
}

function errorToQueueItem(err: OpenDiagnosisError): DiagnosisQueueItem {
  const summary = `Error in ${err.error_place}: ${normalizeText(err.error_message).slice(0, 200)}`;
  return {
    signal_id: `error:${err.ref_id}`,
    kind: "error",
    target_ref_id: err.ref_id,
    observed_at: err.last_seen_at,
    summary,
    error: err,
  };
}

function correctionToQueueItem(c: HumanCorrectionSignal): DiagnosisQueueItem {
  const signalId = humanCorrectionSignalId({
    target_ref_id: c.target_ref_id,
    channel: c.channel,
    session_id: c.session_id,
    turn: c.turn,
    run_id: c.run_id,
    correction_text: c.correction_text,
  });
  const prefix = c.channel ? `[${c.channel}] ` : "";
  const summary = `${prefix}${normalizeText(c.correction_text).slice(0, 200)}`;
  const source =
    c.target_ref_id || c.run_id || c.session_id
      ? {
          ...(c.target_ref_id ? { ref_id: c.target_ref_id } : {}),
          ...(c.target_type ? { type: c.target_type } : {}),
          ...(c.run_id ? { run_id: c.run_id } : {}),
          ...(c.session_id ? { session_id: c.session_id } : {}),
        }
      : undefined;
  return {
    signal_id: signalId,
    kind: "human_correction",
    ...(c.target_ref_id ? { target_ref_id: c.target_ref_id } : {}),
    observed_at: c.observed_at,
    summary,
    ...(source ? { source } : {}),
    correction: c,
  };
}

// ── Main Intake Poll ────────────────────────────────────────────────────────

/**
 * Polls open refuted `Evidence`, unresolved `Error` nodes, and human
 * corrections into one sealed-safe, deduplicated, idempotent diagnosis queue.
 *
 * Strictly excludes `namespace = "sealed"`, skips items that already have an
 * incoming live `(:Cause)-[:CAUSED]->` edge when `excludeDiagnosed` is true
 * (default), and performs zero mutations.
 */
export async function pollDiagnosisQueue(
  b: DiagnosisQueueBackend,
  opts: DiagnosisQueueOptions = {},
): Promise<DiagnosisQueueResult> {
  if (isSealedNamespace(b.namespace)) {
    return {
      items: [],
      counts: {
        total: 0,
        evidence: 0,
        error: 0,
        human_correction: 0,
        skipped_diagnosed: 0,
        skipped_sealed: 0,
        skipped_depth_capped: 0,
      },
    };
  }

  const limit = clampLimit(opts.limit);
  const perSourceLimit = clampLimit(opts.perSourceLimit ?? limit);
  const excludeDiagnosed = opts.excludeDiagnosed ?? true;
  const includeRejectedProposals = opts.includeRejectedProposals ?? true;
  const kindSet = new Set<DiagnosisSignalKind>(opts.kinds?.length ? opts.kinds : DIAGNOSIS_SIGNAL_KINDS);

  let skippedDiagnosed = 0;
  let skippedSealed = 0;
  let skippedDepthCapped = 0;
  const merged: DiagnosisQueueItem[] = [];

  // 1. Open refuted Evidence + 2. Unresolved Errors (via causes.ts sealed-safe readers)
  // + 3a. Rejected StrutProposals + 3b. Open Cause review feedback signals (depth <= 2).
  const [evList, errList, rejectedProposals, causeFeedback] = await Promise.all([
    kindSet.has("evidence")
      ? listOpenRefutedEvidence(b, {
          ...(opts.since !== undefined ? { since: opts.since } : {}),
          limit: perSourceLimit,
          excludeDiagnosed,
          ...(opts.includeRetiredClaims !== undefined ? { includeRetiredClaims: opts.includeRetiredClaims } : {}),
        })
      : Promise.resolve([]),
    kindSet.has("error")
      ? listOpenErrors(b, {
          ...(opts.since !== undefined ? { since: opts.since } : {}),
          limit: perSourceLimit,
          excludeDiagnosed,
          ...(opts.includeFixedErrors !== undefined ? { includeFixedErrors: opts.includeFixedErrors } : {}),
        })
      : Promise.resolve([]),
    kindSet.has("human_correction") && includeRejectedProposals
      ? listOpenHumanCorrections(b, {
          ...(opts.since !== undefined ? { since: opts.since } : {}),
          limit: perSourceLimit,
          excludeDiagnosed,
        })
      : Promise.resolve({ items: [], skipped_diagnosed: 0 }),
    kindSet.has("human_correction")
      ? listOpenCauseFeedbackCorrections(b, {
          ...(opts.since !== undefined ? { since: opts.since } : {}),
          limit: perSourceLimit,
          excludeDiagnosed,
        })
      : Promise.resolve({ items: [], skipped_diagnosed: 0, skipped_depth_capped: 0 }),
  ]);

  skippedDiagnosed += rejectedProposals.skipped_diagnosed + causeFeedback.skipped_diagnosed;
  skippedDepthCapped += causeFeedback.skipped_depth_capped;
  for (const ev of evList) merged.push(evidenceToQueueItem(ev));
  for (const err of errList) merged.push(errorToQueueItem(err));
  for (const prop of rejectedProposals.items) merged.push(correctionToQueueItem(prop));
  for (const fb of causeFeedback.items) merged.push(correctionToQueueItem(fb));

  // 3. Explicit human corrections from Jamie / Peel turns.
  if (kindSet.has("human_correction") && opts.humanCorrections?.length) {
    const validInputs = opts.humanCorrections.filter((c) => typeof c.correction_text === "string" && c.correction_text.trim().length > 0);
    const explicitRefs = validInputs.flatMap((c) => (c.target_ref_id?.trim() ? [c.target_ref_id.trim()] : []));
    const headers = await readTargetHeaders(b, explicitRefs);

    const normalized: HumanCorrectionSignal[] = [];
    for (const input of validInputs) {
      const signalDepth =
        typeof input.signal_depth === "number" && Number.isFinite(input.signal_depth)
          ? Math.max(0, Math.trunc(input.signal_depth))
          : 0;
      if (signalDepth > MAX_FEEDBACK_DEPTH) {
        skippedDepthCapped++;
        continue;
      }

      const observedAt = input.observed_at ?? nowSeconds();
      if (opts.since !== undefined && observedAt < opts.since) continue;

      let targetRef = input.target_ref_id?.trim() || undefined;
      let targetType: string | undefined;

      if (targetRef) {
        const header = headers.get(targetRef);
        if (header && isSealedNamespace(header.namespace)) {
          skippedSealed++;
          continue;
        }
        targetType = header?.type;
      } else if (input.run_id?.trim() || (input.session_id?.trim() && input.turn !== undefined)) {
        const resolved = await resolveSessionTarget(b, input);
        if (resolved) {
          if (isSealedNamespace(resolved.namespace)) {
            skippedSealed++;
            continue;
          }
          targetRef = resolved.ref_id;
          targetType = resolved.type;
        }
      }

      normalized.push({
        origin: "turn_correction",
        ...(targetRef ? { target_ref_id: targetRef } : {}),
        ...(targetType ? { target_type: targetType } : {}),
        ...(input.session_id?.trim() ? { session_id: input.session_id.trim() } : {}),
        ...(input.turn !== undefined ? { turn: input.turn } : {}),
        ...(input.run_id?.trim() ? { run_id: input.run_id.trim() } : {}),
        ...(input.workflow_name?.trim() ? { workflow_name: input.workflow_name.trim() } : {}),
        ...(input.channel?.trim() ? { channel: input.channel.trim() } : {}),
        ...(input.corrected_by?.trim() ? { corrected_by: input.corrected_by.trim() } : {}),
        correction_text: normalizeText(input.correction_text),
        ...(input.assistant_reply?.trim() ? { assistant_reply: normalizeText(input.assistant_reply) } : {}),
        observed_at: observedAt,
        signal_depth: signalDepth,
      });
    }

    let kept = normalized;
    if (excludeDiagnosed && kept.length > 0) {
      const refsToCheck = kept.flatMap((c) => (c.target_ref_id ? [c.target_ref_id] : []));
      if (refsToCheck.length > 0) {
        const diagnosed = await findCauseDiagnosedTargets(b, refsToCheck);
        const before = kept.length;
        kept = kept.filter((c) => !c.target_ref_id || !diagnosed.has(c.target_ref_id));
        skippedDiagnosed += before - kept.length;
      }
    }

    for (const c of kept) merged.push(correctionToQueueItem(c));
  }

  // Deduplicate by signal_id (keeping the first/newest after sorting) and sort deterministically.
  merged.sort((a, bItem) => bItem.observed_at - a.observed_at || a.signal_id.localeCompare(bItem.signal_id));
  const deduped: DiagnosisQueueItem[] = [];
  const seenIds = new Set<string>();
  for (const item of merged) {
    if (seenIds.has(item.signal_id)) continue;
    seenIds.add(item.signal_id);
    deduped.push(item);
    if (deduped.length >= limit) break;
  }

  let evidenceCount = 0;
  let errorCount = 0;
  let correctionCount = 0;
  for (const item of deduped) {
    if (item.kind === "evidence") evidenceCount++;
    else if (item.kind === "error") errorCount++;
    else correctionCount++;
  }

  return {
    items: deduped,
    counts: {
      total: deduped.length,
      evidence: evidenceCount,
      error: errorCount,
      human_correction: correctionCount,
      skipped_diagnosed: skippedDiagnosed,
      skipped_sealed: skippedSealed,
      skipped_depth_capped: skippedDepthCapped,
    },
  };
}
