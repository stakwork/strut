/**
 * Epistemic Graph Wave 3 — Cross-project and cross-domain Root Cause clustering.
 *
 * Builds cleanly on `src/graph/cause-dedup.ts` and `src/graph/causes.ts`:
 *   - Detects recurring Root Causes across different projects, workspaces,
 *     repos, workflows, apps, or Concepts that share an underlying systemic
 *     failure pattern.
 *   - Groups related Root Causes under shared higher-level taxonomy `Cause`
 *     nodes (`cause_type = "cluster"`) using existing `PARENT_OF` edges —
 *     never creating Cause-specific edge types, never overwriting or mutating
 *     individual Root Cause `ABOUT` fix targets, never touching `sealed`
 *     nodes, and strictly preventing `PARENT_OF` cycles.
 *   - Computes aggregate cross-project impact counts dynamically at query time
 *     by traversing `PARENT_OF* -> CAUSED` (never storing stale counters on
 *     nodes).
 *   - Stamps `diagnosis_run_id` on created cluster `Cause` nodes so
 *     `revertCauseRun(b, runId)` cleanly undoes bad clustering runs without
 *     harming underlying Root Causes.
 *
 * Type-only engine imports: never loads neo4j-driver by itself.
 */
import { createHash } from "node:crypto";
import {
  CAUSE_EDGES,
  CauseError,
  DEFAULT_MAX_NEW_CAUSES_PER_RUN,
  MAX_NEW_CAUSES_PER_RUN_LIMIT,
  ROOT_KINDS,
  countCausesForRun,
  listDeduplicatedRootCauses,
  normalizeCauseStatement,
  normalizeTargetRef,
  readCauseChain,
  revertCauseRun,
  summarizeRootCauseSubgraph,
  type CauseBackend,
  type CauseChainTreeNode,
  type RootCauseFrequencySummary,
  type RootKind,
} from "./cause-dedup.js";
import { parseDiagnosisRunIdFromHow } from "./causes.js";
import { SEALED_CLAIMS_NAMESPACE, isSealedNamespace } from "./claims.js";
import type { Dialect } from "./engine.js";
import { CAUSE_TYPE } from "./seed-types.js";
import { typeLabelOf } from "./strut-schemas.js";

export {
  CAUSE_EDGES,
  CauseError,
  DEFAULT_MAX_NEW_CAUSES_PER_RUN,
  MAX_NEW_CAUSES_PER_RUN_LIMIT,
  ROOT_KINDS,
  readCauseChain,
  revertCauseRun,
  type CauseBackend,
  type CauseChainTreeNode,
  type RootCauseFrequencySummary,
  type RootKind,
};

// ── Constants ───────────────────────────────────────────────────────────────

/** `cause_type` value marking higher-level taxonomy/cluster `Cause` nodes. */
export const CLUSTER_CAUSE_TYPE = "cluster";

/** Default minimum member Root Causes required to form a systemic cluster. */
export const DEFAULT_MIN_CLUSTER_MEMBERS = 2;

/** Default minimum distinct `target_ref` values required for cross-target clustering. */
export const DEFAULT_MIN_DISTINCT_TARGETS = 2;

/** Default minimum pairwise pattern similarity (Dice coefficient) to cluster two Root Causes. */
export const DEFAULT_MIN_SIMILARITY = 0.35;

/** Default minimum shared informative tokens between two Root Causes to cluster them. */
export const DEFAULT_MIN_SHARED_TOKENS = 2;

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CYCLE_DEPTH = 32;

const STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can",
  "could", "did", "do", "does", "for", "from", "had", "has", "have", "in",
  "into", "is", "it", "its", "may", "might", "must", "not", "of", "on", "or",
  "our", "should", "so", "that", "the", "their", "them", "then", "there",
  "these", "they", "this", "those", "to", "was", "we", "were", "when", "where",
  "which", "while", "who", "will", "with", "without", "would",
]);

// ── Deterministic Identity Keys & Scope Extraction ──────────────────────────

/**
 * Deterministic `identity_key` for a taxonomy/cluster `Cause` node, keyed on
 * its normalized cluster name so repeated clustering passes merge cleanly onto
 * the same higher-level `Cause` node.
 */
export function clusterCauseIdentityKey(name: string): string {
  const normalized = normalizeCauseStatement(name ?? "");
  if (!normalized) throw new CauseError("INVALID", "cluster Cause name is required");
  const digest = createHash("sha256").update(`cluster\0${normalized}`, "utf8").digest("hex").slice(0, 24);
  return `cluster${digest}`;
}

export interface RootCauseScope {
  /** Normalized `target_ref` (or primary `ABOUT` target ref_id when absent). */
  target_key: string;
  /** Coarse project / domain / artifact-kind identifier inferred neutrally from `target_ref` and `about`. */
  domain_key: string;
}

/**
 * Extracts a neutral target key and coarse project/domain key from a Root Cause
 * without hardcoding any organization, repo, or project names.
 */
