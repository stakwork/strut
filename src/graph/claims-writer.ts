/**
 * Writes over the claim graph (`plans/claims.md` §2) — the invariants, with
 * no opinion about WHO may write (publisher scoping and the grader deny-list
 * live one layer up, in `claims-authoring.ts`):
 *
 *   - a claim has at least one check, always: `addClaim` requires one, and
 *     retiring a claim's LAST active check is refused;
 *   - claims and checks are IMMUTABLE once written. An edit creates a
 *     successor that `SUPERSEDES` the node and closes the old one
 *     (`belief_valid_to` / `retired_at`). A superseded claim's evidence
 *     stays on the old node and the successor starts `unknown`; a retired
 *     check's evidence stays in the graph and never counts again;
 *   - a successor claim carries its `ABOUT` attachments, its active
 *     checks AND its test cases across — each gains a `TESTS` edge to the
 *     successor (an instrument is not a statement, so it is never cloned). A successor
 *     check takes over the `TESTS` edge(s) to the active claim;
 *   - nothing is ever deleted: retiring sets a timestamp, detaching mutes
 *     the `ABOUT` edge (jarvis's soft delete).
 *
 * Nodes go through the ordinary `NodeWriter` / `EdgeWriter`, which resolve
 * Claim / Check from the `:Schema` meta-graph. Node and edge writes are
 * separate transactions, ordered so that a crash between them leaves only
 * an unreachable node (no `ABOUT` / `TESTS` edge), never a half-visible one.
 *
 * Type-only imports: never loads neo4j-driver by itself.
 */
import type { GraphBackend } from "./backend.js";
import type { EdgeInput } from "./edge-writer.js";
import type { ClaimType, EvidenceKind, ImpactTier } from "../claim-templates.js";
import { CLAIM_TEMPLATE_TYPE } from "../claim-templates.js";
import {
  CHECK_TYPE,
  CLAIM_EDGES,
  CLAIM_TYPE,
  ClaimsReader,
  SEALED_CLAIMS_NAMESPACE,
  newEpistemicId,
  subjectName,
  type CheckPolicy,
  type CheckRow,
  type ClaimRow,
  type RunWhen,
  type SubjectRef,
} from "./claims.js";

export type ClaimsErrorCode = "NOT_FOUND" | "INVALID" | "REFUSED";

/** A write the claim graph's rules do not allow. `message` is written for
 *  the tool result the model (or a person) reads. */
export class ClaimsError extends Error {
  constructor(
    readonly code: ClaimsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ClaimsError";
  }
}

/** A check as stored — every default already applied by the caller. */
export interface CheckData {
  name: string;
  description?: string;
  /** Absent = an external check. */
  step_type?: string;
  /** JSON. */
  step_config?: string;
  run_when: RunWhen;
  policy: CheckPolicy;
  freshness_days?: number;
  sample_rate?: number;
  publisher?: string;
  /** Optional evidence timing, cost, and reliability fields (`plans/claim-templates.md` §3). */
  evidence_kind?: EvidenceKind | string;
  estimated_cost_usd?: number;
  reliability_error_bar?: number;
  collect_delay_hours?: number;
  observation_window_hours?: number;
}

/** Optional impact & template fields on a Claim (`plans/claim-templates.md` §3). */
export interface ClaimImpactData {
  claim_type?: ClaimType | string;
  impact_unit_usd?: number;
  impact_frequency?: number;
  impact_total_usd?: number;
  impact_tier?: ImpactTier | string;
  evidence_budget_usd?: number;
}

function claimImpactProps(src: ClaimImpactData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (src.claim_type) out["claim_type"] = src.claim_type;
  if (typeof src.impact_unit_usd === "number" && Number.isFinite(src.impact_unit_usd)) out["impact_unit_usd"] = src.impact_unit_usd;
  if (typeof src.impact_frequency === "number" && Number.isFinite(src.impact_frequency)) out["impact_frequency"] = src.impact_frequency;
  if (typeof src.impact_total_usd === "number" && Number.isFinite(src.impact_total_usd)) out["impact_total_usd"] = src.impact_total_usd;
  if (src.impact_tier) out["impact_tier"] = src.impact_tier;
  if (typeof src.evidence_budget_usd === "number" && Number.isFinite(src.evidence_budget_usd)) out["evidence_budget_usd"] = src.evidence_budget_usd;
  return out;
}

