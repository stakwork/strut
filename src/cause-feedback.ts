/**
 * CAUSE REVIEW FEEDBACK LEARNING SIGNALS & RECURSION DEPTH CAP (Epistemic Graph, Milestone 4):
 *
 * Captures human review decisions on Cause-driven `StrutProposal`s (`approve`,
 * per-rung `feedback`, `reject`, and `rollback`) and records them as structured
 * learning signals in the graph (strictly outside `namespace = "sealed"`).
 *
 * Design & invariants:
 *   1. Zero new node or edge schemas: feedback signals are stored as non-root
 *      `Cause` nodes (`root_kind` unset, `cause_type = "review_<decision>"`,
 *      structured JSON payload in `mechanism`), linked via existing generic
 *      edges:
 *        - `feedback -[:ABOUT]-> originating Cause` (and challenged rung, if any)
 *        - `feedback -[:HAS_SOURCE]-> StrutProposal` (when projected)
 *      Because `root_kind` is unset, `listRootCauses` never mistakes a feedback
 *      signal for a Root Cause. When re-diagnosis runs on a feedback signal,
 *      the new `Symptom Cause -[:CAUSED]-> feedback` marks it diagnosed.
 *   2. Hard depth cap of 2 (`MAX_FEEDBACK_DEPTH = 2`):
 *        - Depth 0 = initial failure (refuted Evidence, Error, turn correction).
 *        - Depth 1 = first human reject / rung feedback / rollback -> triggers
 *          re-diagnosis (`re_diagnose: true`, `capped: false`).
 *        - Depth 2 = second human reject / rung feedback / rollback -> triggers
 *          re-diagnosis (`re_diagnose: true`, `capped: false`).
 *        - Depth > 2 = recorded in the graph for audit/supervision, but stops
 *          cleanly (`re_diagnose: false`, `capped: true`) and is NEVER queued
 *          back into the diagnosis intake queue.
 *        - `approve` is recorded as a positive learning signal (`re_diagnose: false`).
 *   3. Strict Cause-only isolation: non-Cause proposals (`knowledge/edit-page`,
 *      `meta/publish-workflow`, `dream`, etc.) return `{ recorded: false,
 *      reason: "not_cause_proposal" }` with zero graph reads or writes.
 *   4. Sealed boundary: refuses a sealed backend and refuses linking to any
 *      node in `namespace = "sealed"` before writing anything.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { CandidateFix, FixLever } from "./candidate-fix.js";
import { isCauseProposal, type CauseRollbackReceipt } from "./cause-apply.js";
import { CAUSE_EDGES, readCauseChain, type CauseBackend } from "./graph/causes.js";
import { SEALED_CLAIMS_NAMESPACE, isSealedNamespace } from "./graph/claims.js";
import {
  CAUSE_FEEDBACK_ALL_TYPES,
  MAX_FEEDBACK_DEPTH,
  findCauseDiagnosedTargets,
  type HumanCorrectionSignal,
} from "./graph/diagnosis-queue.js";
import type { Dialect } from "./graph/engine.js";
import { CAUSE_TYPE } from "./graph/seed-types.js";
import type { Proposal } from "./proposals.js";

// ── Constants & Errors ─────────────────────────────────────────────────────

export { MAX_FEEDBACK_DEPTH };

/** Lib step type for recording Cause review feedback (approve, rung feedback, reject, rollback). */
export const CAUSE_RECORD_FEEDBACK_STEP = "cause/record-feedback";

export const CAUSE_FEEDBACK_DECISIONS = ["approve", "feedback", "reject", "rollback"] as const;
export type CauseFeedbackDecision = (typeof CAUSE_FEEDBACK_DECISIONS)[number];

const PROPOSAL_TYPE = "StrutProposal";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nowSeconds = () => Math.trunc(Date.now() / 1000);
const normalizeText = (s: string) => s.trim().replace(/\s+/g, " ");

export function feedbackCauseType(decision: CauseFeedbackDecision): string {
  return `review_${decision}`;
}

export function isFeedbackCauseType(value: unknown): boolean {
  return typeof value === "string" && (CAUSE_FEEDBACK_ALL_TYPES as readonly string[]).includes(value);
}

export type CauseFeedbackErrorCode = "INVALID" | "NOT_FOUND" | "SEALED_BOUNDARY" | "NOT_CAUSE_PROPOSAL";

export class CauseFeedbackError extends Error {
  readonly code: CauseFeedbackErrorCode;
  constructor(code: CauseFeedbackErrorCode, message: string) {
    super(message);
    this.name = "CauseFeedbackError";
    this.code = code;
  }
}

