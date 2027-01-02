/**
 * Epistemic Graph Cause layer: sealed-safe diagnosis reads, chained Cause
 * read/write helpers, strict UUIDv4 `ref_id` bridging, and run-level Undo.
 *
 * Topology:
 *   Root Cause —ABOUT→       Target Artifact (Concept | StrutWorkflow | StrutStep | StrutApp | …)
 *   Root Cause —PARENT_OF→   Intermediate Cause —PARENT_OF→ Symptom Cause
 *   Symptom Cause —CAUSED→   Evidence (refuted) | Error     (always by graph `ref_id`)
 *   Symptom Cause —HAS_SOURCE→ StrutRun | StrutAgentSession (provenance)
 *
 * Invariants:
 *   1. Sealed boundary: automated diagnosis reads unconditionally enforce
 *      `namespace <> 'sealed'`. Cause link writes refuse any target (or source)
 *      in `namespace = 'sealed'`.
 *   2. Root-only targeting: ONLY the top Root Cause carries `root_kind`
 *      (`concept | prompt | tool | workflow | model`) and links via `ABOUT`
 *      to a controllable target artifact. Intermediate and Symptom Causes
 *      never carry `root_kind` or `ABOUT`.
 *   3. Graph `ref_id` bridge: `CAUSED` edges targeting `Evidence` always
 *      resolve 32-char epistemic `Evidence.id` values to UUIDv4 graph `ref_id`s
 *      before writing, keeping `Claim -[:EVIDENCED_BY]-> Evidence` untouched.
 *   4. Run-level Undo: newly created Cause nodes carry `diagnosis_run_id`,
 *      `CAUSED` edges carry `how: "diagnosis:<runId>"`, and `HAS_SOURCE` edges
 *      carry `diagnosis_run_id` in JSON `context`, so `revertCauseRun(runId)`
 *      removes a bad run's edges and orphaned Causes on both Neo4j and LadybugDB.
 *
 * Type-only engine imports: never loads neo4j-driver by itself.
 */
import { createHash } from "node:crypto";
import type { GraphBackend } from "./backend.js";
import {
  CLAIM_EDGES,
  CLAIM_TYPE,
  EVIDENCE_TYPE,
  SEALED_CLAIMS_NAMESPACE,
  isSealedNamespace,
} from "./claims.js";
import type { Dialect } from "./engine.js";
import { CAUSE_TYPE, ERROR_TYPE } from "./seed-types.js";
import { typeLabelOf } from "./strut-schemas.js";

// ── Vocabulary & Errors ─────────────────────────────────────────────────────

/** The five controllable fix levers a Root Cause may target. */
export const ROOT_KINDS = ["concept", "prompt", "tool", "workflow", "model"] as const;
export type RootKind = (typeof ROOT_KINDS)[number];

const ROOT_KIND_SET: ReadonlySet<string> = new Set(ROOT_KINDS);

export function isRootKind(value: unknown): value is RootKind {
  return typeof value === "string" && ROOT_KIND_SET.has(value);
}

/** Existing generic directional edges reused by the Cause layer. */
export const CAUSE_EDGES = {
  PARENT_OF: "PARENT_OF",
  ABOUT: "ABOUT",
  CAUSED: "CAUSED",
  HAS_SOURCE: "HAS_SOURCE",
} as const;

export type CauseErrorCode = "INVALID" | "NOT_FOUND" | "SEALED_BOUNDARY" | "REFUSED";

export class CauseError extends Error {
  constructor(
    readonly code: CauseErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CauseError";
  }
}

export type CauseBackend = Pick<GraphBackend, "query" | "tx" | "namespace" | "dialect" | "nodes" | "edges">;

const DIAGNOSIS_HOW_PREFIX = "diagnosis:";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nowSeconds = () => Math.trunc(Date.now() / 1000);

/** Edge `how` stamp for `Cause -[:CAUSED]->` edges written by a diagnosis run. */
export function diagnosisHow(runId: string): string {
  return `${DIAGNOSIS_HOW_PREFIX}${runId}`;
}

/** Extracts the diagnosis run ID from a `CAUSED.how` stamp, or undefined. */
export function parseDiagnosisRunIdFromHow(how: unknown): string | undefined {
  if (typeof how !== "string" || !how.startsWith(DIAGNOSIS_HOW_PREFIX)) return undefined;
  const id = how.slice(DIAGNOSIS_HOW_PREFIX.length).trim();
  return id || undefined;
}

/** Serializes `diagnosis_run_id` into a `HAS_SOURCE.context` JSON string. */
export function diagnosisSourceContext(runId: string, context?: string): string {
  if (context) {
    try {
      const parsed: unknown = JSON.parse(context);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return JSON.stringify({ ...(parsed as Record<string, unknown>), diagnosis_run_id: runId });
      }
    } catch {
      // Plain text context: preserve under `note`.
    }
    return JSON.stringify({ diagnosis_run_id: runId, note: context });
  }
  return JSON.stringify({ diagnosis_run_id: runId });
}

