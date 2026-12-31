/**
 * Integration tests for Milestone 6 Step 3b:
 * - Pre-run impact cost gating in `verify.ts` (`evaluateImpactGate`)
 * - Multi-evidence `evidence[]` recording (`normalizeCollectorOutput`)
 * - Restart-safe delayed check & ClaimTemplate stage scheduling via planned
 *   `Evidence` nodes and `verifier.runDueDelayedChecks()`
 * - Scheduler `onTick` hook integration
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { z } from "zod";
import { CLAIM_TEMPLATE_TYPE, delayedStageEvidenceId } from "../claim-templates.js";
import { defineStep, type RunEvent, type StepRegistry } from "../core.js";
import subflowStep from "../steps/core/subflow.js";
import { createAutomations } from "../scheduler.js";
import { MemoryRunStore } from "../store.js";
import { createVerifier } from "../verify.js";
import { FileWorkspaceStore } from "../workspace.js";
import type { GraphBackend } from "./backend.js";
import { CLAIM_EDGES, ClaimsReader, claimStatus } from "./claims.js";
import { ClaimsWriter } from "./claims-writer.js";
import { seedStrutDomain } from "./schema-seed.js";
import { testBackends } from "./test-util.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

for (const tb of testBackends()) {
  describe(`verify pass: impact cost gating, multi-evidence, and delayed check scheduling on ${tb.kind}`, { skip: tb.skip }, () => {
    async function setupEnv() {
      const dir = mkdtempSync(join(tmpdir(), "strut-verify-impact-"));
      tempDirs.push(dir);
      const backend: GraphBackend = await tb.open();
      await tb.wipe(backend);
      await seedStrutDomain(backend);
      const workspace = new FileWorkspaceStore(dir);
      const store = new MemoryRunStore();
      const writer = new ClaimsWriter(backend);
      const reader = new ClaimsReader(backend);

      // Project a workflow + active version into the graph and workspace.
      const wfName = "invoice-sync";
      const wfYaml = `name: ${wfName}\nsteps:\n  - id: s1\n    type: noop\n`;
      await workspace.publishWorkflow(wfName, "v1", wfYaml);
      const wfHash = (await workspace.getWorkflowHash(wfName))!;
      const wfNode = await backend.nodes.write({ type: "StrutWorkflow", data: { name: wfName, active_version: wfHash } }, "merge");
      const verNode = await backend.nodes.write(
        { type: "StrutWorkflowVersion", data: { name: wfName, content_hash: wfHash, published_at: Math.floor(Date.now() / 1000) } },
        "merge",
      );
      await backend.edges.write({ edge: "VERSION_OF", source_ref_id: verNode.ref_id, target_ref_id: wfNode.ref_id });

      async function recordFinishedRun(runId: string, atIso: string): Promise<void> {
        const events: RunEvent[] = [
          { ts: atIso, runId, path: wfName, type: "run.start", input: { batch: runId }, workflowHash: wfHash } as RunEvent,
          { ts: atIso, runId, path: wfName, type: "run.end", output: { ok: true } } as RunEvent,
        ];
        for (const e of events) await store.append(wfName, runId, e);
        await store.finalize(wfName, runId, {
          runId,
          workflow: wfName,
          startedAt: atIso,
          finishedAt: atIso,
          durationMs: 5,
          status: "success",
          input: { batch: runId },
          output: { ok: true },
        });
        const atSec = Math.floor(Date.parse(atIso) / 1000);
        await backend.nodes.write(
          { type: "StrutRun", data: { run_id: runId, workflow_name: wfName, run_status: "success", started_at: atSec, finished_at: atSec } },
          "merge",
        );
      }

      const cleanup = async () => {
        await tb.close(backend);
      };

      return { dir, backend, workspace, store, writer, reader, wfName, wfHash, recordFinishedRun, cleanup };
    }

    it("gates paid checks exceeding claim impact budget while allowing free checks", async () => {
      const { dir, backend, workspace, store, writer, reader, wfName, wfHash, recordFinishedRun, cleanup } = await setupEnv();
      try {
        const calls: string[] = [];

        const freeCheckStep = defineStep({
          type: "test/free-check",
          input: z.object({}).passthrough(),
          output: z.any(),
          async run() {
            calls.push("free");
            return { supports: true, content: "schema ok", evidence_kind: "literal_immediate", collection_cost_usd: 0, confidence_interval: 0 };
          },
        });
        const paidCheckStep = defineStep({
          type: "test/paid-check",
          input: z.object({}).passthrough(),
          output: z.any(),
          async run() {
            calls.push("paid");
            return { supports: true, content: "expensive judge ok", asserted: true, evidence_kind: "model_judged", collection_cost_usd: 0.05 };
          },
        });
        const registry: StepRegistry = { "test/free-check": freeCheckStep, "test/paid-check": paidCheckStep };

        // Penny error ($0.01 x 1 = $0.01 downside -> default 10% budget = $0.001).
        const { id: claimId } = await writer.addClaim({
          subjects: [{ kind: "workflow", name: wfName }],
          text: "Penny invoice formats currency",
          claim_type: "deterministic",
          impact_unit_usd: 0.01,
          impact_frequency: 1,
          checks: [
            {
              name: "free-schema",
              step_type: "test/free-check",
              run_when: "run",
              policy: "always",
              evidence_kind: "literal_immediate",
              estimated_cost_usd: 0,
              reliability_error_bar: 0,
            },
            {
              name: "paid-judge",
              step_type: "test/paid-check",
              run_when: "run",
              policy: "always",
              evidence_kind: "model_judged",
              estimated_cost_usd: 0.05,
              reliability_error_bar: 0.2,
            },
          ],
        });

        await recordFinishedRun("1798700001000", "2026-12-31T10:00:00.000Z");
        const verifier = createVerifier({ graph: backend, store, workspace, services: () => ({ dataDir: dir }), getRegistry: async () => registry });
        const res = await verifier.verifyRun(wfName, "1798700001000", { explicit: true });
        await verifier.close();

        assert.deepEqual(calls, ["free"], "free check ran; paid check was never invoked");
        assert.equal(res.evidence, 1);

        const paidOutcome = res.checks.find((c) => "skipped" in c.lastVerify);
        assert.ok(paidOutcome, "paid check reported as skipped");
        assert.equal((paidOutcome.lastVerify as { skipped: string }).skipped, "budget");
        assert.match((paidOutcome.lastVerify as { reason?: string }).reason ?? "", /budget_exceeded/);

        const claim = await reader.getClaim(claimId);
        assert.equal(claim?.impact_unit_usd, 0.01);
        assert.equal(claim?.impact_frequency, 1);
        assert.equal(claim?.claim_type, "deterministic");

        const evs = await reader.evidenceFor(claimId, { kind: "workflow", name: wfName });
        assert.equal(evs.length, 1);
        assert.equal(evs[0]!.evidence_kind, "literal_immediate");
        assert.equal(evs[0]!.collection_cost_usd, 0);
        assert.equal(evs[0]!.confidence_interval, 0);
        assert.equal(evs[0]!.about?.content_hash, wfHash);
      } finally {
        await cleanup();
      }
    });

    it("tracks cumulative spend across checks on a claim and stops once evidence_budget_usd would be exceeded", async () => {
      const { dir, backend, workspace, store, writer, reader, wfName, recordFinishedRun, cleanup } = await setupEnv();
      try {
        const calls: string[] = [];

        const stepA = defineStep({
          type: "test/cost-a",
          input: z.object({}).passthrough(),
          output: z.any(),
          async run() {
            calls.push("a");
            return { supports: true, content: "check A ok", evidence_kind: "synthetic_ui", collection_cost_usd: 0.05, confidence_interval: 0.1 };
          },
        });
        const stepB = defineStep({
          type: "test/cost-b",
          input: z.object({}).passthrough(),
          output: z.any(),
          async run() {
            calls.push("b");
            return { supports: true, content: "check B ok", evidence_kind: "model_judged", collection_cost_usd: 0.05, confidence_interval: 0.2 };
          },
        });
        const registry: StepRegistry = { "test/cost-a": stepA, "test/cost-b": stepB };

        // Budget cap $0.08 allows check A ($0.05), then blocks check B ($0.05 + $0.05 > $0.08).
        const { id: claimId } = await writer.addClaim({
          subjects: [{ kind: "workflow", name: wfName }],
          text: "Checkout screen renders total",
          evidence_budget_usd: 0.08,
          checks: [
            { name: "ui-check", step_type: "test/cost-a", run_when: "run", policy: "always", estimated_cost_usd: 0.05, evidence_kind: "synthetic_ui", reliability_error_bar: 0.1 },
            { name: "llm-check", step_type: "test/cost-b", run_when: "run", policy: "always", estimated_cost_usd: 0.05, evidence_kind: "model_judged", reliability_error_bar: 0.2 },
          ],
        });

        await recordFinishedRun("1798700002000", "2026-12-31T10:05:00.000Z");
        const verifier = createVerifier({ graph: backend, store, workspace, services: () => ({ dataDir: dir }), getRegistry: async () => registry });
        const res = await verifier.verifyRun(wfName, "1798700002000", { explicit: true });
        await verifier.close();

        assert.deepEqual(calls, ["a"]);
        assert.equal(res.evidence, 1);
        assert.equal(await reader.claimEvidenceSpend(claimId), 0.05);
        const skipped = res.checks.filter((c) => "skipped" in c.lastVerify);
        assert.equal(skipped.length, 1);
        assert.match((skipped[0]!.lastVerify as { reason?: string }).reason ?? "", /budget_exceeded/);
      } finally {
        await cleanup();
      }
    });

    it("records multi-evidence evidence[] outputs, propagates refutation, and stays idempotent on re-verify", async () => {
      const { dir, backend, workspace, store, writer, reader, wfName, wfHash, recordFinishedRun, cleanup } = await setupEnv();
      try {
        const multiStep = defineStep({
          type: "test/multi-collector",
          input: z.object({}).passthrough(),
          output: z.any(),
          async run() {
            return {
              evidence: [
                { supports: true, evidence_kind: "literal_immediate", content: "Exit 0: JSON valid", collection_cost_usd: 0, confidence_interval: 0 },
                { supports: false, evidence_kind: "model_judged", content: "Missing citation", asserted: true, collection_cost_usd: 0.014, confidence_interval: 0.15 },
              ],
            };
          },
        });
        const registry: StepRegistry = { "test/multi-collector": multiStep };

        const { id: claimId } = await writer.addClaim({
          subjects: [{ kind: "workflow", name: wfName }],
          text: "Summary is valid JSON with citations",
          impact_tier: "high",
          checks: [{ name: "multi", step_type: "test/multi-collector", run_when: "run", policy: "always" }],
        });

        await recordFinishedRun("1798700003000", "2026-12-31T10:10:00.000Z");
        const verifier = createVerifier({ graph: backend, store, workspace, services: () => ({ dataDir: dir }), getRegistry: async () => registry });
        const first = await verifier.verifyRun(wfName, "1798700003000", { explicit: true });
        assert.equal(first.evidence, 2);

        // Re-verifying the same run is idempotent.
        const second = await verifier.verifyRun(wfName, "1798700003000", { explicit: true });
        assert.equal(second.evidence, 0);
        await verifier.close();

        const evs = await reader.evidenceFor(claimId, { kind: "workflow", name: wfName });
        assert.equal(evs.length, 2);
        assert.deepEqual(evs.map((e) => e.evidence_kind).sort(), ["literal_immediate", "model_judged"]);
        assert.equal(await reader.claimEvidenceSpend(claimId), 0.014);

        const ledger = await reader.statusFor({ kind: "workflow", name: wfName });
        assert.equal(ledger[0]!.status.status, "refuted", "any supports: false item in evidence[] refutes the claim");
        assert.equal(evs[0]!.about?.content_hash, wfHash);
      } finally {
        await cleanup();
      }
    });

    it("schedules delayed Check as planned Evidence and executes it across a simulated restart when due", async () => {
      const { dir, backend, workspace, store, writer, reader, wfName, wfHash, recordFinishedRun, cleanup } = await setupEnv();
      try {
        const receivedInputs: unknown[] = [];

        const delayedStep = defineStep({
          type: "test/delayed-log-check",
          input: z.object({}).passthrough(),
          output: z.any(),
          async run(cfg) {
            receivedInputs.push(cfg);
            return { supports: true, content: "0 regressions in 24h window", evidence_kind: "delayed_derived", collection_cost_usd: 0.01, confidence_interval: 0.05 };
          },
        });
        const registry: StepRegistry = { "test/delayed-log-check": delayedStep };

        const { id: claimId, checks: [checkId] } = await writer.addClaim({
          subjects: [{ kind: "workflow", name: wfName }],
          text: "No 5xx spike in 24h post-deploy window",
          impact_tier: "medium",
          checks: [
            {
              name: "day-1-logs",
              step_type: "test/delayed-log-check",
              run_when: "run",
              policy: "always",
              step_config: JSON.stringify({ windowStart: "{{ input.windowStart }}", windowEnd: "{{ input.windowEnd }}" }),
              evidence_kind: "delayed_derived",
              estimated_cost_usd: 0.01,
              reliability_error_bar: 0.05,
              collect_delay_hours: 24,
              observation_window_hours: 24,
            },
          ],
        });

        const baseIso = "2026-12-31T10:00:00.000Z";
        const baseMs = Date.parse(baseIso);
        await recordFinishedRun("1798700004000", baseIso);

        // First verifier instance: schedules delayed check as planned Evidence, does not run it yet.
        const v1 = createVerifier({ graph: backend, store, workspace, services: () => ({ dataDir: dir }), getRegistry: async () => registry });
        const pass1 = await v1.verifyRun(wfName, "1798700004000", { explicit: true });
        assert.equal(receivedInputs.length, 0, "delayed check must not run immediately");
        assert.equal(pass1.slots, 1);
        const expectedId = delayedStageEvidenceId(claimId, wfHash, checkId!);
        assert.deepEqual(pass1.checks[0]!.lastVerify, { planned: expectedId });

        // Re-verifying the same run is idempotent (no duplicate planned node).
        const pass2 = await v1.verifyRun(wfName, "1798700004000", { explicit: true });
        assert.equal(pass2.slots, 0);
        assert.deepEqual(pass2.checks[0]!.lastVerify, { planned: expectedId });

        // Before dueAt (+12h): sweep finds nothing due.
        const earlySweep = await v1.runDueDelayedChecks({ now: baseMs + 12 * 3_600_000 });
        assert.equal(earlySweep.due, 0);
        assert.equal(receivedInputs.length, 0);
        await v1.close();

        // Simulate server restart: brand-new verifier instance sweeps at +25h.
        const v2 = createVerifier({ graph: backend, store, workspace, services: () => ({ dataDir: dir }), getRegistry: async () => registry });
        const dueSweep = await v2.runDueDelayedChecks({ now: baseMs + 25 * 3_600_000 });
        assert.equal(dueSweep.due, 1);
        assert.equal(dueSweep.collected, 1);
        assert.equal(dueSweep.skipped, 0);
        assert.equal(receivedInputs.length, 1);
        assert.deepEqual(receivedInputs[0], {
          windowStart: "2026-12-31T10:00:00.000Z",
          windowEnd: "2027-01-01T10:00:00.000Z",
        });

        // Claim is now supported and planned slot is closed.
        const ledger = await reader.statusFor({ kind: "workflow", name: wfName });
        assert.equal(ledger[0]!.status.status, "supported");
        assert.equal(ledger[0]!.status.openSlot, false);

        // Sweeping again never double-fires.
        const secondSweep = await v2.runDueDelayedChecks({ now: baseMs + 26 * 3_600_000 });
        assert.equal(secondSweep.due, 0);
        assert.equal(receivedInputs.length, 1);
        await v2.close();
      } finally {
        await cleanup();
      }
    });

    it("enqueues ClaimTemplate delayed stages, runs linked USES_WORKFLOW collector, and retires stages gated out when due", async () => {
      const { dir, backend, workspace, store, writer, reader, wfName, recordFinishedRun, cleanup } = await setupEnv();
      try {
        const collectorInputs: unknown[] = [];

        const collectorStep = defineStep({
          type: "test/template-collector",
          input: z.object({ payload: z.any() }),
          output: z.any(),
          async run(cfg) {
            collectorInputs.push(cfg.payload);
            return {
              evidence: [
                { supports: true, evidence_kind: "delayed_derived", content: "7-day retention healthy", collection_cost_usd: 0.02, confidence_interval: 0.1 },
              ],
            };
          },
        });
        const immediateStep = defineStep({
          type: "test/imm-ok",
          input: z.object({}).passthrough(),
          output: z.any(),
          async run() {
            return { supports: true, content: "immediate ok", evidence_kind: "literal_immediate", collection_cost_usd: 0 };
          },
        });
        const registry: StepRegistry = { subflow: subflowStep, "test/template-collector": collectorStep, "test/imm-ok": immediateStep };

        // Publish a collector workflow that forwards input to test/template-collector.
        const collectorWf = "retention-collector";
        await workspace.publishWorkflow(
          collectorWf,
          "v1",
          `name: ${collectorWf}\nsteps:\n  - id: collect\n    type: test/template-collector\n    config:\n      payload: "{{ input }}"\n`,
        );
        const collectorWfNode = await backend.nodes.write({ type: "StrutWorkflow", data: { name: collectorWf } }, "merge");

        // Create a ClaimTemplate with two delayed stages: day-1 ($0.02) and day-7 ($0.05).
        const tplNode = await backend.nodes.write(
          {
            type: CLAIM_TEMPLATE_TYPE,
            data: {
              id: "tpl_delayed_retention",
              name: "Delayed Retention Template",
              claim_type: "delayed_outcome",
              default_impact_tier: "low",
              budget_ratio: 0.1,
              collection_stages: JSON.stringify([
                { stage: "day-1-check", evidence_kind: "delayed_derived", trigger: "delayed", delay_hours: 24, window_hours: 24, estimated_cost_usd: 0.02, reliability_error_bar: 0.1 },
                { stage: "day-7-expensive", evidence_kind: "delayed_derived", trigger: "delayed", delay_hours: 168, window_hours: 168, estimated_cost_usd: 0.05, reliability_error_bar: 0.1 },
              ]),
            },
          },
          "create",
        );
        await backend.edges.write({ edge: CLAIM_EDGES.USES_WORKFLOW, source_ref_id: tplNode.ref_id, target_ref_id: collectorWfNode.ref_id });

        // Claim with explicit evidence_budget_usd = $0.06: both stages fit initially,
        // so both schedule; at +24h day-1 runs ($0.02 spent, $0.04 left); at +168h day-7 ($0.05) exceeds remaining budget and is retired.
        const { id: claimId } = await writer.addClaim({
          subjects: [{ kind: "workflow", name: wfName }],
          text: "Invoices remain reconciled after 7 days",
          evidence_budget_usd: 0.06,
          template_id: "tpl_delayed_retention",
          checks: [{ name: "imm", step_type: "test/imm-ok", run_when: "run", policy: "always", estimated_cost_usd: 0 }],
        });

        const baseIso = "2026-12-31T12:00:00.000Z";
        const baseMs = Date.parse(baseIso);
        await recordFinishedRun("1798700005000", baseIso);

        const verifier = createVerifier({ graph: backend, store, workspace, services: () => ({ dataDir: dir }), getRegistry: async () => registry });
        const pass = await verifier.verifyRun(wfName, "1798700005000", { explicit: true });
        assert.equal(pass.evidence, 1, "immediate check ran");
        assert.equal(pass.slots, 2, "both delayed template stages scheduled as planned Evidence");

        // +25h: day-1-check is due and runs the linked USES_WORKFLOW collector.
        const day1 = await verifier.runDueDelayedChecks({ now: baseMs + 25 * 3_600_000 });
        assert.equal(day1.due, 1);
        assert.equal(day1.collected, 1);
        assert.equal(collectorInputs.length, 1);
        const inputSent = collectorInputs[0] as Record<string, unknown>;
        assert.equal((inputSent["stage"] as Record<string, unknown>)["stage"], "day-1-check");
        assert.equal((inputSent["claim"] as Record<string, unknown>)["id"], claimId);
        assert.equal(await reader.claimEvidenceSpend(claimId), 0.02);

        // +169h: day-7-expensive is due, re-evaluates gate ($0.02 + $0.05 = $0.07 > $0.06) -> skipped & retired!
        const day7 = await verifier.runDueDelayedChecks({ now: baseMs + 169 * 3_600_000 });
        assert.equal(day7.due, 1);
        assert.equal(day7.collected, 0);
        assert.equal(day7.skipped, 1);
        assert.match(day7.items[0]!.reason ?? "", /budget_exceeded/);

        // Subsequent sweep sees 0 due (retired planned node never re-fires).
        const after = await verifier.runDueDelayedChecks({ now: baseMs + 200 * 3_600_000 });
        assert.equal(after.due, 0);
        await verifier.close();
      } finally {
        await cleanup();
      }
    });
  });
}

describe("verify pass: pure multi-evidence batching & scheduler onTick", () => {
  it("claimStatus evaluates multi-evidence batches together on job/publish subjects", () => {
    const status = claimStatus({
      claim: { ref_id: "c1", id: "c1", name: "job claim", claim_text: "job claim" },
      checks: [{ ref_id: "k1", id: "k1", name: "k1", step_type: "exec", created_at: 1 }],
      subject: { kind: "job", id: "j-1" },
      activeVersion: "turn-1",
      evidence: [
        {
          ref_id: "e1",
          id: "e1",
          name: "job claim",
          claim_id: "c1",
          check_id: "k1",
          evidence_status: "collected",
          evidence_mode: "observed",
          observed_at: 100,
          strength: 1,
          about: { kind: "job", name: "j-1", content_hash: "turn-1" },
          source: { ref_id: "r1", run_id: "turn-1", context: { batch: "e1" } },
        },
        {
          ref_id: "e2",
          id: "e2",
          name: "job claim",
          claim_id: "c1",
          check_id: "k1",
          evidence_status: "collected",
          evidence_mode: "asserted",
          observed_at: 100,
          strength: -1,
          about: { kind: "job", name: "j-1", content_hash: "turn-1" },
          source: { ref_id: "r1", run_id: "turn-1", context: { batch: "e1" } },
        },
      ],
    });
    assert.equal(status.status, "refuted");
  });

  it("scheduler invokes onTick on each tick unless draining", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strut-sched-ontick-"));
    tempDirs.push(dir);
    const workspace = new FileWorkspaceStore(dir);
    const store = new MemoryRunStore();
    let ticks = 0;
    let isDraining = false;
    const sched = createAutomations({
      workspace,
      store,
      launch: () => "run-1",
      isInFlight: () => false,
      draining: () => (isDraining ? "draining" : undefined),
      now: () => new Date("2026-12-31T12:00:00.000Z"),
      onTick: () => {
        ticks++;
      },
    });
    await sched.tick();
    assert.equal(ticks, 1);
    isDraining = true;
    await sched.tick();
    assert.equal(ticks, 1, "onTick skipped while draining");
  });
});