export function extractRootCauseScope(
  root: Pick<RootCauseFrequencySummary, "target_ref" | "root_kind" | "about">,
): RootCauseScope {
  const rawTarget = normalizeTargetRef(root.target_ref ?? "");
  const primaryAbout = root.about[0];
  const targetKey = rawTarget || (primaryAbout ? primaryAbout.ref_id.toLowerCase() : "");

  if (rawTarget) {
    // Strip an optional leading artifact-kind prefix such as "workflow:", "repo:", "app:", "concept:", "workspace:".
    const colonIdx = rawTarget.indexOf(":");
    const kindPrefix = colonIdx > 0 ? rawTarget.slice(0, colonIdx).trim() : "";
    const remainder = colonIdx > 0 ? rawTarget.slice(colonIdx + 1).trim() : rawTarget;

    // If the remainder is slash-delimited (e.g. "peel/deploy", "stakwork/strut"), use its leading segment as domain/project.
    const slashIdx = remainder.indexOf("/");
    if (slashIdx > 0) {
      const head = remainder.slice(0, slashIdx).trim();
      if (head) return { target_key: targetKey, domain_key: head };
    }

    if (kindPrefix && remainder) {
      return { target_key: targetKey, domain_key: `${kindPrefix}:${remainder}` };
    }
    return { target_key: targetKey, domain_key: remainder || targetKey };
  }

  if (primaryAbout) {
    const aboutType = primaryAbout.type ? primaryAbout.type.toLowerCase() : "target";
    const aboutName = primaryAbout.name ? normalizeTargetRef(primaryAbout.name) : primaryAbout.ref_id.toLowerCase();
    return { target_key: targetKey, domain_key: `${aboutType}:${aboutName}` };
  }

  return {
    target_key: targetKey,
    domain_key: root.root_kind ? String(root.root_kind).toLowerCase() : "unknown",
  };
}

// ── Pattern Tokenization & Systemic Cluster Detection ───────────────────────

function stemToken(token: string): string {
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith("es") && !token.endsWith("ses") && !token.endsWith("ees")) {
    return token.slice(0, -2);
  }
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss") && !token.endsWith("us") && !token.endsWith("is")) {
    return token.slice(0, -1);
  }
  return token;
}

/**
 * Extracts ordered, normalized informative tokens from a Cause statement or
 * mechanism for deterministic systemic pattern matching.
 */
export function tokenizeCausePattern(text: string): string[] {
  if (!text) return [];
  const rawTokens = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const out: string[] = [];
  for (const raw of rawTokens) {
    if (raw.length < 2 || STOP_WORDS.has(raw)) continue;
    const stemmed = stemToken(raw);
    if (stemmed.length < 2 || STOP_WORDS.has(stemmed)) continue;
    out.push(stemmed);
  }
  return out;
}

function tokenSetForRoot(root: Pick<RootCauseFrequencySummary, "name" | "mechanism">): Set<string> {
  const tokens = new Set<string>(tokenizeCausePattern(root.name));
  if (root.mechanism) {
    for (const t of tokenizeCausePattern(root.mechanism)) tokens.add(t);
  }
  return tokens;
}

export interface PatternSimilarity {
  score: number;
  shared_tokens: string[];
}

/**
 * Computes deterministic Dice token-set similarity between two Root Causes
 * over their normalized `name` and `mechanism` tokens.
 */
export function computeCausePatternSimilarity(
  a: Pick<RootCauseFrequencySummary, "name" | "mechanism" | "cause_type">,
  b: Pick<RootCauseFrequencySummary, "name" | "mechanism" | "cause_type">,
): PatternSimilarity {
  const setA = tokenSetForRoot(a);
  const setB = tokenSetForRoot(b);
  if (setA.size === 0 || setB.size === 0) return { score: 0, shared_tokens: [] };

  const shared: string[] = [];
  for (const tok of setA) {
    if (setB.has(tok)) shared.push(tok);
  }
  shared.sort();

  const dice = (2 * shared.length) / (setA.size + setB.size);
  return { score: dice, shared_tokens: shared };
}

export interface DetectSystemicClustersOptions {
  /** Minimum Root Causes in a cluster (default: 2). */
  min_members?: number;
  /** Minimum distinct normalized `target_ref` values spanned by a cluster (default: 2). */
  min_distinct_targets?: number;
  /** Minimum distinct inferred project/domain keys spanned by a cluster (default: 1). */
  min_distinct_domains?: number;
  /** Minimum pairwise Dice similarity to connect two Root Causes (default: 0.35). */
  min_similarity?: number;
  /** Minimum shared informative tokens between connected Root Causes (default: 2). */
  min_shared_tokens?: number;
}