/** Extracts `diagnosis_run_id` from a `HAS_SOURCE.context` JSON string, or undefined. */
export function parseDiagnosisRunIdFromContext(context: unknown): string | undefined {
  if (typeof context !== "string" || !context.includes("diagnosis_run_id")) return undefined;
  try {
    const parsed = JSON.parse(context) as Record<string, unknown>;
    const id = parsed?.["diagnosis_run_id"];
    return typeof id === "string" && id.trim() ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

// ── Deterministic Identity Keys ─────────────────────────────────────────────

const normalizeKeyPart = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Deterministic `identity_key` for a Root Cause, keyed on
 * `(root_kind, normalized target_ref, normalized statement)` so recurring
 * failures with different surface symptoms merge onto the same Root Cause.
 * Uses lowercase alphanumerics so jarvis's `node_key` sanitizer never collides.
 */
export function rootCauseIdentityKey(input: { root_kind: RootKind; target_ref: string; statement: string }): string {
  if (!isRootKind(input.root_kind)) {
    throw new CauseError("INVALID", `invalid root_kind "${String(input.root_kind)}": expected one of ${ROOT_KINDS.join(", ")}`);
  }
  const target = normalizeKeyPart(input.target_ref);
  const statement = normalizeKeyPart(input.statement);
  if (!target) throw new CauseError("INVALID", "root Cause target_ref is required");
  if (!statement) throw new CauseError("INVALID", "root Cause statement is required");
  const digest = createHash("sha256").update(`root\0${input.root_kind}\0${target}\0${statement}`, "utf8").digest("hex").slice(0, 24);
  return `root${input.root_kind}${digest}`;
}

/**
 * Deterministic `identity_key` for an intermediate or symptom Cause scoped
 * under its parent Cause's `identity_key`.
 */
export function stepCauseIdentityKey(input: { parent_identity_key: string; role: "intermediate" | "symptom"; name: string }): string {
  const parent = normalizeKeyPart(input.parent_identity_key);
  const name = normalizeKeyPart(input.name);
  if (!parent) throw new CauseError("INVALID", "parent_identity_key is required");
  if (!name) throw new CauseError("INVALID", `${input.role} Cause name is required`);
  const digest = createHash("sha256").update(`${input.role}\0${parent}\0${name}`, "utf8").digest("hex").slice(0, 24);
  return `${input.role}${digest}`;
}

// ── Shared Dialect Helpers ──────────────────────────────────────────────────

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

interface NodeHeader {
  ref_id: string;
  type?: string;
  namespace?: string;
}

async function readNodeHeader(b: CauseBackend, refId: string): Promise<NodeHeader | null> {
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${anyNode(d, "n", "ref_id: $ref")} WHERE ${d.live("n")}
     RETURN n.ref_id AS ref_id, ${d.typeOf("n")} AS t, n.namespace AS ns LIMIT 1`,
    { ref: refId },
  );
  const row = rows[0];
  if (!row) return null;
  return {
    ref_id: String(row["ref_id"]),
    type: resolveNodeType(row["t"]),
    namespace: typeof row["ns"] === "string" ? row["ns"] : undefined,
  };
}

function assertNonSealedBackend(b: Pick<CauseBackend, "namespace">): void {
  if (isSealedNamespace(b.namespace)) {
    throw new CauseError("SEALED_BOUNDARY", `Cause operations are refused in the "${SEALED_CLAIMS_NAMESPACE}" namespace`);
  }
}

async function assertNonSealedTarget(b: CauseBackend, refId: string, label: string): Promise<NodeHeader> {
  if (!refId || !refId.trim()) throw new CauseError("INVALID", `${label} ref_id is required`);
  const node = await readNodeHeader(b, refId);
  if (!node) throw new CauseError("NOT_FOUND", `${label} node "${refId}" not found`);
  if (isSealedNamespace(node.namespace)) {
    throw new CauseError("SEALED_BOUNDARY", `refused to link Cause to ${label} "${refId}" in namespace "${SEALED_CLAIMS_NAMESPACE}"`);
  }
  return node;
}

// ── Wave 1: Sealed-Safe Diagnosis Reads ─────────────────────────────────────

export interface DiagnosisReadOptions {
  /** Only include signals observed/seen at or after this epoch-second timestamp. */
  since?: number;
  /** Maximum rows to return (default 100, capped at 500). */
  limit?: number;
  /** Exclude signals that already have an incoming live `Cause -[:CAUSED]->` edge. */
  excludeDiagnosed?: boolean;
  /** Include retired/superseded Claims (default false). */
  includeRetiredClaims?: boolean;
  /** Include fixed Error nodes (default false). */
  includeFixedErrors?: boolean;
}

export interface OpenRefutedEvidence {
  evidence_ref_id: string;
  evidence_id: string;
  name: string;
  description?: string;
  content?: string;
  evidence_mode?: string;
  observed_at?: number;
  created_at?: number;
  strength: number;
  claim_ref_id: string;
  claim_id: string;
  claim_text: string;
  source?: {
    ref_id: string;
    type?: string;
    run_id?: string;
    context?: string;
  };
}

export interface OpenDiagnosisError {
  ref_id: string;
  error_key: string;
  title: string;
  error_kind: string;
  error_place: string;
  error_message: string;
  error_sample?: string;
  step_type?: string;
  log_ref?: string;
  first_seen_at: number;
  last_seen_at: number;
  seen_count: number;
  first_version?: string;
  last_version?: string;
}

export interface OpenDiagnosisSignals {
  evidence: OpenRefutedEvidence[];
  errors: OpenDiagnosisError[];
}

const EVIDENCE_READ_FIELDS = ["ref_id", "id", "name", "description", "content", "evidence_mode", "observed_at", "created_at"] as const;
const ERROR_READ_FIELDS = [
  "ref_id", "error_key", "title", "error_kind", "error_place", "error_message",
  "error_sample", "step_type", "log_ref", "first_seen_at", "last_seen_at",
  "seen_count", "first_version", "last_version",
] as const;

const clampLimit = (limit?: number) => Math.max(1, Math.min(limit ?? 100, 500));

/** Ref_ids of targets that already have an incoming live `Cause -[:CAUSED]->` edge. */
async function diagnosedTargetRefs(b: CauseBackend, targetRefs: readonly string[]): Promise<Set<string>> {
  if (targetRefs.length === 0) return new Set();
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE)}-[r:\`${CAUSE_EDGES.CAUSED}\`]->${anyNode(d, "t")}
     WHERE t.ref_id IN $refs
       AND c.namespace <> $sealed AND t.namespace <> $sealed
       AND ${d.live("c")} AND ${d.edgeLive("r")} AND ${d.live("t")}
     RETURN DISTINCT t.ref_id AS ref`,
    { refs: targetRefs, sealed: SEALED_CLAIMS_NAMESPACE },
  );
  return new Set(rows.map((r) => String(r["ref"])));
}

/**
 * Safe diagnosis read: fetches open refuted `Evidence` (collected, `strength < 0`)
 * joined with its `Claim` context and optional `HAS_SOURCE`, with
 * `namespace <> 'sealed'` enforced unconditionally on every node.
 */
export async function listOpenRefutedEvidence(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  opts: DiagnosisReadOptions = {},
): Promise<OpenRefutedEvidence[]> {
  if (isSealedNamespace(b.namespace)) return [];
  const d = b.dialect;
  const limit = clampLimit(opts.limit);
  const activeClaimFilter = opts.includeRetiredClaims ? "" : " AND c.belief_valid_to IS NULL";
  const rows = await b.query(
    `MATCH ${d.node("c", CLAIM_TYPE)}-[eb:\`${CLAIM_EDGES.EVIDENCED_BY}\`]->${d.node("e", EVIDENCE_TYPE)}
     WHERE c.namespace = $ns AND e.namespace = $ns
       AND c.namespace <> $sealed AND e.namespace <> $sealed
       AND ${d.live("c")} AND ${d.edgeLive("eb")} AND ${d.live("e")}
       ${activeClaimFilter}
       AND e.evidence_status = 'collected'
       AND eb.strength < 0
     RETURN ${d.project("e", EVIDENCE_READ_FIELDS)} AS ev,
            eb.strength AS strength,
            c.ref_id AS claim_ref_id,
            c.id AS claim_id,
            c.claim_text AS claim_text`,
    { ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE },
  );

  let items: OpenRefutedEvidence[] = rows.map((row) => {
    const ev = compact<Record<string, unknown>>(row["ev"] as Record<string, unknown>);
    const item: OpenRefutedEvidence = {
      evidence_ref_id: String(ev["ref_id"]),
      evidence_id: String(ev["id"]),
      name: String(ev["name"] ?? ""),
      strength: Number(row["strength"]),
      claim_ref_id: String(row["claim_ref_id"]),
      claim_id: String(row["claim_id"]),
      claim_text: String(row["claim_text"] ?? ""),
    };
    if (typeof ev["description"] === "string") item.description = ev["description"];
    if (typeof ev["content"] === "string") item.content = ev["content"];
    if (typeof ev["evidence_mode"] === "string") item.evidence_mode = ev["evidence_mode"];
    if (typeof ev["observed_at"] === "number") item.observed_at = ev["observed_at"];
    if (typeof ev["created_at"] === "number") item.created_at = ev["created_at"];
    return item;
  });

  if (opts.since !== undefined) {
    const sinceSec = opts.since;
    items = items.filter((item) => {
      const ts = item.observed_at ?? (item.created_at !== undefined ? Math.floor(item.created_at / 1000) : 0);
      return ts >= sinceSec;
    });
  }

  // Sort newest first deterministically before applying excludeDiagnosed / limit.
  items.sort((a, bItem) => {
    const aSec = a.observed_at ?? Math.floor((a.created_at ?? 0) / 1000);
    const bSec = bItem.observed_at ?? Math.floor((bItem.created_at ?? 0) / 1000);
    return bSec - aSec || (bItem.created_at ?? 0) - (a.created_at ?? 0) || a.evidence_id.localeCompare(bItem.evidence_id);
  });

  if (opts.excludeDiagnosed && items.length > 0) {
    const diagnosed = await diagnosedTargetRefs(b as CauseBackend, items.map((i) => i.evidence_ref_id));
    items = items.filter((i) => !diagnosed.has(i.evidence_ref_id));
  }

  items = items.slice(0, limit);
  if (items.length === 0) return items;

  // Join optional HAS_SOURCE provenance in a second Dialect statement (Ladybug-safe).
  const srcRows = await b.query(
    `MATCH ${d.node("e", EVIDENCE_TYPE)}-[hs:\`${CLAIM_EDGES.HAS_SOURCE}\`]->${anyNode(d, "src")}
     WHERE e.ref_id IN $refs
       AND e.namespace <> $sealed AND src.namespace <> $sealed
       AND ${d.live("e")} AND ${d.edgeLive("hs")} AND ${d.live("src")}
     RETURN e.ref_id AS ev_ref, src.ref_id AS src_ref, ${d.typeOf("src")} AS src_t,
            src.run_id AS run_id, hs.context AS context`,
    { refs: items.map((i) => i.evidence_ref_id), sealed: SEALED_CLAIMS_NAMESPACE },
  );
  const srcByEv = new Map<string, OpenRefutedEvidence["source"]>();
  for (const r of srcRows) {
    const evRef = String(r["ev_ref"]);
    if (srcByEv.has(evRef)) continue;
    srcByEv.set(evRef, {
      ref_id: String(r["src_ref"]),
      ...(resolveNodeType(r["src_t"]) ? { type: resolveNodeType(r["src_t"]) } : {}),
      ...(typeof r["run_id"] === "string" ? { run_id: r["run_id"] } : {}),
      ...(typeof r["context"] === "string" ? { context: r["context"] } : {}),
    });
  }
  for (const item of items) {
    const src = srcByEv.get(item.evidence_ref_id);
    if (src) item.source = src;
  }

  return items;
}

/**
 * Safe diagnosis read: fetches open (unfixed) `Error` nodes with
 * `namespace <> 'sealed'` enforced unconditionally.
 */
export async function listOpenErrors(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  opts: DiagnosisReadOptions = {},
): Promise<OpenDiagnosisError[]> {
  if (isSealedNamespace(b.namespace)) return [];
  const d = b.dialect;
  const limit = clampLimit(opts.limit);
  const fixedFilter = opts.includeFixedErrors ? "" : " AND e.fixed_at IS NULL";
  const sinceFilter = opts.since !== undefined ? " AND e.last_seen_at >= $since" : "";
  const rows = await b.query(
    `MATCH ${d.node("e", ERROR_TYPE)}
     WHERE e.namespace = $ns AND e.namespace <> $sealed
       AND ${d.live("e")}
       ${fixedFilter}
       ${sinceFilter}
     RETURN ${d.project("e", ERROR_READ_FIELDS)} AS err`,
    {
      ns: b.namespace,
      sealed: SEALED_CLAIMS_NAMESPACE,
      ...(opts.since !== undefined ? { since: opts.since } : {}),
    },
  );

  let items = rows.map((r) => compact<OpenDiagnosisError>(r["err"] as Record<string, unknown>));
  items.sort((a, bItem) => bItem.last_seen_at - a.last_seen_at || a.error_key.localeCompare(bItem.error_key));

  if (opts.excludeDiagnosed && items.length > 0) {
    const diagnosed = await diagnosedTargetRefs(b as CauseBackend, items.map((i) => i.ref_id));
    items = items.filter((i) => !diagnosed.has(i.ref_id));
  }

  return items.slice(0, limit);
}

/**
 * Safe diagnosis read combining open refuted `Evidence` and open `Error` nodes
 * with `namespace <> 'sealed'` enforced unconditionally.
 */
export async function readOpenDiagnosisSignals(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  opts: DiagnosisReadOptions = {},
): Promise<OpenDiagnosisSignals> {
  const [evidence, errors] = await Promise.all([
    listOpenRefutedEvidence(b, opts),
    listOpenErrors(b, opts),
  ]);
  return { evidence, errors };
}

// ── ref_id Bridge & Sealed Write Guards ─────────────────────────────────────

/**
 * Resolves a 32-char epistemic `Evidence.id` (or an existing UUIDv4 graph
 * `ref_id`) to its UUIDv4 graph `ref_id`. Explicitly rejects any `Evidence`
 * node living in `namespace = "sealed"` with `CauseError("SEALED_BOUNDARY")`.
 */
export async function resolveEvidenceRefId(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  idOrRefId: string,
): Promise<{ ref_id: string; id: string } | null> {
  const key = idOrRefId.trim();
  if (!key) throw new CauseError("INVALID", "evidence id or ref_id is required");
  const d = b.dialect;
  const rows = UUID_RE.test(key)
    ? await b.query(
        `MATCH ${d.node("e", EVIDENCE_TYPE, { ref_id: "$key" })} WHERE ${d.live("e")}
         RETURN e.ref_id AS ref_id, e.id AS id, e.namespace AS ns LIMIT 1`,
        { key },
      )
    : await b.query(
        `MATCH ${d.node("e", EVIDENCE_TYPE, { id: "$key" })} WHERE ${d.live("e")}
         RETURN e.ref_id AS ref_id, e.id AS id, e.namespace AS ns`,
        { key },
      );

  if (rows.length === 0) return null;
  // Prefer the backend's own namespace if present; reject if the only match (or any match for that id) is sealed.
  const own = rows.find((r) => r["ns"] === b.namespace && !isSealedNamespace(r["ns"]));
  if (own) return { ref_id: String(own["ref_id"]), id: String(own["id"]) };
  if (rows.some((r) => isSealedNamespace(r["ns"]))) {
    throw new CauseError("SEALED_BOUNDARY", `refused to resolve Evidence "${key}" in namespace "${SEALED_CLAIMS_NAMESPACE}"`);
  }
  const first = rows[0]!;
  return { ref_id: String(first["ref_id"]), id: String(first["id"]) };
}

async function assertCauseNode(b: CauseBackend, causeRefId: string): Promise<{ ref_id: string; root_kind?: string; namespace?: string }> {
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE, { ref_id: "$ref" })} WHERE ${d.live("c")}
     RETURN c.ref_id AS ref_id, c.root_kind AS root_kind, c.namespace AS ns LIMIT 1`,
    { ref: causeRefId },
  );
  const row = rows[0];
  if (!row) throw new CauseError("NOT_FOUND", `Cause "${causeRefId}" not found`);
  const ns = typeof row["ns"] === "string" ? row["ns"] : undefined;
  if (isSealedNamespace(ns)) {
    throw new CauseError("SEALED_BOUNDARY", `Cause "${causeRefId}" lives in namespace "${SEALED_CLAIMS_NAMESPACE}"`);
  }
  return {
    ref_id: String(row["ref_id"]),
    ...(typeof row["root_kind"] === "string" && row["root_kind"] ? { root_kind: row["root_kind"] } : {}),
    namespace: ns,
  };
}

/**
 * Guarded `Cause -[:CAUSED]-> target` link helper.
 * Accepts either a UUIDv4 `target_ref_id` or a 32-char epistemic `evidence_id`
 * (resolved to its UUIDv4 graph `ref_id` first). Refuses any target in
 * `namespace = "sealed"`.
 */
export async function linkCauseCaused(
  b: CauseBackend,
  input: {
    cause_ref_id: string;
    target_ref_id?: string;
    evidence_id?: string;
    diagnosis_run_id: string;
    at?: number;
  },
): Promise<{ edge_ref_id: string; target_ref_id: string; created: boolean }> {
  assertNonSealedBackend(b);
  const runId = input.diagnosis_run_id.trim();
  if (!runId) throw new CauseError("INVALID", "diagnosis_run_id is required");
  await assertCauseNode(b, input.cause_ref_id);

  let targetRefId: string;
  if (input.evidence_id) {
    const resolved = await resolveEvidenceRefId(b, input.evidence_id);
    if (!resolved) throw new CauseError("NOT_FOUND", `Evidence "${input.evidence_id}" not found`);
    targetRefId = resolved.ref_id;
  } else if (input.target_ref_id) {
    const target = await assertNonSealedTarget(b, input.target_ref_id, "CAUSED target");
    targetRefId = target.ref_id;
  } else {
    throw new CauseError("INVALID", "linkCauseCaused requires either target_ref_id or evidence_id");
  }

  const res = await b.edges.write({
    edge: CAUSE_EDGES.CAUSED,
    source_ref_id: input.cause_ref_id,
    target_ref_id: targetRefId,
    properties: { how: diagnosisHow(runId), at: input.at ?? nowSeconds() },
  });
  return { edge_ref_id: res.ref_id, target_ref_id: res.target_ref_id, created: res.created };
}

/**
 * Guarded `Cause -[:HAS_SOURCE]-> target` link helper (e.g. `StrutRun` or
 * `StrutAgentSession`). Refuses any target in `namespace = "sealed"`.
 */
export async function linkCauseSource(
  b: CauseBackend,
  input: {
    cause_ref_id: string;
    source_ref_id: string;
    diagnosis_run_id: string;
    context?: string;
    start_time?: number;
    end_time?: number;
    post_url?: string;
  },
): Promise<{ edge_ref_id: string; target_ref_id: string; created: boolean }> {
  assertNonSealedBackend(b);
  const runId = input.diagnosis_run_id.trim();
  if (!runId) throw new CauseError("INVALID", "diagnosis_run_id is required");
  await assertCauseNode(b, input.cause_ref_id);
  const target = await assertNonSealedTarget(b, input.source_ref_id, "HAS_SOURCE target");

  const props: Record<string, unknown> = {
    context: diagnosisSourceContext(runId, input.context),
  };
  if (input.start_time !== undefined) props["start_time"] = input.start_time;
  if (input.end_time !== undefined) props["end_time"] = input.end_time;
  if (input.post_url !== undefined) props["post_url"] = input.post_url;

  const res = await b.edges.write({
    edge: CAUSE_EDGES.HAS_SOURCE,
    source_ref_id: input.cause_ref_id,
    target_ref_id: target.ref_id,
    properties: props,
  });
  return { edge_ref_id: res.ref_id, target_ref_id: res.target_ref_id, created: res.created };
}

/**
 * Guarded `Root Cause -[:ABOUT]-> target artifact` link helper.
 * Enforces the root-only targeting rule (only a Cause carrying `root_kind`
 * may link via `ABOUT`) and refuses any target in `namespace = "sealed"`.
 */
export async function linkCauseAbout(
  b: CauseBackend,
  input: {
    cause_ref_id: string;
    target_ref_id: string;
  },
): Promise<{ edge_ref_id: string; target_ref_id: string; created: boolean }> {
  assertNonSealedBackend(b);
  const cause = await assertCauseNode(b, input.cause_ref_id);
  if (!isRootKind(cause.root_kind)) {
    throw new CauseError(
      "REFUSED",
      `only a Root Cause carrying root_kind (${ROOT_KINDS.join(" | ")}) may link via ABOUT to a target artifact`,
    );
  }
  const target = await assertNonSealedTarget(b, input.target_ref_id, "ABOUT target");
  const res = await b.edges.write({
    edge: CAUSE_EDGES.ABOUT,
    source_ref_id: cause.ref_id,
    target_ref_id: target.ref_id,
  });
  return { edge_ref_id: res.ref_id, target_ref_id: res.target_ref_id, created: res.created };
}

// ── Wave 2: Chained Cause Read/Write & Run-Level Undo ───────────────────────

export interface RootCauseInput {
  /** Optional explicit key; defaults to `rootCauseIdentityKey({ root_kind, target_ref, statement: name })`. */
  identity_key?: string;
  name: string;
  description?: string;
  mechanism?: string;
  /** Required on Root Cause: `concept | prompt | tool | workflow | model`. */
  root_kind: RootKind;
  cause_type?: string;
  /** Controllable target artifact identifier (e.g. Concept name, workflow/step/app name). */
  target_ref: string;
  /** Optional graph `ref_id` of the target artifact node (`Concept`, `StrutWorkflow`, `StrutStep`, `StrutApp`, …) for `Root Cause -[:ABOUT]-> target`. */
  target_node_ref_id?: string;
}

export interface ChainStepInput {
  /** Optional explicit key; defaults to `stepCauseIdentityKey({ parent_identity_key, role, name })`. */
  identity_key?: string;
  name: string;
  description?: string;
  mechanism?: string;
  cause_type?: string;
}

export type CausedTargetInput =
  | { ref_id: string; evidence_id?: never }
  | { evidence_id: string; ref_id?: never };

export interface SourceTargetInput {
  ref_id: string;
  context?: string;
  start_time?: number;
  end_time?: number;
  post_url?: string;
}

export interface WriteCauseChainInput {
  diagnosis_run_id: string;
  root: RootCauseInput;
  /** Optional intermediate causes ordered top-down (closest to root first). */
  intermediates?: readonly ChainStepInput[];
  /** Optional leaf symptom cause; if omitted, the root (or last intermediate) is the leaf. */
  symptom?: ChainStepInput;
  /** Refuted `Evidence` (by 32-char `evidence_id` or UUIDv4 `ref_id`) and/or `Error` nodes linked from the leaf via `CAUSED`. */
  caused?: readonly CausedTargetInput[];
  /** Originating `StrutRun` or `StrutAgentSession` nodes linked from the leaf via `HAS_SOURCE`. */
  sources?: readonly SourceTargetInput[];
  /** Epoch seconds for `CAUSED.at` (default: now). */
  at?: number;
}

export interface WrittenCauseNode {
  ref_id: string;
  identity_key: string;
  name: string;
  created: boolean;
}

export interface WriteCauseChainResult {
  diagnosis_run_id: string;
  root: WrittenCauseNode;
  intermediates: WrittenCauseNode[];
  symptom?: WrittenCauseNode;
  leaf: WrittenCauseNode;
  about_edge_ref_id?: string;
  parent_edge_ref_ids: string[];
  caused_edges: Array<{ edge_ref_id: string; target_ref_id: string; created: boolean }>;
  source_edges: Array<{ edge_ref_id: string; target_ref_id: string; created: boolean }>;
}

function assertNonRootStep(step: ChainStepInput, role: "intermediate" | "symptom"): void {
  const raw = step as unknown as Record<string, unknown>;
  if (raw["root_kind"] !== undefined && raw["root_kind"] !== null && raw["root_kind"] !== "") {
    throw new CauseError("INVALID", `${role} Cause "${step.name}" may not set root_kind — only the top Root Cause carries root_kind`);
  }
  if (raw["target_node_ref_id"] !== undefined && raw["target_node_ref_id"] !== null && raw["target_node_ref_id"] !== "") {
    throw new CauseError("INVALID", `${role} Cause "${step.name}" may not link via ABOUT — only the top Root Cause targets an artifact`);
  }
  if (raw["target_ref"] !== undefined && raw["target_ref"] !== null && raw["target_ref"] !== "") {
    throw new CauseError("INVALID", `${role} Cause "${step.name}" may not set target_ref — only the top Root Cause carries target_ref`);
  }
  if (!step.name || !step.name.trim()) {
    throw new CauseError("INVALID", `${role} Cause name is required`);
  }
}

/**
 * Writes (or merges) a top-down causal chain:
 *   `Root Cause -[:PARENT_OF]-> ... -> Symptom Cause`
 *   `Root Cause -[:ABOUT]-> target artifact` (when `target_node_ref_id` given)
 *   `Leaf Cause -[:CAUSED]-> Evidence / Error` (resolved to UUIDv4 `ref_id`)
 *   `Leaf Cause -[:HAS_SOURCE]-> StrutRun / StrutAgentSession`
 *
 * Pre-validates every target (and rejects any target in `namespace = "sealed"`)
 * BEFORE writing any node or edge, so failed boundary checks leave zero partial state.
 */
export async function writeCauseChain(b: CauseBackend, input: WriteCauseChainInput): Promise<WriteCauseChainResult> {
  assertNonSealedBackend(b);
  const runId = input.diagnosis_run_id?.trim();
  if (!runId) throw new CauseError("INVALID", "diagnosis_run_id is required");

  // 1. Validate root and non-root shape upfront.
  if (!input.root || !input.root.name?.trim()) throw new CauseError("INVALID", "root Cause name is required");
  if (!isRootKind(input.root.root_kind)) {
    throw new CauseError("INVALID", `root Cause requires root_kind in [${ROOT_KINDS.join(", ")}]`);
  }
  if (!input.root.target_ref?.trim()) {
    throw new CauseError("INVALID", "root Cause target_ref is required");
  }
  const intermediates = input.intermediates ?? [];
  for (const step of intermediates) assertNonRootStep(step, "intermediate");
  if (input.symptom) assertNonRootStep(input.symptom, "symptom");

  // 2. Pre-resolve and validate all external targets BEFORE writing anything.
  const aboutTargetRef = input.root.target_node_ref_id
    ? (await assertNonSealedTarget(b, input.root.target_node_ref_id, "ABOUT target")).ref_id
    : undefined;

  const resolvedCausedRefs: string[] = [];
  for (const target of input.caused ?? []) {
    if ("evidence_id" in target && target.evidence_id) {
      const ev = await resolveEvidenceRefId(b, target.evidence_id);
      if (!ev) throw new CauseError("NOT_FOUND", `Evidence "${target.evidence_id}" not found`);
      resolvedCausedRefs.push(ev.ref_id);
    } else if ("ref_id" in target && target.ref_id) {
      const node = await assertNonSealedTarget(b, target.ref_id, "CAUSED target");
      resolvedCausedRefs.push(node.ref_id);
    } else {
      throw new CauseError("INVALID", "each caused target requires ref_id or evidence_id");
    }
  }

  const resolvedSources: Array<SourceTargetInput & { resolved_ref_id: string }> = [];
  for (const src of input.sources ?? []) {
    const node = await assertNonSealedTarget(b, src.ref_id, "HAS_SOURCE target");
    resolvedSources.push({ ...src, resolved_ref_id: node.ref_id });
  }

  // 3. Compute deterministic identity_keys top-down.
  const rootKey = input.root.identity_key?.trim() || rootCauseIdentityKey({
    root_kind: input.root.root_kind,
    target_ref: input.root.target_ref,
    statement: input.root.name,
  });

  const chainSpecs: Array<{
    role: "root" | "intermediate" | "symptom";
    identity_key: string;
    name: string;
    data: Record<string, unknown>;
  }> = [
    {
      role: "root",
      identity_key: rootKey,
      name: input.root.name.trim(),
      data: {
        identity_key: rootKey,
        name: input.root.name.trim(),
        root_kind: input.root.root_kind,
        target_ref: input.root.target_ref.trim(),
        diagnosis_run_id: runId,
        ...(input.root.description ? { description: input.root.description } : {}),
        ...(input.root.mechanism ? { mechanism: input.root.mechanism } : {}),
        ...(input.root.cause_type ? { cause_type: input.root.cause_type } : {}),
      },
    },
  ];

  let prevKey = rootKey;
  for (const step of intermediates) {
    const key = step.identity_key?.trim() || stepCauseIdentityKey({ parent_identity_key: prevKey, role: "intermediate", name: step.name });
    chainSpecs.push({
      role: "intermediate",
      identity_key: key,
      name: step.name.trim(),
      data: {
        identity_key: key,
        name: step.name.trim(),
        diagnosis_run_id: runId,
        ...(step.description ? { description: step.description } : {}),
        ...(step.mechanism ? { mechanism: step.mechanism } : {}),
        ...(step.cause_type ? { cause_type: step.cause_type } : {}),
      },
    });
    prevKey = key;
  }

  if (input.symptom) {
    const key = input.symptom.identity_key?.trim() || stepCauseIdentityKey({ parent_identity_key: prevKey, role: "symptom", name: input.symptom.name });
    chainSpecs.push({
      role: "symptom",
      identity_key: key,
      name: input.symptom.name.trim(),
      data: {
        identity_key: key,
        name: input.symptom.name.trim(),
        diagnosis_run_id: runId,
        ...(input.symptom.description ? { description: input.symptom.description } : {}),
        ...(input.symptom.mechanism ? { mechanism: input.symptom.mechanism } : {}),
        ...(input.symptom.cause_type ? { cause_type: input.symptom.cause_type } : {}),
      },
    });
  }

  // 4. Write Cause nodes in "create" mode so existing Causes deduplicate cleanly
  //    without overwriting their original `diagnosis_run_id`.
  const writtenNodes = await b.nodes.writeMany(
    chainSpecs.map((s) => ({ type: CAUSE_TYPE, data: s.data })),
    "create",
  );

  const mapped: WrittenCauseNode[] = writtenNodes.map((w, i) => ({
    ref_id: w.ref_id,
    identity_key: chainSpecs[i]!.identity_key,
    name: chainSpecs[i]!.name,
    created: w.outcome === "created" || w.outcome === "restored",
  }));

  const rootNode = mapped[0]!;
  const intermediateNodes = input.symptom ? mapped.slice(1, -1) : mapped.slice(1);
  const symptomNode = input.symptom ? mapped[mapped.length - 1]! : undefined;
  const leafNode = mapped[mapped.length - 1]!;

  // 5. Wire PARENT_OF chain edges, Root ABOUT edge, Leaf CAUSED edges, Leaf HAS_SOURCE edges.
  const parentEdgeRefIds: string[] = [];
  for (let i = 0; i < mapped.length - 1; i++) {
    const edge = await b.edges.write({
      edge: CAUSE_EDGES.PARENT_OF,
      source_ref_id: mapped[i]!.ref_id,
      target_ref_id: mapped[i + 1]!.ref_id,
    });
    parentEdgeRefIds.push(edge.ref_id);
  }

  let aboutEdgeRefId: string | undefined;
  if (aboutTargetRef) {
    const about = await b.edges.write({
      edge: CAUSE_EDGES.ABOUT,
      source_ref_id: rootNode.ref_id,
      target_ref_id: aboutTargetRef,
    });
    aboutEdgeRefId = about.ref_id;
  }

  const at = input.at ?? nowSeconds();
  const causedEdges: WriteCauseChainResult["caused_edges"] = [];
  for (const targetRef of resolvedCausedRefs) {
    const res = await b.edges.write({
      edge: CAUSE_EDGES.CAUSED,
      source_ref_id: leafNode.ref_id,
      target_ref_id: targetRef,
      properties: { how: diagnosisHow(runId), at },
    });
    causedEdges.push({ edge_ref_id: res.ref_id, target_ref_id: res.target_ref_id, created: res.created });
  }

  const sourceEdges: WriteCauseChainResult["source_edges"] = [];
  for (const src of resolvedSources) {
    const props: Record<string, unknown> = {
      context: diagnosisSourceContext(runId, src.context),
    };
    if (src.start_time !== undefined) props["start_time"] = src.start_time;
    if (src.end_time !== undefined) props["end_time"] = src.end_time;
    if (src.post_url !== undefined) props["post_url"] = src.post_url;
    const res = await b.edges.write({
      edge: CAUSE_EDGES.HAS_SOURCE,
      source_ref_id: leafNode.ref_id,
      target_ref_id: src.resolved_ref_id,
      properties: props,
    });
    sourceEdges.push({ edge_ref_id: res.ref_id, target_ref_id: res.target_ref_id, created: res.created });
  }

  return {
    diagnosis_run_id: runId,
    root: rootNode,
    intermediates: intermediateNodes,
    ...(symptomNode ? { symptom: symptomNode } : {}),
    leaf: leafNode,
    ...(aboutEdgeRefId ? { about_edge_ref_id: aboutEdgeRefId } : {}),
    parent_edge_ref_ids: parentEdgeRefIds,
    caused_edges: causedEdges,
    source_edges: sourceEdges,
  };
}

// ── Read Helpers for Chained Causes ─────────────────────────────────────────

export interface CauseNodeRow {
  ref_id: string;
  identity_key: string;
  name: string;
  description?: string;
  mechanism?: string;
  root_kind?: RootKind | string;
  cause_type?: string;
  target_ref?: string;
  diagnosis_run_id?: string;
  created_at?: number;
}

export interface CauseLinkTarget {
  edge_ref_id: string;
  ref_id: string;
  type?: string;
  name?: string;
  how?: string;
  at?: number;
  context?: string;
}

export interface CauseChainTreeNode extends CauseNodeRow {
  children: CauseChainTreeNode[];
  about: CauseLinkTarget[];
  caused: CauseLinkTarget[];
  sources: CauseLinkTarget[];
}

export interface RootCauseSummary extends CauseNodeRow {
  caused_count: number;
  about: CauseLinkTarget[];
}

const CAUSE_FIELDS = [
  "ref_id", "identity_key", "name", "description", "mechanism",
  "root_kind", "cause_type", "target_ref", "diagnosis_run_id", "created_at",
] as const;

/**
 * Reads a `Cause` node and its full top-down `PARENT_OF` subtree, along with
 * `ABOUT`, `CAUSED`, and `HAS_SOURCE` edges, strictly excluding `namespace = "sealed"`.
 */
export async function readCauseChain(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  rootRefId: string,
): Promise<CauseChainTreeNode | null> {
  if (isSealedNamespace(b.namespace)) return null;
  const d = b.dialect;
  const rootRows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE, { ref_id: "$ref" })}
     WHERE c.namespace = $ns AND c.namespace <> $sealed AND ${d.live("c")}
     RETURN ${d.project("c", CAUSE_FIELDS)} AS c LIMIT 1`,
    { ref: rootRefId, ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE },
  );
  if (rootRows.length === 0) return null;

  const nodes = new Map<string, CauseChainTreeNode>();
  const makeTreeNode = (raw: Record<string, unknown>): CauseChainTreeNode => ({
    ...compact<CauseNodeRow>(raw),
    children: [],
    about: [],
    caused: [],
    sources: [],
  });

  const root = makeTreeNode(rootRows[0]!["c"] as Record<string, unknown>);
  nodes.set(root.ref_id, root);

  // BFS walk down Cause -[:PARENT_OF]-> Cause (cycle-safe, bounded depth).
  let frontier: string[] = [root.ref_id];
  const seenEdges = new Set<string>();
  for (let depth = 0; depth < 16 && frontier.length > 0; depth++) {
    const childRows = await b.query(
      `MATCH ${d.node("p", CAUSE_TYPE)}-[r:\`${CAUSE_EDGES.PARENT_OF}\`]->${d.node("c", CAUSE_TYPE)}
       WHERE p.ref_id IN $refs
         AND p.namespace = $ns AND c.namespace = $ns
         AND p.namespace <> $sealed AND c.namespace <> $sealed
         AND ${d.live("p")} AND ${d.edgeLive("r")} AND ${d.live("c")}
       RETURN p.ref_id AS parent_ref, ${d.project("c", CAUSE_FIELDS)} AS c`,
      { refs: frontier, ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE },
    );
    const nextFrontier: string[] = [];
    for (const row of childRows) {
      const parentRef = String(row["parent_ref"]);
      const childRaw = row["c"] as Record<string, unknown>;
      const childRef = String(childRaw["ref_id"]);
      const edgeKey = `${parentRef}->${childRef}`;
      if (seenEdges.has(edgeKey)) continue;
      seenEdges.add(edgeKey);
      let child = nodes.get(childRef);
      if (!child) {
        child = makeTreeNode(childRaw);
        nodes.set(childRef, child);
        nextFrontier.push(childRef);
      }
      nodes.get(parentRef)?.children.push(child);
    }
    frontier = nextFrontier;
  }

  const allRefs = [...nodes.keys()];

  const [aboutRows, causedRows, sourceRows] = await Promise.all([
    b.query(
      `MATCH ${d.node("c", CAUSE_TYPE)}-[r:\`${CAUSE_EDGES.ABOUT}\`]->${anyNode(d, "t")}
       WHERE c.ref_id IN $refs AND c.namespace <> $sealed AND t.namespace <> $sealed
         AND ${d.live("c")} AND ${d.edgeLive("r")} AND ${d.live("t")}
       RETURN c.ref_id AS src, r.ref_id AS edge_ref, t.ref_id AS ref_id, ${d.typeOf("t")} AS t, t.name AS name`,
      { refs: allRefs, sealed: SEALED_CLAIMS_NAMESPACE },
    ),
    b.query(
      `MATCH ${d.node("c", CAUSE_TYPE)}-[r:\`${CAUSE_EDGES.CAUSED}\`]->${anyNode(d, "t")}
       WHERE c.ref_id IN $refs AND c.namespace <> $sealed AND t.namespace <> $sealed
         AND ${d.live("c")} AND ${d.edgeLive("r")} AND ${d.live("t")}
       RETURN c.ref_id AS src, r.ref_id AS edge_ref, t.ref_id AS ref_id, ${d.typeOf("t")} AS t, t.name AS name, r.how AS how, r.at AS at`,
      { refs: allRefs, sealed: SEALED_CLAIMS_NAMESPACE },
    ),
    b.query(
      `MATCH ${d.node("c", CAUSE_TYPE)}-[r:\`${CAUSE_EDGES.HAS_SOURCE}\`]->${anyNode(d, "t")}
       WHERE c.ref_id IN $refs AND c.namespace <> $sealed AND t.namespace <> $sealed
         AND ${d.live("c")} AND ${d.edgeLive("r")} AND ${d.live("t")}
       RETURN c.ref_id AS src, r.ref_id AS edge_ref, t.ref_id AS ref_id, ${d.typeOf("t")} AS t, t.name AS name, r.context AS context`,
      { refs: allRefs, sealed: SEALED_CLAIMS_NAMESPACE },
    ),
  ]);

  const toTarget = (r: Record<string, unknown>): CauseLinkTarget => ({
    edge_ref_id: String(r["edge_ref"]),
    ref_id: String(r["ref_id"]),
    ...(resolveNodeType(r["t"]) ? { type: resolveNodeType(r["t"]) } : {}),
    ...(typeof r["name"] === "string" ? { name: r["name"] } : {}),
    ...(typeof r["how"] === "string" ? { how: r["how"] } : {}),
    ...(typeof r["at"] === "number" ? { at: r["at"] } : {}),
    ...(typeof r["context"] === "string" ? { context: r["context"] } : {}),
  });

  for (const r of aboutRows) nodes.get(String(r["src"]))?.about.push(toTarget(r));
  for (const r of causedRows) nodes.get(String(r["src"]))?.caused.push(toTarget(r));
  for (const r of sourceRows) nodes.get(String(r["src"]))?.sources.push(toTarget(r));

  return root;
}

