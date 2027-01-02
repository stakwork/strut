/**
 * Epistemic Graph Wave 2 — Root Cause deduplication, per-run safety caps,
 * full `PARENT_OF` / `CAUSED` / `HAS_SOURCE` / `ABOUT` chain wiring, and
 * frequency-countable read entry points for Wave 3 routing & clustering.
 *
 * Builds directly on `src/graph/causes.ts` without modifying it so sibling
 * Wave 2 work stays cleanly isolated.
 *
 * Topology:
 *   Root Cause —ABOUT→          Controllable Target Artifact (Root Cause ONLY)
 *   Root Cause —PARENT_OF→      Intermediate Cause —PARENT_OF→ Symptom Cause
 *   Symptom Cause —CAUSED→      Evidence | Error (strictly by UUIDv4 `ref_id`, non-sealed)
 *   Symptom Cause —HAS_SOURCE→  StrutRun | StrutAgentSession (non-sealed)
 *
 * Type-only engine imports: never loads neo4j-driver by itself.
 */
import {
  CAUSE_EDGES,
  CauseError,
  ROOT_KINDS,
  isRootKind,
  listRootCauses,
  parseDiagnosisRunIdFromHow,
  readCauseChain,
  revertCauseRun,
  rootCauseIdentityKey,
  stepCauseIdentityKey,
  writeCauseChain,
  type CauseBackend,
  type CauseChainTreeNode,
  type CauseLinkTarget,
  type CausedTargetInput,
  type ChainStepInput,
  type RevertCauseRunResult,
  type RootCauseInput,
  type RootCauseSummary,
  type RootKind,
  type SourceTargetInput,
  type WriteCauseChainResult,
} from "./causes.js";
import { SEALED_CLAIMS_NAMESPACE, isSealedNamespace } from "./claims.js";
import { CAUSE_TYPE } from "./seed-types.js";

// Re-export core types & Undo helper so Wave 3 callers can import from one entry point.
export {
  CAUSE_EDGES,
  CauseError,
  ROOT_KINDS,
  isRootKind,
  readCauseChain,
  revertCauseRun,
  type CauseBackend,
  type CauseChainTreeNode,
  type CauseLinkTarget,
  type CausedTargetInput,
  type ChainStepInput,
  type RevertCauseRunResult,
  type RootCauseInput,
  type RootCauseSummary,
  type RootKind,
  type SourceTargetInput,
};

// ── Constants ───────────────────────────────────────────────────────────────

/** Default safety cap on newly created `Cause` nodes per diagnosis run. */
export const DEFAULT_MAX_NEW_CAUSES_PER_RUN = 20;

/** Upper bound for caller-specified `max_new_causes_per_run`. */
export const MAX_NEW_CAUSES_PER_RUN_LIMIT = 200;

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── Deterministic Normalization & Identity Keys ─────────────────────────────

/**
 * Normalizes a controllable target artifact reference for deduplication:
 * trims surrounding whitespace, collapses internal whitespace, and lowercases.
 */
export function normalizeTargetRef(targetRef: string): string {
  return targetRef.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Normalizes a Cause statement (root or step) for deduplication:
 * trims surrounding whitespace, collapses internal whitespace, lowercases,
 * and strips trailing sentence punctuation (`.`, `!`, `?`, `;`, `:`).
 */
export function normalizeCauseStatement(statement: string): string {
  return statement
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?;:]+$/g, "")
    .trim();
}

/**
 * Deterministic `identity_key` for a Root Cause keyed on
 * `(root_kind, normalized target_ref, normalized root statement)`.
 *
 * Delegates to `rootCauseIdentityKey` from `src/graph/causes.ts` after
 * canonical normalization so keys remain 100% compatible with M1 writers
 * while merging minor phrasing/punctuation/casing differences onto one node.
 */
export function computeRootCauseIdentityKey(input: {
  root_kind: RootKind;
  target_ref: string;
  statement: string;
}): string {
  if (!isRootKind(input.root_kind)) {
    throw new CauseError(
      "INVALID",
      `invalid root_kind "${String(input.root_kind)}": expected one of ${ROOT_KINDS.join(", ")}`,
    );
  }
  const target = normalizeTargetRef(input.target_ref ?? "");
  const statement = normalizeCauseStatement(input.statement ?? "");
  if (!target) throw new CauseError("INVALID", "root Cause target_ref is required");
  if (!statement) throw new CauseError("INVALID", "root Cause statement is required");
  return rootCauseIdentityKey({
    root_kind: input.root_kind,
    target_ref: target,
    statement,
  });
}