export interface DetectedCauseCluster {
  identity_key: string;
  name: string;
  description: string;
  shared_tokens: string[];
  member_ref_ids: string[];
  members: RootCauseFrequencySummary[];
  distinct_target_refs: string[];
  distinct_domains: string[];
  root_kinds: string[];
  total_caused_count: number;
}

function synthesizeClusterName(members: readonly RootCauseFrequencySummary[], sharedTokens: readonly string[]): string {
  const sharedSet = new Set(sharedTokens);
  // Order shared tokens as they appear in the highest-impact member's name for readability.
  const lead = members[0]!;
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const tok of tokenizeCausePattern(lead.name)) {
    if (sharedSet.has(tok) && !seen.has(tok)) {
      seen.add(tok);
      ordered.push(tok);
    }
  }
  for (const tok of sharedTokens) {
    if (!seen.has(tok)) {
      seen.add(tok);
      ordered.push(tok);
    }
  }
  const phrase = ordered.slice(0, 6).join(" ");
  return phrase ? `Systemic pattern: ${phrase}` : `Systemic pattern: ${lead.name}`;
}

/**
 * Pure deterministic detector: inspects Root Causes across projects, workflows,
 * apps, and Concepts to find recurring systemic failure patterns spanning
 * multiple targets/domains.
 */
export function detectSystemicCauseClusters(
  roots: readonly RootCauseFrequencySummary[],
  opts: DetectSystemicClustersOptions = {},
): DetectedCauseCluster[] {
  const minMembers = Math.max(2, opts.min_members ?? DEFAULT_MIN_CLUSTER_MEMBERS);
  const minDistinctTargets = Math.max(1, opts.min_distinct_targets ?? DEFAULT_MIN_DISTINCT_TARGETS);
  const minDistinctDomains = Math.max(1, opts.min_distinct_domains ?? 1);
  const minSimilarity = opts.min_similarity ?? DEFAULT_MIN_SIMILARITY;
  const minSharedTokens = Math.max(1, opts.min_shared_tokens ?? DEFAULT_MIN_SHARED_TOKENS);

  if (roots.length < minMembers) return [];

  // Build adjacency graph of Root Causes sharing a systemic pattern.
  const n = roots.length;
  const adj: number[][] = Array.from({ length: n }, () => []);
  const pairShared = new Map<string, string[]>();

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sim = computeCausePatternSimilarity(roots[i]!, roots[j]!);
      if (sim.score >= minSimilarity && sim.shared_tokens.length >= minSharedTokens) {
        adj[i]!.push(j);
        adj[j]!.push(i);
        pairShared.set(`${i}:${j}`, sim.shared_tokens);
      }
    }
  }

  // Connected components via BFS.
  const visited = new Uint8Array(n);
  const clusters: DetectedCauseCluster[] = [];

  for (let start = 0; start < n; start++) {
    if (visited[start]) continue;
    const component: number[] = [];
    const queue: number[] = [start];
    visited[start] = 1;

    while (queue.length > 0) {
      const curr = queue.shift()!;
      component.push(curr);
      for (const next of adj[curr]!) {
        if (!visited[next]) {
          visited[next] = 1;
          queue.push(next);
        }
      }
    }

    if (component.length < minMembers) continue;

    const members = component
      .map((idx) => roots[idx]!)
      .sort(
        (a, b) =>
          b.caused_count - a.caused_count ||
          (b.last_seen_at ?? 0) - (a.last_seen_at ?? 0) ||
          a.identity_key.localeCompare(b.identity_key),
      );

    const targetRefs = new Set<string>();
    const domains = new Set<string>();
    const rootKinds = new Set<string>();
    let totalCaused = 0;

    for (const m of members) {
      const scope = extractRootCauseScope(m);
      if (scope.target_key) targetRefs.add(scope.target_key);
      if (scope.domain_key) domains.add(scope.domain_key);
      if (m.root_kind) rootKinds.add(String(m.root_kind));
      totalCaused += m.caused_count;
    }

    if (targetRefs.size < minDistinctTargets) continue;
    if (domains.size < minDistinctDomains) continue;

    // Shared tokens that appear in at least half of the component's members (at least 2).
    const tokenCounts = new Map<string, number>();
    for (const m of members) {
      for (const tok of tokenSetForRoot(m)) {
        tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1);
      }
    }
    const quorum = Math.max(2, Math.ceil(members.length / 2));
    let sharedTokens = [...tokenCounts.entries()]
      .filter(([, count]) => count >= quorum)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tok]) => tok);

    if (sharedTokens.length === 0) {
      // Fallback to union of pairwise shared tokens inside this component.
      const fallback = new Set<string>();
      for (let aIdx = 0; aIdx < component.length; aIdx++) {
        for (let bIdx = aIdx + 1; bIdx < component.length; bIdx++) {
          const lo = Math.min(component[aIdx]!, component[bIdx]!);
          const hi = Math.max(component[aIdx]!, component[bIdx]!);
          for (const t of pairShared.get(`${lo}:${hi}`) ?? []) fallback.add(t);
        }
      }
      sharedTokens = [...fallback].sort();
    }

    const name = synthesizeClusterName(members, sharedTokens);
    const identityKey = clusterCauseIdentityKey(name);
    const sortedTargets = [...targetRefs].sort();
    const sortedDomains = [...domains].sort();
    const sortedKinds = [...rootKinds].sort();
    const description = `Recurring systemic pattern across ${sortedTargets.length} targets (${sortedDomains.join(", ")}): ${sharedTokens.slice(0, 6).join(", ")}.`;

    clusters.push({
      identity_key: identityKey,
      name,
      description,
      shared_tokens: sharedTokens,
      member_ref_ids: members.map((m) => m.ref_id),
      members,
      distinct_target_refs: sortedTargets,
      distinct_domains: sortedDomains,
      root_kinds: sortedKinds,
      total_caused_count: totalCaused,
    });
  }

  clusters.sort(
    (a, b) =>
      b.total_caused_count - a.total_caused_count ||
      b.distinct_target_refs.length - a.distinct_target_refs.length ||
      a.name.localeCompare(b.name),
  );

  return clusters;
}

