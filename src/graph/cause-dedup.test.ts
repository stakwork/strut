/**
 * Epistemic Graph Wave 2 tests — Root Cause deduplication on target artifact,
 * `PARENT_OF` / `CAUSED` / `HAS_SOURCE` / root-only `ABOUT` wiring, strict
 * UUIDv4 `ref_id` + sealed-boundary enforcement, per-run safety cap, run Undo,
 * Wave 3 routing/clustering reads, and `knowledge/upsert-cause` /
 * `knowledge/list-root-causes` lib steps — on BOTH LadybugDB and Neo4j.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type { StepContext } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import upsertCauseStep from "../steps/lib/knowledge/upsert-cause.js";
import listRootCausesStep from "../steps/lib/knowledge/list-root-causes.js";
import type { GraphBackend } from "./backend.js";
import {
  CauseError,
  DEFAULT_MAX_NEW_CAUSES_PER_RUN,
  computeRootCauseIdentityKey,
  countCausesForRun,
  deduplicateCauseRun,
  listDeduplicatedRootCauses,
  normalizeCauseStatement,
  normalizeTargetRef,
  readRootCauseForRouting,
  revertCauseRun,
  upsertDeduplicatedCauseChain,
} from "./cause-dedup.js";
import { rootCauseIdentityKey } from "./causes.js";
import {
  CLAIM_EDGES,
  CLAIM_TYPE,
  EVIDENCE_TYPE,
  SEALED_CLAIMS_NAMESPACE,
  evidenceId,
} from "./claims.js";
import { seedStrutDomain } from "./schema-seed.js";
import { CAUSE_TYPE, CONCEPT_TYPE, ERROR_TYPE } from "./seed-types.js";
import { testBackends } from "./test-util.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("cause-dedup deterministic identity_key normalization", () => {
  it("normalizes whitespace, case, and trailing punctuation compatibly with causes.ts", () => {
    assert.equal(normalizeTargetRef("  Concept:  Code Change "), "concept: code change");
    assert.equal(normalizeCauseStatement("  Missing Pre-Read   Check... "), "missing pre-read check");

    const k1 = computeRootCauseIdentityKey({
      root_kind: "concept",
      target_ref: "Concept:Code Change",
      statement: "Missing pre-read check",
    });
    const k2 = computeRootCauseIdentityKey({
      root_kind: "concept",
      target_ref: "  concept:code change  ",
      statement: "  MISSING   pre-read check. ",
    });
    const kBase = rootCauseIdentityKey({
      root_kind: "concept",
      target_ref: "Concept:Code Change",
      statement: "Missing pre-read check",
    });
    assert.equal(k1, k2);
    assert.equal(k1, kBase);

    const kDifferentLever = computeRootCauseIdentityKey({
      root_kind: "prompt",
      target_ref: "Concept:Code Change",
      statement: "Missing pre-read check",
    });
    const kDifferentTarget = computeRootCauseIdentityKey({
      root_kind: "concept",
      target_ref: "Concept:Pod",
      statement: "Missing pre-read check",
    });
    assert.notEqual(k1, kDifferentLever);
    assert.notEqual(k1, kDifferentTarget);
  });

  it("exposes default safety cap of 20 new Causes per diagnosis run", () => {
    assert.equal(DEFAULT_MAX_NEW_CAUSES_PER_RUN, 20);
  });
});

for (const tb of testBackends()) {
  describe(`cause-dedup (${tb.name})`, { skip: tb.skip }, () => {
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

    async function seedRefutedEvidence(opts: {
      claimId: string;
      claimText: string;
      evId: string;
      sealed?: boolean;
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
            content: `refuted observation ${opts.evId}`,
            evidence_mode: "observed",
            evidence_status: "collected",
            observed_at: 1798600000,
          },
        },
        "create",
        nsOpts,
      );
      await b.edges.write({
        edge: CLAIM_EDGES.EVIDENCED_BY,
        source_ref_id: claim.ref_id,
        target_ref_id: ev.ref_id,
        properties: { strength: -1 },
        ...edgeNs,
      });
      return { claim, ev };
    }

    async function seedError(key: string, message: string, sealed = false) {
      return b.nodes.write(
        {
          type: ERROR_TYPE,
          data: {
            error_key: key,
            title: message,
            error_kind: "run",
            error_place: "workflow:diag-demo",
            error_message: message,
            first_seen_at: 1798590000,
            last_seen_at: 1798600100,
            seen_count: 1,
          },
        },
        "create",
        sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined,
      );
    }

    async function seedRun(runId: string) {
      return b.nodes.write({
        type: "StrutRun",
        data: {
          run_id: runId,
          workflow_name: "diag-demo",
          run_status: "error",
          started_at: 1798600000,
        },
      });
    }

    async function seedSecondSource(runId: string, path: string) {
      if (b.kind === "neo4j") {
        return b.nodes.write({
          type: "StrutAgentSession",
          data: {
            run_id: runId,
            path,
            step_type: "agent",
          },
        });
      }
      // LadybugDB's closed Strut registry seeds StrutRun rather than StrutAgentSession.
      return seedRun(runId);
    }

    it("deduplicates two different Why 1 symptoms onto one Root Cause with two CAUSED + HAS_SOURCE provenance paths and clean Undo", async () => {
      const concept = await b.nodes.write({
        type: CONCEPT_TYPE,
        data: {
          name: "Code Change",
          description: "How to make a repository code change",
          docs: "Read AGENTS.md before editing.",
        },
      });

      const evId1 = evidenceId("clm-dedup-1", "chk-dedup-1", "run-sym-1");
      const { ev: ev1 } = await seedRefutedEvidence({
        claimId: "clm-dedup-1",
        claimText: "Edits follow repo conventions",
        evId: evId1,
      });
      const err2 = await seedError("err-dedup-2", "Schema attribute not declared");
      const run1 = await seedRun("run-sym-1");
      const session2 = await seedSecondSource("run-sym-2", "wf/agent");

      // Symptom chain 1: Evidence (via 32-char epistemic id -> UUIDv4 ref_id) + StrutRun
      const first = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-run-1",
        root: {
          name: "Missing pre-read check in Code Change Concept",
          description: "Agents skip reading AGENTS.md before modifying schemas.",
          mechanism: "Concept omits mandatory pre-read step",
          root_kind: "concept",
          cause_type: "missing_instruction",
          target_ref: "Concept:Code Change",
          target_node_ref_id: concept.ref_id,
        },
        intermediates: [
          { name: "Agent edited workspace store without reading docs/graph.md" },
        ],
        symptom: { name: "Why 1: Graph backend rejected undeclared attribute" },
        caused: [{ evidence_id: evId1 }],
        sources: [{ ref_id: run1.ref_id, context: "claim check failure" }],
        at: 1798600100,
      });

      assert.equal(first.root.created, true);
      assert.equal(first.root_reused, false);
      assert.equal(first.new_causes_created, 3);
      assert.equal(first.run_causes_total, 3);
      assert.equal(first.parent_edge_ref_ids.length, 2);
      assert.ok(first.about_edge_ref_id);
      assert.equal(first.caused_edges.length, 1);
      assert.equal(first.caused_edges[0]!.target_ref_id, ev1.ref_id);
      assert.match(first.caused_edges[0]!.target_ref_id, UUID_RE);

      // Symptom chain 2 (different Why 1 symptom, casing/punctuation variance in root, Error + StrutAgentSession)
      const second = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-run-2",
        root: {
          name: "  missing pre-read check in code change concept. ",
          root_kind: "concept",
          cause_type: "missing_instruction",
          target_ref: "  concept:code change ",
          target_node_ref_id: concept.ref_id,
        },
        intermediates: [
          { name: "Agent guessed Neo4j schema count test expectations" },
        ],
        symptom: { name: "Why 1: Neo4j schema count shard failed in CI" },
        caused: [{ ref_id: err2.ref_id }],
        sources: [{ ref_id: session2.ref_id, context: "agent session trace" }],
        at: 1798600500,
      });

      // Same Root Cause reused; only the 2 new non-root Causes created.
      assert.equal(second.root.ref_id, first.root.ref_id);
      assert.equal(second.root.identity_key, first.root.identity_key);
      assert.equal(second.root.created, false);
      assert.equal(second.root_reused, true);
      assert.equal(second.new_causes_created, 2);
      assert.equal(second.run_causes_total, 2);
      assert.equal(second.caused_edges[0]!.target_ref_id, err2.ref_id);

      // Wave 3 routing & clustering read shows 1 deduplicated Root Cause with 2 CAUSED paths.
      const roots = await listDeduplicatedRootCauses(b, {
        root_kind: "concept",
        target_node_ref_id: concept.ref_id,
        min_caused_count: 2,
      });
      assert.equal(roots.length, 1);
      const summary = roots[0]!;
      assert.equal(summary.ref_id, first.root.ref_id);
      assert.equal(summary.caused_count, 2);
      assert.equal(summary.distinct_target_count, 2);
      assert.equal(summary.symptom_count, 2);
      assert.equal(summary.chain_depth, 2);
      assert.deepEqual(summary.run_ids, ["diag-run-1", "diag-run-2"]);
      assert.equal(summary.first_seen_at, 1798600100);
      assert.equal(summary.last_seen_at, 1798600500);
      assert.equal(summary.about.length, 1);
      assert.equal(summary.about[0]!.ref_id, concept.ref_id);

      // Full tree lookup by identity_key verifies 2 separate child branches and root-only ABOUT.
      const routed = await readRootCauseForRouting(b, first.root.identity_key);
      assert.ok(routed);
      assert.equal(routed.tree.children.length, 2);
      for (const inter of routed.tree.children) {
        assert.equal(inter.about.length, 0, "intermediate Cause must not carry ABOUT");
        assert.equal(inter.root_kind, undefined, "intermediate Cause must not carry root_kind");
        assert.equal(inter.children.length, 1);
        const sym = inter.children[0]!;
        assert.equal(sym.about.length, 0, "symptom Cause must not carry ABOUT");
        assert.equal(sym.caused.length, 1);
        assert.equal(sym.sources.length, 1);
      }

      // Reverting diag-run-2 removes only chain 2 and preserves the shared Root Cause + chain 1.
      const reverted = await revertCauseRun(b, "diag-run-2");
      assert.equal(reverted.deleted_causes.length, 2);
      assert.ok(!reverted.deleted_causes.includes(first.root.ref_id));

      const afterRevert = await readRootCauseForRouting(b, first.root.ref_id);
      assert.ok(afterRevert);
      assert.equal(afterRevert.summary.caused_count, 1);
      assert.equal(afterRevert.summary.symptom_count, 1);
      assert.deepEqual(afterRevert.summary.run_ids, ["diag-run-1"]);
    });

    it("rejects non-UUID ref_id targets and sealed namespace targets without partial writes", async () => {
      const sealedEvId = evidenceId("clm-sealed-dedup", "chk-sealed-dedup", "run-sealed-dedup");
      const { ev: sealedEv } = await seedRefutedEvidence({
        claimId: "clm-sealed-dedup",
        claimText: "Sealed eval claim",
        evId: sealedEvId,
        sealed: true,
      });
      const sealedErr = await seedError("err-sealed-dedup", "Sealed error", true);

      // Passing 32-char epistemic id in `ref_id` instead of `evidence_id` is rejected as INVALID.
      await assert.rejects(
        () =>
          upsertDeduplicatedCauseChain(b, {
            diagnosis_run_id: "diag-bad-uuid",
            root: { name: "Bad ref test", root_kind: "tool", target_ref: "step:test" },
            symptom: { name: "Symptom with raw epistemic id" },
            caused: [{ ref_id: sealedEvId }],
          }),
        (err: unknown) => err instanceof CauseError && err.code === "INVALID" && /UUIDv4/.test(err.message),
      );

      // Sealed Evidence by evidence_id -> SEALED_BOUNDARY
      await assert.rejects(
        () =>
          upsertDeduplicatedCauseChain(b, {
            diagnosis_run_id: "diag-sealed-1",
            root: { name: "Sealed ev test", root_kind: "workflow", target_ref: "wf:demo" },
            symptom: { name: "Symptom on sealed evidence" },
            caused: [{ evidence_id: sealedEvId }],
          }),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );

      // Sealed Evidence by UUIDv4 ref_id -> SEALED_BOUNDARY
      await assert.rejects(
        () =>
          upsertDeduplicatedCauseChain(b, {
            diagnosis_run_id: "diag-sealed-2",
            root: { name: "Sealed ref test", root_kind: "workflow", target_ref: "wf:demo" },
            symptom: { name: "Symptom on sealed ref" },
            caused: [{ ref_id: sealedEv.ref_id }],
          }),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );

      // Sealed Error by UUIDv4 ref_id -> SEALED_BOUNDARY
      await assert.rejects(
        () =>
          upsertDeduplicatedCauseChain(b, {
            diagnosis_run_id: "diag-sealed-3",
            root: { name: "Sealed err test", root_kind: "workflow", target_ref: "wf:demo" },
            symptom: { name: "Symptom on sealed error" },
            caused: [{ ref_id: sealedErr.ref_id }],
          }),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );

      // Zero partial Cause nodes written across all rejected calls.
      assert.equal(await countCausesForRun(b, "diag-bad-uuid"), 0);
      assert.equal(await countCausesForRun(b, "diag-sealed-1"), 0);
      assert.equal(await countCausesForRun(b, "diag-sealed-2"), 0);
      assert.equal(await countCausesForRun(b, "diag-sealed-3"), 0);
    });

    it("enforces per-run safety cap while letting reused Root Causes pass without consuming budget", async () => {
      const e1 = await seedError("err-cap-1", "Error 1");
      const e2 = await seedError("err-cap-2", "Error 2");
      const e3 = await seedError("err-cap-3", "Error 3");

      // Cap = 3 new Causes for this run:
      // Chain 1 creates Root + Symptom = 2 new Causes (total 2/3).
      // Chain 2 reuses the same Root + creates 1 new Symptom = 1 new Cause (total 3/3 -> fits!).
      // Chain 3 needs a new Root + Symptom = 2 new Causes (3 + 2 > 3 -> capped!).
      const batch = await deduplicateCauseRun(b, {
        diagnosis_run_id: "diag-cap-run",
        max_new_causes_per_run: 3,
        on_cap: "stop",
        chains: [
          {
            root: { name: "Shared prompt ambiguity", root_kind: "prompt", target_ref: "wf:alpha" },
            symptom: { name: "Symptom A" },
            caused: [{ ref_id: e1.ref_id }],
          },
          {
            root: { name: "Shared prompt ambiguity.", root_kind: "prompt", target_ref: "wf:alpha" },
            symptom: { name: "Symptom B" },
            caused: [{ ref_id: e2.ref_id }],
          },
          {
            root: { name: "Unrelated model timeout", root_kind: "model", target_ref: "model:fast" },
            symptom: { name: "Symptom C" },
            caused: [{ ref_id: e3.ref_id }],
          },
        ],
      });

      assert.equal(batch.results.length, 2);
      assert.equal(batch.capped.length, 1);
      assert.equal(batch.capped[0]!.index, 2);
      assert.equal(batch.capped[0]!.needed, 2);
      assert.equal(batch.capped[0]!.remaining, 0);
      assert.equal(batch.new_causes_created, 3);
      assert.equal(batch.reused_roots, 1);
      assert.equal(batch.distinct_root_ref_ids.length, 1);
      assert.equal(batch.run_causes_total, 3);
      assert.equal(await countCausesForRun(b, "diag-cap-run"), 3);

      // Single-chain upsert on the same run also enforces the cap before writing.
      await assert.rejects(
        () =>
          upsertDeduplicatedCauseChain(b, {
            diagnosis_run_id: "diag-cap-run",
            max_new_causes_per_run: 3,
            root: { name: "Shared prompt ambiguity", root_kind: "prompt", target_ref: "wf:alpha" },
            symptom: { name: "Symptom D" },
            caused: [{ ref_id: e3.ref_id }],
          }),
        (err: unknown) => err instanceof CauseError && err.code === "REFUSED" && /safety cap/.test(err.message),
      );
      assert.equal(await countCausesForRun(b, "diag-cap-run"), 3);

      // Re-running revertCauseRun cleanly undoes the entire capped batch.
      const undone = await revertCauseRun(b, "diag-cap-run");
      assert.equal(undone.deleted_causes.length, 3);
      assert.equal(await countCausesForRun(b, "diag-cap-run"), 0);
    });

    it("exposes knowledge/upsert-cause and knowledge/list-root-causes lib steps for Wave 3 workflows", async () => {
      const concept = await b.nodes.write({
        type: CONCEPT_TYPE,
        data: { name: "Workflow Routing", description: "Routing rules", docs: "Route by root_kind." },
      });
      const errA = await seedError("err-step-a", "Step failure A");
      const errB = await seedError("err-step-b", "Step failure B");
      const runA = await seedRun("run-step-a");

      const ctx = {
        runId: "diag-step-run-1",
        services: { graph: b },
      } as unknown as StepContext<StrutCapabilities>;

      const upsertRes = await upsertCauseStep.run(
        {
          diagnosis_run_id: "diag-step-run-1",
          max_new_causes_per_run: 20,
          on_cap: "stop",
          chains: [
            {
              root: {
                name: "Tool schema omits pagination cursor",
                root_kind: "tool",
                target_ref: "step:fetch-items",
                target_node_ref_id: concept.ref_id,
              },
              symptom: { name: "Truncated list on page 2" },
              caused: [{ ref_id: errA.ref_id }],
              sources: [{ ref_id: runA.ref_id }],
              at: 1798601000,
            },
            {
              root: {
                name: "tool schema omits pagination cursor!",
                root_kind: "tool",
                target_ref: "step:fetch-items",
                target_node_ref_id: concept.ref_id,
              },
              symptom: { name: "Duplicate items returned on retry" },
              caused: [{ ref_id: errB.ref_id }],
              sources: [{ ref_id: runA.ref_id }],
              at: 1798602000,
            },
          ],
        },
        ctx,
      );

      assert.equal(upsertRes.results.length, 2);
      assert.equal(upsertRes.reused_roots, 1);
      assert.equal(upsertRes.distinct_root_ref_ids.length, 1);

      const listRes = await listRootCausesStep.run(
        { root_kind: "tool", target_ref: "STEP:FETCH-ITEMS", min_caused_count: 2, limit: 10 },
        ctx,
      );
      assert.equal(listRes.count, 1);
      assert.equal(listRes.roots[0].caused_count, 2);
      assert.equal(listRes.roots[0].symptom_count, 2);
      assert.equal(listRes.roots[0].about[0].ref_id, concept.ref_id);

      const detailRes = await listRootCausesStep.run(
        { root: listRes.roots[0].identity_key, limit: 10 },
        ctx,
      );
      assert.equal(detailRes.found, true);
      assert.equal(detailRes.summary.caused_count, 2);
      assert.equal(detailRes.tree.children.length, 2);

      // Review feedback / proposal approval audit nodes are excluded by default
      // from knowledge/list-root-causes, while opt-in include_feedback returns them.
      await b.nodes.write({
        type: CAUSE_TYPE,
        data: {
          identity_key: "feedback-approve-step-test",
          name: "Review approve on proposal X1",
          cause_type: "review_approve",
          root_kind: "tool",
          mechanism: JSON.stringify({ kind: "cause_feedback", decision: "approve", proposal_id: "X1" }),
        },
      });
      const defaultStepRes = await listRootCausesStep.run({ limit: 20 }, ctx);
      assert.equal(defaultStepRes.count, 1);
      assert.equal(defaultStepRes.roots[0].ref_id, listRes.roots[0].ref_id);

      const includeFeedbackRes = await listRootCausesStep.run({ include_feedback: true, limit: 20 }, ctx);
      assert.equal(includeFeedbackRes.count, 2);
    });
  });
}
