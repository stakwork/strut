/**
 * Tests for opt-in Glimmer dynamic prompt & toolset assembly (`src/glimmer-context.ts`)
 * and its opt-in wiring in the `agent` core step (`glimmerDynamicContext: true`, default `false`).
 *
 * Covers:
 *  - Default-off preservation (zero graph reads, static prompt & tools untouched)
 *  - Verified & fresh Concept + tool selection from a target Concept subtree
 *  - Stale evidence, refuted claims, and open Error exclusion + clean static fallback
 *  - Pinned core Concepts & tools never silently dropped when stale/unverified
 *  - Strict `namespace = "sealed"` exclusion (sealed Claims, sealed Concepts, sealed backend)
 *  - Agent core step integration (default-off vs opt-in dynamic prompt, accessed nodes, tool narrowing)
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { z } from "zod";
import { accessedNodesOf, defineStep, messagesOf, type StepContext, type StepRegistry } from "./core.js";
import {
  aggregateCoverageStatus,
  assembleGlimmerContext,
  evaluateSubjectCoverage,
  scoreTaskRelevance,
} from "./glimmer-context.js";
import type { GraphBackend } from "./graph/backend.js";
import {
  CLAIM_EDGES,
  CLAIM_TYPE,
  CHECK_TYPE,
  EVIDENCE_TYPE,
  SEALED_CLAIMS_NAMESPACE,
  newEpistemicId,
  type SubjectLedgerRow,
} from "./graph/claims.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { readConceptVersion } from "./graph/concept-version.js";
import { CONCEPT_TYPE, ERROR_TYPE } from "./graph/seed-types.js";
import { seedConceptSchema, testBackends } from "./graph/test-util.js";
import agentStep from "./steps/core/agent.js";

const DAY_MS = 86_400_000;
const NOW_MS = Date.UTC(2026, 11, 30, 12, 0, 0);

describe("glimmer-context pure helpers", () => {
  it("aggregates coverage status with epistemic/coverage precedence", () => {
    assert.equal(aggregateCoverageStatus([]), "unknown");
    assert.equal(aggregateCoverageStatus(["unknown"]), "unknown");
    assert.equal(aggregateCoverageStatus(["supported", "unknown"]), "supported");
    assert.equal(aggregateCoverageStatus(["supported", "stale"]), "stale");
    assert.equal(aggregateCoverageStatus(["supported", "stale", "refuted"]), "refuted");
  });

  it("evaluates freshness expiry and open errors compatibly with epistemic/coverage", () => {
    const freshRow = {
      claim: { id: "c1", claim_text: "holds", created_at: NOW_MS - 1000 } as any,
      checks: [{ id: "k1", freshness_days: 7 } as any],
      status: {
        status: "supported",
        assertedOnly: false,
        unverified: 0,
        openSlot: false,
        slots: [],
        latest: { id: "e1", observed_at: NOW_MS - 2 * DAY_MS } as any,
      },
      count: { passed: 1, judged: 1, low: 0.025 },
      evidence: [],
    } satisfies SubjectLedgerRow;

    const fresh = evaluateSubjectCoverage([freshRow], { freshnessDays: 7, nowMs: NOW_MS, openErrorCount: 0 });
    assert.equal(fresh.status, "supported");
    assert.equal(fresh.trustworthy, true);
    assert.equal(fresh.staleReason, null);

    // Same claim, but with an open error => not trustworthy.
    const withError = evaluateSubjectCoverage([freshRow], { freshnessDays: 7, nowMs: NOW_MS, openErrorCount: 1 });
    assert.equal(withError.status, "supported");
    assert.equal(withError.trustworthy, false);

    // Expired evidence (10 days old vs 7-day threshold) => downgraded to stale.
    const expiredRow: SubjectLedgerRow = {
      ...freshRow,
      status: {
        ...freshRow.status,
        latest: { id: "e2", observed_at: NOW_MS - 10 * DAY_MS } as any,
      },
    };
    const expired = evaluateSubjectCoverage([expiredRow], { freshnessDays: 7, nowMs: NOW_MS, openErrorCount: 0 });
    assert.equal(expired.status, "stale");
    assert.equal(expired.trustworthy, false);
    assert.match(expired.staleReason ?? "", /Last verified 10d ago/);
  });

  it("scores lexical task relevance deterministically", () => {
    const high = scoreTaskRelevance("deploy invoice scanner workflow", "Invoice scanner deployment guide");
    const low = scoreTaskRelevance("deploy invoice scanner workflow", "Audio transcription microphone settings");
    assert.ok(high > low);
    assert.equal(scoreTaskRelevance("", "anything"), 0);
  });

  it("returns static defaults untouched with zero graph reads when enabled is false or omitted", async () => {
    let touched = false;
    const fakeGraph = new Proxy(
      {},
      {
        get() {
          touched = true;
          throw new Error("graph must not be accessed when glimmerDynamicContext is off");
        },
      },
    ) as unknown as GraphBackend;

    const res = await assembleGlimmerContext({
      task: "Fix billing bug",
      graph: fakeGraph,
      staticTools: ["graph/graph-get", "meta/run-workflow"],
    });

    assert.equal(touched, false);
    assert.equal(res.enabled, false);
    assert.equal(res.promptSection, "");
    assert.deepEqual(res.tools, ["graph/graph-get", "meta/run-workflow"]);
    assert.equal(res.concepts.fallbackUsed, false);
    assert.equal(res.toolset.fallbackUsed, false);
    assert.equal(res.sealedExcluded, true);
  });
});

for (const tb of testBackends()) {
  describe(`glimmer-context graph integration (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;

    before(async () => {
      b = await tb.open();
      if (b.kind === "neo4j") {
        await tb.wipe(b);
        await seedStrutDomain(b.bolt);
      }
      await seedConceptSchema(b);
    });

    beforeEach(async () => {
      await tb.clear(b);
      await seedConceptSchema(b);
    });

    after(async () => {
      await tb.close(b);
    });

    async function seedConcept(name: string, docs: string, opts: { description?: string; sealed?: boolean } = {}) {
      const nsOpts = opts.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined;
      const node = await b.nodes.write(
        {
          type: CONCEPT_TYPE,
          data: {
            name,
            description: opts.description ?? `Guide for ${name}`,
            docs,
          },
        },
        "create",
        nsOpts,
      );
      return { ref_id: node.ref_id, name };
    }

    async function seedStepNode(stepType: string, hash = `step-hash-${stepType}`) {
      const step = await b.nodes.write(
        {
          type: "StrutStep",
          data: {
            step_type: stepType,
            name: stepType,
            active_version: hash,
          },
        },
        "create",
      );
      const ver = await b.nodes.write(
        {
          type: "StrutStepVersion",
          data: {
            step_type: stepType,
            version_label: "v1",
            name: `${stepType}@v1`,
            content_hash: hash,
            published_at: NOW_MS - DAY_MS,
          },
        },
        "create",
      );
      await b.edges.write({ edge: "ACTIVE_VERSION", source_ref_id: step.ref_id, target_ref_id: ver.ref_id });
      await b.edges.write({ edge: "VERSION_OF", source_ref_id: ver.ref_id, target_ref_id: step.ref_id });
      return { stepRef: step.ref_id, verRef: ver.ref_id, hash };
    }

    let runSeq = 0;
    async function seedClaimVerdict(opts: {
      targetRef: string;
      aboutRef: string;
      strength: 1 | -1;
      observedAt: number;
      freshnessDays?: number;
      sealed?: boolean;
      claimText?: string;
      conceptRef?: string;
    }) {
      const nsOpts = opts.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined;
      const edgeNs = opts.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {};
      const claimId = newEpistemicId();
      const checkId = newEpistemicId();
      const evId = newEpistemicId();
      const runId = `run-${++runSeq}`;

      const claim = await b.nodes.write(
        {
          type: CLAIM_TYPE,
          data: {
            id: claimId,
            name: opts.claimText ?? "Behavior holds",
            claim_text: opts.claimText ?? "Behavior holds",
            belief_valid_from: Math.floor((opts.observedAt - 60_000) / 1000),
          },
        },
        "create",
        nsOpts,
      );
      await b.edges.write({ edge: CLAIM_EDGES.ABOUT, source_ref_id: claim.ref_id, target_ref_id: opts.targetRef, ...edgeNs });

      const check = await b.nodes.write(
        {
          type: CHECK_TYPE,
          data: {
            id: checkId,
            name: "deterministic-check",
            step_type: "exec",
            policy: "always",
            run_when: "run",
            ...(opts.freshnessDays ? { freshness_days: opts.freshnessDays } : {}),
          },
        },
        "create",
        nsOpts,
      );
      await b.edges.write({ edge: CLAIM_EDGES.TESTS, source_ref_id: check.ref_id, target_ref_id: claim.ref_id, ...edgeNs });

      const runNode = await b.nodes.write(
        {
          type: "StrutRun",
          data: {
            run_id: runId,
            name: runId,
            workflow_name: "verify-wf",
            run_status: "success",
            started_at: opts.observedAt - 1000,
          },
        },
        "create",
      );

      const ev = await b.nodes.write(
        {
          type: EVIDENCE_TYPE,
          data: {
            id: evId,
            name: opts.strength > 0 ? "passed" : "failed",
            content: opts.strength > 0 ? "Verified OK" : "Check failed",
            evidence_status: "collected",
            evidence_mode: "observed",
            observed_at: opts.observedAt,
          },
        },
        "create",
        nsOpts,
      );
      await b.edges.write({
        edge: CLAIM_EDGES.EVIDENCED_BY,
        source_ref_id: claim.ref_id,
        target_ref_id: ev.ref_id,
        properties: { strength: opts.strength },
        ...edgeNs,
      });
      await b.edges.write({ edge: CLAIM_EDGES.PRODUCED_BY, source_ref_id: ev.ref_id, target_ref_id: check.ref_id, ...edgeNs });
      await b.edges.write({ edge: CLAIM_EDGES.ABOUT, source_ref_id: ev.ref_id, target_ref_id: opts.aboutRef, ...edgeNs });

      const conceptVer = opts.conceptRef ? await readConceptVersion(b, opts.conceptRef) : null;
      const sourceCtx = conceptVer
        ? JSON.stringify({ path: "concept:check", version: conceptVer })
        : JSON.stringify({ path: "step:check" });
      await b.edges.write({
        edge: CLAIM_EDGES.HAS_SOURCE,
        source_ref_id: ev.ref_id,
        target_ref_id: runNode.ref_id,
        properties: { context: sourceCtx },
        ...edgeNs,
      });
    }

    const sampleRegistry: StepRegistry = {
      "billing/read-invoice": defineStep({
        type: "billing/read-invoice",
        description: "Read invoice totals and line items",
        input: z.object({ id: z.string() }),
        output: z.any(),
        async run() {
          return { ok: true };
        },
      }),
      "billing/stale-tool": defineStep({
        type: "billing/stale-tool",
        description: "Legacy invoice exporter with stale verification",
        input: z.object({}),
        output: z.any(),
        async run() {
          return { ok: true };
        },
      }),
      "billing/broken-tool": defineStep({
        type: "billing/broken-tool",
        description: "Invoice tool with refuted claim",
        input: z.object({}),
        output: z.any(),
        async run() {
          return { ok: true };
        },
      }),
      "billing/errored-tool": defineStep({
        type: "billing/errored-tool",
        description: "Payout tool with open runtime error",
        input: z.object({}),
        output: z.any(),
        async run() {
          return { ok: true };
        },
      }),
      "graph/graph-get": defineStep({
        type: "graph/graph-get",
        description: "Read one node from the knowledge graph",
        input: z.object({ name: z.string() }),
        output: z.any(),
        async run() {
          return { ok: true };
        },
      }),
    };

    it("selects verified, fresh Concepts and tools while excluding stale, refuted, and open-error candidates", async () => {
      const root = await seedConcept("Billing", "Root billing guide");
      const freshChild = await seedConcept("Invoice Checks", "Use billing/read-invoice to verify invoice totals before sending.");
      const staleChild = await seedConcept("Old Tax Rules", "Outdated tax guidance from last year.");
      const refutedChild = await seedConcept("Broken Refund Flow", "Incorrect refund instructions.");

      for (const child of [freshChild, staleChild, refutedChild]) {
        await b.edges.write({ edge: "PARENT_OF", source_ref_id: root.ref_id, target_ref_id: child.ref_id });
      }

      // Fresh supported evidence on Invoice Checks (1 day ago)
      await seedClaimVerdict({ targetRef: freshChild.ref_id, aboutRef: freshChild.ref_id, conceptRef: freshChild.ref_id, strength: 1, observedAt: NOW_MS - 1 * DAY_MS });
      // Stale evidence on Old Tax Rules (14 days ago > 7d threshold)
      await seedClaimVerdict({ targetRef: staleChild.ref_id, aboutRef: staleChild.ref_id, conceptRef: staleChild.ref_id, strength: 1, observedAt: NOW_MS - 14 * DAY_MS });
      // Refuted evidence on Broken Refund Flow
      await seedClaimVerdict({ targetRef: refutedChild.ref_id, aboutRef: refutedChild.ref_id, conceptRef: refutedChild.ref_id, strength: -1, observedAt: NOW_MS - 1 * DAY_MS });

      // Tools: one verified & fresh, one stale, one refuted, one verified+open Error, one unverified (pinned)
      const goodStep = await seedStepNode("billing/read-invoice");
      const staleStep = await seedStepNode("billing/stale-tool");
      const brokenStep = await seedStepNode("billing/broken-tool");
      const erroredStep = await seedStepNode("billing/errored-tool");

      await seedClaimVerdict({ targetRef: goodStep.stepRef, aboutRef: goodStep.verRef, strength: 1, observedAt: NOW_MS - 1 * DAY_MS });
      await seedClaimVerdict({ targetRef: staleStep.stepRef, aboutRef: staleStep.verRef, strength: 1, observedAt: NOW_MS - 20 * DAY_MS });
      await seedClaimVerdict({ targetRef: brokenStep.stepRef, aboutRef: brokenStep.verRef, strength: -1, observedAt: NOW_MS - 1 * DAY_MS });
      await seedClaimVerdict({ targetRef: erroredStep.stepRef, aboutRef: erroredStep.verRef, strength: 1, observedAt: NOW_MS - 1 * DAY_MS });
      await b.nodes.write(
        {
          type: ERROR_TYPE,
          data: {
            error_key: "err-payout-1",
            name: "Payout failure",
            title: "Payout failure",
            error_kind: "run",
            error_place: "payouts",
            step_type: "billing/errored-tool",
            error_message: "Timeout calling payouts API",
            first_seen_at: NOW_MS - 3600_000,
            last_seen_at: NOW_MS - 1800_000,
            seen_count: 2,
          },
        },
        "create",
      );

      const result = await assembleGlimmerContext({
        task: "Verify invoice totals before sending",
        graph: b,
        registry: sampleRegistry,
        staticTools: ["billing/read-invoice", "billing/stale-tool", "billing/broken-tool", "billing/errored-tool", "graph/graph-get"],
        options: {
          enabled: true,
          concept: "Billing",
          freshnessDays: 7,
          nowMs: NOW_MS,
          alwaysIncludeTools: ["graph/graph-get"],
        },
      });

      assert.equal(result.enabled, true);
      assert.equal(result.sealedExcluded, true);
      assert.equal(result.concepts.fallbackUsed, false);
      assert.deepEqual(
        result.concepts.selected.map((c) => c.name),
        ["Invoice Checks"],
      );
      assert.match(result.promptSection, /Invoice Checks/);
      assert.doesNotMatch(result.promptSection, /Old Tax Rules|Broken Refund Flow/);
      assert.equal(result.accessed.length, 1);
      assert.equal(result.accessed[0]!.name, "Invoice Checks");

      const excludedByName = new Map(result.concepts.excluded.map((e) => [e.name, e.reason]));
      assert.equal(excludedByName.get("Old Tax Rules"), "stale");
      assert.equal(excludedByName.get("Broken Refund Flow"), "refuted");
      assert.equal(excludedByName.get("Billing"), "unknown");

      const excludedToolsByName = new Map(result.toolset.excluded.map((e) => [e.name, e.reason]));
      assert.equal(excludedToolsByName.get("billing/stale-tool"), "stale");
      assert.equal(excludedToolsByName.get("billing/broken-tool"), "refuted");
      assert.equal(excludedToolsByName.get("billing/errored-tool"), "open_errors");

      // Tools: narrowed to verified billing/read-invoice + pinned graph/graph-get
      assert.equal(result.toolset.fallbackUsed, false);
      assert.deepEqual(result.tools, ["billing/read-invoice", "graph/graph-get"]);
      assert.equal(result.toolset.staticCount, 5);
      assert.equal(result.toolset.dynamicCount, 2);
      assert.equal(result.stats.toolReduction, 3);
    });

    it("falls back cleanly to static defaults when all coverage is stale or missing, and preserves pinned core Concepts", async () => {
      const root = await seedConcept("CoreOps", "Core operational rules that must not be dropped.");
      const stale = await seedConcept("StaleGuide", "Very old guide");
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: root.ref_id, target_ref_id: stale.ref_id });
      await seedClaimVerdict({ targetRef: stale.ref_id, aboutRef: stale.ref_id, strength: 1, observedAt: NOW_MS - 30 * DAY_MS });

      const staticTools = ["billing/read-invoice", "graph/graph-get"];
      const resFallback = await assembleGlimmerContext({
        task: "Run operational check",
        graph: b,
        registry: sampleRegistry,
        staticTools,
        options: {
          enabled: true,
          concept: "CoreOps",
          freshnessDays: 7,
          nowMs: NOW_MS,
        },
      });

      assert.equal(resFallback.concepts.fallbackUsed, true);
      assert.equal(resFallback.concepts.fallbackReason, "no_verified_fresh_concepts");
      assert.equal(resFallback.promptSection, "");
      assert.equal(resFallback.toolset.fallbackUsed, true);
      assert.equal(resFallback.toolset.fallbackReason, "no_verified_fresh_tools");
      assert.deepEqual(resFallback.tools, staticTools);

      // With alwaysIncludeConcepts, the pinned core Concept is preserved even when unverified.
      const resPinned = await assembleGlimmerContext({
        task: "Run operational check",
        graph: b,
        registry: sampleRegistry,
        staticTools,
        options: {
          enabled: true,
          concept: "CoreOps",
          alwaysIncludeConcepts: ["CoreOps"],
          freshnessDays: 7,
          nowMs: NOW_MS,
        },
      });
      assert.equal(resPinned.concepts.fallbackUsed, false);
      assert.deepEqual(resPinned.concepts.selected.map((c) => c.name), ["CoreOps"]);
      assert.match(resPinned.promptSection, /CoreOps \[pinned\]/);
    });

    it("strictly excludes namespace = 'sealed' claims, concepts, and sealed backends", async () => {
      const root = await seedConcept("SealedCheckRoot", "Root for sealed boundary test");
      const openWithOnlySealedClaim = await seedConcept("OnlySealedClaim", "Has only a sealed claim; must NOT appear verified");
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: root.ref_id, target_ref_id: openWithOnlySealedClaim.ref_id });

      // Write a supported, fresh Claim strictly inside namespace = "sealed"
      await seedClaimVerdict({
        targetRef: openWithOnlySealedClaim.ref_id,
        aboutRef: openWithOnlySealedClaim.ref_id,
        strength: 1,
        observedAt: NOW_MS - 1 * DAY_MS,
        sealed: true,
      });

      // Also write a Concept directly in namespace = "sealed"
      await seedConcept("HiddenSealedConcept", "Secret rubric text", { sealed: true });

      // Also write a tool with ONLY a sealed supported Claim
      const sealedTool = await seedStepNode("billing/read-invoice");
      await seedClaimVerdict({
        targetRef: sealedTool.stepRef,
        aboutRef: sealedTool.verRef,
        strength: 1,
        observedAt: NOW_MS - 1 * DAY_MS,
        sealed: true,
      });

      const res = await assembleGlimmerContext({
        task: "Verify sealed boundary",
        graph: b,
        registry: sampleRegistry,
        staticTools: ["billing/read-invoice", "graph/graph-get"],
        options: {
          enabled: true,
          concept: "SealedCheckRoot",
          candidateConcepts: ["HiddenSealedConcept"],
          freshnessDays: 7,
          nowMs: NOW_MS,
        },
      });

      assert.equal(res.sealedExcluded, true);
      assert.equal(res.concepts.selected.length, 0);
      assert.equal(res.concepts.fallbackUsed, true);
      assert.doesNotMatch(res.promptSection, /OnlySealedClaim|HiddenSealedConcept|Secret rubric/);
      // Tool with only sealed claim is NOT counted as verified -> clean fallback to staticTools
      assert.equal(res.toolset.fallbackUsed, true);
      assert.deepEqual(res.tools, ["billing/read-invoice", "graph/graph-get"]);

      // A backend pointing at namespace = "sealed" is refused and falls back safely.
      const sealedBackend = { ...b, namespace: SEALED_CLAIMS_NAMESPACE } as GraphBackend;
      const sealedRes = await assembleGlimmerContext({
        task: "Anything",
        graph: sealedBackend,
        staticTools: ["graph/graph-get"],
        options: { enabled: true, concept: "SealedCheckRoot", nowMs: NOW_MS },
      });
      assert.equal(sealedRes.concepts.fallbackUsed, true);
      assert.equal(sealedRes.concepts.fallbackReason, "sealed_namespace_excluded");
      assert.deepEqual(sealedRes.tools, ["graph/graph-get"]);
    });

    it("integrates with the agent core step: default-off leaves prompt/output untouched, opt-in injects verified context", async () => {
      const root = await seedConcept("AgentOps", "Agent root");
      const verified = await seedConcept("Invoice Verification", "Always cross-check subtotal and tax with billing/read-invoice.");
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: root.ref_id, target_ref_id: verified.ref_id });
      await seedClaimVerdict({ targetRef: verified.ref_id, aboutRef: verified.ref_id, conceptRef: verified.ref_id, strength: 1, observedAt: Date.now() - 60_000 });

      const goodStep = await seedStepNode("billing/read-invoice");
      await seedClaimVerdict({ targetRef: goodStep.stepRef, aboutRef: goodStep.verRef, strength: 1, observedAt: Date.now() - 60_000 });

      const cwd = mkdtempSync(join(tmpdir(), "glimmer-agent-test-"));
      try {
        const ctx: StepContext<any> = {
          runId: "run-glimmer-test",
          path: "wf/work",
          registry: sampleRegistry,
          services: {
            graph: b,
            secrets: {
              async get(name: string) {
                return name === "OPENAI_API_KEY" ? "sk-test-dummy" : undefined;
              },
            },
          },
        } as any;

        const baseInput = {
          cwd,
          model: "openai/gpt-4o-mini",
          system: "You are a helpful agent.",
          prompt: "Check the invoice subtotal.",
          toolFilter: ["none"],
          agentTools: ["billing/read-invoice", "billing/stale-tool"],
          schema: {
            type: "object",
            required: ["ok"],
            properties: { ok: { type: "boolean" } },
          },
          reply: { ok: true },
        };

        // 1. Default OFF: no glimmerContext metadata, prompt unchanged, no accessed nodes.
        const offOut = await agentStep.run(agentStep.input.parse(baseInput), ctx);
        assert.equal((offOut as any).glimmerContext, undefined);
        assert.equal(accessedNodesOf(offOut), undefined);
        const offMsgs = messagesOf(offOut) ?? [];
        assert.equal(offMsgs[1]?.content, "Check the invoice subtotal.");

        // 2. Opt-in ON: injects verified Concept section into user prompt, narrows tools, records accessed nodes.
        const onOut = await agentStep.run(
          agentStep.input.parse({
            ...baseInput,
            glimmerDynamicContext: true,
            glimmerContext: { concept: "AgentOps", freshnessDays: 7 },
          }),
          ctx,
        );
        const meta = (onOut as any).glimmerContext;
        assert.ok(meta, "glimmerContext summary attached when opted in");
        assert.equal(meta.sealedExcluded, true);
        assert.deepEqual(meta.conceptsSelected, ["Invoice Verification"]);
        assert.deepEqual(meta.toolsSelected, ["billing/read-invoice"]);
        assert.equal(meta.stats.toolReduction, 1);

        const onMsgs = messagesOf(onOut) ?? [];
        assert.match(String(onMsgs[1]?.content), /Invoice Verification/);
        assert.match(String(onMsgs[1]?.content), /Check the invoice subtotal\./);
        const accessed = accessedNodesOf(onOut) ?? [];
        assert.deepEqual(accessed.map((a) => a.name), ["Invoice Verification"]);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  });
}