/**
 * Deterministic `identity_key` for an intermediate or symptom Cause scoped
 * under its parent Cause's `identity_key`.
 */
export function computeStepCauseIdentityKey(input: {
  parent_identity_key: string;
  role: "intermediate" | "symptom";
  name: string;
}): string {
  const normalizedName = normalizeCauseStatement(input.name ?? "");
  if (!normalizedName) throw new CauseError("INVALID", `${input.role} Cause name is required`);
  return stepCauseIdentityKey({
    parent_identity_key: input.parent_identity_key,
    role: input.role,
    name: normalizedName,
  });
}

// ── Per-Run Safety Cap Helpers ──────────────────────────────────────────────

function resolveMaxNewCauses(value?: number): number {
  if (value === undefined) return DEFAULT_MAX_NEW_CAUSES_PER_RUN;
  if (!Number.isInteger(value) || value < 1 || value > MAX_NEW_CAUSES_PER_RUN_LIMIT) {
    throw new CauseError(
      "INVALID",
      `max_new_causes_per_run must be an integer between 1 and ${MAX_NEW_CAUSES_PER_RUN_LIMIT}`,
    );
  }
  return value;
}

function assertNonSealed(b: Pick<CauseBackend, "namespace">): void {
  if (isSealedNamespace(b.namespace)) {
    throw new CauseError(
      "SEALED_BOUNDARY",
      `Cause deduplication is refused in the "${SEALED_CLAIMS_NAMESPACE}" namespace`,
    );
  }
}

function assertUuidRefId(refId: string, label: string): void {
  if (!UUID_V4_RE.test(refId.trim())) {
    throw new CauseError(
      "INVALID",
      `${label} must be a UUIDv4 graph ref_id (got "${refId}"); pass evidence_id for 32-char epistemic Evidence IDs`,
    );
  }
}

/** Counts live `Cause` nodes already created by `runId` in the active non-sealed namespace. */
export async function countCausesForRun(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  runId: string,
): Promise<number> {
  if (isSealedNamespace(b.namespace)) return 0;
  const id = runId.trim();
  if (!id) throw new CauseError("INVALID", "diagnosis_run_id is required");
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE)}
     WHERE c.namespace = $ns AND c.namespace <> $sealed
       AND ${d.live("c")} AND c.diagnosis_run_id = $run_id
     RETURN c.ref_id AS ref_id`,
    { ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE, run_id: id },
  );
  return rows.length;
}

/** Returns the subset of `identityKeys` that already exist as live `Cause` nodes. */
async function existingCauseKeys(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  identityKeys: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(identityKeys.filter(Boolean))];
  if (unique.length === 0 || isSealedNamespace(b.namespace)) return new Set();
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE)}
     WHERE c.namespace = $ns AND c.namespace <> $sealed
       AND ${d.live("c")} AND c.identity_key IN $keys
     RETURN c.identity_key AS identity_key`,
    { ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE, keys: unique },
  );
  return new Set(rows.map((r) => String(r["identity_key"])));
}

// ── Deduplicated Chain Upsert ───────────────────────────────────────────────

export interface DeduplicatedCauseChainInput {
  diagnosis_run_id: string;
  root: RootCauseInput;
  intermediates?: readonly ChainStepInput[];
  symptom?: ChainStepInput;
  caused?: readonly CausedTargetInput[];
  sources?: readonly SourceTargetInput[];
  at?: number;
  /** Per-run cap on newly created Cause nodes (default: 20). */
  max_new_causes_per_run?: number;
}

export interface DeduplicatedCauseChainResult extends WriteCauseChainResult {
  /** True when an existing Root Cause node was reused instead of creating a new one. */
  root_reused: boolean;
  /** Number of new Cause nodes created by this chain upsert (reused nodes count as 0). */
  new_causes_created: number;
  /** Total live Cause nodes created by `diagnosis_run_id` after this upsert. */
  run_causes_total: number;
  /** Active per-run safety cap applied to this upsert. */
  run_causes_cap: number;
}

interface PreparedChain {
  rootKey: string;
  allKeys: string[];
  root: RootCauseInput;
  intermediates: ChainStepInput[];
  symptom?: ChainStepInput;
}