// ── Depth Helpers ──────────────────────────────────────────────────────────

/**
 * Computes the `signal_depth` for a new feedback signal derived from a proposal
 * whose originating signal had `parentDepth`.
 *   - `approve` preserves `parentDepth` (never advances recursion depth).
 *   - `feedback`, `reject`, and `rollback` increment depth by 1.
 */
export function nextFeedbackDepth(parentDepth: number, decision: CauseFeedbackDecision): number {
  const base = Number.isFinite(parentDepth) ? Math.max(0, Math.trunc(parentDepth)) : 0;
  return decision === "approve" ? base : base + 1;
}

/** True when a non-approve feedback signal exceeds `MAX_FEEDBACK_DEPTH` (2). */
export function isFeedbackDepthCapped(signalDepth: number, decision: CauseFeedbackDecision): boolean {
  return decision !== "approve" && signalDepth > MAX_FEEDBACK_DEPTH;
}

/** True when a feedback signal should be fed back into the diagnosis intake queue. */
export function shouldTriggerRediagnosis(signalDepth: number, decision: CauseFeedbackDecision): boolean {
  return decision !== "approve" && signalDepth <= MAX_FEEDBACK_DEPTH;
}

// ── Schemas & Types ────────────────────────────────────────────────────────

export const rungChallengeSchema = z.object({
  ref_id: z.string().min(1).optional(),
  why_level: z.number().int().min(1).optional(),
  name: z.string().min(1).optional(),
});

export type RungChallenge = z.infer<typeof rungChallengeSchema>;

export interface CauseFeedbackCandidateSummary {
  lever: FixLever;
  target_ref: string;
  summary: string;
}

export interface CauseFeedbackPayload {
  kind: "cause_feedback";
  decision: CauseFeedbackDecision;
  proposal_id: string;
  cause_id: string;
  /** Depth of this feedback signal (1 = first feedback, 2 = second, >2 = capped). */
  signal_depth: number;
  /** Depth of the originating proposal/signal that was reviewed. */
  parent_depth: number;
  /** Whether this signal should trigger a re-diagnosis pass (`decision !== "approve" && signal_depth <= 2`). */
  re_diagnose: boolean;
  /** True when a non-approve decision was stopped by the depth cap (`signal_depth > 2`). */
  capped: boolean;
  candidate_fix?: CauseFeedbackCandidateSummary;
  rung?: RungChallenge;
  note?: string;
  decided_by?: string;
  decided_at: number;
  parent_signal_ref_id?: string;
}

export interface CauseFeedbackRecord {
  ref_id: string;
  identity_key: string;
  cause_type: string;
  name: string;
  description?: string;
  payload: CauseFeedbackPayload;
  created: boolean;
  about_edge_ref_ids: string[];
  source_edge_ref_id?: string;
}

export interface RecordCauseFeedbackInput {
  decision: CauseFeedbackDecision;
  proposal_id: string;
  cause_id: string;
  candidate_fix?: CauseFeedbackCandidateSummary;
  rung?: RungChallenge;
  note?: string;
  decided_by?: string;
  /** Epoch seconds (default: now). */
  decided_at?: number;
  /** Explicit depth of the proposal being reviewed (default: inferred from graph or 0). */
  parent_depth?: number;
  /** Optional graph `ref_id` of the prior feedback signal that triggered this proposal. */
  parent_signal_ref_id?: string;
  /** Optional explicit graph `ref_id` of the `StrutProposal` node. */
  proposal_node_ref_id?: string;
}

export type RecordProposalDecisionResult =
  | { recorded: true; feedback: CauseFeedbackRecord }
  | { recorded: false; reason: "not_cause_proposal" | "not_decided" | "missing_cause_id" };

// ── Internal Graph Helpers ─────────────────────────────────────────────────

function anyNode(d: Dialect, alias: string, propExpr?: string): string {
  const label = d.kind === "ladybug" ? "Node" : "Data_Bank";
  return propExpr ? `(${alias}:${label} {${propExpr}})` : `(${alias}:${label})`;
}

function assertNonSealedBackend(b: Pick<CauseBackend, "namespace">): void {
  if (isSealedNamespace(b.namespace)) {
    throw new CauseFeedbackError(
      "SEALED_BOUNDARY",
      `refused Cause feedback operation in namespace "${SEALED_CLAIMS_NAMESPACE}"`,
    );
  }
}