// ── Graph Guards: Sealed Boundary & Cycle Prevention ────────────────────────

function anyNode(d: Dialect, alias: string, propExpr?: string): string {
  const label = d.kind === "ladybug" ? "Node" : "Data_Bank";
  return propExpr ? `(${alias}:${label} {${propExpr}})` : `(${alias}:${label})`;
}

function resolveNodeType(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw) return raw;
  if (Array.isArray(raw)) return typeLabelOf(raw as string[]);
  return undefined;
}

function assertNonSealed(b: Pick<CauseBackend, "namespace">): void {
  if (isSealedNamespace(b.namespace)) {
    throw new CauseError(
      "SEALED_BOUNDARY",
      `Cause clustering is refused in the "${SEALED_CLAIMS_NAMESPACE}" namespace`,
    );
  }
}

function assertUuidRefId(refId: string, label: string): string {
  const trimmed = refId?.trim() ?? "";
  if (!UUID_V4_RE.test(trimmed)) {
    throw new CauseError("INVALID", `${label} must be a UUIDv4 graph ref_id (got "${refId}")`);
  }
  return trimmed;
}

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

async function assertLiveNonSealedCause(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  refId: string,
  label: string,
): Promise<{ ref_id: string; name: string; root_kind?: string; cause_type?: string }> {
  const d = b.dialect;
  const rows = await b.query(
    `MATCH ${anyNode(d, "n", "ref_id: $ref")}
     WHERE ${d.live("n")}
     RETURN n.ref_id AS ref_id, ${d.typeOf("n")} AS t, n.namespace AS ns,
            n.name AS name, n.root_kind AS root_kind, n.cause_type AS cause_type
     LIMIT 1`,
    { ref: refId },
  );
  const row = rows[0];
  if (!row) throw new CauseError("NOT_FOUND", `${label} "${refId}" not found`);
  const ns = typeof row["ns"] === "string" ? row["ns"] : undefined;
  if (isSealedNamespace(ns)) {
    throw new CauseError(
      "SEALED_BOUNDARY",
      `refused to cluster ${label} "${refId}" in namespace "${SEALED_CLAIMS_NAMESPACE}"`,
    );
  }
  const nodeType = resolveNodeType(row["t"]);
  if (nodeType !== CAUSE_TYPE) {
    throw new CauseError("INVALID", `${label} "${refId}" must be a ${CAUSE_TYPE} node (got "${nodeType ?? "unknown"}")`);
  }
  if (ns !== b.namespace) {
    throw new CauseError(
      "REFUSED",
      `${label} "${refId}" lives in namespace "${ns ?? "unknown"}", outside active namespace "${b.namespace}"`,
    );
  }
  return {
    ref_id: String(row["ref_id"]),
    name: String(row["name"] ?? ""),
    ...(typeof row["root_kind"] === "string" && row["root_kind"] ? { root_kind: row["root_kind"] } : {}),
    ...(typeof row["cause_type"] === "string" && row["cause_type"] ? { cause_type: row["cause_type"] } : {}),
  };
}

/**
 * Checks whether adding `parentRefId -[:PARENT_OF]-> childRefId` would create
 * a cycle in the `Cause -[:PARENT_OF]-> Cause` graph (including self-loops).
 */