function prepareChain(input: {
  root: RootCauseInput;
  intermediates?: readonly ChainStepInput[];
  symptom?: ChainStepInput;
  caused?: readonly CausedTargetInput[];
  sources?: readonly SourceTargetInput[];
}): PreparedChain {
  if (!input.root || !input.root.name?.trim()) {
    throw new CauseError("INVALID", "root Cause name is required");
  }
  if (!isRootKind(input.root.root_kind)) {
    throw new CauseError("INVALID", `root Cause requires root_kind in [${ROOT_KINDS.join(", ")}]`);
  }
  if (!input.root.target_ref?.trim()) {
    throw new CauseError("INVALID", "root Cause target_ref is required");
  }
  if (input.root.target_node_ref_id !== undefined) {
    assertUuidRefId(input.root.target_node_ref_id, "root target_node_ref_id");
  }
  for (const target of input.caused ?? []) {
    if ("ref_id" in target && target.ref_id !== undefined) {
      assertUuidRefId(target.ref_id, "CAUSED target ref_id");
    }
  }
  for (const src of input.sources ?? []) {
    assertUuidRefId(src.ref_id, "HAS_SOURCE target ref_id");
  }

  const rootKey =
    input.root.identity_key?.trim() ||
    computeRootCauseIdentityKey({
      root_kind: input.root.root_kind,
      target_ref: input.root.target_ref,
      statement: input.root.name,
    });

  const allKeys: string[] = [rootKey];
  let prevKey = rootKey;
  const intermediates: ChainStepInput[] = [];
  for (const step of input.intermediates ?? []) {
    const key =
      step.identity_key?.trim() ||
      computeStepCauseIdentityKey({
        parent_identity_key: prevKey,
        role: "intermediate",
        name: step.name,
      });
    intermediates.push({ ...step, identity_key: key });
    allKeys.push(key);
    prevKey = key;
  }

  let symptom: ChainStepInput | undefined;
  if (input.symptom) {
    const key =
      input.symptom.identity_key?.trim() ||
      computeStepCauseIdentityKey({
        parent_identity_key: prevKey,
        role: "symptom",
        name: input.symptom.name,
      });
    symptom = { ...input.symptom, identity_key: key };
    allKeys.push(key);
  }

  return {
    rootKey,
    allKeys,
    root: { ...input.root, identity_key: rootKey },
    intermediates,
    ...(symptom ? { symptom } : {}),
  };
}

/**
 * Upserts one causal chain (`Root Cause -[:PARENT_OF]-> ... -> Symptom Cause`)
 * with canonical Root Cause deduplication, strict UUIDv4 `ref_id` enforcement,
 * sealed-namespace rejection, root-only `ABOUT` targeting, and a per-run
 * safety cap on newly created `Cause` nodes (default 20).
 *
 * Reusing an existing Root Cause (or any existing Cause in the chain) does NOT
 * consume the per-run new-cause budget. If adding this chain would exceed the
 * cap, throws `CauseError("REFUSED", ...)` before writing any node or edge.
 */
export async function upsertDeduplicatedCauseChain(
  b: CauseBackend,
  input: DeduplicatedCauseChainInput,
): Promise<DeduplicatedCauseChainResult> {
  assertNonSealed(b);
  const runId = input.diagnosis_run_id?.trim();
  if (!runId) throw new CauseError("INVALID", "diagnosis_run_id is required");
  const cap = resolveMaxNewCauses(input.max_new_causes_per_run);

  const prepared = prepareChain(input);
  const [existingRunCount, existingKeys] = await Promise.all([
    countCausesForRun(b, runId),
    existingCauseKeys(b, prepared.allKeys),
  ]);

  const uniqueNewKeys = new Set(prepared.allKeys.filter((k) => !existingKeys.has(k)));
  const needed = uniqueNewKeys.size;
  if (existingRunCount + needed > cap) {
    throw new CauseError(
      "REFUSED",
      `diagnosis run "${runId}" safety cap exceeded: needs ${needed} new Cause(s) with ${existingRunCount}/${cap} already created`,
    );
  }

  const written = await writeCauseChain(b, {
    diagnosis_run_id: runId,
    root: prepared.root,
    intermediates: prepared.intermediates,
    ...(prepared.symptom ? { symptom: prepared.symptom } : {}),
    ...(input.caused ? { caused: input.caused } : {}),
    ...(input.sources ? { sources: input.sources } : {}),
    ...(input.at !== undefined ? { at: input.at } : {}),
  });

  const newCausesCreated =
    (written.root.created ? 1 : 0) +
    written.intermediates.filter((n) => n.created).length +
    (written.symptom?.created ? 1 : 0);

  return {
    ...written,
    root_reused: !written.root.created,
    new_causes_created: newCausesCreated,
    run_causes_total: existingRunCount + newCausesCreated,
    run_causes_cap: cap,
  };
}