const NAME_MAX = 200;
const nowSeconds = () => Math.trunc(Date.now() / 1000);

/** jarvis's required title: the sentence, bounded. */
export function boundedName(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > NAME_MAX ? `${t.slice(0, NAME_MAX - 1)}…` : t;
}

/** A Check's node. When it was written is the node's core `created_at`,
 *  the writer's. */
function checkNode(id: string, data: CheckData) {
  const out: Record<string, unknown> = { id };
  for (const [k, v] of Object.entries(data)) if (v !== undefined && v !== null && v !== "") out[k] = v;
  return { type: CHECK_TYPE, data: out };
}

const describeSubject = (s: SubjectRef) => `${s.kind} "${subjectName(s)}"`;

export class ClaimsWriter {
  readonly reader: ClaimsReader;

  constructor(
    private readonly graph: Pick<GraphBackend, "query" | "namespace" | "dialect" | "nodes" | "edges">,
    reader?: ClaimsReader,
  ) {
    this.reader = reader ?? new ClaimsReader(graph);
  }

  private async subjectRefs(subjects: readonly SubjectRef[]): Promise<string[]> {
    if (subjects.length === 0) throw new ClaimsError("INVALID", "a claim needs at least one subject");
    const refs: string[] = [];
    for (const s of subjects) {
      const ref = await this.reader.subjectRefId(s);
      if (!ref) {
        // A job's node is upserted from its record by the authoring layer
        // (`ensureJobNode`) before this is reached: none here means no record.
        throw new ClaimsError(
          "NOT_FOUND",
          s.kind === "job"
            ? `${describeSubject(s)} is not on file — a job exists once a run was launched under it (POST …/run { job })`
            : s.kind === "concept"
              ? `${describeSubject(s)} is not in the graph — a claim about a Concept names an existing page by its exact name`
              : s.kind === "node"
                ? `${describeSubject(s)} is not in the graph — a claim about a node names an existing <Type>/<name> node`
                : `${describeSubject(s)} is not on this server — only published workflows and custom steps can carry claims (built-in steps cannot)`,
        );
      }
      if (!refs.includes(ref)) refs.push(ref);
    }
    return refs;
  }

  private async activeClaim(id: string): Promise<ClaimRow> {
    const claim = await this.reader.getClaim(id, { includeSealed: true });
    if (!claim) throw new ClaimsError("NOT_FOUND", `claim "${id}" not found`);
    if (claim.belief_valid_to !== undefined) {
      throw new ClaimsError("REFUSED", `claim "${id}" is retired or superseded — list_claims shows the active ones`);
    }
    return claim;
  }

  private async activeCheck(id: string): Promise<CheckRow> {
    const check = await this.reader.getCheck(id, { includeSealed: true });
    if (!check) throw new ClaimsError("NOT_FOUND", `check "${id}" not found`);
    if (check.retired_at !== undefined) throw new ClaimsError("REFUSED", `check "${id}" is retired or superseded`);
    return check;
  }

