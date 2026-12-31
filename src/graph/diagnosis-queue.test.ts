/**
 * Epistemic Graph M2 diagnosis intake queue + audit safety tests:
 *   - Unified sealed-safe polling of open refuted Evidence, unfixed Error
 *     nodes, rejected StrutProposals, and explicit Jamie/Peel human corrections
 *   - Strict exclusion of namespace = "sealed" across all signal kinds
 *   - Idempotent sweeps via (:Cause)-[:CAUSED]-> without being suppressed by
 *     (:StrutJob)-[:CAUSED]->(:Error) or (:StrutArtifact)-[:CAUSED]->(:Error)
 *   - Audit safety: errors.ts unlink preserves (:Cause)-[:CAUSED]->(:Error)
 *   - Audit safety: errors.ts forgettable preserves Errors linked by (:Cause)
 *   - Audit safety: cut.ts PARENT_OF filter checks :Concept and never leaks
 *     Cause nodes sharing a Concept name across a time cut
 *
 * Runs on BOTH LadybugDB and live Neo4j via `testBackends()`.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type { PullRequestStatus } from "../steps/lib/git/_forge.js";
import type { GraphBackend } from "./backend.js";
import {
  CAUSE_EDGES,
  linkCauseCaused,
  revertCauseRun,
  writeCauseChain,
} from "./causes.js";
import {
  CLAIM_EDGES,
  CLAIM_TYPE,
  EVIDENCE_TYPE,
  SEALED_CLAIMS_NAMESPACE,
  evidenceId,
} from "./claims.js";
import { cutSql, graphCutOf } from "./cut.js";
import {
  findCauseDiagnosedTargets,
  humanCorrectionSignalId,
  listOpenHumanCorrections,
  pollDiagnosisQueue,
} from "./diagnosis-queue.js";
import { ERRORS_PER_PLACE, errorsSettled, noteChecks, noteRun } from "./errors.js";
import { withCut } from "./scope.js";
import { seedStrutDomain } from "./schema-seed.js";
import { CAUSE_TYPE, ERROR_TYPE } from "./seed-types.js";
import { seedConceptSchema, testBackends } from "./test-util.js";

const tick = () => new Promise((r) => setTimeout(r, 15));

describe("cutSql PARENT_OF checks :Concept on both engines", () => {
  it("scopes PARENT_OF cut_pages exception to Concept nodes", () => {
    const cut = graphCutOf({ cut: "2026-06-01T00:00:00.000Z", pages: ["Deploy"] })!;
    const neo = cutSql("neo4j", cut);
    const lady = cutSql("ladybug", cut);
    assert.match(neo.edge("r"), /'Concept' IN labels\(endNode\(r\)\)/);
    assert.match(lady.edge("r"), /end_node\(r\)\.node_type = 'Concept'/);
  });
});

for (const tb of testBackends()) {
  describe(`diagnosis-queue (${tb.name})`, { skip: tb.skip }, () => {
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

    async function seedRefutedEvidence(opts: {
      claimId: string;
      claimText: string;
      evId: string;
      strength?: number;
      observedAt?: number;
      sealed?: boolean;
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
            content: `failure details for ${opts.evId}`,
            evidence_mode: "observed",
            evidence_status: "collected",
            observed_at: opts.observedAt ?? 1798600000,
          },
        },
        "create",
        nsOpts,
      );
      await b.edges.write({
        edge: CLAIM_EDGES.EVIDENCED_BY,
        source_ref_id: claim.ref_id,
        target_ref_id: ev.ref_id,
        properties: { strength: opts.strength ?? -1 },
        ...edgeNs,
      });
      if (opts.sourceRunRef) {
        await b.edges.write({
          edge: CLAIM_EDGES.HAS_SOURCE,
          source_ref_id: ev.ref_id,
          target_ref_id: opts.sourceRunRef,
          properties: { context: JSON.stringify({ path: "wf/check" }) },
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
            last_seen_at: opts.lastSeenAt ?? 1798600100,
            seen_count: 2,
            ...(opts.fixedAt !== undefined ? { fixed_at: opts.fixedAt } : {}),
          },
        },
        "create",
        nsOpts,
      );
    }

    async function seedProposal(opts: {
      proposalId: string;
      status: "pending" | "accepted" | "rejected" | "applied" | "failed";
      title?: string;
      reason?: string;
      decidedBy?: string;
      decidedAt?: number;
      sealed?: boolean;
    }) {
      const nsOpts = opts.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined;
      return b.nodes.write(
        {
          type: "StrutProposal",
          data: {
            proposal_id: opts.proposalId,
            step: "knowledge/edit-page",
            title: opts.title ?? `Edit page ${opts.proposalId}`,
            proposal_status: opts.status,
            proposed_at: 1798599000,
            ...(opts.decidedAt !== undefined ? { decided_at: opts.decidedAt } : {}),
            ...(opts.decidedBy ? { decided_by: opts.decidedBy } : {}),
            ...(opts.reason ? { reason: opts.reason } : {}),
          },
        },
        "create",
        nsOpts,
      );
    }

    it("polls open refuted Evidence, unfixed Errors, rejected proposals, and Jamie/Peel human corrections while strictly excluding sealed signals", async () => {
      const run = await b.nodes.write({
        type: "StrutRun",
        data: { run_id: "run-q-1", workflow_name: "demo-wf", run_status: "error", started_at: 1798600000 },
      });
      const sessionRun = await b.nodes.write({
        type: "StrutRun",
        data: {
          run_id: "run-chat-1",
          workflow_name: "orchestrator",
          run_status: "success",
          started_at: 1798600300,
        },
      });
      const sealedRun = await b.nodes.write(
        {
          type: "StrutRun",
          data: {
            run_id: "run-sealed-1",
            workflow_name: "eval",
            run_status: "success",
            started_at: 1798600400,
          },
        },
        "create",
        { namespace: SEALED_CLAIMS_NAMESPACE },
      );

      // Open refuted Evidence + sealed refuted Evidence + supporting Evidence (should not queue)
      const openEv = await seedRefutedEvidence({
        claimId: "claim-open-1",
        claimText: "Checklist never uses strikethrough",
        evId: evidenceId("claim-open-1", "run-q-1"),
        observedAt: 1798600100,
        sourceRunRef: run.ref_id,
      });
      await seedRefutedEvidence({
        claimId: "claim-sealed-1",
        claimText: "Sealed benchmark claim",
        evId: evidenceId("claim-sealed-1", "run-sealed"),
        observedAt: 1798600999,
        sealed: true,
      });
      await seedRefutedEvidence({
        claimId: "claim-ok-1",
        claimText: "Passing claim",
        evId: evidenceId("claim-ok-1", "run-ok"),
        strength: 1,
        observedAt: 1798600500,
      });

      // Open Error + fixed Error + sealed Error
      const openErr = await seedError({ key: "err-open-1", message: "timeout calling api", lastSeenAt: 1798600200 });
      await seedError({ key: "err-fixed-1", message: "old fixed error", fixedAt: 1798600250, lastSeenAt: 1798600240 });
      await seedError({ key: "err-sealed-1", message: "sealed eval error", lastSeenAt: 1798600950, sealed: true });

      // Rejected StrutProposal + accepted StrutProposal + sealed rejected StrutProposal
      const rejectedProp = await seedProposal({
        proposalId: "prop-rej-1",
        status: "rejected",
        title: "Patch wrong concept",
        reason: "That fixes the symptom, not the root workflow prompt",
        decidedBy: "alice",
        decidedAt: 1798600250,
      });
      await seedProposal({ proposalId: "prop-acc-1", status: "accepted", decidedAt: 1798600260 });
      await seedProposal({
        proposalId: "prop-sealed-1",
        status: "rejected",
        reason: "sealed rejection",
        decidedAt: 1798600990,
        sealed: true,
      });

      const queue = await pollDiagnosisQueue(b, {
        humanCorrections: [
          {
            channel: "jamie",
            session_id: "jamie-sess-1",
            turn: 2,
            run_id: "run-chat-1",
            corrected_by: "paul",
            correction_text: "Never use strikethrough on completed checklist items",
            observed_at: 1798600300,
          },
          {
            channel: "peel",
            target_ref_id: sealedRun.ref_id,
            correction_text: "This targets a sealed run and must be dropped",
            observed_at: 1798600400,
          },
          {
            // Duplicate of the Jamie correction above (should dedupe cleanly)
            channel: "jamie",
            target_ref_id: sessionRun.ref_id,
            correction_text: "Never use strikethrough on completed checklist items",
            observed_at: 1798600300,
          },
        ],
      });

      assert.equal(queue.counts.total, 4);
      assert.equal(queue.counts.evidence, 1);
      assert.equal(queue.counts.error, 1);
      assert.equal(queue.counts.human_correction, 2);
      assert.equal(queue.counts.skipped_sealed, 1);

      // Sorted newest first: Jamie turn (300) > rejected proposal (250) > open error (200) > open evidence (100)
      assert.deepEqual(
        queue.items.map((i) => i.target_ref_id),
        [sessionRun.ref_id, rejectedProp.ref_id, openErr.ref_id, openEv.ev.ref_id],
      );
      assert.equal(queue.items[0]!.correction?.origin, "turn_correction");
      assert.equal(queue.items[1]!.correction?.origin, "proposal_rejection");
      assert.equal(queue.items[3]!.source?.ref_id, run.ref_id);

      // Sealed backend itself always returns empty queue.
      const sealedBackend = { ...b, namespace: SEALED_CLAIMS_NAMESPACE };
      const sealedQueue = await pollDiagnosisQueue(sealedBackend);
      assert.equal(sealedQueue.items.length, 0);
      assert.equal(sealedQueue.counts.total, 0);
    });

    it("is idempotent across scheduled sweeps via (:Cause)-[:CAUSED]-> and re-queues after revertCauseRun", async () => {
      const ev = await seedRefutedEvidence({
        claimId: "claim-idem-1",
        claimText: "Runs pass",
        evId: evidenceId("claim-idem-1", "run-1"),
        observedAt: 1798600100,
      });
      const err = await seedError({ key: "err-idem-1", message: "boom in worker", lastSeenAt: 1798600200 });
      const prop = await seedProposal({
        proposalId: "prop-idem-1",
        status: "rejected",
        reason: "Wrong target file",
        decidedAt: 1798600300,
      });

      const firstSweep = await pollDiagnosisQueue(b);
      assert.equal(firstSweep.counts.total, 3);

      // Diagnose all three items in one run.
      await writeCauseChain(b, {
        diagnosis_run_id: "diag-sweep-1",
        root: {
          name: "Missing validation before dispatch",
          root_kind: "workflow",
          target_ref: "demo-wf",
        },
        symptom: { name: "Downstream failures across evidence, error, and proposal" },
        caused: [{ ref_id: ev.ev.ref_id }, { ref_id: err.ref_id }, { ref_id: prop.ref_id }],
      });

      // Second sweep skips all three cleanly.
      const secondSweep = await pollDiagnosisQueue(b);
      assert.equal(secondSweep.counts.total, 0);
      assert.equal(secondSweep.items.length, 0);

      // Explicitly passing excludeDiagnosed: false still returns all three.
      const allSweep = await pollDiagnosisQueue(b, { excludeDiagnosed: false });
      assert.equal(allSweep.counts.total, 3);

      // Reverting the diagnosis run brings all three back into the queue.
      await revertCauseRun(b, "diag-sweep-1");
      const afterRevert = await pollDiagnosisQueue(b);
      assert.equal(afterRevert.counts.total, 3);
    });

    it("does NOT suppress an Error from diagnosis intake when only StrutJob/StrutArtifact -[:CAUSED]-> Error exists", async () => {
      const err = await seedError({ key: "err-job-caused", message: "ci test failed", lastSeenAt: 1798600500 });
      const job = await b.nodes.write({
        type: "StrutJob",
        data: { job_id: "job-1", title: "Fix tests", started_at: 1798600000 },
      });
      const artifact = await b.nodes.write({
        type: "StrutArtifact",
        data: { job_id: "job-1", artifact_id: "pr", title: "PR #1", kind: "pull_request" },
      });

      await b.edges.write({
        edge: "CAUSED",
        source_ref_id: job.ref_id,
        target_ref_id: err.ref_id,
        properties: { how: "check", at: 1798600500 },
      });
      await b.edges.write({
        edge: "CAUSED",
        source_ref_id: artifact.ref_id,
        target_ref_id: err.ref_id,
        properties: { how: "check", at: 1798600500 },
      });

      // Neither StrutJob nor StrutArtifact counts as a Cause diagnosis.
      const diagnosed = await findCauseDiagnosedTargets(b, [err.ref_id]);
      assert.equal(diagnosed.size, 0);

      const queue = await pollDiagnosisQueue(b);
      assert.equal(queue.counts.error, 1);
      assert.equal(queue.items[0]!.target_ref_id, err.ref_id);
    });

    it("audit safety (errors.ts unlink): unlinking flaky check CAUSED only removes StrutJob/StrutArtifact edges and preserves Cause -[:CAUSED]-> Error", async () => {
      const prUrl = "https://github.com/stakwork/strut/pull/9999";
      const job = await b.nodes.write({
        type: "StrutJob",
        data: { job_id: "job-pr-1", title: "PR job", started_at: 1798600000 },
      });
      const run = await b.nodes.write({
        type: "StrutRun",
        data: { run_id: "run-pr-1", workflow_name: "job", run_status: "success", started_at: 1798600010 },
      });
      const prArtifact = await b.nodes.write({
        type: "StrutArtifact",
        data: { job_id: "job-pr-1", artifact_id: "pr", title: "PR #9999", kind: "pull_request", url: prUrl },
      });
      await b.edges.write({ edge: "DELIVERED", source_ref_id: run.ref_id, target_ref_id: prArtifact.ref_id });

      const jobRef = async (id: string) => (id === "job-pr-1" ? job.ref_id : null);
      const made = async () => ({ at: 1798600050, fixing: false });
      const baseStatus = (checkStatus: "failed" | "passed"): PullRequestStatus => ({
        url: prUrl,
        repo: "stakwork/strut",
        number: 9999,
        title: "Test PR",
        state: "open",
        author: "alice",
        head: "feat/x",
        base: "main",
        headSha: "abcdef1234567890",
        body: "",
        mergeable: true,
        checks: [{ name: "unit", status: checkStatus, finishedAt: "2026-12-30T10:00:00.000Z" }],
        counts: { failed: checkStatus === "failed" ? 1 : 0, passed: checkStatus === "passed" ? 1 : 0, running: 0, skipped: 0 },
      });

      // 1. Failing check creates Error + StrutArtifact/StrutJob -[:CAUSED]-> Error.
      await noteChecks(b, { job: "job-pr-1", artifact: "pr", status: baseStatus("failed"), made }, jobRef);
      await errorsSettled(b);

      const errRows = await b.query(
        `MATCH ${b.dialect.node("e", ERROR_TYPE, { namespace: "$ns", error_place: "$place" })} WHERE ${b.dialect.live("e")} RETURN e.ref_id AS ref`,
        { ns: b.namespace, place: prUrl },
      );
      assert.equal(errRows.length, 1);
      const errorRef = String(errRows[0]!["ref"]);

      // 2. Attach a Cause -[:CAUSED]-> Error edge via the Epistemic Cause layer.
      const chain = await writeCauseChain(b, {
        diagnosis_run_id: "diag-pr-1",
        root: { name: "Flaky port binding in test", root_kind: "tool", target_ref: "test-runner" },
        caused: [{ ref_id: errorRef }],
      });

      // 3. Same commit now passes: noteChecks calls unlink(b, "CAUSED", errorRef, tx).
      await noteChecks(b, { job: "job-pr-1", artifact: "pr", status: baseStatus("passed"), made }, jobRef);
      await errorsSettled(b);

      // Verify StrutJob & StrutArtifact CAUSED edges are GONE, while Cause -[:CAUSED]-> Error SURVIVED!
      const remainingJobArtifact = await b.query(
        `MATCH (x)-[r:CAUSED]->${b.dialect.node("e", ERROR_TYPE, { ref_id: "$ref" })}
         WHERE ${b.dialect.isType("x", ["StrutJob", "StrutArtifact"])}
         RETURN r.ref_id AS ref`,
        { ref: errorRef },
      );
      assert.equal(remainingJobArtifact.length, 0, "StrutJob/StrutArtifact CAUSED edges should be unlinked");

      const remainingCause = await b.query(
        `MATCH ${b.dialect.node("c", CAUSE_TYPE)}-[r:${CAUSE_EDGES.CAUSED}]->${b.dialect.node("e", ERROR_TYPE, { ref_id: "$ref" })}
         WHERE ${b.dialect.live("c")} AND ${b.dialect.edgeLive("r")}
         RETURN c.ref_id AS cause_ref`,
        { ref: errorRef },
      );
      assert.equal(remainingCause.length, 1, "Cause -[:CAUSED]-> Error must NEVER be deleted by errors.ts unlink");
      assert.equal(String(remainingCause[0]!["cause_ref"]), chain.leaf.ref_id);
    });

    it("audit safety (errors.ts forgettable): an Error linked by (:Cause)-[:CAUSED]->(:Error) is never evicted when a place is full", async () => {
      const wfName = "crowded-wf";
      const place = `workflow:${wfName}`;
      await b.nodes.write({
        type: "StrutWorkflow",
        data: { name: wfName, description: "crowded" },
      });

      // Fill the place with ERRORS_PER_PLACE distinct single-occurrence errors.
      const baseAt = 1798600000;
      const firstErr = await b.nodes.write({
        type: ERROR_TYPE,
        data: {
          error_key: "crowded-00",
          title: "oldest error 0",
          error_kind: "run",
          error_place: place,
          error_message: "oldest error alpha",
          first_seen_at: baseAt,
          last_seen_at: baseAt,
          seen_count: 1,
        },
      });
      const secondErr = await b.nodes.write({
        type: ERROR_TYPE,
        data: {
          error_key: "crowded-01",
          title: "second oldest error",
          error_kind: "run",
          error_place: place,
          error_message: "second oldest error beta",
          first_seen_at: baseAt + 10,
          last_seen_at: baseAt + 10,
          seen_count: 1,
        },
      });

      // Pin ONLY the oldest error with a live (:Cause)-[:CAUSED]->(:Error).
      const cause = await b.nodes.write({
        type: CAUSE_TYPE,
        data: {
          identity_key: "roottoolpinned001",
          name: "Pinned root cause",
          root_kind: "tool",
          target_ref: "crowded-wf",
          diagnosis_run_id: "diag-pin-1",
        },
      });
      await linkCauseCaused(b, {
        cause_ref_id: cause.ref_id,
        target_ref_id: firstErr.ref_id,
        diagnosis_run_id: "diag-pin-1",
      });

      // Seed the remaining ERRORS_PER_PLACE - 2 errors with seen_count: 2 so only secondErr is forgettable.
      for (let i = 2; i < ERRORS_PER_PLACE; i++) {
        await b.nodes.write({
          type: ERROR_TYPE,
          data: {
            error_key: `crowded-${String(i).padStart(2, "0")}`,
            title: `err ${i}`,
            error_kind: "run",
            error_place: place,
            error_message: `distinct failure kind ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`,
            first_seen_at: baseAt + i * 10,
            last_seen_at: baseAt + i * 10,
            seen_count: 2,
          },
        });
      }

      // Trigger one more distinct error via noteRun: must evict secondErr, NOT firstErr!
      await noteRun(
        b,
        {
          workflow: wfName,
          runId: "run-overflow",
          success: false,
          startedAt: baseAt + 10000,
          failure: { message: "brand new overflow error omega", at: baseAt + 10001 },
        },
        async () => null,
      );
      await errorsSettled(b);

      const liveFirst = await b.query(
        `MATCH ${b.dialect.node("e", ERROR_TYPE, { ref_id: "$ref" })} WHERE ${b.dialect.live("e")} RETURN e.ref_id AS ref`,
        { ref: firstErr.ref_id },
      );
      const liveSecond = await b.query(
        `MATCH ${b.dialect.node("e", ERROR_TYPE, { ref_id: "$ref" })} WHERE ${b.dialect.live("e")} RETURN e.ref_id AS ref`,
        { ref: secondErr.ref_id },
      );
      assert.equal(liveFirst.length, 1, "Error linked by (:Cause)-[:CAUSED]-> must not be forgotten");
      assert.equal(liveSecond.length, 0, "Unlinked oldest single-occurrence Error should be evicted instead");
    });

    it("audit safety (cut.ts): PARENT_OF time-cut filter checks :Concept and never leaks a post-cut Cause sharing a Concept name", async () => {
      // Create a Concept named "Deploy" before the cut.
      const parentConcept = await b.nodes.write({
        type: "Concept",
        data: { name: "Ops", description: "Ops root", docs: "Ops docs." },
      });
      const deployConcept = await b.nodes.write({
        type: "Concept",
        data: { name: "Deploy", description: "Deploy guide", docs: "Deploy docs." },
      });
      await b.edges.write({
        edge: "PARENT_OF",
        source_ref_id: parentConcept.ref_id,
        target_ref_id: deployConcept.ref_id,
      });

      await tick();
      const cutIso = new Date().toISOString();
      await tick();

      // After the cut, create a Cause chain whose child Cause shares the exact name "Deploy".
      const rootCause = await b.nodes.write({
        type: CAUSE_TYPE,
        data: {
          identity_key: "rootconceptcuttest1",
          name: "Root cause after cut",
          root_kind: "concept",
          target_ref: "Deploy",
          diagnosis_run_id: "diag-cut-1",
        },
      });
      const childCause = await b.nodes.write({
        type: CAUSE_TYPE,
        data: {
          identity_key: "symptomcuttest2",
          name: "Deploy",
          diagnosis_run_id: "diag-cut-1",
        },
      });
      await b.edges.write({
        edge: CAUSE_EDGES.PARENT_OF,
        source_ref_id: rootCause.ref_id,
        target_ref_id: childCause.ref_id,
      });

      const cutBackend = withCut(b, graphCutOf({ cut: cutIso, pages: ["Deploy"] }));

      // Concept "Deploy" is visible in the cut, and its PARENT_OF edge from "Ops" is visible.
      const conceptNeighbors = await cutBackend.reader.neighbors(parentConcept.ref_id, { edge_types: ["PARENT_OF"] });
      assert.ok(
        conceptNeighbors.nodes.some((n) => n.ref_id === deployConcept.ref_id),
        "Concept Deploy should remain visible under cut_pages",
      );

      // Post-cut Cause "Deploy" must NOT be visible in the cut, and its PARENT_OF edge must NOT leak.
      const leakedCause = await cutBackend.reader.getNode(childCause.ref_id);
      assert.equal(leakedCause, null, "Post-cut Cause sharing a Concept name must not be visible");

      const causeNeighbors = await cutBackend.reader.neighbors(rootCause.ref_id, { edge_types: ["PARENT_OF"] });
      assert.equal(causeNeighbors.edges.length, 0, "Post-cut Cause -[:PARENT_OF]-> Cause must not leak through cut_pages");
    });

    it("supports filtering by kinds, since, limit, and deterministic humanCorrectionSignalId", async () => {
      await seedRefutedEvidence({
        claimId: "claim-filter-1",
        claimText: "Old claim",
        evId: evidenceId("claim-filter-1", "r1"),
        observedAt: 1798500000,
      });
      await seedError({ key: "err-filter-1", message: "recent error", lastSeenAt: 1798600500 });
      await seedProposal({
        proposalId: "prop-filter-1",
        status: "rejected",
        reason: "Recent human rejection",
        decidedAt: 1798600600,
      });

      const sinceOnly = await pollDiagnosisQueue(b, { since: 1798600000 });
      assert.equal(sinceOnly.counts.evidence, 0);
      assert.equal(sinceOnly.counts.error, 1);
      assert.equal(sinceOnly.counts.human_correction, 1);

      const errorsOnly = await pollDiagnosisQueue(b, { kinds: ["error"] });
      assert.equal(errorsOnly.counts.total, 1);
      assert.equal(errorsOnly.items[0]!.kind, "error");

      const limited = await pollDiagnosisQueue(b, { limit: 1 });
      assert.equal(limited.items.length, 1);
      assert.equal(limited.items[0]!.kind, "human_correction");

      const propsOnly = await listOpenHumanCorrections(b, { since: 1798600000 });
      assert.equal(propsOnly.items.length, 1);

      assert.equal(
        humanCorrectionSignalId({ channel: "Jamie", session_id: "s1", turn: 3, correction_text: "  Use   tabs " }),
        humanCorrectionSignalId({ channel: "jamie", session_id: "s1", turn: 3, correction_text: "use tabs" }),
      );
    });
  });
}