// ── Batch Run-Scoped Deduplication ──────────────────────────────────────────

export type BatchChainInput = Omit<DeduplicatedCauseChainInput, "diagnosis_run_id" | "max_new_causes_per_run">;

export interface DeduplicateCauseRunInput {
  diagnosis_run_id: string;
  chains: readonly BatchChainInput[];
  /** Per-run cap on newly created Cause nodes (default: 20). */
  max_new_causes_per_run?: number;
  /**
   * Behavior when a chain would exceed `max_new_causes_per_run`:
   * - `"stop"` (default): skip remaining over-cap chains and report them in `capped`
   *   so earlier chains remain committed and revertible via `revertCauseRun(b, runId)`.
   * - `"throw"`: throw `CauseError("REFUSED", ...)` immediately.
   */
  on_cap?: "stop" | "throw";
}

export interface CappedChainInfo {
  index: number;
  root_identity_key: string;
  root_name: string;
  needed: number;
  remaining: number;
}

export interface DeduplicateCauseRunResult {
  diagnosis_run_id: string;
  results: DeduplicatedCauseChainResult[];
  capped: CappedChainInfo[];
  new_causes_created: number;
  reused_roots: number;
  distinct_root_ref_ids: string[];
  run_causes_total: number;
  run_causes_cap: number;
}

/**
 * Deduplicates and writes a batch of causal chains under one `diagnosis_run_id`,
 * enforcing a shared per-run cap on newly created `Cause` nodes (default 20).
 *
 * Chains within the same batch that share a Root Cause deduplicate onto the
 * single Root Cause node created by the first chain, counting the Root Cause
 * only once against the per-run cap.
 */
export async function deduplicateCauseRun(
  b: CauseBackend,
  input: DeduplicateCauseRunInput,
): Promise<DeduplicateCauseRunResult> {
  assertNonSealed(b);
  const runId = input.diagnosis_run_id?.trim();
  if (!runId) throw new CauseError("INVALID", "diagnosis_run_id is required");
  const cap = resolveMaxNewCauses(input.max_new_causes_per_run);
  const onCap = input.on_cap ?? "stop";

  let runningTotal = await countCausesForRun(b, runId);
  const results: DeduplicatedCauseChainResult[] = [];
  const capped: CappedChainInfo[] = [];
  const distinctRoots = new Set<string>();
  let newCausesCreated = 0;
  let reusedRoots = 0;

  for (let i = 0; i < input.chains.length; i++) {
    const chain = input.chains[i]!;
    const prepared = prepareChain(chain);
    const existingKeys = await existingCauseKeys(b, prepared.allKeys);
    const needed = new Set(prepared.allKeys.filter((k) => !existingKeys.has(k))).size;
    const remaining = Math.max(0, cap - runningTotal);

    if (runningTotal + needed > cap) {
      if (onCap === "throw") {
        throw new CauseError(
          "REFUSED",
          `diagnosis run "${runId}" safety cap exceeded at chain[${i}]: needs ${needed} new Cause(s) with ${runningTotal}/${cap} already created`,
        );
      }
      capped.push({
        index: i,
        root_identity_key: prepared.rootKey,
        root_name: chain.root.name.trim(),
        needed,
        remaining,
      });
      continue;
    }

    const written = await writeCauseChain(b, {
      diagnosis_run_id: runId,
      root: prepared.root,
      intermediates: prepared.intermediates,
      ...(prepared.symptom ? { symptom: prepared.symptom } : {}),
      ...(chain.caused ? { caused: chain.caused } : {}),
      ...(chain.sources ? { sources: chain.sources } : {}),
      ...(chain.at !== undefined ? { at: chain.at } : {}),
    });

    const createdInChain =
      (written.root.created ? 1 : 0) +
      written.intermediates.filter((n) => n.created).length +
      (written.symptom?.created ? 1 : 0);

    runningTotal += createdInChain;
    newCausesCreated += createdInChain;
    if (!written.root.created) reusedRoots++;
    distinctRoots.add(written.root.ref_id);

    results.push({
      ...written,
      root_reused: !written.root.created,
      new_causes_created: createdInChain,
      run_causes_total: runningTotal,
      run_causes_cap: cap,
    });
  }

  return {
    diagnosis_run_id: runId,
    results,
    capped,
    new_causes_created: newCausesCreated,
    reused_roots: reusedRoots,
    distinct_root_ref_ids: [...distinctRoots],
    run_causes_total: runningTotal,
    run_causes_cap: cap,
  };
}