export async function wouldCreateCauseCycle(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  parentRefId: string,
  childRefId: string,
): Promise<boolean> {
  if (parentRefId === childRefId) return true;
  if (isSealedNamespace(b.namespace)) return false;

  const d = b.dialect;
  const visited = new Set<string>([childRefId]);
  let frontier: string[] = [childRefId];

  for (let depth = 0; depth < MAX_CYCLE_DEPTH && frontier.length > 0; depth++) {
    const rows = await b.query(
      `MATCH ${d.node("p", CAUSE_TYPE)}-[r:\`${CAUSE_EDGES.PARENT_OF}\`]->${d.node("c", CAUSE_TYPE)}
       WHERE p.ref_id IN $refs
         AND p.namespace = $ns AND c.namespace = $ns
         AND p.namespace <> $sealed AND c.namespace <> $sealed
         AND ${d.live("p")} AND ${d.edgeLive("r")} AND ${d.live("c")}
       RETURN DISTINCT c.ref_id AS child_ref`,
      { refs: frontier, ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE },
    );
    const nextFrontier: string[] = [];
    for (const row of rows) {
      const nextRef = String(row["child_ref"]);
      if (nextRef === parentRefId) return true;
      if (!visited.has(nextRef)) {
        visited.add(nextRef);
        nextFrontier.push(nextRef);
      }
    }
    frontier = nextFrontier;
  }

  return false;
}

// ── Cluster Writer ──────────────────────────────────────────────────────────

export interface ClusterNodeInput {
  /** Optional explicit key; defaults to `clusterCauseIdentityKey(name)`. */
  identity_key?: string;
  name: string;
  description?: string;
  mechanism?: string;
}

export interface LinkCauseClusterInput {
  diagnosis_run_id: string;
  cluster: ClusterNodeInput;
  /** UUIDv4 `ref_id`s of live non-sealed `Cause` nodes to group under this cluster via `PARENT_OF`. */
  member_ref_ids: readonly string[];
  /** Per-run cap on newly created `Cause` nodes (default: 20). */
  max_new_causes_per_run?: number;
}

export interface LinkCauseClusterResult {
  diagnosis_run_id: string;
  cluster: {
    ref_id: string;
    identity_key: string;
    name: string;
    created: boolean;
  };
  linked_members: Array<{
    member_ref_id: string;
    edge_ref_id: string;
    edge_created: boolean;
  }>;
  parent_edge_ref_ids: string[];
}

/**
 * Links one or more existing non-sealed `Cause` nodes under a shared
 * higher-level taxonomy `Cause` node (`cause_type = "cluster"`) using existing
 * `PARENT_OF` edges.
 *
 * Invariants enforced BEFORE any write:
 *   1. Refuses sealed backend and any member in `namespace = "sealed"`.
 *   2. Refuses any link that would introduce a `PARENT_OF` cycle or self-loop.
 *   3. Never sets `root_kind`, `target_ref`, or `ABOUT` on the cluster node,
 *      and never mutates or overwrites individual Root Cause `ABOUT` targets.
 *   4. Respects `max_new_causes_per_run` when creating a new cluster node.
 *   5. Stamps `diagnosis_run_id` in `"create"` mode so `revertCauseRun(b, runId)`
 *      cleanly removes the cluster and its `PARENT_OF` edges without harming
 *      underlying Root Causes.
 */