/**
 * Returns true when a `cause_type` identifies a human review feedback / proposal
 * approval audit node (`review_*` or `cause_feedback`), which is stored as a
 * `Cause` node for audit history and learning signals rather than a failure Root Cause.
 */
export function isReviewFeedbackCauseType(causeType: unknown): boolean {
  if (typeof causeType !== "string") return false;
  const normalized = causeType.trim().toLowerCase();
  return normalized.startsWith("review_") || normalized === "cause_feedback";
}

/**
 * Returns true when a `Cause` node is a review feedback / proposal approval
 * audit record — matched by `cause_type` (`review_*` or `cause_feedback`) or
 * by the structured `{"kind":"cause_feedback"}` payload written by `cause/record-feedback`.
 */
export function isReviewFeedbackCause(cause: {
  cause_type?: string | null;
  mechanism?: string | null;
}): boolean {
  if (isReviewFeedbackCauseType(cause.cause_type)) return true;
  if (typeof cause.mechanism === "string" && cause.mechanism.includes('"cause_feedback"')) {
    try {
      const parsed = JSON.parse(cause.mechanism) as Record<string, unknown> | null;
      if (parsed && typeof parsed === "object" && parsed["kind"] === "cause_feedback") {
        return true;
      }
    } catch {
      // Ignore non-JSON mechanism strings.
    }
  }
  return false;
}

