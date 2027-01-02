/**
 * Epistemic Graph M1 tests — sealed diagnosis filter, cross-boundary write
 * guards, chained Cause topology, UUIDv4 ref_id bridge, deterministic
 * Root Cause deduplication, and run-level Undo — on BOTH LadybugDB and Neo4j.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type { GraphBackend } from "./backend.js";
import {
  CauseError,
  ROOT_KINDS,
  diagnosisHow,
  isReviewFeedbackCause,
  isReviewFeedbackCauseType,
  linkCauseAbout,
  linkCauseCaused,
  linkCauseSource,
  listOpenErrors,
  listOpenRefutedEvidence,
  listRootCauses,
  readCauseChain,
  readOpenDiagnosisSignals,
  resolveEvidenceRefId,
  revertCauseRun,
  rootCauseIdentityKey,
  writeCauseChain,
} from "./causes.js";
import {
  CLAIM_EDGES,
  CLAIM_TYPE,
  EVIDENCE_TYPE,
  SEALED_CLAIMS_NAMESPACE,
  evidenceId,
} from "./claims.js";
import { seedStrutDomain } from "./schema-seed.js";
import { CAUSE_TYPE, CONCEPT_TYPE, ERROR_TYPE } from "./seed-types.js";
import { ensureConceptSchema, testBackends } from "./test-util.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

for (const tb of testBackends()) {
  describe(`causes (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;

    before(async () => {
      b = await tb.open();
      if (b.kind === "neo4j") {
        await tb.wipe(b);
        await seedStrutDomain(b.bolt);
      }
    });

    beforeEach(async () => {
      await tb.clear(b);
    });

    after(async () => {
      await tb.close(b);
    });

    async function seedEvidence(opts: {
      claimId: string;
      claimText: string;
      evId: string;
      strength?: number;
      status?: "collected" | "planned";
      sealed?: boolean;
      observedAt?: number;
      retiredClaimAt?: number;
      sourceRunRef?: string;
    }) {
      const nsOpts = opts.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined;
      const edgeNs = opts.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {};
      const claim = await b.nodes.write(
        {
          type: CLAIM_TYPE,
          data: {
            id: opts.claimId,
            name: opts.claimText,
            claim_text: opts.claimText,
            belief_valid_from: 1798500000,
            ...(opts.retiredClaimAt ? { belief_valid_to: opts.retiredClaimAt } : {}),
          },
        },
        "create",
        nsOpts,
      );
      const ev = await b.nodes.write(
        {
          type: EVIDENCE_TYPE,
          data: {
            id: opts.evId,
            name: `evidence ${opts.evId.slice(0, 8)}`,
            content: `content for ${opts.evId}`,
            evidence_mode: "observed",
            evidence_status: opts.status ?? "collected",
            observed_at: opts.observedAt ?? 1798590000,
          },
        },
        "create",
        nsOpts,
      );
      await b.edges.write({
        edge: CLAIM_EDGES.EVIDENCED_BY,
        source_ref_id: claim.ref_id,
        target_ref_id: ev.ref_id,
        ...(opts.strength !== undefined ? { properties: { strength: opts.strength } } : {}),
        ...edgeNs,
      });
      if (opts.sourceRunRef) {
        await b.edges.write({
          edge: CLAIM_EDGES.HAS_SOURCE,
          source_ref_id: ev.ref_id,
          target_ref_id: opts.sourceRunRef,
          properties: { context: JSON.stringify({ path: "wf/step" }) },
          ...edgeNs,
        });
      }
      return { claim, ev };
    }

    async function seedError(opts: {
      key: string;
      message: string;
      place?: string;
      fixedAt?: number;
      lastSeenAt?: number;
      sealed?: boolean;
    }) {
      const nsOpts = opts.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined;
      return b.nodes.write(
        {
          type: ERROR_TYPE,
          data: {
            error_key: opts.key,
            title: opts.message,
            error_kind: "run",
            error_place: opts.place ?? "workflow:demo",
            error_message: opts.message,
            first_seen_at: 1798580000,
            last_seen_at: opts.lastSeenAt ?? 1798590000,
            seen_count: 2,
            ...(opts.fixedAt !== undefined ? { fixed_at: opts.fixedAt } : {}),
          },
        },
        "create",
        nsOpts,
      );
    }

    async function seedRun(runId: string) {
      return b.nodes.write({
        type: "StrutRun",
        data: {
          run_id: runId,
          workflow_name: "demo-wf",
          run_status: "error",
          started_at: 1798590000,
        },
      });
    }

    it("excludes sealed refuted Evidence and sealed/fixed Errors from safe diagnosis reads", async () => {
      const run = await seedRun("run-diag-1");
      const openEvId = evidenceId("chk-open", "run-diag-1", "wf/step");
      const sealedEvId = evidenceId("chk-sealed", "run-diag-1", "wf/step");
      const supportedEvId = evidenceId("chk-pass", "run-diag-1", "wf/step");
      const plannedEvId = evidenceId("chk-slot", "run-diag-1", "wf/step");
      const retiredEvId = evidenceId("chk-retired", "run-diag-1", "wf/step");

      const { ev: openEv } = await seedEvidence({
        claimId: "copen1",
        claimText: "Open workflow produces valid JSON",
        evId: openEvId,
        strength: -1,
        observedAt: 1798590100,
        sourceRunRef: run.ref_id,
      });
      await seedEvidence({
        claimId: "csealed1",
        claimText: "Sealed eval holds",
        evId: sealedEvId,
        strength: -1,
        sealed: true,
        observedAt: 1798590200,
      });
      await seedEvidence({
        claimId: "cpass1",
        claimText: "Passing claim",
        evId: supportedEvId,
        strength: 1,
      });
      await seedEvidence({
        claimId: "cslot1",
        claimText: "Planned claim",
        evId: plannedEvId,
        status: "planned",
      });
      await seedEvidence({
        claimId: "cretired1",
        claimText: "Retired claim",
        evId: retiredEvId,
        strength: -1,
        retiredClaimAt: 1798585000,
      });

      const openErr = await seedError({ key: "err-open-1", message: "Timeout calling upstream API", lastSeenAt: 1798590300 });
      await seedError({ key: "err-fixed-1", message: "Already fixed error", fixedAt: 1798590400 });
      await seedError({ key: "err-sealed-1", message: "Sealed error must stay hidden", sealed: true });

      const signals = await readOpenDiagnosisSignals(b);
      assert.equal(signals.evidence.length, 1);
      assert.equal(signals.evidence[0]!.evidence_ref_id, openEv.ref_id);
      assert.equal(signals.evidence[0]!.evidence_id, openEvId);
      assert.equal(signals.evidence[0]!.claim_id, "copen1");
      assert.equal(signals.evidence[0]!.claim_text, "Open workflow produces valid JSON");
      assert.equal(signals.evidence[0]!.strength, -1);
      assert.equal(signals.evidence[0]!.source?.ref_id, run.ref_id);
      assert.equal(signals.evidence[0]!.source?.run_id, "run-diag-1");

      assert.equal(signals.errors.length, 1);
      assert.equal(signals.errors[0]!.ref_id, openErr.ref_id);
      assert.equal(signals.errors[0]!.error_key, "err-open-1");

      // Double-check direct helpers exclude sealed even with includeRetiredClaims / includeFixedErrors.
      const allEv = await listOpenRefutedEvidence(b, { includeRetiredClaims: true });
      assert.ok(allEv.every((e) => e.evidence_id !== sealedEvId), "sealed Evidence never returned");
      const allErr = await listOpenErrors(b, { includeFixedErrors: true });
      assert.ok(allErr.every((e) => e.error_key !== "err-sealed-1"), "sealed Error never returned");
    });

    it("refuses cross-boundary links to sealed nodes and leaves zero partial state", async () => {
      const sealedEvId = evidenceId("chk-sealed-guard", "run-s-1", "wf/step");
      const { ev: sealedEv } = await seedEvidence({
        claimId: "csealedguard",
        claimText: "Hidden eval claim",
        evId: sealedEvId,
        strength: -1,
        sealed: true,
      });
      const sealedErr = await seedError({ key: "err-sealed-guard", message: "Hidden error", sealed: true });

      // resolveEvidenceRefId rejects sealed Evidence by 32-char epistemic id AND by UUIDv4 ref_id.
      await assert.rejects(
        () => resolveEvidenceRefId(b, sealedEvId),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );
      await assert.rejects(
        () => resolveEvidenceRefId(b, sealedEv.ref_id),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );

      // Direct link guards refuse sealed targets.
      const cause = await b.nodes.write({
        type: CAUSE_TYPE,
        data: { identity_key: "guard-test-cause", name: "Guard test cause", root_kind: "concept", target_ref: "Test" },
      });
      await assert.rejects(
        () => linkCauseCaused(b, { cause_ref_id: cause.ref_id, evidence_id: sealedEvId, diagnosis_run_id: "diag-guard-1" }),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );
      await assert.rejects(
        () => linkCauseCaused(b, { cause_ref_id: cause.ref_id, target_ref_id: sealedEv.ref_id, diagnosis_run_id: "diag-guard-1" }),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );
      await assert.rejects(
        () => linkCauseCaused(b, { cause_ref_id: cause.ref_id, target_ref_id: sealedErr.ref_id, diagnosis_run_id: "diag-guard-1" }),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );
      await assert.rejects(
        () => linkCauseSource(b, { cause_ref_id: cause.ref_id, source_ref_id: sealedEv.ref_id, diagnosis_run_id: "diag-guard-1" }),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );

      // writeCauseChain rejects before writing ANY Cause nodes when a target is sealed.
      await assert.rejects(
        () =>
          writeCauseChain(b, {
            diagnosis_run_id: "diag-sealed-chain",
            root: {
              name: "Should never be written",
              root_kind: "prompt",
              target_ref: "demo-wf",
            },
            symptom: { name: "Refuted sealed eval" },
            caused: [{ evidence_id: sealedEvId }],
          }),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );
      const rootsAfter = await listRootCauses(b, { diagnosis_run_id: "diag-sealed-chain" });
      assert.equal(rootsAfter.length, 0, "failed sealed chain writes zero Cause nodes");
    });

    it("writes and reads a top-down chained Cause with UUIDv4 ref_id bridge and enforces root-only targeting", async () => {
      const concept = await b.nodes.write({
        type: CONCEPT_TYPE,
        data: { name: "Graph Query Discipline", description: "Always filter sealed namespace" },
      });
      const run = await seedRun("run-chain-1");
      const evId = evidenceId("chk-chain", "run-chain-1", "wf/check");
      const { claim, ev } = await seedEvidence({
        claimId: "cchain1",
        claimText: "Diagnosis reads exclude sealed claims",
        evId,
        strength: -1,
        sourceRunRef: run.ref_id,
      });
      const errNode = await seedError({ key: "err-chain-1", message: "Sealed claim leaked in prompt" });

      // Enforce root-only targeting on writeCauseChain.
      await assert.rejects(
        () =>
          writeCauseChain(b, {
            diagnosis_run_id: "diag-invalid-1",
            root: { name: "Missing rule in Concept", root_kind: "concept", target_ref: "Graph Query Discipline" },
            intermediates: [
              { name: "Bad intermediate", root_kind: "prompt" } as unknown as { name: string },
            ],
          }),
        (err: unknown) => err instanceof CauseError && err.code === "INVALID",
      );
      await assert.rejects(
        () =>
          writeCauseChain(b, {
            diagnosis_run_id: "diag-invalid-2",
            root: { name: "Missing rule in Concept", root_kind: "concept", target_ref: "Graph Query Discipline" },
            symptom: { name: "Bad symptom", target_node_ref_id: concept.ref_id } as unknown as { name: string },
          }),
        (err: unknown) => err instanceof CauseError && err.code === "INVALID",
      );

      // Write full 3-level chain: Root -> Intermediate -> Symptom -> CAUSED (Evidence by 32-char id + Error by ref_id) + HAS_SOURCE (StrutRun).
      const written = await writeCauseChain(b, {
        diagnosis_run_id: "diag-run-1",
        root: {
          name: "Concept omits sealed namespace exclusion rule",
          description: "Graph Query Discipline page lacks explicit namespace <> sealed guidance",
          mechanism: "Agents write raw queries without filtering out sealed eval claims",
          root_kind: "concept",
          cause_type: "concept_issue",
          target_ref: "Graph Query Discipline",
          target_node_ref_id: concept.ref_id,
        },
        intermediates: [
          {
            name: "Diagnosis workflow runs unfiltered Cypher",
            mechanism: "Generated query omitted WHERE namespace <> 'sealed'",
            cause_type: "workflow_bug",
          },
        ],
        symptom: {
          name: "Sealed claim check refuted and error logged",
          description: "Why 1 observed symptom",
        },
        caused: [{ evidence_id: evId }, { ref_id: errNode.ref_id }],
        sources: [{ ref_id: run.ref_id, context: "step wf/check" }],
        at: 1798591000,
      });

      assert.equal(written.root.created, true);
      assert.equal(written.intermediates.length, 1);
      assert.ok(written.symptom);
      assert.equal(written.leaf.ref_id, written.symptom.ref_id);
      assert.equal(written.parent_edge_ref_ids.length, 2);
      assert.ok(written.about_edge_ref_id);
      assert.equal(written.caused_edges.length, 2);
      // Verify 32-char evidence_id was resolved to UUIDv4 graph ref_id (not the 32-char id).
      assert.equal(written.caused_edges[0]!.target_ref_id, ev.ref_id);
      assert.match(written.caused_edges[0]!.target_ref_id, UUID_RE);
      assert.notEqual(written.caused_edges[0]!.target_ref_id, evId);
      assert.equal(written.caused_edges[1]!.target_ref_id, errNode.ref_id);

      // linkCauseAbout refuses linking a non-root (intermediate or symptom) Cause to a target artifact.
      await assert.rejects(
        () => linkCauseAbout(b, { cause_ref_id: written.intermediates[0]!.ref_id, target_ref_id: concept.ref_id }),
        (err: unknown) => err instanceof CauseError && err.code === "REFUSED",
      );
      await assert.rejects(
        () => linkCauseAbout(b, { cause_ref_id: written.symptom!.ref_id, target_ref_id: concept.ref_id }),
        (err: unknown) => err instanceof CauseError && err.code === "REFUSED",
      );

      // Round-trip read via readCauseChain.
      const tree = await readCauseChain(b, written.root.ref_id);
      assert.ok(tree);
      assert.equal(tree.root_kind, "concept");
      assert.equal(tree.target_ref, "Graph Query Discipline");
      assert.equal(tree.diagnosis_run_id, "diag-run-1");
      assert.equal(tree.about.length, 1);
      assert.equal(tree.about[0]!.ref_id, concept.ref_id);
      assert.equal(tree.caused.length, 0, "root does not carry symptom CAUSED links directly");

      assert.equal(tree.children.length, 1);
      const mid = tree.children[0]!;
      assert.equal(mid.root_kind, undefined);
      assert.equal(mid.about.length, 0);
      assert.equal(mid.children.length, 1);

      const leaf = mid.children[0]!;
      assert.equal(leaf.root_kind, undefined);
      assert.equal(leaf.about.length, 0);
      assert.deepEqual(
        leaf.caused.map((c) => c.ref_id).sort(),
        [ev.ref_id, errNode.ref_id].sort(),
      );
      assert.ok(leaf.caused.every((c) => c.how === diagnosisHow("diag-run-1")));
      assert.equal(leaf.sources.length, 1);
      assert.equal(leaf.sources[0]!.ref_id, run.ref_id);

      // Claim -[:EVIDENCED_BY]-> Evidence remains completely untouched.
      const evNeighbors = await b.reader.neighbors(claim.ref_id, { edge_types: [CLAIM_EDGES.EVIDENCED_BY], direction: "forward" });
      assert.equal(evNeighbors.edges.length, 1);
      assert.equal(evNeighbors.edges[0]!.target, ev.ref_id);

      // excludeDiagnosed: true now skips both the diagnosed Evidence and diagnosed Error.
      const undiagnosed = await readOpenDiagnosisSignals(b, { excludeDiagnosed: true });
      assert.equal(undiagnosed.evidence.length, 0);
      assert.equal(undiagnosed.errors.length, 0);
    });

    it("deduplicates Root Causes across runs and supports safe run-level Undo (revertCauseRun)", async () => {
      assert.deepEqual([...ROOT_KINDS], ["concept", "prompt", "tool", "workflow", "model"]);
      assert.equal(
        rootCauseIdentityKey({ root_kind: "workflow", target_ref: "  Deploy-Flow  ", statement: "Missing Retry on HTTP 429" }),
        rootCauseIdentityKey({ root_kind: "workflow", target_ref: "deploy-flow", statement: "missing   retry on http 429" }),
      );

      const run1 = await seedRun("run-dedup-1");
      const run2 = await seedRun("run-dedup-2");
      const ev1Id = evidenceId("chk-d1", "run-dedup-1", "wf/a");
      const ev2Id = evidenceId("chk-d2", "run-dedup-2", "wf/b");
      await seedEvidence({ claimId: "cdedup1", claimText: "Claim 1", evId: ev1Id, strength: -1, sourceRunRef: run1.ref_id });
      await seedEvidence({ claimId: "cdedup2", claimText: "Claim 2", evId: ev2Id, strength: -1, sourceRunRef: run2.ref_id });

      const c1 = await writeCauseChain(b, {
        diagnosis_run_id: "diag-A",
        root: {
          name: "Missing retry on HTTP 429",
          root_kind: "workflow",
          cause_type: "workflow_bug",
          target_ref: "deploy-flow",
        },
        symptom: { name: "Step A timed out after 429" },
        caused: [{ evidence_id: ev1Id }],
        sources: [{ ref_id: run1.ref_id }],
      });

      const c2 = await writeCauseChain(b, {
        diagnosis_run_id: "diag-B",
        root: {
          name: "  missing retry on http 429 ",
          root_kind: "workflow",
          cause_type: "workflow_bug",
          target_ref: "Deploy-Flow",
        },
        symptom: { name: "Step B failed with rate limit error" },
        caused: [{ evidence_id: ev2Id }],
        sources: [{ ref_id: run2.ref_id }],
      });

      // Same Root Cause reused; distinct Symptom Causes attached.
      assert.equal(c2.root.ref_id, c1.root.ref_id, "recurring failures deduplicate onto one Root Cause");
      assert.equal(c2.root.created, false);
      assert.notEqual(c2.symptom!.ref_id, c1.symptom!.ref_id);

      const rootsBefore = await listRootCauses(b, { root_kind: "workflow" });
      assert.equal(rootsBefore.length, 1);
      assert.equal(rootsBefore[0]!.caused_count, 2);
      assert.equal(rootsBefore[0]!.diagnosis_run_id, "diag-A", "original creator run_id preserved");

      // Revert diag-A FIRST (while diag-B still uses the shared Root Cause):
      // diag-A's Symptom Cause and edges go away, but the shared Root Cause stays alive for diag-B!
      const revA = await revertCauseRun(b, "diag-A");
      assert.ok(revA.deleted_edges >= 2);
      assert.deepEqual(revA.deleted_causes, [c1.symptom!.ref_id]);

      const afterRevA = await readCauseChain(b, c1.root.ref_id);
      assert.ok(afterRevA, "shared Root Cause stays while diag-B still references it");
      assert.equal(afterRevA.children.length, 1);
      assert.equal(afterRevA.children[0]!.ref_id, c2.symptom!.ref_id);

      // Now revert diag-B: diag-B's Symptom Cause AND the now-orphaned Root Cause are both removed!
      const revB = await revertCauseRun(b, "diag-B");
      assert.ok(revB.deleted_causes.includes(c2.symptom!.ref_id));
      assert.ok(revB.deleted_causes.includes(c1.root.ref_id));
      assert.equal(await readCauseChain(b, c1.root.ref_id), null);
      assert.equal((await listRootCauses(b)).length, 0);

      // Re-writing after revert works cleanly with no stale resurrected edges.
      const c3 = await writeCauseChain(b, {
        diagnosis_run_id: "diag-C",
        root: {
          name: "Missing retry on HTTP 429",
          root_kind: "workflow",
          cause_type: "workflow_bug",
          target_ref: "deploy-flow",
        },
        symptom: { name: "Step A timed out after 429" },
        caused: [{ evidence_id: ev1Id }],
        sources: [{ ref_id: run1.ref_id }],
      });
      const treeAfterRewrite = await readCauseChain(b, c3.root.ref_id);
      assert.ok(treeAfterRewrite);
      assert.equal(treeAfterRewrite.children.length, 1);
      assert.equal(treeAfterRewrite.children[0]!.caused.length, 1);
      assert.equal(treeAfterRewrite.children[0]!.sources.length, 1);
    });

    it("excludes review_* and cause_feedback audit Cause nodes from listRootCauses by default while allowing opt-in", async () => {
      assert.equal(isReviewFeedbackCauseType("review_approve"), true);
      assert.equal(isReviewFeedbackCauseType("review_reject"), true);
      assert.equal(isReviewFeedbackCauseType("review_rollback"), true);
      assert.equal(isReviewFeedbackCauseType("review_feedback"), true);
      assert.equal(isReviewFeedbackCauseType("cause_feedback"), true);
      assert.equal(isReviewFeedbackCauseType("workflow_bug"), false);
      assert.equal(isReviewFeedbackCause({ mechanism: JSON.stringify({ kind: "cause_feedback", decision: "approve" }) }), true);
      assert.equal(isReviewFeedbackCause({ cause_type: "workflow_bug", mechanism: "Missing retry" }), false);

      // Seed one real failure Root Cause.
      const evId = evidenceId("cl-real-failure", "run-real-failure");
      await seedEvidence({
        claimId: "cl-real-failure",
        claimText: "Fetcher respects deadline",
        evId,
        supports: false,
      });
      const real = await writeCauseChain(b, {
        diagnosis_run_id: "diag-real-1",
        root: {
          name: "Missing timeout guard in fetcher",
          root_kind: "tool",
          cause_type: "step_logic_bug",
          target_ref: "step:fetcher",
        },
        symptom: { name: "Fetcher hung past deadline" },
        caused: [{ evidence_id: evId }],
      });

      // Seed review feedback / proposal approval audit Cause nodes (including ones
      // with root_kind set and one matched via mechanism.kind === "cause_feedback").
      const auditSpecs = [
        { identity_key: "fb-approve", name: "Review approve on proposal P1", cause_type: "review_approve", root_kind: "workflow" },
        { identity_key: "fb-reject", name: "Review reject on proposal P2", cause_type: "review_reject", root_kind: "tool" },
        { identity_key: "fb-rollback", name: "Review rollback on proposal P3", cause_type: "review_rollback", root_kind: "concept" },
        { identity_key: "fb-feedback", name: "Cause feedback on proposal P4", cause_type: "cause_feedback", root_kind: "prompt" },
        {
          identity_key: "fb-mechanism",
          name: "Audit feedback via mechanism payload",
          cause_type: "audit_note",
          root_kind: "workflow",
          mechanism: JSON.stringify({ kind: "cause_feedback", decision: "approve", proposal_id: "P5" }),
        },
      ];
      for (const spec of auditSpecs) {
        await b.nodes.write({
          type: CAUSE_TYPE,
          data: {
            identity_key: spec.identity_key,
            name: spec.name,
            cause_type: spec.cause_type,
            root_kind: spec.root_kind,
            ...(spec.mechanism ? { mechanism: spec.mechanism } : {}),
          },
        });
      }

      // Default listRootCauses returns ONLY the real failure Root Cause.
      const defaultRoots = await listRootCauses(b);
      assert.deepEqual(
        defaultRoots.map((r) => r.ref_id),
        [real.root.ref_id],
      );

      // Even when filtering by a review_* cause_type, default excludes feedback nodes.
      const filteredDefault = await listRootCauses(b, { cause_type: "review_approve" });
      assert.equal(filteredDefault.length, 0);

      // Explicit include_feedback: true opts in to returning audit feedback nodes too.
      const withFeedback = await listRootCauses(b, { include_feedback: true });
      assert.equal(withFeedback.length, 1 + auditSpecs.length);
      const approveOnly = await listRootCauses(b, { cause_type: "review_approve", include_feedback: true });
      assert.equal(approveOnly.length, 1);
      assert.equal(approveOnly[0]!.cause_type, "review_approve");
    });
  });
}