async function lookupNodeHeader(
  b: Pick<CauseBackend, "query" | "dialect">,
  refId: string,
): Promise<{ ref_id: string; namespace?: string; cause_type?: string; mechanism?: string } | null> {
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${anyNode(d, "n", "ref_id: $ref")}
     WHERE ${d.live("n")}
     RETURN n.ref_id AS ref_id, n.namespace AS ns, n.cause_type AS cause_type, n.mechanism AS mechanism LIMIT 1`,
    { ref: refId },
  );
  const row = rows[0];
  if (!row) return null;
  return {
    ref_id: String(row["ref_id"]),
    ...(typeof row["ns"] === "string" ? { namespace: row["ns"] } : {}),
    ...(typeof row["cause_type"] === "string" ? { cause_type: row["cause_type"] } : {}),
    ...(typeof row["mechanism"] === "string" ? { mechanism: row["mechanism"] } : {}),
  };
}

async function lookupProposalNode(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  proposalId: string,
): Promise<{ ref_id: string; namespace?: string } | null> {
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${d.node("p", PROPOSAL_TYPE, { proposal_id: "$pid" })}
     WHERE ${d.live("p")}
     RETURN p.ref_id AS ref_id, p.namespace AS ns`,
    { pid: proposalId },
  );
  if (rows.length === 0) return null;
  const own = rows.find((r) => r["ns"] === b.namespace && !isSealedNamespace(r["ns"]));
  if (own) return { ref_id: String(own["ref_id"]), namespace: String(own["ns"]) };
  if (rows.some((r) => isSealedNamespace(r["ns"]))) {
    return { ref_id: String(rows[0]!["ref_id"]), namespace: SEALED_CLAIMS_NAMESPACE };
  }
  const first = rows[0]!;
  return {
    ref_id: String(first["ref_id"]),
    ...(typeof first["ns"] === "string" ? { namespace: first["ns"] } : {}),
  };
}

/** Parses a `CauseFeedbackPayload` from a `Cause.mechanism` JSON string, or null. */
export function parseCauseFeedbackPayload(raw: unknown): CauseFeedbackPayload | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj["kind"] !== "cause_feedback") return null;
    const decision = obj["decision"];
    if (typeof decision !== "string" || !(CAUSE_FEEDBACK_DECISIONS as readonly string[]).includes(decision)) {
      return null;
    }
    if (typeof obj["proposal_id"] !== "string" || typeof obj["cause_id"] !== "string") return null;
    const signalDepth =
      typeof obj["signal_depth"] === "number" && Number.isFinite(obj["signal_depth"])
        ? Math.max(0, Math.trunc(obj["signal_depth"]))
        : 0;
    const parentDepth =
      typeof obj["parent_depth"] === "number" && Number.isFinite(obj["parent_depth"])
        ? Math.max(0, Math.trunc(obj["parent_depth"]))
        : Math.max(0, signalDepth - (decision === "approve" ? 0 : 1));
    const decidedAt =
      typeof obj["decided_at"] === "number" && Number.isFinite(obj["decided_at"])
        ? Math.trunc(obj["decided_at"])
        : 0;
    const dec = decision as CauseFeedbackDecision;
    return {
      kind: "cause_feedback",
      decision: dec,
      proposal_id: obj["proposal_id"],
      cause_id: obj["cause_id"],
      signal_depth: signalDepth,
      parent_depth: parentDepth,
      re_diagnose: typeof obj["re_diagnose"] === "boolean" ? obj["re_diagnose"] : shouldTriggerRediagnosis(signalDepth, dec),
      capped: typeof obj["capped"] === "boolean" ? obj["capped"] : isFeedbackDepthCapped(signalDepth, dec),
      ...(obj["candidate_fix"] && typeof obj["candidate_fix"] === "object"
        ? { candidate_fix: obj["candidate_fix"] as CauseFeedbackCandidateSummary }
        : {}),
      ...(obj["rung"] && typeof obj["rung"] === "object" ? { rung: obj["rung"] as RungChallenge } : {}),
      ...(typeof obj["note"] === "string" ? { note: obj["note"] } : {}),
      ...(typeof obj["decided_by"] === "string" ? { decided_by: obj["decided_by"] } : {}),
      decided_at: decidedAt,
      ...(typeof obj["parent_signal_ref_id"] === "string" ? { parent_signal_ref_id: obj["parent_signal_ref_id"] } : {}),
    };
  } catch {
    return null;
  }
}

