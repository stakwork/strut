/**
 * Epistemic Graph M4 Cause review feedback & recursion depth-cap tests:
 *   - Approve, per-rung feedback, reject, and rollback signal recording
 *   - Hard depth cap of 2 (depth 1 & 2 trigger re-diagnosis; depth > 2 stops cleanly)
 *   - Graph-derived depth resolution (even when proposal input omits signal_depth)
 *   - Strict sealed namespace boundary enforcement (zero partial writes)
 *   - Strict non-Cause proposal isolation (existing Claim/Evidence & dream untouched)
 *   - End-to-end createStrut + proposal/decide + cause/record-feedback + cause/rollback-fix
 *
 * Graph suites run on BOTH LadybugDB and live Neo4j via `testBackends()`.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import {
  CAUSE_APPLY_STEP,
  proposeCauseFix,
  rollbackCauseFix,
  type CauseFixProposalInput,
} from "./cause-apply.js";
import {
  CAUSE_RECORD_FEEDBACK_STEP,
  CauseFeedbackError,
  MAX_FEEDBACK_DEPTH,
  causeFeedbackSettled,
  causeFeedbackToHumanCorrection,
  feedbackCauseType,
  feedbackIdentityKey,
  isFeedbackDepthCapped,
  listCauseFeedbackSignals,
  nextFeedbackDepth,
  parseCauseFeedbackPayload,
  recordCauseFeedback,
  recordCauseProposalDecision,
  recordCauseRollbackFeedback,
  shouldTriggerRediagnosis,
} from "./cause-feedback.js";
import { createStrut } from "./createStrut.js";
import type { GraphBackend } from "./graph/backend.js";
import { openGraphBackend } from "./graph/backend.js";
import {
  CAUSE_EDGES,
  listRootCauses,
  writeCauseChain,
} from "./graph/causes.js";
import { SEALED_CLAIMS_NAMESPACE } from "./graph/claims.js";
import { pollDiagnosisQueue } from "./graph/diagnosis-queue.js";
import { projectionsSettled } from "./graph/projector.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { CAUSE_TYPE } from "./graph/seed-types.js";
import { seedConceptSchema, testBackends } from "./graph/test-util.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import type { Proposal } from "./proposals.js";
import { RUN_STEP_FLOW } from "./run-step.js";
import causeRecordFeedbackStep from "./steps/lib/cause/record-feedback.js";
import causeRollbackStep from "./steps/lib/cause/rollback-fix.js";
import { MemoryRunStore } from "./store.js";

// ── Pure unit tests ────────────────────────────────────────────────────────

describe("cause-feedback depth cap & helpers", () => {
  it("enforces hard depth cap of 2 on re-diagnosis decisions", () => {
    assert.equal(MAX_FEEDBACK_DEPTH, 2);

    // Approve never advances depth and never triggers re-diagnosis.
    assert.equal(nextFeedbackDepth(0, "approve"), 0);
    assert.equal(nextFeedbackDepth(2, "approve"), 2);
    assert.equal(shouldTriggerRediagnosis(0, "approve"), false);
    assert.equal(isFeedbackDepthCapped(0, "approve"), false);
    assert.equal(isFeedbackDepthCapped(3, "approve"), false);

    // Reject, feedback, rollback increment depth by 1.
    for (const decision of ["feedback", "reject", "rollback"] as const) {
      assert.equal(nextFeedbackDepth(0, decision), 1);
      assert.equal(nextFeedbackDepth(1, decision), 2);
      assert.equal(nextFeedbackDepth(2, decision), 3);

      // Depth 1 and 2 trigger re-diagnosis; depth >= 3 is capped.
      assert.equal(shouldTriggerRediagnosis(1, decision), true);
      assert.equal(isFeedbackDepthCapped(1, decision), false);
      assert.equal(shouldTriggerRediagnosis(2, decision), true);
      assert.equal(isFeedbackDepthCapped(2, decision), false);
      assert.equal(shouldTriggerRediagnosis(3, decision), false);
      assert.equal(isFeedbackDepthCapped(3, decision), true);
    }
  });

  it("computes deterministic identity keys and distinguishes per-rung feedback", () => {
    const k1 = feedbackIdentityKey({ decision: "reject", proposal_id: "prop-1", note: "reason A" });
    const k2 = feedbackIdentityKey({ decision: "reject", proposal_id: "prop-1", note: "reason B" });
    assert.equal(k1, k2); // one reject per proposal is idempotent

    const f1 = feedbackIdentityKey({
      decision: "feedback",
      proposal_id: "prop-1",
      rung: { why_level: 2, name: "Wrong assumption" },
      note: "Check Why 2",
    });
    const f2 = feedbackIdentityKey({
      decision: "feedback",
      proposal_id: "prop-1",
      rung: { why_level: 3, name: "Other rung" },
      note: "Check Why 3",
    });
    assert.notEqual(f1, f2);
  });

  it("safely parses valid payloads and returns null on malformed strings", () => {
    assert.equal(parseCauseFeedbackPayload(""), null);
    assert.equal(parseCauseFeedbackPayload("not json"), null);
    assert.equal(parseCauseFeedbackPayload(JSON.stringify({ kind: "other" })), null);

    const parsed = parseCauseFeedbackPayload(
      JSON.stringify({
        kind: "cause_feedback",
        decision: "reject",
        proposal_id: "p1",
        cause_id: "c1",
        signal_depth: 2,
        parent_depth: 1,
        re_diagnose: true,
        capped: false,
        decided_at: 1700000000,
      }),
    );
    assert.ok(parsed);
    assert.equal(parsed.signal_depth, 2);
    assert.equal(parsed.re_diagnose, true);
    assert.equal(parsed.capped, false);
  });
});

// ── Dual-backend graph tests: LadybugDB + live Neo4j ───────────────────────

for (const tb of testBackends()) {
  describe(`cause-feedback (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;

    before(async () => {
      b = await tb.open();
      if (b.kind === "neo4j") {
        await tb.wipe(b);
        await seedStrutDomain(b.bolt);
        await seedConceptSchema(b);
        b.schemas.invalidate();
      }
    });

    beforeEach(async () => {
      await tb.clear(b);
    });

    after(async () => {
      await tb.close(b);
    });

    async function seedProposalNode(opts: {
      proposalId: string;
      step: string;
      status: string;
      reason?: string;
      sealed?: boolean;
    }): Promise<string> {
      const res = await b.nodes.write(
        {
          type: "StrutProposal",
          data: {
            proposal_id: opts.proposalId,
            step: opts.step,
            title: `Proposal ${opts.proposalId}`,
            proposal_status: opts.status,
            proposed_at: 1700000000,
            decided_at: 1700000100,
            ...(opts.reason ? { reason: opts.reason } : {}),
          },
        },
        "upsert",
        opts.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined,
      );
      return res.ref_id;
    }

    function makeCauseProposal(opts: {
      id: string;
      causeId: string;
      status: Proposal["status"];
      reason?: string;
      signalDepth?: number;
      parentSignalRefId?: string;
    }): Proposal {
      const input: CauseFixProposalInput = {
        cause_id: opts.causeId,
        candidate_fix: {
          cause_id: opts.causeId,
          lever: "concept",
          target_ref: "Guide",
          diff: { edits: [{ old: "a", new: "b" }] },
          summary: "Update Guide wording",
        },
        ...(opts.signalDepth !== undefined ? { signal_depth: opts.signalDepth } : {}),
        ...(opts.parentSignalRefId ? { parent_signal_ref_id: opts.parentSignalRefId } : {}),
      };
      return {
        id: opts.id,
        step: CAUSE_APPLY_STEP,
        input,
        title: `Concept fix: Update Guide wording`,
        status: opts.status,
        createdAt: "2026-12-01T00:00:00.000Z",
        by: { workflow: "cause-fix", runId: `cause:${opts.causeId}`, path: "cause/propose" },
        ...(opts.status === "applied"
          ? { decision: { action: "accept", at: "2026-12-01T00:05:00.000Z", by: "ada" } }
          : opts.status === "rejected"
            ? {
                decision: {
                  action: "reject",
                  at: "2026-12-01T00:05:00.000Z",
                  by: "ada",
                  ...(opts.reason ? { reason: opts.reason } : {}),
                },
              }
            : {}),
      };
    }

    it("records approve, per-rung feedback, reject, and rollback signals linked to Cause and StrutProposal without polluting Root Causes", async () => {
      const chain = await writeCauseChain(b, {
        diagnosis_run_id: "diag-run-1",
        root: {
          name: "Guide omits retry rule",
          root_kind: "concept",
          target_ref: "Guide",
          cause_type: "concept_issue",
        },
        intermediates: [{ name: "Agent skipped retry check" }],
        symptom: { name: "Job failed on transient 503" },
      });

      const pApproveRef = await seedProposalNode({
        proposalId: "prop-approve-1",
        step: CAUSE_APPLY_STEP,
        status: "applied",
      });
      const pFeedbackRef = await seedProposalNode({
        proposalId: "prop-feedback-1",
        step: CAUSE_APPLY_STEP,
        status: "pending",
      });
      const pRejectRef = await seedProposalNode({
        proposalId: "prop-reject-1",
        step: CAUSE_APPLY_STEP,
        status: "rejected",
        reason: "Root cause is actually tool timeout, not Guide",
      });
      const pRollbackRef = await seedProposalNode({
        proposalId: "prop-rollback-1",
        step: CAUSE_APPLY_STEP,
        status: "applied",
      });

      // 1. Approve
      const approveRes = await recordCauseProposalDecision(
        b,
        makeCauseProposal({ id: "prop-approve-1", causeId: chain.root.ref_id, status: "applied" }),
      );
      assert.equal(approveRes.recorded, true);
      assert.equal(approveRes.feedback.cause_type, feedbackCauseType("approve"));
      assert.equal(approveRes.feedback.payload.signal_depth, 0);
      assert.equal(approveRes.feedback.payload.re_diagnose, false);
      assert.equal(approveRes.feedback.payload.capped, false);
      assert.equal(approveRes.feedback.about_edge_ref_ids.length, 1);
      assert.ok(approveRes.feedback.source_edge_ref_id);

      // 2. Per-rung feedback challenging intermediate rung (Why 2)
      const feedbackRes = await recordCauseProposalDecision(
        b,
        makeCauseProposal({ id: "prop-feedback-1", causeId: chain.root.ref_id, status: "pending" }),
        {
          decision: "feedback",
          rung: {
            ref_id: chain.intermediates[0]!.ref_id,
            why_level: 2,
            name: "Agent skipped retry check",
          },
          note: "Why 2 is wrong: agent did retry, timeout was too short",
          decided_by: "ada",
        },
      );
      assert.equal(feedbackRes.recorded, true);
      assert.equal(feedbackRes.feedback.cause_type, feedbackCauseType("feedback"));
      assert.equal(feedbackRes.feedback.payload.signal_depth, 1);
      assert.equal(feedbackRes.feedback.payload.re_diagnose, true);
      assert.equal(feedbackRes.feedback.payload.capped, false);
      assert.equal(feedbackRes.feedback.payload.rung?.why_level, 2);
      // Linked via ABOUT to BOTH originating root cause AND challenged intermediate rung.
      assert.equal(feedbackRes.feedback.about_edge_ref_ids.length, 2);
      assert.ok(feedbackRes.feedback.source_edge_ref_id);

      // 3. Reject
      const rejectRes = await recordCauseProposalDecision(
        b,
        makeCauseProposal({
          id: "prop-reject-1",
          causeId: chain.root.ref_id,
          status: "rejected",
          reason: "Root cause is actually tool timeout, not Guide",
        }),
      );
      assert.equal(rejectRes.recorded, true);
      assert.equal(rejectRes.feedback.cause_type, feedbackCauseType("reject"));
      assert.equal(rejectRes.feedback.payload.signal_depth, 1);
      assert.equal(rejectRes.feedback.payload.re_diagnose, true);
      assert.equal(rejectRes.feedback.payload.capped, false);

      // 4. Rollback
      const rollbackProposal = makeCauseProposal({
        id: "prop-rollback-1",
        causeId: chain.root.ref_id,
        status: "applied",
      });
      const rollbackRes = await recordCauseRollbackFeedback(
        b,
        rollbackProposal,
        {
          proposal_id: "prop-rollback-1",
          cause_id: chain.root.ref_id,
          lever: "concept",
          target_ref: "Guide",
          rolled_back_at: "2026-12-01T00:10:00.000Z",
          rolled_back_by: "ada",
          restored: { restored: true },
          snapshot: { kind: "concept", name: "Guide", existed: true, docs: "old" },
        },
        { reason: "Caused regression in staging", by: "ada" },
      );
      assert.equal(rollbackRes.recorded, true);
      assert.equal(rollbackRes.feedback.cause_type, feedbackCauseType("rollback"));
      assert.equal(rollbackRes.feedback.payload.signal_depth, 1);
      assert.equal(rollbackRes.feedback.payload.re_diagnose, true);
      assert.equal(rollbackRes.feedback.payload.capped, false);

      // Verify none of the 4 feedback nodes pollute `listRootCauses`.
      const roots = await listRootCauses(b);
      assert.equal(roots.length, 1);
      assert.equal(roots[0]!.ref_id, chain.root.ref_id);

      // Verify all 4 signals are readable via `listCauseFeedbackSignals`.
      const allSignals = await listCauseFeedbackSignals(b, { cause_id: chain.root.ref_id });
      assert.equal(allSignals.items.length, 4);

      // Verify `pollDiagnosisQueue` queues feedback, reject, rollback (3 items),
      // NEVER queues approve, and does NOT duplicate the rejected Cause StrutProposal.
      const queue = await pollDiagnosisQueue(b, { kinds: ["human_correction"] });
      assert.equal(queue.counts.human_correction, 3);
      const origins = queue.items.map((i) => i.correction?.origin);
      assert.deepEqual(origins, ["cause_feedback", "cause_feedback", "cause_feedback"]);
      const decisions = new Set(queue.items.map((i) => i.correction?.decision));
      assert.deepEqual(decisions, new Set(["feedback", "reject", "rollback"]));
      assert.ok(pApproveRef && pFeedbackRef && pRejectRef && pRollbackRef);

      // Verify conversion helper preserves rung + signal_depth.
      const corr = causeFeedbackToHumanCorrection(feedbackRes.feedback);
      assert.equal(corr.origin, "cause_feedback");
      assert.equal(corr.signal_depth, 1);
      assert.equal(corr.rung?.why_level, 2);
    });

    it("enforces hard depth cap of 2 across a multi-round feedback -> re-diagnosis chain (depth 1 & 2 trigger revision; depth 3 stops cleanly)", async () => {
      // Round 0: Initial Cause C0 -> Proposal P0
      const c0 = await writeCauseChain(b, {
        diagnosis_run_id: "diag-r0",
        root: { name: "Initial hypothesis", root_kind: "concept", target_ref: "Guide" },
        symptom: { name: "Initial failure" },
      });
      await seedProposalNode({
        proposalId: "prop-d0",
        step: CAUSE_APPLY_STEP,
        status: "rejected",
        reason: "Wrong root cause (round 1)",
      });

      // Depth 1: Human rejects P0 -> F1 (signal_depth = 1, re_diagnose = true)
      const f1Res = await recordCauseProposalDecision(
        b,
        makeCauseProposal({
          id: "prop-d0",
          causeId: c0.root.ref_id,
          status: "rejected",
          reason: "Wrong root cause (round 1)",
        }),
      );
      assert.equal(f1Res.recorded, true);
      assert.equal(f1Res.feedback.payload.signal_depth, 1);
      assert.equal(f1Res.feedback.payload.re_diagnose, true);
      assert.equal(f1Res.feedback.payload.capped, false);

      const q1 = await pollDiagnosisQueue(b, { kinds: ["human_correction"] });
      assert.equal(q1.counts.human_correction, 1);
      assert.equal(q1.items[0]!.target_ref_id, f1Res.feedback.ref_id);
      assert.equal(q1.items[0]!.correction?.signal_depth, 1);

      // Re-diagnosis 1 runs on F1 -> produces Cause C1 linked via CAUSED -> F1
      const c1 = await writeCauseChain(b, {
        diagnosis_run_id: "diag-r1",
        root: { name: "Revised hypothesis 1", root_kind: "prompt", target_ref: "wf-main" },
        symptom: { name: "Reviewer rejected C0" },
        caused: [{ ref_id: f1Res.feedback.ref_id }],
      });

      // Once diagnosed, F1 is no longer queued.
      const q1After = await pollDiagnosisQueue(b, { kinds: ["human_correction"] });
      assert.equal(q1After.counts.human_correction, 0);

      // Depth 2: Proposal P1 (NOTE: signal_depth intentionally omitted on input to
      // prove graph-derived depth traversal through C1 -[:CAUSED]-> F1 works!)
      await seedProposalNode({
        proposalId: "prop-d1",
        step: CAUSE_APPLY_STEP,
        status: "pending",
      });
      const f2Res = await recordCauseProposalDecision(
        b,
        makeCauseProposal({ id: "prop-d1", causeId: c1.root.ref_id, status: "pending" }),
        {
          decision: "feedback",
          rung: { why_level: 1, name: "Reviewer rejected C0" },
          note: "Still not the root cause (round 2)",
          decided_by: "ada",
        },
      );
      assert.equal(f2Res.recorded, true);
      assert.equal(f2Res.feedback.payload.parent_depth, 1);
      assert.equal(f2Res.feedback.payload.signal_depth, 2);
      assert.equal(f2Res.feedback.payload.re_diagnose, true);
      assert.equal(f2Res.feedback.payload.capped, false);

      const q2 = await pollDiagnosisQueue(b, { kinds: ["human_correction"] });
      assert.equal(q2.counts.human_correction, 1);
      assert.equal(q2.items[0]!.target_ref_id, f2Res.feedback.ref_id);
      assert.equal(q2.items[0]!.correction?.signal_depth, 2);

      // Re-diagnosis 2 runs on F2 -> produces Cause C2 linked via CAUSED -> F2
      const c2 = await writeCauseChain(b, {
        diagnosis_run_id: "diag-r2",
        root: { name: "Revised hypothesis 2", root_kind: "tool", target_ref: "custom/step" },
        symptom: { name: "Reviewer challenged C1" },
        caused: [{ ref_id: f2Res.feedback.ref_id }],
      });

      // Depth 3 (> MAX_FEEDBACK_DEPTH): Human rejects P2 -> recorded in graph,
      // but STOPS cleanly (re_diagnose = false, capped = true) and is NEVER queued!
      await seedProposalNode({
        proposalId: "prop-d2",
        step: CAUSE_APPLY_STEP,
        status: "rejected",
        reason: "Still wrong (round 3 - must cap)",
      });
      const f3Res = await recordCauseProposalDecision(
        b,
        makeCauseProposal({
          id: "prop-d2",
          causeId: c2.root.ref_id,
          status: "rejected",
          reason: "Still wrong (round 3 - must cap)",
        }),
      );
      assert.equal(f3Res.recorded, true);
      assert.equal(f3Res.feedback.payload.parent_depth, 2);
      assert.equal(f3Res.feedback.payload.signal_depth, 3);
      assert.equal(f3Res.feedback.payload.re_diagnose, false);
      assert.equal(f3Res.feedback.payload.capped, true);

      // F3 is stored in the graph for audit...
      const listed = await listCauseFeedbackSignals(b, { proposal_id: "prop-d2" });
      assert.equal(listed.items.length, 1);
      assert.equal(listed.items[0]!.payload.capped, true);

      // ...but NEVER enters the diagnosis queue (neither as cause_feedback nor as raw StrutProposal)!
      const q3 = await pollDiagnosisQueue(b, { kinds: ["human_correction"] });
      assert.equal(q3.counts.human_correction, 0);
      assert.equal(q3.counts.skipped_depth_capped, 1);

      // Explicit humanCorrections with signal_depth > 2 are also stopped cleanly.
      const qExplicit = await pollDiagnosisQueue(b, {
        kinds: ["human_correction"],
        humanCorrections: [
          { correction_text: "Depth 2 allowed", signal_depth: 2 },
          { correction_text: "Depth 3 capped", signal_depth: 3 },
        ],
      });
      assert.equal(qExplicit.counts.human_correction, 1);
      assert.equal(qExplicit.items[0]!.correction?.correction_text, "Depth 2 allowed");
      assert.equal(qExplicit.counts.skipped_depth_capped, 2); // F3 + explicit depth-3
    });

    it("enforces sealed namespace boundary with zero partial writes", async () => {
      // 1. Sealed backend itself is refused.
      const sealedBackend: GraphBackend = Object.assign(Object.create(b), {
        namespace: SEALED_CLAIMS_NAMESPACE,
      });
      await assert.rejects(
        () =>
          recordCauseFeedback(sealedBackend, {
            decision: "reject",
            proposal_id: "prop-sealed-ns",
            cause_id: "cause-1",
            note: "Should fail",
          }),
        (err: unknown) => err instanceof CauseFeedbackError && err.code === "SEALED_BOUNDARY",
      );

      // 2. Sealed Cause target is refused before writing anything.
      const sealedCause = await b.nodes.write(
        {
          type: CAUSE_TYPE,
          data: {
            identity_key: "sealedcause001",
            name: "Sealed root cause",
            root_kind: "concept",
            target_ref: "SecretGuide",
          },
        },
        "upsert",
        { namespace: SEALED_CLAIMS_NAMESPACE },
      );

      await assert.rejects(
        () =>
          recordCauseFeedback(b, {
            decision: "reject",
            proposal_id: "prop-sealed-target",
            cause_id: sealedCause.ref_id,
            note: "Must not write",
          }),
        (err: unknown) => err instanceof CauseFeedbackError && err.code === "SEALED_BOUNDARY",
      );

      // 3. Sealed StrutProposal node is refused before writing anything.
      const sealedPropRef = await seedProposalNode({
        proposalId: "prop-sealed-node",
        step: CAUSE_APPLY_STEP,
        status: "rejected",
        sealed: true,
      });
      await assert.rejects(
        () =>
          recordCauseFeedback(b, {
            decision: "reject",
            proposal_id: "prop-sealed-node",
            cause_id: "non-graph-cause-id",
            proposal_node_ref_id: sealedPropRef,
          }),
        (err: unknown) => err instanceof CauseFeedbackError && err.code === "SEALED_BOUNDARY",
      );

      // Zero feedback nodes were created in the default namespace.
      const all = await listCauseFeedbackSignals(b);
      assert.equal(all.items.length, 0);
    });

    it("leaves non-Cause proposals and existing Claim/Evidence workflows completely untouched", async () => {
      const nonCauseProposals: Proposal[] = [
        {
          id: "prop-dream-1",
          step: "knowledge/edit-page",
          input: { ref_id: randomUUID(), edits: [{ old: "x", new: "y" }] },
          title: "Edit Concept page",
          status: "rejected",
          createdAt: "2026-12-01T00:00:00.000Z",
          by: { workflow: "dream", runId: "dream-run-1", path: "dream/edit" },
          decision: { action: "reject", at: "2026-12-01T00:05:00.000Z", by: "ada", reason: "Not needed" },
        },
        {
          id: "prop-wf-1",
          step: "meta/publish-workflow",
          input: { name: "daily-check", yaml: "steps: []" },
          title: "Publish workflow",
          status: "applied",
          createdAt: "2026-12-01T00:00:00.000Z",
          by: { workflow: "builder", runId: "build-run-1", path: "build/pub" },
          decision: { action: "accept", at: "2026-12-01T00:05:00.000Z", by: "ada" },
        },
      ];

      for (const p of nonCauseProposals) {
        const res = await recordCauseProposalDecision(b, p);
        assert.deepEqual(res, { recorded: false, reason: "not_cause_proposal" });
      }

      // Non-Cause rejected StrutProposal still flows normally through diagnosis-queue.
      await seedProposalNode({
        proposalId: "prop-dream-1",
        step: "knowledge/edit-page",
        status: "rejected",
        reason: "Not needed",
      });
      const q = await pollDiagnosisQueue(b, { kinds: ["human_correction"] });
      assert.equal(q.counts.human_correction, 1);
      assert.equal(q.items[0]!.correction?.origin, "proposal_rejection");
      assert.equal(q.items[0]!.correction?.proposal_id, "prop-dream-1");

      // Zero Cause feedback nodes exist.
      const all = await listCauseFeedbackSignals(b);
      assert.equal(all.items.length, 0);
    });
  });
}

// ── End-to-end Strut server integration (proposal/decide + lib steps) ──────

describe("cause-feedback end-to-end with createStrut", () => {
  let rootDir: string;
  let graph: GraphBackend;

  beforeEach(async () => {
    rootDir = join(tmpdir(), `strut-cause-feedback-${randomUUID()}`);
    await mkdir(rootDir, { recursive: true });
    graph = await openGraphBackend({ kind: "ladybug", path: join(rootDir, "graph.lbug") });
  });

  after(async () => {
    // Cleanup handled per test in finally blocks.
  });

  it("hooks proposal/decide for Cause proposals, supports cause/record-feedback and cause/rollback-fix, and ignores non-Cause proposals", async () => {
    const workspace = new GraphWorkspaceStore(graph);
    const strut = await createStrut({
      workspace,
      store: new MemoryRunStore(),
      dataDir: rootDir,
      autoResume: false,
      claims: false,
      history: false,
      voice: false,
      stt: false,
      tts: false,
      job: false,
      orchestrator: false,
      builder: false,
      jamie: false,
      knowledge: false,
      browserWorkflows: false,
      journeyWorkflows: false,
      mediaWorkflows: false,
      packageIndexes: [],
      serve: false,
      servePoll: false,
      subscriptionPoll: false,
    });
    try {
      // Seed a Concept and a Cause chain.
      await graph.nodes.write(
        {
          type: "Concept",
          data: { name: "DeployGuide", description: "Guide", docs: "Step 1: old wording" },
        },
        "upsert",
      );
      const chain = await writeCauseChain(graph, {
        diagnosis_run_id: "diag-e2e",
        root: { name: "DeployGuide is outdated", root_kind: "concept", target_ref: "DeployGuide" },
        symptom: { name: "Deploy failed" },
      });

      const proposalsCap = (strut.services as { proposals?: import("./proposals.js").ProposalsCapability }).proposals!;
      const fixInput: CauseFixProposalInput = {
        cause_id: chain.root.ref_id,
        candidate_fix: {
          cause_id: chain.root.ref_id,
          lever: "concept",
          target_ref: "DeployGuide",
          diff: { edits: [{ old: "Step 1: old wording", new: "Step 1: new wording" }] },
          summary: "Update DeployGuide",
        },
      };

      // 1. Propose + Reject via POST /proposals/:id/decide -> auto-records reject signal.
      const pRej = await proposeCauseFix(fixInput, { proposals: proposalsCap });
      await projectionsSettled(graph);
      const rejRes = await strut.app.request(`/proposals/${pRej.proposal.id}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reject", reason: "Not the real root cause" }),
      });
      assert.equal(rejRes.status, 200);
      await causeFeedbackSettled();

      const rejSignals = await listCauseFeedbackSignals(graph, { proposal_id: pRej.proposal.id });
      assert.equal(rejSignals.items.length, 1);
      assert.equal(rejSignals.items[0]!.payload.decision, "reject");
      assert.equal(rejSignals.items[0]!.payload.signal_depth, 1);
      assert.equal(rejSignals.items[0]!.payload.re_diagnose, true);

      // 2. Propose + Accept via POST /proposals/:id/decide -> auto-records approve signal.
      const pAcc = await proposeCauseFix(fixInput, { proposals: proposalsCap });
      await projectionsSettled(graph);
      const accRes = await strut.app.request(`/proposals/${pAcc.proposal.id}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "accept" }),
      });
      assert.equal(accRes.status, 200);
      await causeFeedbackSettled();

      const accSignals = await listCauseFeedbackSignals(graph, { proposal_id: pAcc.proposal.id });
      assert.equal(accSignals.items.length, 1);
      assert.equal(accSignals.items[0]!.payload.decision, "approve");
      assert.equal(accSignals.items[0]!.payload.re_diagnose, false);

      // 3. Rollback via cause/rollback-fix -> records rollback learning signal.
      const rbReceipt = await rollbackCauseFix(pAcc.proposal.id, {
        proposals: proposalsCap,
        graph,
        dataDir: rootDir,
      });
      const updatedAcc = (await proposalsCap.get(pAcc.proposal.id))!;
      const rbFb = await recordCauseRollbackFeedback(graph, updatedAcc, rbReceipt, {
        reason: "Reverted after smoke test",
        by: "ada",
      });
      assert.equal(rbFb.recorded, true);
      assert.equal(rbFb.feedback.payload.decision, "rollback");
      assert.equal(rbFb.feedback.payload.signal_depth, 1);
      assert.equal(rbFb.feedback.payload.re_diagnose, true);

      // 4. Thin lib step `cause/record-feedback` records per-rung feedback & rejects non-Cause proposals.
      assert.equal(causeRecordFeedbackStep.type, CAUSE_RECORD_FEEDBACK_STEP);
      assert.ok(strut.getRegistry()[CAUSE_RECORD_FEEDBACK_STEP], "cause/record-feedback should auto-register in lib registry");
      const nonCause = await proposalsCap.propose({
        step: "knowledge/edit-page",
        input: { ref_id: randomUUID(), edits: [{ old: "a", new: "b" }] },
        title: "Normal edit",
        by: { workflow: "dream", runId: "dream-1", path: "dream/edit" },
      });
      const nonCauseDecide = await strut.app.request(`/proposals/${nonCause.id}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reject", reason: "Skip" }),
      });
      assert.equal(nonCauseDecide.status, 200);
      await causeFeedbackSettled();

      const nonCauseSignals = await listCauseFeedbackSignals(graph, { proposal_id: nonCause.id });
      assert.equal(nonCauseSignals.items.length, 0);

      // Automated (non-page, non-proposal) call to `cause/record-feedback` is refused.
      await assert.rejects(
        () =>
          causeRecordFeedbackStep.run(
            { proposal_id: pRej.proposal.id, decision: "reject", note: "automated" },
            {
              runId: "r-auto",
              path: "wf/auto",
              workflow: "some-wf",
              services: { ...strut.services, graph },
            } as never,
          ),
        (err: unknown) => err instanceof CauseFeedbackError && err.code === "INVALID",
      );

      // Direct call to `cause/record-feedback` on non-Cause proposal throws NOT_CAUSE_PROPOSAL.
      await assert.rejects(
        () =>
          causeRecordFeedbackStep.run(
            { proposal_id: nonCause.id, decision: "reject", note: "nope" },
            {
              actor: "ada",
              app: { name: "cause-review", version: "v2", admin: true },
              workflow: RUN_STEP_FLOW,
              path: `${RUN_STEP_FLOW}/step`,
              services: { ...strut.services, graph },
            } as never,
          ),
        (err: unknown) => err instanceof CauseFeedbackError && err.code === "NOT_CAUSE_PROPOSAL",
      );

      // Direct call to `cause/record-feedback` on Cause proposal succeeds.
      const stepOut = (await causeRecordFeedbackStep.run(
        {
          proposal_id: pRej.proposal.id,
          decision: "feedback",
          rung: { ref_id: chain.symptom!.ref_id, why_level: 1, name: "Deploy failed" },
          note: "Symptom was actually a DNS timeout",
        },
        {
          actor: "ada",
          app: { name: "cause-review", version: "v2", admin: true },
          workflow: RUN_STEP_FLOW,
          path: `${RUN_STEP_FLOW}/step`,
          services: { ...strut.services, graph },
        } as never,
      )) as { recorded: boolean; feedback: { payload: { decision: string; signal_depth: number } } };
      assert.equal(stepOut.recorded, true);
      assert.equal(stepOut.feedback.payload.decision, "feedback");
      assert.equal(stepOut.feedback.payload.signal_depth, 1);

      // Verify ABOUT edge exists in graph from feedback to Cause.
      const edges = await graph.query(
        `MATCH (f:Node {node_type: '${CAUSE_TYPE}'})-[r:${CAUSE_EDGES.ABOUT}]->(c:Node {node_type: '${CAUSE_TYPE}', ref_id: $cid})
         WHERE f.deleted_at IS NULL AND r.deleted_at IS NULL AND c.deleted_at IS NULL
         RETURN count(r) AS n`,
        { cid: chain.root.ref_id },
      );
      assert.ok(Number(edges[0]!["n"]) >= 4);
    } finally {
      await causeFeedbackSettled();
      await projectionsSettled(graph);
      await strut.close();
      await graph.close();
      await rm(rootDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