  /** One `Claim`, `ABOUT` every subject, with one `Check —TESTS→` it per spec.
   *  When `sealed` is true, the Claim, Checks, and their edges are stored in
   *  `SEALED_CLAIMS_NAMESPACE` (`"sealed"`). */
  async addClaim(input: {
    subjects: readonly SubjectRef[];
    text: string;
    speaker?: string;
    checks: readonly CheckData[];
    sealed?: boolean;
    template_id?: string;
  } & ClaimImpactData): Promise<{ id: string; checks: string[] }> {
    const text = input.text.trim();
    if (!text) throw new ClaimsError("INVALID", "claim text is empty");
    if (input.checks.length === 0) {
      throw new ClaimsError("INVALID", "a claim needs at least one check — if code cannot check it, give it an external check whose description says what to look at and why");
    }
    const subjectRefs = await this.subjectRefs(input.subjects);
    let templateRef: string | null = null;
    if (input.template_id) {
      const d = this.graph.dialect;
      const rows = await this.graph.query(
        `MATCH ${d.node("t", CLAIM_TEMPLATE_TYPE, { namespace: "$ns", id: "$id" })} WHERE ${d.live("t")} AND t.retired_at IS NULL RETURN t.ref_id AS r LIMIT 1`,
        { ns: this.graph.namespace, id: input.template_id },
      );
      templateRef = typeof rows[0]?.["r"] === "string" ? (rows[0]["r"] as string) : null;
      if (!templateRef) throw new ClaimsError("NOT_FOUND", `claim template "${input.template_id}" not found`);
    }
    const at = nowSeconds();
    const id = newEpistemicId();
    const checkIds = input.checks.map(() => newEpistemicId());
    const sealed = input.sealed === true;
    const writeOpts = sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined;
    const edgeNs = sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {};
    const claimWritten = await this.graph.nodes.write(
      {
        type: CLAIM_TYPE,
        data: {
          id,
          name: boundedName(text),
          claim_text: text,
          belief_valid_from: at,
          ...(input.speaker ? { speaker_name: input.speaker } : {}),
          ...claimImpactProps(input),
        },
      },
      "create",
      writeOpts,
    );
    const checkWritten = [];
    for (let i = 0; i < input.checks.length; i++) {
      checkWritten.push(await this.graph.nodes.write(checkNode(checkIds[i]!, input.checks[i]!), "create", writeOpts));
    }
    const claimRef = claimWritten.ref_id;
    const edges: EdgeInput[] = [
      ...checkWritten.map((k) => ({ edge: CLAIM_EDGES.TESTS, source_ref_id: k.ref_id, target_ref_id: claimRef, ...edgeNs })),
      ...(templateRef ? [{ edge: CLAIM_EDGES.DERIVED_FROM, source_ref_id: claimRef, target_ref_id: templateRef, ...edgeNs }] : []),
      // ABOUT last: it is what makes the claim visible at all.
      ...subjectRefs.map((s) => ({ edge: CLAIM_EDGES.ABOUT, source_ref_id: claimRef, target_ref_id: s, ...edgeNs })),
    ];
    await this.graph.edges.writeMany(edges);
    return { id, checks: checkIds };
  }

  /** Reword a claim: a successor that `SUPERSEDES` it (inheriting its namespace).
   *  Returns the SUCCESSOR's id (the same id, `unchanged`, when the text is identical). */
  async editClaim(id: string, text: string, speaker?: string): Promise<{ id: string; superseded?: string; unchanged?: true }> {
    const old = await this.activeClaim(id);
    const next = text.trim();
    if (!next) throw new ClaimsError("INVALID", "claim text is empty");
    if (next === old.claim_text) return { id, unchanged: true };
    const sealed = old.sealed === true;
    const readOpts = { includeSealed: true };
    const [subjects, checks, cases, tpl] = await Promise.all([
      this.reader.subjectsOf(id, readOpts),
      this.reader.checksFor(id, readOpts),
      this.reader.testCasesFor(id, readOpts),
      this.reader.templateForClaim(id, readOpts),
    ]);
    const at = nowSeconds();
    const successor = newEpistemicId();
    const edgeNs = sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {};
    const node = await this.graph.nodes.write(
      {
        type: CLAIM_TYPE,
        data: {
          id: successor,
          name: boundedName(next),
          claim_text: next,
          belief_valid_from: at,
          ...(speaker ? { speaker_name: speaker } : {}),
          ...claimImpactProps(old),
        },
      },
      "create",
      sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined,
    );
    await this.graph.edges.writeMany([
      { edge: CLAIM_EDGES.SUPERSEDES, source_ref_id: node.ref_id, target_ref_id: old.ref_id, ...edgeNs },
      ...(tpl ? [{ edge: CLAIM_EDGES.DERIVED_FROM, source_ref_id: node.ref_id, target_ref_id: tpl.ref_id, ...edgeNs }] : []),
      ...checks.map((k) => ({ edge: CLAIM_EDGES.TESTS, source_ref_id: k.ref_id, target_ref_id: node.ref_id, ...edgeNs })),
      // Its test cases test the reworded claim too (src/trials.ts).
      ...cases.map((t) => ({ edge: CLAIM_EDGES.TESTS, source_ref_id: t.ref_id, target_ref_id: node.ref_id, ...edgeNs })),
      ...subjects.map((s) => ({ edge: CLAIM_EDGES.ABOUT, source_ref_id: node.ref_id, target_ref_id: s.ref_id, ...edgeNs })),
    ]);
    // Closed last: until then the old claim is still the active one.
    await this.graph.nodes.update(old.ref_id, { set: { belief_valid_to: at } });
    return { id: successor, superseded: id };
  }

  /** Retire a claim. Never deleted: its evidence and history stay. */
  async retireClaim(id: string): Promise<{ id: string }> {
    const claim = await this.activeClaim(id);
    await this.graph.nodes.update(claim.ref_id, { set: { belief_valid_to: nowSeconds() } });
    return { id };
  }