export async function linkRootCausesToCluster(
  b: CauseBackend,
  input: LinkCauseClusterInput,
): Promise<LinkCauseClusterResult> {
  assertNonSealed(b);
  const runId = input.diagnosis_run_id?.trim();
  if (!runId) throw new CauseError("INVALID", "diagnosis_run_id is required");

  const clusterName = input.cluster?.name?.trim();
  if (!clusterName) throw new CauseError("INVALID", "cluster Cause name is required");

  // Enforce that callers never smuggle fix-target fields onto a taxonomy cluster node.
  const rawCluster = input.cluster as unknown as Record<string, unknown>;
  if (rawCluster["root_kind"] !== undefined && rawCluster["root_kind"] !== null && rawCluster["root_kind"] !== "") {
    throw new CauseError("INVALID", "cluster Cause may not set root_kind — individual Root Causes keep their own fix levers");
  }
  if (rawCluster["target_ref"] !== undefined && rawCluster["target_ref"] !== null && rawCluster["target_ref"] !== "") {
    throw new CauseError("INVALID", "cluster Cause may not set target_ref — individual Root Causes keep their own ABOUT targets");
  }

  const uniqueMembers: string[] = [];
  const seenMembers = new Set<string>();
  for (const rawRef of input.member_ref_ids ?? []) {
    const refId = assertUuidRefId(rawRef, "cluster member_ref_id");
    if (!seenMembers.has(refId)) {
      seenMembers.add(refId);
      uniqueMembers.push(refId);
    }
  }
  if (uniqueMembers.length === 0) {
    throw new CauseError("INVALID", "at least one member_ref_id is required to link a Cause cluster");
  }

  // 1. Pre-validate every member Cause BEFORE writing anything.
  for (const memberRefId of uniqueMembers) {
    await assertLiveNonSealedCause(b, memberRefId, "cluster member Cause");
  }

  const identityKey = input.cluster.identity_key?.trim() || clusterCauseIdentityKey(clusterName);
  const cap = resolveMaxNewCauses(input.max_new_causes_per_run);

  // 2. Check whether this cluster Cause already exists (for cycle check + safety cap).
  const d = b.dialect;
  const existingRows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE, { identity_key: "$key" })}
     WHERE c.namespace = $ns AND c.namespace <> $sealed AND ${d.live("c")}
     RETURN c.ref_id AS ref_id LIMIT 1`,
    { key: identityKey, ns: b.namespace, sealed: SEALED_CLAIMS_NAMESPACE },
  );
  const existingClusterRef = existingRows[0] ? String(existingRows[0]["ref_id"]) : undefined;

  if (existingClusterRef) {
    // Pre-check every member for cycles BEFORE writing any edge.
    for (const memberRefId of uniqueMembers) {
      if (await wouldCreateCauseCycle(b, existingClusterRef, memberRefId)) {
        throw new CauseError(
          "REFUSED",
          `cycle detected: linking cluster "${existingClusterRef}" -[:PARENT_OF]-> "${memberRefId}" would form a cycle`,
        );
      }
    }
  } else {
    const existingRunCount = await countCausesForRun(b, runId);
    if (existingRunCount + 1 > cap) {
      throw new CauseError(
        "REFUSED",
        `clustering run "${runId}" safety cap exceeded: needs 1 new Cause with ${existingRunCount}/${cap} already created`,
      );
    }
  }

  // 3. Write (or reuse) the cluster Cause node in "create" mode so existing
  //    clusters keep their original diagnosis_run_id untouched.
  const written = await b.nodes.write(
    {
      type: CAUSE_TYPE,
      data: {
        identity_key: identityKey,
        name: clusterName,
        cause_type: CLUSTER_CAUSE_TYPE,
        diagnosis_run_id: runId,
        ...(input.cluster.description ? { description: input.cluster.description } : {}),
        ...(input.cluster.mechanism ? { mechanism: input.cluster.mechanism } : {}),
      },
    },
    "create",
  );
  const clusterRefId = written.ref_id;
  const clusterCreated = written.outcome === "created" || written.outcome === "restored";

  // 4. Wire Cluster -[:PARENT_OF]-> member for each member.
  const linkedMembers: LinkCauseClusterResult["linked_members"] = [];
  const parentEdgeRefIds: string[] = [];
  for (const memberRefId of uniqueMembers) {
    const edge = await b.edges.write({
      edge: CAUSE_EDGES.PARENT_OF,
      source_ref_id: clusterRefId,
      target_ref_id: memberRefId,
    });
    linkedMembers.push({
      member_ref_id: memberRefId,
      edge_ref_id: edge.ref_id,
      edge_created: edge.created,
    });
    parentEdgeRefIds.push(edge.ref_id);
  }

  return {
    diagnosis_run_id: runId,
    cluster: {
      ref_id: clusterRefId,
      identity_key: identityKey,
      name: clusterName,
      created: clusterCreated,
    },
    linked_members: linkedMembers,
    parent_edge_ref_ids: parentEdgeRefIds,
  };
}

// ── Periodic Clustering Pass ────────────────────────────────────────────────

export interface RunCauseClusteringPassInput extends DetectSystemicClustersOptions {
  diagnosis_run_id: string;
  /** Optional filter: only inspect Root Causes with this `root_kind`. */
  root_kind?: RootKind;
  /** Optional filter: only inspect Root Causes with at least this many dynamic `CAUSED` edges. */
  min_caused_count?: number;
  /** Maximum Root Causes to inspect (default: 500). */
  limit?: number;
  /** Preview detected clusters without writing any nodes or edges (default: false). */
  dry_run?: boolean;
  /** Per-run cap on newly created `Cause` nodes (default: 20). */
  max_new_causes_per_run?: number;
  /** Cap behavior: "stop" skips over-cap clusters, "throw" fails immediately (default: "stop"). */
  on_cap?: "stop" | "throw";
}

export interface RunCauseClusteringPassResult {
  diagnosis_run_id: string;
  dry_run: boolean;
  inspected_roots: number;
  candidates: DetectedCauseCluster[];
  linked: LinkCauseClusterResult[];
  skipped_capped: Array<{ identity_key: string; name: string }>;
  new_causes_created: number;
  edges_created: number;
}

/**
 * Periodic clustering pass: inspects non-sealed Root Causes across projects,
 * workflows, apps, and Concepts, detects recurring systemic patterns, and
 * (unless `dry_run: true`) groups them under shared higher-level taxonomy
 * `Cause` nodes via `PARENT_OF` edges.
 */
export async function runCauseClusteringPass(
  b: CauseBackend,
  input: RunCauseClusteringPassInput,
): Promise<RunCauseClusteringPassResult> {
  assertNonSealed(b);
  const runId = input.diagnosis_run_id?.trim();
  if (!runId) throw new CauseError("INVALID", "diagnosis_run_id is required");

  const roots = await listDeduplicatedRootCauses(b, {
    ...(input.root_kind ? { root_kind: input.root_kind } : {}),
    ...(input.min_caused_count !== undefined ? { min_caused_count: input.min_caused_count } : {}),
    limit: input.limit ?? 500,
  });

  const candidates = detectSystemicCauseClusters(roots, {
    ...(input.min_members !== undefined ? { min_members: input.min_members } : {}),
    ...(input.min_distinct_targets !== undefined ? { min_distinct_targets: input.min_distinct_targets } : {}),
    ...(input.min_distinct_domains !== undefined ? { min_distinct_domains: input.min_distinct_domains } : {}),
    ...(input.min_similarity !== undefined ? { min_similarity: input.min_similarity } : {}),
    ...(input.min_shared_tokens !== undefined ? { min_shared_tokens: input.min_shared_tokens } : {}),
  });

  if (input.dry_run) {
    return {
      diagnosis_run_id: runId,
      dry_run: true,
      inspected_roots: roots.length,
      candidates,
      linked: [],
      skipped_capped: [],
      new_causes_created: 0,
      edges_created: 0,
    };
  }

  const onCap = input.on_cap ?? "stop";
  const cap = resolveMaxNewCauses(input.max_new_causes_per_run);
  const linked: LinkCauseClusterResult[] = [];
  const skippedCapped: Array<{ identity_key: string; name: string }> = [];
  let newCausesCreated = 0;
  let edgesCreated = 0;

  for (const candidate of candidates) {
    try {
      const res = await linkRootCausesToCluster(b, {
        diagnosis_run_id: runId,
        cluster: {
          identity_key: candidate.identity_key,
          name: candidate.name,
          description: candidate.description,
        },
        member_ref_ids: candidate.member_ref_ids,
        max_new_causes_per_run: cap,
      });
      linked.push(res);
      if (res.cluster.created) newCausesCreated++;
      edgesCreated += res.linked_members.filter((m) => m.edge_created).length;
    } catch (err) {
      if (err instanceof CauseError && err.code === "REFUSED" && onCap === "stop" && err.message.includes("safety cap exceeded")) {
        skippedCapped.push({ identity_key: candidate.identity_key, name: candidate.name });
        continue;
      }
      throw err;
    }
  }

  return {
    diagnosis_run_id: runId,
    dry_run: false,
    inspected_roots: roots.length,
    candidates,
    linked,
    skipped_capped: skippedCapped,
    new_causes_created: newCausesCreated,
    edges_created: edgesCreated,
  };
}

// ── Dynamic Cross-Project Impact Queries ────────────────────────────────────

export interface CauseClusterSummary {
  ref_id: string;
  identity_key: string;
  name: string;
  description?: string;
  mechanism?: string;
  cause_type?: string;
  diagnosis_run_id?: string;
  created_at?: number;
  /** Aggregate distinct `CAUSED` edges traversed dynamically via `PARENT_OF* -> CAUSED`. */
  caused_count: number;
  /** Aggregate distinct `Evidence`/`Error` target `ref_id`s across the cluster. */
  distinct_target_count: number;
  /** Number of descendant Root Causes (`root_kind IS NOT NULL`) under this cluster. */
  member_count: number;
  /** Distinct normalized `target_ref` values spanned across member Root Causes. */
  distinct_target_refs: string[];
  /** Distinct inferred project/domain keys spanned across member Root Causes. */
  distinct_domains: string[];
  /** Distinct controllable `root_kind` levers present in this cluster. */
  root_kinds: string[];
  /** Distinct diagnosis run IDs contributing `CAUSED` edges in this cluster's subtree. */
  run_ids: string[];
  /** Earliest `CAUSED.at` epoch seconds across this cluster's subtree (computed dynamically). */
  first_seen_at?: number;
  /** Latest `CAUSED.at` epoch seconds across this cluster's subtree (computed dynamically). */
  last_seen_at?: number;
  /** Descendant Root Causes grouped under this cluster (preserving their own `ABOUT` targets). */
  members: RootCauseFrequencySummary[];
}

/**
 * Dynamically summarizes a cluster `Cause`'s `PARENT_OF* -> CAUSED` subgraph
 * (cycle-safe) without storing any counters on graph nodes.
 */
export function summarizeCauseClusterSubgraph(tree: CauseChainTreeNode): CauseClusterSummary {
  const seenEdgeRefs = new Set<string>();
  const seenTargetRefs = new Set<string>();
  const runIds = new Set<string>();
  const targetRefs = new Set<string>();
  const domains = new Set<string>();
  const rootKinds = new Set<string>();
  const members: RootCauseFrequencySummary[] = [];
  const seenMemberRefs = new Set<string>();
  let firstSeenAt: number | undefined;
  let lastSeenAt: number | undefined;

  const visited = new Set<string>();
  const stack: CauseChainTreeNode[] = [tree];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (visited.has(node.ref_id)) continue;
    visited.add(node.ref_id);

    // Collect descendant Root Causes (`root_kind` set) with their own dynamic summaries.
    if (node.ref_id !== tree.ref_id && node.root_kind && !seenMemberRefs.has(node.ref_id)) {
      seenMemberRefs.add(node.ref_id);
      const memberSummary = summarizeRootCauseSubgraph(node);
      members.push(memberSummary);
      const scope = extractRootCauseScope(memberSummary);
      if (scope.target_key) targetRefs.add(scope.target_key);
      if (scope.domain_key) domains.add(scope.domain_key);
      rootKinds.add(String(node.root_kind));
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
      stack.push(child);
    }
  }

  members.sort(
    (a, b) =>
      b.caused_count - a.caused_count ||
      (b.last_seen_at ?? 0) - (a.last_seen_at ?? 0) ||
      a.identity_key.localeCompare(b.identity_key),
  );

  return {
    ref_id: tree.ref_id,
    identity_key: tree.identity_key,
    name: tree.name,
    ...(tree.description !== undefined ? { description: tree.description } : {}),
    ...(tree.mechanism !== undefined ? { mechanism: tree.mechanism } : {}),
    ...(tree.cause_type !== undefined ? { cause_type: tree.cause_type } : {}),
    ...(tree.diagnosis_run_id !== undefined ? { diagnosis_run_id: tree.diagnosis_run_id } : {}),
    ...(tree.created_at !== undefined ? { created_at: tree.created_at } : {}),
    caused_count: seenEdgeRefs.size,
    distinct_target_count: seenTargetRefs.size,
    member_count: members.length,
    distinct_target_refs: [...targetRefs].sort(),
    distinct_domains: [...domains].sort(),
    root_kinds: [...rootKinds].sort(),
    run_ids: [...runIds].sort(),
    ...(firstSeenAt !== undefined ? { first_seen_at: firstSeenAt } : {}),
    ...(lastSeenAt !== undefined ? { last_seen_at: lastSeenAt } : {}),
    members,
  };
}

export interface ListCauseClustersOptions {
  diagnosis_run_id?: string;
  min_caused_count?: number;
  min_members?: number;
  limit?: number;
}

/**
 * Lists live non-sealed Cause clusters (`cause_type = "cluster"`) with
 * dynamically aggregated cross-project impact counts (`PARENT_OF* -> CAUSED`),
 * sorted by aggregate `caused_count` descending.
 */
export async function listCauseClusters(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  opts: ListCauseClustersOptions = {},
): Promise<CauseClusterSummary[]> {
  if (isSealedNamespace(b.namespace)) return [];
  const d = b.dialect;
  const filters: string[] = [
    "c.namespace = $ns",
    "c.namespace <> $sealed",
    d.live("c"),
    "c.cause_type = $cluster_type",
  ];
  const params: Record<string, unknown> = {
    ns: b.namespace,
    sealed: SEALED_CLAIMS_NAMESPACE,
    cluster_type: CLUSTER_CAUSE_TYPE,
  };
  if (opts.diagnosis_run_id) {
    filters.push("c.diagnosis_run_id = $run_id");
    params["run_id"] = opts.diagnosis_run_id;
  }

  const rows = await b.query(
    `MATCH ${d.node("c", CAUSE_TYPE)}
     WHERE ${filters.join(" AND ")}
     RETURN c.ref_id AS ref_id`,
    params,
  );

  const summaries: CauseClusterSummary[] = [];
  for (const row of rows) {
    const refId = String(row["ref_id"]);
    const tree = await readCauseChain(b, refId);
    if (!tree) continue;
    const summary = summarizeCauseClusterSubgraph(tree);
    if (opts.min_caused_count !== undefined && summary.caused_count < opts.min_caused_count) continue;
    if (opts.min_members !== undefined && summary.member_count < opts.min_members) continue;
    summaries.push(summary);
  }

  summaries.sort(
    (a, bItem) =>
      bItem.caused_count - a.caused_count ||
      bItem.distinct_target_refs.length - a.distinct_target_refs.length ||
      (bItem.last_seen_at ?? 0) - (a.last_seen_at ?? 0) ||
      a.identity_key.localeCompare(bItem.identity_key),
  );

  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  return summaries.slice(0, limit);
}

/**
 * Reads a single non-sealed Cause cluster by UUIDv4 `ref_id` or `identity_key`
 * and returns both its dynamic cross-project summary and full `PARENT_OF` tree.
 */
export async function readCauseCluster(
  b: Pick<CauseBackend, "query" | "namespace" | "dialect">,
  refIdOrIdentityKey: string,
): Promise<{ summary: CauseClusterSummary; tree: CauseChainTreeNode } | null> {
  if (isSealedNamespace(b.namespace)) return null;
  const key = refIdOrIdentityKey.trim();
  if (!key) throw new CauseError("INVALID", "cluster ref_id or identity_key is required");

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
  return { summary: summarizeCauseClusterSubgraph(tree), tree };
}