/** Deterministic `Cause.identity_key` for a feedback signal (lowercase alphanumerics). */
export function feedbackIdentityKey(input: {
  decision: CauseFeedbackDecision;
  proposal_id: string;
  rung?: RungChallenge;
  note?: string;
}): string {
  const rungPart = input.rung
    ? `${input.rung.ref_id ?? ""}|${input.rung.why_level ?? ""}|${(input.rung.name ?? "").trim().toLowerCase()}`
    : "";
  // For per-rung `feedback`, multiple distinct notes on the same proposal are distinct signals;
  // for `approve` / `reject` / `rollback`, one decision per proposal is idempotent.
  const notePart = input.decision === "feedback" ? normalizeText(input.note ?? "").toLowerCase() : "";
  const digest = createHash("sha256")
    .update(`cause_feedback\0${input.decision}\0${input.proposal_id.trim()}\0${rungPart}\0${notePart}`, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `feedback${input.decision}${digest}`;
}

/**
 * Resolves the effective `parent_depth` of a Cause proposal before deriving a
 * new feedback signal. Takes the maximum of:
 *   1. explicit `parent_depth` (if provided on the proposal input),
 *   2. the `signal_depth` stored on `parent_signal_ref_id` (if provided),
 *   3. the maximum `signal_depth` of any feedback `Cause` node linked via
 *      `CAUSED` from `cause_id`'s `PARENT_OF*` chain in the graph.
 *
 * Refuses any sealed node encountered while resolving.
 */
export async function resolveProposalSignalDepth(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  input: {
    cause_id?: string;
    parent_depth?: number;
    parent_signal_ref_id?: string;
  },
): Promise<number> {
  assertNonSealedBackend(b);
  let maxDepth =
    typeof input.parent_depth === "number" && Number.isFinite(input.parent_depth)
      ? Math.max(0, Math.trunc(input.parent_depth))
      : 0;

  if (input.parent_signal_ref_id?.trim()) {
    const header = await lookupNodeHeader(b, input.parent_signal_ref_id.trim());
    if (header) {
      if (isSealedNamespace(header.namespace)) {
        throw new CauseFeedbackError(
          "SEALED_BOUNDARY",
          `refused to read parent feedback signal "${header.ref_id}" in namespace "${SEALED_CLAIMS_NAMESPACE}"`,
        );
      }
      const parsed = parseCauseFeedbackPayload(header.mechanism);
      if (parsed) maxDepth = Math.max(maxDepth, parsed.signal_depth);
    }
  }

  const causeId = input.cause_id?.trim();
  if (causeId && UUID_RE.test(causeId)) {
    const chain = await readCauseChain(b, causeId);
    if (chain) {
      // Collect all CAUSED targets across the entire Cause chain.
      const causedRefs = new Set<string>();
      const stack = [chain];
      const visited = new Set<string>();
      while (stack.length > 0) {
        const curr = stack.pop()!;
        if (visited.has(curr.ref_id)) continue;
        visited.add(curr.ref_id);
        for (const c of curr.caused) causedRefs.add(c.ref_id);
        for (const ch of curr.children) stack.push(ch);
      }
      if (causedRefs.size > 0) {
        const d = b.dialect;
        const rows = await b.query(
          `MATCH ${d.node("f", CAUSE_TYPE)}
           WHERE f.ref_id IN $refs
             AND f.namespace <> $sealed
             AND ${d.live("f")}
             AND f.cause_type IN $types
           RETURN f.mechanism AS mechanism`,
          {
            refs: [...causedRefs],
            sealed: SEALED_CLAIMS_NAMESPACE,
            types: [...CAUSE_FEEDBACK_ALL_TYPES],
          },
        );
        for (const row of rows) {
          const parsed = parseCauseFeedbackPayload(row["mechanism"]);
          if (parsed) maxDepth = Math.max(maxDepth, parsed.signal_depth);
        }
      }
    }
  }

  return maxDepth;
}

// ── Core Writers ───────────────────────────────────────────────────────────

function formatFeedbackName(input: {
  decision: CauseFeedbackDecision;
  proposal_id: string;
  rung?: RungChallenge;
  note?: string;
}): string {
  const rungLabel = input.rung?.name
    ? ` (${input.rung.why_level ? `Why ${input.rung.why_level}: ` : ""}${input.rung.name})`
    : input.rung?.why_level
      ? ` (Why ${input.rung.why_level})`
      : "";
  const noteSuffix = input.note ? `: ${normalizeText(input.note).slice(0, 120)}` : "";
  return `Review ${input.decision}${rungLabel} on proposal ${input.proposal_id}${noteSuffix}`;
}

/**
 * Records a structured human review decision (`approve`, per-rung `feedback`,
 * `reject`, or `rollback`) as a learning signal in the graph, linked to the
 * originating `Cause` (and challenged rung, if any) via `ABOUT` and to the
 * `StrutProposal` node (when projected) via `HAS_SOURCE`.
 *
 * Pre-validates all target nodes for the `sealed` boundary before writing any
 * node or edge. Enforces `MAX_FEEDBACK_DEPTH = 2`.
 */
export async function recordCauseFeedback(
  b: CauseBackend,
  input: RecordCauseFeedbackInput,
): Promise<CauseFeedbackRecord> {
  assertNonSealedBackend(b);

  if (!(CAUSE_FEEDBACK_DECISIONS as readonly string[]).includes(input.decision)) {
    throw new CauseFeedbackError(
      "INVALID",
      `invalid decision "${String(input.decision)}": expected one of ${CAUSE_FEEDBACK_DECISIONS.join(", ")}`,
    );
  }
  const proposalId = input.proposal_id?.trim();
  if (!proposalId) throw new CauseFeedbackError("INVALID", "proposal_id is required");
  const causeId = input.cause_id?.trim();
  if (!causeId) throw new CauseFeedbackError("INVALID", "cause_id is required");

  // 1. Pre-validate every external graph target BEFORE writing anything.
  const aboutTargets: string[] = [];

  if (UUID_RE.test(causeId)) {
    const causeHeader = await lookupNodeHeader(b, causeId);
    if (causeHeader) {
      if (isSealedNamespace(causeHeader.namespace)) {
        throw new CauseFeedbackError(
          "SEALED_BOUNDARY",
          `refused to link feedback to Cause "${causeId}" in namespace "${SEALED_CLAIMS_NAMESPACE}"`,
        );
      }
      aboutTargets.push(causeHeader.ref_id);
    }
  }

  const rungRefId = input.rung?.ref_id?.trim();
  if (rungRefId && UUID_RE.test(rungRefId)) {
    const rungHeader = await lookupNodeHeader(b, rungRefId);
    if (rungHeader) {
      if (isSealedNamespace(rungHeader.namespace)) {
        throw new CauseFeedbackError(
          "SEALED_BOUNDARY",
          `refused to link feedback to rung "${rungRefId}" in namespace "${SEALED_CLAIMS_NAMESPACE}"`,
        );
      }
      if (!aboutTargets.includes(rungHeader.ref_id)) aboutTargets.push(rungHeader.ref_id);
    }
  }

  let proposalNodeRef: string | undefined;
  if (input.proposal_node_ref_id?.trim()) {
    const propHeader = await lookupNodeHeader(b, input.proposal_node_ref_id.trim());
    if (propHeader) {
      if (isSealedNamespace(propHeader.namespace)) {
        throw new CauseFeedbackError(
          "SEALED_BOUNDARY",
          `refused to link feedback to StrutProposal "${propHeader.ref_id}" in namespace "${SEALED_CLAIMS_NAMESPACE}"`,
        );
      }
      proposalNodeRef = propHeader.ref_id;
    }
  } else {
    const propHeader = await lookupProposalNode(b, proposalId);
    if (propHeader) {
      if (isSealedNamespace(propHeader.namespace)) {
        throw new CauseFeedbackError(
          "SEALED_BOUNDARY",
          `refused to link feedback to StrutProposal "${proposalId}" in namespace "${SEALED_CLAIMS_NAMESPACE}"`,
        );
      }
      proposalNodeRef = propHeader.ref_id;
    }
  }

  // 2. Resolve depth (validating parent_signal_ref_id for sealed too).
  const parentDepth = await resolveProposalSignalDepth(b, {
    cause_id: causeId,
    ...(input.parent_depth !== undefined ? { parent_depth: input.parent_depth } : {}),
    ...(input.parent_signal_ref_id ? { parent_signal_ref_id: input.parent_signal_ref_id } : {}),
  });
  const signalDepth = nextFeedbackDepth(parentDepth, input.decision);
  const reDiagnose = shouldTriggerRediagnosis(signalDepth, input.decision);
  const capped = isFeedbackDepthCapped(signalDepth, input.decision);

  const note = input.note?.trim() ? normalizeText(input.note) : undefined;
  const decidedAt = input.decided_at ?? nowSeconds();
  const payload: CauseFeedbackPayload = {
    kind: "cause_feedback",
    decision: input.decision,
    proposal_id: proposalId,
    cause_id: causeId,
    signal_depth: signalDepth,
    parent_depth: parentDepth,
    re_diagnose: reDiagnose,
    capped,
    ...(input.candidate_fix ? { candidate_fix: input.candidate_fix } : {}),
    ...(input.rung ? { rung: input.rung } : {}),
    ...(note ? { note } : {}),
    ...(input.decided_by?.trim() ? { decided_by: input.decided_by.trim() } : {}),
    decided_at: decidedAt,
    ...(input.parent_signal_ref_id?.trim() ? { parent_signal_ref_id: input.parent_signal_ref_id.trim() } : {}),
  };

  const identityKey = feedbackIdentityKey({
    decision: input.decision,
    proposal_id: proposalId,
    ...(input.rung ? { rung: input.rung } : {}),
    ...(note ? { note } : {}),
  });
  const causeType = feedbackCauseType(input.decision);
  const name = formatFeedbackName({
    decision: input.decision,
    proposal_id: proposalId,
    ...(input.rung ? { rung: input.rung } : {}),
    ...(note ? { note } : {}),
  });
  const description = note ?? `Human review ${input.decision} on Cause fix proposal ${proposalId} (depth ${signalDepth})`;

  // 3. Write non-root Cause node (root_kind intentionally omitted).
  const written = await b.nodes.write({
    type: CAUSE_TYPE,
    data: {
      identity_key: identityKey,
      name,
      description,
      mechanism: JSON.stringify(payload),
      cause_type: causeType,
    },
  });

  // 4. Write generic directional edges: ABOUT -> Cause (and rung), HAS_SOURCE -> StrutProposal.
  const aboutEdgeRefIds: string[] = [];
  for (const targetRef of aboutTargets) {
    const edge = await b.edges.write({
      edge: CAUSE_EDGES.ABOUT,
      source_ref_id: written.ref_id,
      target_ref_id: targetRef,
    });
    aboutEdgeRefIds.push(edge.ref_id);
  }

  let sourceEdgeRefId: string | undefined;
  if (proposalNodeRef) {
    const edge = await b.edges.write({
      edge: CAUSE_EDGES.HAS_SOURCE,
      source_ref_id: written.ref_id,
      target_ref_id: proposalNodeRef,
      properties: {
        context: JSON.stringify({
          kind: "cause_feedback",
          proposal_id: proposalId,
          decision: input.decision,
          signal_depth: signalDepth,
          re_diagnose: reDiagnose,
          capped,
        }),
      },
    });
    sourceEdgeRefId = edge.ref_id;
  }

  return {
    ref_id: written.ref_id,
    identity_key: identityKey,
    cause_type: causeType,
    name,
    description,
    payload,
    created: written.outcome === "created" || written.outcome === "restored",
    about_edge_ref_ids: aboutEdgeRefIds,
    ...(sourceEdgeRefId ? { source_edge_ref_id: sourceEdgeRefId } : {}),
  };
}

// ── Proposal Hooks ─────────────────────────────────────────────────────────

function extractCauseInputFields(proposal: Pick<Proposal, "input">): {
  cause_id?: string;
  candidate_fix?: CauseFeedbackCandidateSummary;
  signal_depth?: number;
  parent_signal_ref_id?: string;
} {
  if (!proposal.input || typeof proposal.input !== "object") return {};
  const inp = proposal.input as Record<string, unknown>;
  const cf = inp["candidate_fix"] as Partial<CandidateFix> | undefined;
  const causeId =
    typeof inp["cause_id"] === "string" && inp["cause_id"].trim()
      ? inp["cause_id"].trim()
      : typeof cf?.cause_id === "string" && cf.cause_id.trim()
        ? cf.cause_id.trim()
        : undefined;
  const candidateFix =
    cf && typeof cf.lever === "string" && typeof cf.target_ref === "string" && typeof cf.summary === "string"
      ? { lever: cf.lever as FixLever, target_ref: cf.target_ref, summary: cf.summary }
      : undefined;
  const signalDepth =
    typeof inp["signal_depth"] === "number" && Number.isFinite(inp["signal_depth"])
      ? Math.max(0, Math.trunc(inp["signal_depth"]))
      : undefined;
  const parentSignalRefId =
    typeof inp["parent_signal_ref_id"] === "string" && inp["parent_signal_ref_id"].trim()
      ? inp["parent_signal_ref_id"].trim()
      : undefined;
  return {
    ...(causeId ? { cause_id: causeId } : {}),
    ...(candidateFix ? { candidate_fix: candidateFix } : {}),
    ...(signalDepth !== undefined ? { signal_depth: signalDepth } : {}),
    ...(parentSignalRefId ? { parent_signal_ref_id: parentSignalRefId } : {}),
  };
}

/**
 * Hooks a decided `StrutProposal` (`proposal/decide` or `POST /proposals/:id/decide`)
 * to record its outcome as a Cause feedback learning signal in the graph.
 *
 * Strictly ignores non-Cause proposals (existing Claim/Evidence automation,
 * `dream`, `knowledge/edit-page`, `meta/publish-workflow`, etc.) with zero
 * graph reads or writes.
 */
export async function recordCauseProposalDecision(
  b: CauseBackend,
  proposal: Proposal,
  opts: {
    decision?: CauseFeedbackDecision;
    rung?: RungChallenge;
    note?: string;
    decided_by?: string;
    decided_at?: number;
  } = {},
): Promise<RecordProposalDecisionResult> {
  if (!isCauseProposal(proposal)) {
    return { recorded: false, reason: "not_cause_proposal" };
  }

  let decision: CauseFeedbackDecision | undefined = opts.decision;
  if (!decision) {
    if (proposal.status === "applied") {
      decision = "approve";
    } else if (proposal.status === "rejected") {
      decision = opts.rung ? "feedback" : "reject";
    } else {
      return { recorded: false, reason: "not_decided" };
    }
  }

  const fields = extractCauseInputFields(proposal);
  if (!fields.cause_id) {
    return { recorded: false, reason: "missing_cause_id" };
  }

  const decidedAt =
    opts.decided_at ??
    (proposal.decision?.at ? Math.floor(Date.parse(proposal.decision.at) / 1000) || nowSeconds() : nowSeconds());
  const decidedBy = opts.decided_by ?? proposal.decision?.by;
  const note = opts.note ?? proposal.decision?.reason;

  const feedback = await recordCauseFeedback(b, {
    decision,
    proposal_id: proposal.id,
    cause_id: fields.cause_id,
    ...(fields.candidate_fix ? { candidate_fix: fields.candidate_fix } : {}),
    ...(opts.rung ? { rung: opts.rung } : {}),
    ...(note ? { note } : {}),
    ...(decidedBy ? { decided_by: decidedBy } : {}),
    decided_at: decidedAt,
    ...(fields.signal_depth !== undefined ? { parent_depth: fields.signal_depth } : {}),
    ...(fields.parent_signal_ref_id ? { parent_signal_ref_id: fields.parent_signal_ref_id } : {}),
  });

  return { recorded: true, feedback };
}

/**
 * Records a human-triggered one-click rollback of an applied Cause-driven fix
 * as a `rollback` learning signal in the graph (subject to the same depth cap
 * of 2 and sealed boundary as `reject` and `feedback`).
 */
export async function recordCauseRollbackFeedback(
  b: CauseBackend,
  proposal: Proposal,
  receipt: CauseRollbackReceipt,
  opts: { reason?: string; by?: string } = {},
): Promise<RecordProposalDecisionResult> {
  if (!isCauseProposal(proposal)) {
    return { recorded: false, reason: "not_cause_proposal" };
  }
  const fields = extractCauseInputFields(proposal);
  const causeId = receipt.cause_id || fields.cause_id;
  if (!causeId) {
    return { recorded: false, reason: "missing_cause_id" };
  }

  const decidedAt = Math.floor(Date.parse(receipt.rolled_back_at) / 1000) || nowSeconds();
  const feedback = await recordCauseFeedback(b, {
    decision: "rollback",
    proposal_id: proposal.id,
    cause_id: causeId,
    ...(fields.candidate_fix ? { candidate_fix: fields.candidate_fix } : {}),
    note: opts.reason?.trim() || `Rolled back ${receipt.lever} fix on "${receipt.target_ref}"`,
    ...(opts.by ?? receipt.rolled_back_by ? { decided_by: opts.by ?? receipt.rolled_back_by } : {}),
    decided_at: decidedAt,
    ...(fields.signal_depth !== undefined ? { parent_depth: fields.signal_depth } : {}),
    ...(fields.parent_signal_ref_id ? { parent_signal_ref_id: fields.parent_signal_ref_id } : {}),
  });

  return { recorded: true, feedback };
}

// ── Readers & Queue Conversion ─────────────────────────────────────────────

export interface ListCauseFeedbackOptions {
  cause_id?: string;
  proposal_id?: string;
  decisions?: readonly CauseFeedbackDecision[];
  /** Only return signals eligible for re-diagnosis (`re_diagnose === true && signal_depth <= 2`). */
  onlyRediagnosable?: boolean;
  /** Exclude signals already linked by an incoming live `(:Cause)-[:CAUSED]->` edge. */
  excludeDiagnosed?: boolean;
  since?: number;
  limit?: number;
}

export interface ListCauseFeedbackResult {
  items: CauseFeedbackRecord[];
  skipped_diagnosed: number;
  skipped_capped: number;
}

/**
 * Lists recorded Cause review feedback learning signals in the active
 * non-sealed namespace, newest first.
 */
export async function listCauseFeedbackSignals(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  opts: ListCauseFeedbackOptions = {},
): Promise<ListCauseFeedbackResult> {
  if (isSealedNamespace(b.namespace)) {
    return { items: [], skipped_diagnosed: 0, skipped_capped: 0 };
  }
  const d = b.dialect;
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const types = opts.decisions?.length
    ? opts.decisions.map(feedbackCauseType)
    : [...CAUSE_FEEDBACK_ALL_TYPES];

  const rows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE)}
     WHERE c.namespace = $ns AND c.namespace <> $sealed
       AND ${d.live("c")}
       AND c.cause_type IN $types
     RETURN ${d.project("c", ["ref_id", "identity_key", "name", "description", "mechanism", "cause_type"])} AS c`,
    { ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE, types },
  );

  let skippedCapped = 0;
  let records: CauseFeedbackRecord[] = [];
  for (const row of rows) {
    const c = row["c"] as Record<string, unknown>;
    const payload = parseCauseFeedbackPayload(c["mechanism"]);
    if (!payload) continue;
    if (opts.cause_id && payload.cause_id !== opts.cause_id) continue;
    if (opts.proposal_id && payload.proposal_id !== opts.proposal_id) continue;
    if (opts.since !== undefined && payload.decided_at < opts.since) continue;
    if (opts.onlyRediagnosable) {
      if (payload.capped || payload.signal_depth > MAX_FEEDBACK_DEPTH) {
        skippedCapped++;
        continue;
      }
      if (!payload.re_diagnose) continue;
    }
    records.push({
      ref_id: String(c["ref_id"]),
      identity_key: String(c["identity_key"] ?? ""),
      cause_type: String(c["cause_type"] ?? ""),
      name: String(c["name"] ?? ""),
      ...(typeof c["description"] === "string" ? { description: c["description"] } : {}),
      payload,
      created: false,
      about_edge_ref_ids: [],
    });
  }

  records.sort(
    (a, bRec) =>
      bRec.payload.decided_at - a.payload.decided_at || a.ref_id.localeCompare(bRec.ref_id),
  );

  let skippedDiagnosed = 0;
  if (opts.excludeDiagnosed && records.length > 0) {
    const diagnosed = await findCauseDiagnosedTargets(
      b,
      records.map((r) => r.ref_id),
    );
    const before = records.length;
    records = records.filter((r) => !diagnosed.has(r.ref_id));
    skippedDiagnosed = before - records.length;
  }

  return {
    items: records.slice(0, limit),
    skipped_diagnosed: skippedDiagnosed,
    skipped_capped: skippedCapped,
  };
}

/** Converts a `CauseFeedbackRecord` into a `HumanCorrectionSignal` for diagnosis intake. */
export function causeFeedbackToHumanCorrection(record: CauseFeedbackRecord): HumanCorrectionSignal {
  const p = record.payload;
  return {
    origin: "cause_feedback",
    target_ref_id: record.ref_id,
    target_type: CAUSE_TYPE,
    proposal_id: p.proposal_id,
    cause_id: p.cause_id,
    decision: p.decision,
    ...(p.rung ? { rung: p.rung } : {}),
    channel: "cause_review",
    ...(p.decided_by ? { corrected_by: p.decided_by } : {}),
    correction_text: p.note ?? record.description ?? record.name,
    observed_at: p.decided_at,
    signal_depth: p.signal_depth,
  };
}

// ── Async Hook Tracking (for createStrut.ts + deterministic tests) ─────────

const inFlightFeedback = new Set<Promise<unknown>>();

/** Track a detached feedback recording promise so callers/tests can await settlement. */
export function trackCauseFeedback<T>(p: Promise<T>): Promise<T> {
  inFlightFeedback.add(p);
  void p.finally(() => {
    inFlightFeedback.delete(p);
  });
  return p;
}

/** Wait for all in-flight detached Cause feedback writes to settle. */
export async function causeFeedbackSettled(): Promise<void> {
  while (inFlightFeedback.size > 0) {
    await Promise.allSettled([...inFlightFeedback]);
  }
}