// ── Wave 3 Read Entry Points (Routing & Cross-Domain Clustering) ────────────

export interface SymptomProvenanceSummary {
  ref_id: string;
  identity_key: string;
  name: string;
  caused_count: number;
  caused_targets: CauseLinkTarget[];
  sources: CauseLinkTarget[];
}

export interface RootCauseFrequencySummary extends RootCauseSummary {
  /** Number of distinct `Evidence`/`Error` target `ref_id`s across `PARENT_OF* -> CAUSED`. */
  distinct_target_count: number;
  /** Number of distinct leaf/symptom Cause nodes carrying `CAUSED` provenance under this root. */
  symptom_count: number;
  /** Maximum `PARENT_OF` chain depth from this Root Cause down to its leaves. */
  chain_depth: number;
  /** Distinct diagnosis run IDs contributing `CAUSED` edges in this root's subtree. */
  run_ids: string[];
  /** Earliest `CAUSED.at` epoch seconds across this root's subtree (computed dynamically). */
  first_seen_at?: number;
  /** Latest `CAUSED.at` epoch seconds across this root's subtree (computed dynamically). */
  last_seen_at?: number;
  /** Leaf/symptom Causes carrying `CAUSED` provenance under this Root Cause. */
  symptoms: SymptomProvenanceSummary[];
}

/**
 * Dynamically summarizes a Root Cause's `PARENT_OF* -> CAUSED` subgraph
 * (cycle-safe) without storing any counters on graph nodes.
 */
export function summarizeRootCauseSubgraph(tree: CauseChainTreeNode): RootCauseFrequencySummary {
  const seenEdgeRefs = new Set<string>();
  const seenTargetRefs = new Set<string>();
  const runIds = new Set<string>();
  const symptoms: SymptomProvenanceSummary[] = [];
  let firstSeenAt: number | undefined;
  let lastSeenAt: number | undefined;
  let maxDepth = 0;

  const visited = new Set<string>();
  const stack: Array<{ node: CauseChainTreeNode; depth: number }> = [{ node: tree, depth: 0 }];

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (visited.has(node.ref_id)) continue;
    visited.add(node.ref_id);
    if (depth > maxDepth) maxDepth = depth;

    if (node.caused.length > 0) {
      symptoms.push({
        ref_id: node.ref_id,
        identity_key: node.identity_key,
        name: node.name,
        caused_count: node.caused.length,
        caused_targets: node.caused,
        sources: node.sources,
      });
    }

    for (const link of node.caused) {
      seenEdgeRefs.add(link.edge_ref_id);
      seenTargetRefs.add(link.ref_id);
      const runId = parseDiagnosisRunIdFromHow(link.how);
      if (runId) runIds.add(runId);
      if (typeof link.at === "number") {
        if (firstSeenAt === undefined || link.at < firstSeenAt) firstSeenAt = link.at;
        if (lastSeenAt === undefined || link.at > lastSeenAt) lastSeenAt = link.at;
      }
    }

    for (const child of node.children) {
      stack.push({ node: child, depth: depth + 1 });
    }
  }

  symptoms.sort((a, b) => b.caused_count - a.caused_count || a.name.localeCompare(b.name));

  return {
    ref_id: tree.ref_id,
    identity_key: tree.identity_key,
    name: tree.name,
    ...(tree.description !== undefined ? { description: tree.description } : {}),
    ...(tree.mechanism !== undefined ? { mechanism: tree.mechanism } : {}),
    ...(tree.root_kind !== undefined ? { root_kind: tree.root_kind } : {}),
    ...(tree.cause_type !== undefined ? { cause_type: tree.cause_type } : {}),
    ...(tree.target_ref !== undefined ? { target_ref: tree.target_ref } : {}),
    ...(tree.diagnosis_run_id !== undefined ? { diagnosis_run_id: tree.diagnosis_run_id } : {}),
    ...(tree.created_at !== undefined ? { created_at: tree.created_at } : {}),
    about: tree.about,
    caused_count: seenEdgeRefs.size,
    distinct_target_count: seenTargetRefs.size,
    symptom_count: symptoms.length,
    chain_depth: maxDepth,
    run_ids: [...runIds].sort(),
    ...(firstSeenAt !== undefined ? { first_seen_at: firstSeenAt } : {}),
    ...(lastSeenAt !== undefined ? { last_seen_at: lastSeenAt } : {}),
    symptoms,
  };
}