/**
 * Lists live Root Causes (`root_kind IS NOT NULL`) in the active non-sealed
 * namespace, excluding review feedback / proposal approval audit nodes by
 * default (`include_feedback` opts in), with dynamically computed `caused_count`
 * across each root's `PARENT_OF* -> CAUSED` subgraph, sorted by `caused_count`
 * descending.
 */
export async function listRootCauses(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  opts: {
    root_kind?: RootKind;
    cause_type?: string;
    diagnosis_run_id?: string;
    include_feedback?: boolean;
    limit?: number;
  } = {},
): Promise<RootCauseSummary[]> {
  if (isSealedNamespace(b.namespace)) return [];
  const d = b.dialect;
  const limit = clampLimit(opts.limit);
  const filters: string[] = [
    "c.namespace = $ns",
    "c.namespace <> $sealed",
    d.live("c"),
    "c.root_kind IS NOT NULL",
  ];
  const params: Record<string, unknown> = { ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE };
  if (opts.root_kind) {
    filters.push("c.root_kind = $root_kind");
    params["root_kind"] = opts.root_kind;
  }
  if (opts.cause_type) {
    filters.push("c.cause_type = $cause_type");
    params["cause_type"] = opts.cause_type;
  }
  if (opts.diagnosis_run_id) {
    filters.push("c.diagnosis_run_id = $run_id");
    params["run_id"] = opts.diagnosis_run_id;
  }

  const rows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE)}
     WHERE ${filters.join(" AND ")}
     RETURN ${d.project("c", CAUSE_FIELDS)} AS c`,
    params,
  );

  const summaries: RootCauseSummary[] = [];
  for (const row of rows) {
    const base = compact<CauseNodeRow>(row["c"] as Record<string, unknown>);
    if (!opts.include_feedback && isReviewFeedbackCause(base)) continue;
    const tree = await readCauseChain(b, base.ref_id);
    if (!tree) continue;
    // Count distinct non-sealed CAUSED targets across the entire subtree.
    const seenCaused = new Set<string>();
    const stack: CauseChainTreeNode[] = [tree];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (visited.has(curr.ref_id)) continue;
      visited.add(curr.ref_id);
      for (const link of curr.caused) seenCaused.add(link.edge_ref_id);
      for (const child of curr.children) stack.push(child);
    }
    summaries.push({
      ...base,
      caused_count: seenCaused.size,
      about: tree.about,
    });
  }

  summaries.sort((a, bItem) => bItem.caused_count - a.caused_count || (bItem.created_at ?? 0) - (a.created_at ?? 0));
  return summaries.slice(0, limit);
}

// ── Run-Level Undo ──────────────────────────────────────────────────────────

export interface RevertCauseRunResult {
  run_id: string;
  deleted_edges: number;
  deleted_causes: string[];
}

/**
 * Reverts a diagnosis run cleanly on both Neo4j and LadybugDB:
 *   1. Deletes all `Cause -[:CAUSED]->` edges stamped with `how = "diagnosis:<runId>"`.
 *   2. Deletes all `Cause -[:HAS_SOURCE]->` edges whose JSON `context` carries
 *      `diagnosis_run_id = runId`.
 *   3. Iteratively removes orphaned `Cause` nodes (starting from those created
 *      by `runId` and walking up to parents that become orphaned) — a `Cause`
 *      is orphaned once it has zero remaining live outgoing `CAUSED` edges and
 *      zero remaining live outgoing `PARENT_OF` edges to live `Cause` nodes.
 *      Shared Root Causes still referenced by other runs stay intact.
 */
export async function revertCauseRun(b: CauseBackend, runId: string): Promise<RevertCauseRunResult> {
  assertNonSealedBackend(b);
  const id = runId.trim();
  if (!id) throw new CauseError("INVALID", "runId is required");
  const d = b.dialect;
  let deletedEdges = 0;

  // 1. Delete CAUSED edges stamped with this diagnosis run.
  const causedRows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE)}-[r:\`${CAUSE_EDGES.CAUSED}\`]->${anyNode(d, "t")}
     WHERE c.namespace = $ns AND c.namespace <> $sealed
       AND ${d.live("c")} AND ${d.edgeLive("r")}
       AND r.how = $how
     RETURN r.ref_id AS edge_ref, c.ref_id AS cause_ref`,
    { ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE, how: diagnosisHow(id) },
  );
  const touchedCauseRefs = new Set<string>();
  for (const row of causedRows) {
    const removed = await b.edges.delete({ ref_id: String(row["edge_ref"]), edge: CAUSE_EDGES.CAUSED });
    if (removed) deletedEdges++;
    touchedCauseRefs.add(String(row["cause_ref"]));
  }

  // 2. Delete HAS_SOURCE edges whose context carries this diagnosis_run_id.
  const sourceRows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE)}-[r:\`${CAUSE_EDGES.HAS_SOURCE}\`]->${anyNode(d, "t")}
     WHERE c.namespace = $ns AND c.namespace <> $sealed
       AND ${d.live("c")} AND ${d.edgeLive("r")}
       AND r.context CONTAINS $needle
     RETURN r.ref_id AS edge_ref, r.context AS context, c.ref_id AS cause_ref`,
    { ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE, needle: id },
  );
  for (const row of sourceRows) {
    if (parseDiagnosisRunIdFromContext(row["context"]) !== id) continue;
    const removed = await b.edges.delete({ ref_id: String(row["edge_ref"]), edge: CAUSE_EDGES.HAS_SOURCE });
    if (removed) deletedEdges++;
    touchedCauseRefs.add(String(row["cause_ref"]));
  }

  // 3. Seed candidate Causes created by this run + Causes whose edges were removed.
  //    For cluster/taxonomy Causes (`cause_type = 'cluster'`) created by this run,
  //    unlink their outgoing PARENT_OF edges without touching child Root Causes so
  //    the cluster node itself becomes orphaned and is pruned cleanly below.
  const runCauseRows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE)}
     WHERE c.namespace = $ns AND c.namespace <> $sealed
       AND ${d.live("c")} AND c.diagnosis_run_id = $run_id
     RETURN c.ref_id AS ref_id, c.cause_type AS cause_type`,
    { ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE, run_id: id },
  );
  const candidates = new Set<string>(touchedCauseRefs);
  for (const row of runCauseRows) {
    const refId = String(row["ref_id"]);
    candidates.add(refId);
    if (row["cause_type"] === "cluster") {
      const clusterChildEdges = await b.query(
        `MATCH ${d.node("c", CAUSE_TYPE, { ref_id: "$ref" })}-[r:\`${CAUSE_EDGES.PARENT_OF}\`]->${d.node("child", CAUSE_TYPE)}
         WHERE ${d.live("c")} AND ${d.edgeLive("r")} AND ${d.live("child")}
         RETURN r.ref_id AS edge_ref`,
        { ref: refId },
      );
      for (const edgeRow of clusterChildEdges) {
        const removed = await b.edges.delete({ ref_id: String(edgeRow["edge_ref"]), edge: CAUSE_EDGES.PARENT_OF });
        if (removed) deletedEdges++;
      }
    }
  }

  const deletedCauses: string[] = [];
  const deletedSet = new Set<string>();

  // Iteratively prune orphaned Causes bottom-up.
  for (let pass = 0; pass < 32 && candidates.size > 0; pass++) {
    const batch = [...candidates].filter((ref) => !deletedSet.has(ref));
    if (batch.length === 0) break;
    let progress = false;

    for (const causeRef of batch) {
      // Check if this Cause still has any live outgoing CAUSED or PARENT_OF -> live Cause.
      const [stillCaused, stillParent] = await Promise.all([
        b.query(
          `MATCH ${d.node("c", CAUSE_TYPE, { ref_id: "$ref" })}-[r:\`${CAUSE_EDGES.CAUSED}\`]->${anyNode(d, "t")}
           WHERE ${d.live("c")} AND ${d.edgeLive("r")} AND ${d.live("t")}
           RETURN r.ref_id AS ref LIMIT 1`,
          { ref: causeRef },
        ),
        b.query(
          `MATCH ${d.node("c", CAUSE_TYPE, { ref_id: "$ref" })}-[r:\`${CAUSE_EDGES.PARENT_OF}\`]->${d.node("child", CAUSE_TYPE)}
           WHERE ${d.live("c")} AND ${d.edgeLive("r")} AND ${d.live("child")}
           RETURN r.ref_id AS ref LIMIT 1`,
          { ref: causeRef },
        ),
      ]);
      if (stillCaused.length > 0 || stillParent.length > 0) continue;

      // Record parent Causes so they can be checked for orphanhood on the next pass.
      const parentRows = await b.query(
        `MATCH ${d.node("p", CAUSE_TYPE)}-[r:\`${CAUSE_EDGES.PARENT_OF}\`]->${d.node("c", CAUSE_TYPE, { ref_id: "$ref" })}
         WHERE ${d.live("p")} AND ${d.edgeLive("r")} AND ${d.live("c")}
         RETURN p.ref_id AS parent_ref, r.ref_id AS edge_ref`,
        { ref: causeRef },
      );
      for (const pr of parentRows) {
        candidates.add(String(pr["parent_ref"]));
        const removed = await b.edges.delete({ ref_id: String(pr["edge_ref"]), edge: CAUSE_EDGES.PARENT_OF });
        if (removed) deletedEdges++;
      }

      // Explicitly delete outgoing ABOUT and any remaining HAS_SOURCE edges before softDelete
      // so LadybugDB never resurrects old reverted edges if the same identity_key is rewritten later.
      const [aboutEdges, remainingSources] = await Promise.all([
        b.query(
          `MATCH ${d.node("c", CAUSE_TYPE, { ref_id: "$ref" })}-[r:\`${CAUSE_EDGES.ABOUT}\`]->${anyNode(d, "t")}
           WHERE ${d.live("c")} AND ${d.edgeLive("r")}
           RETURN r.ref_id AS edge_ref`,
          { ref: causeRef },
        ),
        b.query(
          `MATCH ${d.node("c", CAUSE_TYPE, { ref_id: "$ref" })}-[r:\`${CAUSE_EDGES.HAS_SOURCE}\`]->${anyNode(d, "t")}
           WHERE ${d.live("c")} AND ${d.edgeLive("r")}
           RETURN r.ref_id AS edge_ref`,
          { ref: causeRef },
        ),
      ]);
      for (const r of aboutEdges) {
        const removed = await b.edges.delete({ ref_id: String(r["edge_ref"]), edge: CAUSE_EDGES.ABOUT });
        if (removed) deletedEdges++;
      }
      for (const r of remainingSources) {
        const removed = await b.edges.delete({ ref_id: String(r["edge_ref"]), edge: CAUSE_EDGES.HAS_SOURCE });
        if (removed) deletedEdges++;
      }

      const deleted = await b.nodes.deleteNode(causeRef, { reason: `reverted diagnosis run ${id}` });
      if (deleted) {
        deletedCauses.push(causeRef);
        deletedSet.add(causeRef);
        candidates.delete(causeRef);
        progress = true;
      }
    }
    if (!progress) break;
  }

  return {
    run_id: id,
    deleted_edges: deletedEdges,
    deleted_causes: deletedCauses,
  };
}