  /** Share a claim with another subject — never by copying the node. A
   *  live edge is a no-op; a legacy muted one (from before detach deleted
   *  edges) is made live again by the write and counts as attached. */
  async attachClaim(id: string, subject: SubjectRef): Promise<{ id: string; attached: boolean }> {
    const claim = await this.activeClaim(id);
    const [subjectRef] = await this.subjectRefs([subject]);
    const live = (await this.reader.subjectsOf(id, { includeSealed: true })).some((a) => a.ref_id === subjectRef);
    const edgeNs = claim.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {};
    const written = await this.graph.edges.write({ edge: CLAIM_EDGES.ABOUT, source_ref_id: claim.ref_id, target_ref_id: subjectRef!, ...edgeNs });
    return { id, attached: written.created || !live };
  }

  /** Detach a claim from ONE subject. Its last subject cannot be detached —
   *  a claim about nothing is a retired claim; say so with `retireClaim`. */
  async detachClaim(id: string, subject: SubjectRef): Promise<{ id: string; detached: boolean }> {
    await this.activeClaim(id);
    const attached = await this.reader.subjectsOf(id, { includeSealed: true });
    const hit = attached.find((a) => a.subject.kind === subject.kind && subjectName(a.subject) === subjectName(subject));
    if (!hit) return { id, detached: false };
    if (attached.length === 1) {
      throw new ClaimsError("REFUSED", `${describeSubject(subject)} is this claim's only subject — retire the claim instead of detaching it`);
    }
    await this.graph.edges.delete({ ref_id: hit.edge_ref_id, edge: CLAIM_EDGES.ABOUT });
    return { id, detached: true };
  }

  /** Add an instrument to an active claim (inheriting the claim's namespace). */
  async addCheck(claimId: string, data: CheckData): Promise<{ id: string }> {
    const claim = await this.activeClaim(claimId);
    const sealed = claim.sealed === true;
    const id = newEpistemicId();
    const node = await this.graph.nodes.write(checkNode(id, data), "create", sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined);
    await this.graph.edges.write({ edge: CLAIM_EDGES.TESTS, source_ref_id: node.ref_id, target_ref_id: claim.ref_id, ...(sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {}) });
    return { id };
  }

  /** Replace a check: a successor that `SUPERSEDES` it and takes over its
   *  `TESTS` edge (inheriting the parent claim/check's namespace); the old
   *  node is retired. `data` is the FULL new check. */
  async editCheck(id: string, data: CheckData): Promise<{ id: string; superseded: string }> {
    const old = await this.activeCheck(id);
    const claims = await this.reader.claimsTestedBy(id, { includeSealed: true });
    if (claims.length === 0) throw new ClaimsError("REFUSED", `check "${id}" tests no active claim — add a check to the claim you mean instead`);
    const sealed = old.sealed === true || claims.some((c) => c.sealed === true);
    const edgeNs = sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {};
    const at = nowSeconds();
    const successor = newEpistemicId();
    const node = await this.graph.nodes.write(checkNode(successor, data), "create", sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined);
    await this.graph.edges.writeMany([
      { edge: CLAIM_EDGES.SUPERSEDES, source_ref_id: node.ref_id, target_ref_id: old.ref_id, ...edgeNs },
      ...claims.map((c) => ({ edge: CLAIM_EDGES.TESTS, source_ref_id: node.ref_id, target_ref_id: c.ref_id, ...edgeNs })),
    ]);
    await this.graph.nodes.update(old.ref_id, { set: { retired_at: at } });
    return { id: successor, superseded: id };
  }

  /** Retire a check. Refused when it is a claim's LAST active check: add
   *  the replacement first, or retire the claim. */
  async retireCheck(id: string): Promise<{ id: string }> {
    const check = await this.activeCheck(id);
    for (const claim of await this.reader.claimsTestedBy(id, { includeSealed: true })) {
      const others = (await this.reader.checksFor(claim.id, { includeSealed: true })).filter((k) => k.id !== id);
      if (others.length === 0) {
        throw new ClaimsError("REFUSED", `check "${id}" is the last active check on claim "${claim.id}" — add its replacement first (add_check), or retire the claim`);
      }
    }
    await this.graph.nodes.update(check.ref_id, { set: { retired_at: nowSeconds() } });
    return { id };
  }
}