export interface ListDeduplicatedRootCausesOptions {
  root_kind?: RootKind;
  target_ref?: string;
  target_node_ref_id?: string;
  cause_type?: string;
  diagnosis_run_id?: string;
  /** Include review feedback / proposal approval audit Cause nodes (default false). */
  include_feedback?: boolean;
  /** Only return Root Causes with at least this many dynamic `CAUSED` edges. */
  min_caused_count?: number;
  limit?: number;
}

/**
 * Lists deduplicated Root Causes with dynamically computed frequency counts,
 * `first_seen_at`/`last_seen_at`, symptom provenance, and `ABOUT` target
 * artifacts — ready for Wave 3 lever routing and cross-domain clustering.
 */
export async function listDeduplicatedRootCauses(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  opts: ListDeduplicatedRootCausesOptions = {},
): Promise<RootCauseFrequencySummary[]> {
  if (isSealedNamespace(b.namespace)) return [];

  const baseRoots = await listRootCauses(b, {
    ...(opts.root_kind ? { root_kind: opts.root_kind } : {}),
    ...(opts.cause_type ? { cause_type: opts.cause_type } : {}),
    ...(opts.diagnosis_run_id ? { diagnosis_run_id: opts.diagnosis_run_id } : {}),
    ...(opts.include_feedback ? { include_feedback: true } : {}),
    limit: 500,
  });

  const normalizedTargetFilter = opts.target_ref ? normalizeTargetRef(opts.target_ref) : undefined;
  const summaries: RootCauseFrequencySummary[] = [];

  for (const root of baseRoots) {
    if (normalizedTargetFilter && normalizeTargetRef(root.target_ref ?? "") !== normalizedTargetFilter) {
      continue;
    }
    if (opts.target_node_ref_id && !root.about.some((a) => a.ref_id === opts.target_node_ref_id)) {
      continue;
    }
    const tree = await readCauseChain(b, root.ref_id);
    if (!tree) continue;
    const summary = summarizeRootCauseSubgraph(tree);
    if (opts.min_caused_count !== undefined && summary.caused_count < opts.min_caused_count) {
      continue;
    }
    summaries.push(summary);
  }

  summaries.sort(
    (a, bItem) =>
      bItem.caused_count - a.caused_count ||
      (bItem.last_seen_at ?? 0) - (a.last_seen_at ?? 0) ||
      (bItem.created_at ?? 0) - (a.created_at ?? 0) ||
      a.identity_key.localeCompare(bItem.identity_key),
  );

  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  return summaries.slice(0, limit);
}

/**
 * Looks up a single non-sealed Root Cause by UUIDv4 `ref_id` OR `identity_key`
 * and returns both its dynamic frequency summary (`ABOUT` targets, `root_kind`,
 * `caused_count`, `first_seen_at`/`last_seen_at`) and full `PARENT_OF` tree.
 */
export async function readRootCauseForRouting(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  refIdOrIdentityKey: string,
): Promise<{ summary: RootCauseFrequencySummary; tree: CauseChainTreeNode } | null> {
  if (isSealedNamespace(b.namespace)) return null;
  const key = refIdOrIdentityKey.trim();
  if (!key) throw new CauseError("INVALID", "root ref_id or identity_key is required");

  let refId = key;
  if (!UUID_V4_RE.test(key)) {
    const d = b.dialect;
    const rows = await b.query(
      `MATCH ${d.node("c", CAUSE_TYPE, { identity_key: "$key" })}
       WHERE c.namespace = $ns AND c.namespace <> $sealed AND ${d.live("c")}
       RETURN c.ref_id AS ref_id LIMIT 1`,
      { key, ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE },
    );
    const row = rows[0];
    if (!row) return null;
    refId = String(row["ref_id"]);
  }

  const tree = await readCauseChain(b, refId);
  if (!tree) return null;
  return { summary: summarizeRootCauseSubgraph(tree), tree };
}
