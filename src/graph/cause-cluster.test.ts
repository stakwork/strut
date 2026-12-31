/**
 * Epistemic Graph Wave 3 tests — Cross-project and cross-domain Root Cause
 * clustering: deterministic systemic pattern detection, `PARENT_OF` hierarchy
 * bridging without mutating individual `ABOUT` targets, dynamic `PARENT_OF* ->
 * CAUSED` impact aggregation, sealed-boundary and cycle prevention, clean
 * `revertCauseRun` Undo without harming underlying Root Causes, and
 * `knowledge/cluster-causes` / `knowledge/list-cause-clusters` lib steps —
 * on BOTH LadybugDB and Neo4j.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type { StepContext } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import clusterCausesStep from "../steps/lib/knowledge/cluster-causes.js";
import listCauseClustersStep from "../steps/lib/knowledge/list-cause-clusters.js";
import type { GraphBackend } from "./backend.js";
import {
  CLUSTER_CAUSE_TYPE,
  CauseError,
  clusterCauseIdentityKey,
  computeCausePatternSimilarity,
  detectSystemicCauseClusters,
  extractRootCauseScope,
  linkRootCausesToCluster,
  listCauseClusters,
  readCauseCluster,
  revertCauseRun,
  runCauseClusteringPass,
  tokenizeCausePattern,
  wouldCreateCauseCycle,
} from "./cause-cluster.js";
import {
  listDeduplicatedRootCauses,
  upsertDeduplicatedCauseChain,
  type RootCauseFrequencySummary,
} from "./cause-dedup.js";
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

describe("cause-cluster pure pattern detection & scope extraction", () => {
  it("computes deterministic cluster identity_keys normalized across case and punctuation", () => {
    const k1 = clusterCauseIdentityKey("Systemic pattern: missing pre-read check");
    const k2 = clusterCauseIdentityKey("  systemic   pattern: missing pre-read check.  ");
    const k3 = clusterCauseIdentityKey("Systemic pattern: hardcoded timezone assumption");
    assert.equal(k1, k2);
    assert.notEqual(k1, k3);
    assert.match(k1, /^cluster[0-9a-f]{24}$/);
  });

  it("extracts neutral target and project/domain keys from target_ref and about", () => {
    assert.deepEqual(
      extractRootCauseScope({ target_ref: "workflow:peel/sync", root_kind: "workflow", about: [] }),
      { target_key: "workflow:peel/sync", domain_key: "peel" },
    );
    assert.deepEqual(
      extractRootCauseScope({ target_ref: "Concept:Code Change", root_kind: "concept", about: [] }),
      { target_key: "concept:code change", domain_key: "concept:code change" },
    );
    assert.deepEqual(
      extractRootCauseScope({ target_ref: "stakwork/strut", root_kind: "tool", about: [] }),
      { target_key: "stakwork/strut", domain_key: "stakwork" },
    );
  });

  it("detects recurring cross-target systemic patterns while ignoring single-target and unrelated causes", () => {
    const makeRoot = (
      id: string,
      name: string,
      targetRef: string,
      rootKind: "concept" | "workflow" | "tool",
      causedCount: number,
    ): RootCauseFrequencySummary => ({
      ref_id: id,
      identity_key: `root${id}`,
      name,
      root_kind: rootKind,
      target_ref: targetRef,
      caused_count: causedCount,
      distinct_target_count: causedCount,
      symptom_count: 1,
      chain_depth: 1,
      run_ids: ["diag-1"],
      about: [],
      symptoms: [],
    });

    const roots: RootCauseFrequencySummary[] = [
      makeRoot("r1", "Hardcoded timezone assumption breaks scheduled sync", "workflow:peel/sync", "workflow", 3),
      makeRoot("r2", "Hardcoded timezone assumption in billing report cutoff", "Concept:Billing Reports", "concept", 2),
      makeRoot("r3", "Missing pre-read check before editing config", "Concept:Code Change", "concept", 4),
      makeRoot("r4", "Missing pre-read check before applying migration", "workflow:stakwork/deploy", "workflow", 2),
      makeRoot("r5", "Font metrics overflow on landscape table export", "tool:pdf-export", "tool", 5),
    ];

    assert.ok(tokenizeCausePattern("Hardcoded timezone assumptions").includes("timezone"));
    const sim = computeCausePatternSimilarity(roots[0]!, roots[1]!);
    assert.ok(sim.score >= 0.35);
    assert.ok(sim.shared_tokens.includes("timezone"));

    const clusters = detectSystemicCauseClusters(roots);
    assert.equal(clusters.length, 2, "detects both recurring cross-target systemic patterns");
    assert.equal(clusters[0]!.total_caused_count, 6, "pre-read cluster ranked first (4 + 2)");
    assert.deepEqual(clusters[0]!.distinct_target_refs, ["concept:code change", "workflow:stakwork/deploy"]);
    assert.equal(clusters[1]!.total_caused_count, 5, "timezone cluster ranked second (3 + 2)");
    assert.deepEqual(clusters[1]!.distinct_target_refs, ["concept:billing reports", "workflow:peel/sync"]);

    // Single-target causes should not form a cross-target cluster by default.
    const sameTargetOnly = detectSystemicCauseClusters([
      makeRoot("s1", "Missing pre-read check in alpha", "Concept:Code Change", "concept", 2),
      makeRoot("s2", "Missing pre-read check in beta", "Concept:Code Change", "concept", 2),
    ]);
    assert.equal(sameTargetOnly.length, 0);
  });
});

for (const tb of testBackends()) {
  describe(`cause-cluster (${tb.name})`, { skip: tb.skip }, () => {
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
        "upsert",
        nsOpts,
      );
      const ev = await b.nodes.write(
        {
          type: EVIDENCE_TYPE,
          data: {
            id: opts.evId,
            name: `evidence ${opts.evId}`,
            evidence_status: "collected",
            evidence_mode: "observed",
            content: `refuted: ${opts.claimText}`,
            observed_at: 1798500100,
          },
        },
        "upsert",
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

    async function seedError(key: string, msg: string, sealed = false) {
      return b.nodes.write(
        {
          type: ERROR_TYPE,
          data: {
            error_key: key,
            title: msg,
            error_kind: "workflow",
            error_place: "test",
            error_message: msg,
            first_seen_at: 1798500000,
            last_seen_at: 1798500200,
            seen_count: 1,
          },
        },
        "upsert",
        sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined,
      );
    }

    it("clusters cross-project Root Causes via PARENT_OF without mutating ABOUT, computes dynamic CAUSED impact, and reverts cleanly", async () => {
      // Seed distinct target artifacts across projects/domains.
      const conceptCodeChange = await b.nodes.write({
        type: CONCEPT_TYPE,
        data: { name: "Code Change", description: "How code changes work" },
      });
      const conceptBilling = await b.nodes.write({
        type: CONCEPT_TYPE,
        data: { name: "Billing Reports", description: "Daily billing cutoffs" },
      });

      const ev1 = await seedRefutedEvidence({
        claimId: "c1".repeat(16),
        claimText: "Peel sync runs on UTC boundary",
        evId: evidenceId("cluster-ev-1"),
      });
      const ev2 = await seedRefutedEvidence({
        claimId: "c2".repeat(16),
        claimText: "Billing report totals match UTC day",
        evId: evidenceId("cluster-ev-2"),
      });
      const err1 = await seedError("err-preread-code", "Edited file without reading existing config");
      const err2 = await seedError("err-preread-deploy", "Applied migration without pre-read check");
      const err3 = await seedError("err-pdf-font", "PDF font overflow on table");

      // Seed Root Causes across multiple projects/domains (from earlier diagnosis runs).
      const tzPeel = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-tz-peel",
        root: {
          name: "Hardcoded timezone assumption breaks scheduled sync",
          root_kind: "workflow",
          target_ref: "workflow:peel/sync",
          cause_type: "workflow_bug",
        },
        symptom: { name: "Scheduled sync skipped midnight window" },
        caused: [{ ref_id: ev1.ev.ref_id }],
        at: 1798501000,
      });

      const tzBilling = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-tz-billing",
        root: {
          name: "Hardcoded timezone assumption in billing report cutoff",
          root_kind: "concept",
          target_ref: "Concept:Billing Reports",
          target_node_ref_id: conceptBilling.ref_id,
          cause_type: "concept_issue",
        },
        symptom: { name: "Billing report missed late-night invoices" },
        caused: [{ ref_id: ev2.ev.ref_id }],
        at: 1798502000,
      });

      const preReadCode = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-preread-1",
        root: {
          name: "Missing pre-read check before editing config",
          root_kind: "concept",
          target_ref: "Concept:Code Change",
          target_node_ref_id: conceptCodeChange.ref_id,
          cause_type: "concept_issue",
        },
        symptom: { name: "Config edit overwrote existing keys" },
        caused: [{ ref_id: err1.ref_id }],
        at: 1798503000,
      });

      const preReadDeploy = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-preread-2",
        root: {
          name: "Missing pre-read check before applying migration",
          root_kind: "workflow",
          target_ref: "workflow:stakwork/deploy",
          cause_type: "workflow_bug",
        },
        symptom: { name: "Migration re-ran against drifted schema" },
        caused: [{ ref_id: err2.ref_id }],
        at: 1798504000,
      });

      const unrelated = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-pdf",
        root: {
          name: "Font metrics overflow on landscape table export",
          root_kind: "tool",
          target_ref: "tool:pdf-export",
          cause_type: "tool_gap",
        },
        symptom: { name: "Table clipped past right margin" },
        caused: [{ ref_id: err3.ref_id }],
        at: 1798505000,
      });

      // 1. Dry-run previews systemic clusters without writing anything.
      const dry = await runCauseClusteringPass(b, {
        diagnosis_run_id: "cluster-dry-1",
        dry_run: true,
      });
      assert.equal(dry.dry_run, true);
      assert.equal(dry.inspected_roots, 5);
      assert.equal(dry.candidates.length, 2);
      assert.equal(dry.linked.length, 0);
      assert.equal((await listCauseClusters(b)).length, 0);

      // 2. Live clustering pass creates two higher-level cluster Cause nodes via PARENT_OF.
      const pass1 = await runCauseClusteringPass(b, {
        diagnosis_run_id: "cluster-run-1",
      });
      assert.equal(pass1.dry_run, false);
      assert.equal(pass1.new_causes_created, 2);
      assert.equal(pass1.edges_created, 4);
      assert.equal(pass1.linked.length, 2);

      // 3. Re-running the pass is idempotent (0 new Causes, 0 new PARENT_OF edges).
      const pass2 = await runCauseClusteringPass(b, {
        diagnosis_run_id: "cluster-run-2",
      });
      assert.equal(pass2.new_causes_created, 0);
      assert.equal(pass2.edges_created, 0);

      // 4. Individual Root Causes retain their own ABOUT targets and listDeduplicatedRootCauses excludes cluster nodes.
      const rootsAfter = await listDeduplicatedRootCauses(b);
      assert.equal(rootsAfter.length, 5, "cluster taxonomy nodes do not pollute fixable Root Causes");
      const billingRoot = rootsAfter.find((r) => r.ref_id === tzBilling.root.ref_id)!;
      assert.equal(billingRoot.root_kind, "concept");
      assert.equal(billingRoot.about.length, 1);
      assert.equal(billingRoot.about[0]!.ref_id, conceptBilling.ref_id);
      const codeRoot = rootsAfter.find((r) => r.ref_id === preReadCode.root.ref_id)!;
      assert.equal(codeRoot.about[0]!.ref_id, conceptCodeChange.ref_id);

      // 5. Dynamic cross-project impact counts traverse PARENT_OF* -> CAUSED at query time.
      const clusters = await listCauseClusters(b);
      assert.equal(clusters.length, 2);
      for (const cl of clusters) {
        assert.equal(cl.cause_type, CLUSTER_CAUSE_TYPE);
        assert.equal(cl.member_count, 2);
        assert.equal(cl.caused_count, 2);
        assert.equal(cl.distinct_target_count, 2);
        assert.equal(cl.distinct_target_refs.length, 2);
        assert.deepEqual(cl.root_kinds, ["concept", "workflow"]);
      }

      // Add a new CAUSED edge to one member Root Cause -> cluster impact rises dynamically to 3!
      const errExtra = await seedError("err-preread-extra", "Second config overwrite without pre-read");
      await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-preread-3",
        root: {
          name: "Missing pre-read check before editing config",
          root_kind: "concept",
          target_ref: "Concept:Code Change",
          target_node_ref_id: conceptCodeChange.ref_id,
          cause_type: "concept_issue",
        },
        symptom: { name: "Second config overwrite" },
        caused: [{ ref_id: errExtra.ref_id }],
        at: 1798506000,
      });

      const clustersUpdated = await listCauseClusters(b);
      assert.equal(clustersUpdated[0]!.caused_count, 3, "pre-read cluster impact updates dynamically without stale counters");
      assert.equal(clustersUpdated[0]!.first_seen_at, 1798503000);
      assert.equal(clustersUpdated[0]!.last_seen_at, 1798506000);
      assert.ok(clustersUpdated[0]!.members.some((m) => m.ref_id === preReadCode.root.ref_id));
      assert.ok(clustersUpdated[0]!.members.some((m) => m.ref_id === preReadDeploy.root.ref_id));

      // Verify readCauseCluster by identity_key works and returns the full PARENT_OF tree.
      const inspected = await readCauseCluster(b, clustersUpdated[0]!.identity_key);
      assert.ok(inspected);
      assert.equal(inspected.summary.caused_count, 3);
      assert.equal(inspected.tree.children.length, 2);
      assert.equal(inspected.tree.about.length, 0, "cluster node itself carries no ABOUT target");
      assert.ok(!inspected.tree.children.some((c) => c.ref_id === unrelated.root.ref_id));

      // 6. revertCauseRun(b, "cluster-run-1") cleanly undoes clustering WITHOUT harming underlying Root Causes!
      const reverted = await revertCauseRun(b, "cluster-run-1");
      assert.equal(reverted.deleted_causes.length, 2, "both cluster Cause nodes removed");
      assert.equal(reverted.deleted_edges, 4, "all 4 cluster PARENT_OF edges removed");

      assert.equal((await listCauseClusters(b)).length, 0, "zero clusters remain after revert");
      const rootsPostRevert = await listDeduplicatedRootCauses(b);
      assert.equal(rootsPostRevert.length, 5, "all 5 underlying Root Causes remain intact");
      const postRevertCode = rootsPostRevert.find((r) => r.ref_id === preReadCode.root.ref_id)!;
      assert.equal(postRevertCode.caused_count, 2, "underlying Root Cause CAUSED provenance intact");
      assert.equal(postRevertCode.about[0]!.ref_id, conceptCodeChange.ref_id, "underlying ABOUT edge intact");
      const postRevertTz = rootsPostRevert.find((r) => r.ref_id === tzPeel.root.ref_id)!;
      assert.equal(postRevertTz.caused_count, 1);
    });

    it("prevents PARENT_OF cycles, refuses sealed nodes, rejects root_kind on clusters, and enforces safety cap", async () => {
      const err1 = await seedError("err-cycle-1", "Error A");
      const err2 = await seedError("err-cycle-2", "Error B");

      const r1 = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-c1",
        root: { name: "Missing retry backoff in worker", root_kind: "workflow", target_ref: "workflow:a/worker" },
        caused: [{ ref_id: err1.ref_id }],
      });
      const r2 = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-c2",
        root: { name: "Missing retry backoff in indexer", root_kind: "tool", target_ref: "tool:b/indexer" },
        caused: [{ ref_id: err2.ref_id }],
      });

      // Seed a sealed Cause node directly in namespace = "sealed".
      const sealedCause = await b.nodes.write(
        {
          type: CAUSE_TYPE,
          data: {
            identity_key: "sealedcausetest0001",
            name: "Sealed eval cause",
            root_kind: "prompt",
            target_ref: "eval:sealed",
          },
        },
        "upsert",
        { namespace: SEALED_CLAIMS_NAMESPACE },
      );

      // 1. Refuses linking a sealed Cause node (zero partial writes).
      await assert.rejects(
        () =>
          linkRootCausesToCluster(b, {
            diagnosis_run_id: "cluster-sealed-1",
            cluster: { name: "Should not be created" },
            member_ref_ids: [r1.root.ref_id, sealedCause.ref_id],
          }),
        (err: unknown) => err instanceof CauseError && err.code === "SEALED_BOUNDARY",
      );
      assert.equal((await listCauseClusters(b)).length, 0, "failed sealed cluster writes zero nodes");

      // 2. Refuses smuggling root_kind or target_ref onto a cluster node.
      await assert.rejects(
        () =>
          linkRootCausesToCluster(b, {
            diagnosis_run_id: "cluster-invalid-1",
            cluster: { name: "Bad cluster", root_kind: "concept" } as unknown as { name: string },
            member_ref_ids: [r1.root.ref_id],
          }),
        (err: unknown) => err instanceof CauseError && err.code === "INVALID",
      );

      // 3. Multi-level cluster hierarchy + cycle prevention (self-loop and 2-hop cycle).
      const subCluster = await linkRootCausesToCluster(b, {
        diagnosis_run_id: "cluster-hier-1",
        cluster: { name: "Retry backoff gaps" },
        member_ref_ids: [r1.root.ref_id, r2.root.ref_id],
      });
      const topCluster = await linkRootCausesToCluster(b, {
        diagnosis_run_id: "cluster-hier-2",
        cluster: { name: "Resilience and fault tolerance gaps" },
        member_ref_ids: [subCluster.cluster.ref_id],
      });

      // Self-loop refused.
      assert.equal(await wouldCreateCauseCycle(b, subCluster.cluster.ref_id, subCluster.cluster.ref_id), true);
      await assert.rejects(
        () =>
          linkRootCausesToCluster(b, {
            diagnosis_run_id: "cluster-cycle-self",
            cluster: { identity_key: subCluster.cluster.identity_key, name: "Retry backoff gaps" },
            member_ref_ids: [subCluster.cluster.ref_id],
          }),
        (err: unknown) => err instanceof CauseError && err.code === "REFUSED" && err.message.includes("cycle"),
      );

      // 2-hop cycle refused: topCluster -> subCluster exists, so subCluster -> topCluster must be refused!
      assert.equal(await wouldCreateCauseCycle(b, subCluster.cluster.ref_id, topCluster.cluster.ref_id), true);
      await assert.rejects(
        () =>
          linkRootCausesToCluster(b, {
            diagnosis_run_id: "cluster-cycle-2hop",
            cluster: { identity_key: subCluster.cluster.identity_key, name: "Retry backoff gaps" },
            member_ref_ids: [topCluster.cluster.ref_id],
          }),
        (err: unknown) => err instanceof CauseError && err.code === "REFUSED" && err.message.includes("cycle"),
      );

      // Dynamic aggregation through 2-level cluster hierarchy counts both leaf CAUSED edges.
      const topRead = await readCauseCluster(b, topCluster.cluster.ref_id);
      assert.ok(topRead);
      assert.equal(topRead.summary.caused_count, 2);
      assert.equal(topRead.summary.member_count, 2);

      // 4. Safety cap enforcement.
      await assert.rejects(
        () =>
          linkRootCausesToCluster(b, {
            diagnosis_run_id: "cluster-hier-1",
            cluster: { name: "Over-cap cluster" },
            member_ref_ids: [r1.root.ref_id],
            max_new_causes_per_run: 1,
          }),
        (err: unknown) => err instanceof CauseError && err.code === "REFUSED" && err.message.includes("safety cap"),
      );
    });

    it("exposes knowledge/cluster-causes and knowledge/list-cause-clusters lib steps", async () => {
      const errA = await seedError("err-step-a", "Missing auth scope validation in API");
      const errB = await seedError("err-step-b", "Missing auth scope validation in worker");

      const rA = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-step-1",
        root: { name: "Missing auth scope validation before call", root_kind: "workflow", target_ref: "workflow:alpha/api" },
        caused: [{ ref_id: errA.ref_id }],
      });
      const rB = await upsertDeduplicatedCauseChain(b, {
        diagnosis_run_id: "diag-step-2",
        root: { name: "Missing auth scope validation in background job", root_kind: "tool", target_ref: "tool:beta/worker" },
        caused: [{ ref_id: errB.ref_id }],
      });

      const fakeCtx = {
        runId: "step-cluster-run-1",
        services: {
          graph: b,
          knowledge: { tree: true },
        },
      } as unknown as StepContext<StrutCapabilities>;

      const autoRes = (await clusterCausesStep.run(
        {
          min_members: 2,
          min_distinct_targets: 2,
          min_similarity: 0.35,
          min_shared_tokens: 2,
          limit: 100,
          dry_run: false,
          max_new_causes_per_run: 20,
          on_cap: "stop",
        },
        fakeCtx,
      )) as { new_causes_created: number; linked: Array<{ cluster: { ref_id: string; identity_key: string } }> };

      assert.equal(autoRes.new_causes_created, 1);
      assert.equal(autoRes.linked.length, 1);

      const listRes = (await listCauseClustersStep.run({ limit: 50 }, fakeCtx)) as {
        count: number;
        clusters: Array<{ ref_id: string; caused_count: number; member_count: number }>;
      };
      assert.equal(listRes.count, 1);
      assert.equal(listRes.clusters[0]!.caused_count, 2);
      assert.equal(listRes.clusters[0]!.member_count, 2);

      // Inspect single cluster via identity_key.
      const singleRes = (await listCauseClustersStep.run(
        { cluster: autoRes.linked[0]!.cluster.identity_key, limit: 50 },
        fakeCtx,
      )) as { found: boolean; summary: { caused_count: number } };
      assert.equal(singleRes.found, true);
      assert.equal(singleRes.summary.caused_count, 2);

      // Explicit cluster mode via step.
      const explicitRes = (await clusterCausesStep.run(
        {
          diagnosis_run_id: "step-cluster-explicit-1",
          cluster: { name: "Org-wide auth hygiene" },
          member_ref_ids: [rA.root.ref_id, rB.root.ref_id],
          min_members: 2,
          min_distinct_targets: 2,
          min_similarity: 0.35,
          min_shared_tokens: 2,
          limit: 100,
          dry_run: false,
          max_new_causes_per_run: 20,
          on_cap: "stop",
        },
        fakeCtx,
      )) as { cluster: { created: boolean; name: string } };
      assert.equal(explicitRes.cluster.created, true);
      assert.equal(explicitRes.cluster.name, "Org-wide auth hygiene");
    });
  });
}
