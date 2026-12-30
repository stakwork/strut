/**
 * Automatic time-cut TestCase generation from open refuted Evidence and failing
 * jobs (`src/refuted-cases.ts`, `knowledge/generate-cases`):
 * - strictly typed `ClaimsReader` reads (`includeSealed: false`, zero raw Cypher),
 * - sealed Claim / Evidence exclusion,
 * - canonical `(workflow, input, params, cut)` deduplication,
 * - per-claim cap with newest + diverse failure prioritization & static case preservation,
 * - skipping jobs lacking deterministic replay context,
 * - clean read-only on-cut replay without mutating live graph state.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineStep, flow, step, type RunEvent, type StepContext, type StepRegistry } from "../core.js";
import { jobRoot, trialJobId, type JobRecord } from "../jobs.js";
import {
  canonicalCaseId,
  generateRefutedTestCases,
  isOpenRefutedEvidence,
  prioritizeCases,
  type CandidateCase,
} from "../refuted-cases.js";
import { runWorkflow } from "../runner.js";
import generateCasesStep from "../steps/lib/knowledge/generate-cases.js";
import { MemoryRunStore } from "../store.js";
import type { GraphBackend } from "./backend.js";
import {
  CLAIM_EDGES,
  ClaimsReader,
  EVIDENCE_TYPE,
  SEALED_CLAIMS_NAMESPACE,
  TESTCASE_TYPE,
  evidenceId,
  type EvidenceRow,
  type TestCaseRow,
} from "./claims.js";
import { ClaimsWriter } from "./claims-writer.js";
import { REPLAY_REFUSED } from "./cut.js";
import { seedStrutDomain } from "./schema-seed.js";
import { testBackends } from "./test-util.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("refuted-cases: pure helpers", () => {
  it("isOpenRefutedEvidence accepts only main-line collected refuted verdicts from active checks", () => {
    const base: EvidenceRow = {
      ref_id: "e1",
      id: "ev1",
      name: "refuted",
      claim_id: "c1",
      check_id: "k1",
      evidence_status: "collected",
      strength: -1,
      observed_at: 1_700_000_100,
      source: { ref_id: "r1", run_id: "run1", run_key: "job", context: {} },
    };
    const active = new Set(["k1"]);

    assert.equal(isOpenRefutedEvidence(base, active), true);
    assert.equal(isOpenRefutedEvidence({ ...base, strength: 1 }, active), false, "supporting evidence");
    assert.equal(isOpenRefutedEvidence({ ...base, strength: 0 }, active), false, "neutral evidence");
    assert.equal(isOpenRefutedEvidence({ ...base, evidence_status: "planned" }, active), false, "planned slot");
    assert.equal(
      isOpenRefutedEvidence({ ...base, source: { ...base.source!, context: { branch: "exp-1" } } }, active),
      false,
      "branch trial evidence",
    );
    assert.equal(
      isOpenRefutedEvidence({ ...base, source: { ...base.source!, context: { trial: true } } }, active),
      false,
      "trial replay evidence",
    );
    assert.equal(isOpenRefutedEvidence({ ...base, check_id: "k-retired" }, active), false, "retired check");
    assert.equal(isOpenRefutedEvidence(base, active, 1_700_000_200_000), false, "older than sinceMs");
    assert.equal(isOpenRefutedEvidence(base, active, 1_700_000_050_000), true, "newer than sinceMs");
  });

  it("prioritizeCases preserves static cases, deduplicates canonical ids, and picks newest + diverse failures under cap", () => {
    const staticCase: TestCaseRow = {
      ref_id: "tc-static",
      edge_ref_id: "e-static",
      id: "static01",
      workflow: "job",
      input: { prompt: "Static hand-crafted regression" },
      created_at: 1000,
    };

    const mkCand = (prompt: string, cut: string, observedAtMs: number, checkId: string, reason: string): CandidateCase => {
      const c = { workflow: "job", input: { prompt }, cut };
      return {
        id: canonicalCaseId(c),
        case: c,
        observedAtMs,
        checkId,
        reason,
        job: `job-${observedAtMs}`,
        evidenceId: `ev-${observedAtMs}`,
      };
    };

    // 3 noisy failures in bucket A (newer), 1 failure in bucket B (slightly older), plus a duplicate of A1.
    const a1 = mkCand("Fix invoice 101", "2026-03-01T10:00:00.000Z", 5000, "chk-a", "missing total line");
    const a1Dup = { ...a1, observedAtMs: 5100, evidenceId: "ev-dup" };
    const a2 = mkCand("Fix invoice 102", "2026-03-01T09:00:00.000Z", 4500, "chk-a", "missing total line");
    const a3 = mkCand("Fix invoice 103", "2026-03-01T08:00:00.000Z", 4000, "chk-a", "missing total line");
    const b1 = mkCand("Export CSV report", "2026-03-01T07:00:00.000Z", 3500, "chk-b", "wrong date format");

    // Cap = 3: 1 static + 2 time-cut slots -> must pick newest from bucket A (a1) AND newest from bucket B (b1).
    const sel = prioritizeCases([staticCase], [a1, a1Dup, a2, a3, b1], 3);
    assert.deepEqual(sel.deduplicated, [a1.id]);
    assert.deepEqual(sel.toAdd.map((c) => c.id), [a1.id, b1.id]);
    assert.deepEqual(sel.toEvict, []);
    assert.deepEqual(sel.active, [staticCase.id, a1.id, b1.id]);
  });
});

for (const tb of testBackends()) {
  describe(`generateRefutedTestCases on ${tb.name}`, { skip: tb.skip }, () => {
    let b: GraphBackend;
    let dataDir = "";
    let reader: ClaimsReader;
    let writer: ClaimsWriter;
    let store: MemoryRunStore;

    before(async () => {
      b = await tb.open();
      await tb.wipe(b);
      if (b.kind === "neo4j") await seedStrutDomain(b);
      b.schemas.invalidate();
      dataDir = await mkdtemp(join(tmpdir(), "strut-refuted-cases-"));
      reader = new ClaimsReader(b);
      writer = new ClaimsWriter(b, reader);
      store = new MemoryRunStore();
    });

    after(async () => {
      await tb.close(b);
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    });

    async function writeJobFixture(opts: {
      job: string;
      runId: string;
      workflow?: string;
      createdAt: string;
      prompt: string;
      kind?: string;
      conceptsRead?: string[];
      trial?: { case: string; claims: string[]; cut?: string };
    }) {
      const workflow = opts.workflow ?? "job";
      await mkdir(join(dataDir, "jobs"), { recursive: true });
      const rec: Partial<JobRecord> = {
        name: opts.job,
        createdAt: opts.createdAt,
        usedAt: opts.createdAt,
        repos: {},
        runs: [{ workflow, runId: opts.runId, at: opts.createdAt }],
      };
      await writeFile(`${jobRoot(dataDir, opts.job)}.json`, JSON.stringify(rec));

      const startEvent = {
        type: "run.start",
        runId: opts.runId,
        workflow,
        ts: opts.createdAt,
        job: opts.job,
        ...(opts.trial ? { trial: opts.trial } : {}),
        input: {
          prompt: opts.prompt,
          ...(opts.kind ? { kind: opts.kind } : {}),
          session: opts.job,
          cwd: "/tmp/ephemeral",
        },
      } as unknown as RunEvent;
      await store.append(workflow, opts.runId, startEvent);

      for (const [i, name] of (opts.conceptsRead ?? []).entries()) {
        await store.append(workflow, opts.runId, {
          type: "step.end",
          path: `${workflow}/${i}`,
          stepType: "tool:graph_graph_get",
          ts: opts.createdAt,
          nodes: [{ ref_id: `concept-${name}`, node_type: "Concept", name }],
        } as unknown as RunEvent);
      }

      // Also write a StrutRun node in the graph so Evidence -[:HAS_SOURCE]-> StrutRun resolves cleanly.
      const runNode = await b.nodes.write(
        {
          type: "StrutRun",
          data: {
            run_id: opts.runId,
            workflow_name: workflow,
            run_status: "error",
            started_at: Math.floor(Date.parse(opts.createdAt) / 1000),
          },
        },
        "upsert",
      );
      return runNode.ref_id;
    }

    async function writeRefutedEvidence(opts: {
      claimId: string;
      checkId: string;
      conceptRef: string;
      runId: string;
      runRef: string;
      content: string;
      observedAtSec: number;
      strength?: number;
      sealed?: boolean;
      context?: Record<string, unknown>;
    }) {
      const evId = evidenceId(opts.checkId, opts.runId, `concept:${opts.conceptRef}:${opts.observedAtSec}`);
      const nsOpts = opts.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : undefined;
      const edgeNs = opts.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {};
      const claim = await reader.getClaim(opts.claimId, { includeSealed: true });
      const check = await reader.getCheck(opts.checkId, { includeSealed: true });
      assert.ok(claim && check, "claim and check must exist");

      const evNode = await b.nodes.write(
        {
          type: EVIDENCE_TYPE,
          data: {
            id: evId,
            name: opts.content.slice(0, 80),
            content: opts.content,
            evidence_mode: "observed",
            evidence_status: "collected",
            observed_at: opts.observedAtSec,
          },
        },
        "create",
        nsOpts,
      );

      await b.edges.writeMany([
        {
          edge: CLAIM_EDGES.EVIDENCED_BY,
          source_ref_id: claim.ref_id,
          target_ref_id: evNode.ref_id,
          properties: { strength: opts.strength ?? -1 },
          ...edgeNs,
        },
        {
          edge: CLAIM_EDGES.PRODUCED_BY,
          source_ref_id: evNode.ref_id,
          target_ref_id: check.ref_id,
          ...edgeNs,
        },
        {
          edge: CLAIM_EDGES.ABOUT,
          source_ref_id: evNode.ref_id,
          target_ref_id: opts.conceptRef,
          ...edgeNs,
        },
        {
          edge: CLAIM_EDGES.HAS_SOURCE,
          source_ref_id: evNode.ref_id,
          target_ref_id: opts.runRef,
          properties: { context: JSON.stringify(opts.context ?? {}) },
          ...edgeNs,
        },
      ]);
      return evId;
    }

    it("generates deduplicated time-cut TestCases from open refuted Evidence and strictly excludes sealed Claims/Evidence", async () => {
      const concept = await b.nodes.write({
        type: "Concept",
        data: { name: "Billing", description: "How billing works", docs: "Always include invoice totals." },
      });

      // 1. Open (non-sealed) Claim with 2 active Checks.
      const openClaim = await writer.addClaim({
        subjects: [{ kind: "concept", name: "Billing" }],
        text: "Every billing reply includes the invoice total.",
        checks: [
          { name: "total-check", step_type: "exec", step_config: "{}", run_when: "run", policy: "always" },
          { name: "format-check", step_type: "exec", step_config: "{}", run_when: "run", policy: "always" },
        ],
      });

      // 2. Sealed Claim on the exact same Concept (stored in namespace = "sealed").
      const sealedClaim = await writer.addClaim({
        subjects: [{ kind: "concept", name: "Billing" }],
        text: "SEALED: secret held-out eval rule.",
        checks: [{ name: "sealed-check", step_type: "exec", step_config: "{}", run_when: "run", policy: "manual" }],
        sealed: true,
      });

      const run1Ref = await writeJobFixture({
        job: "job-bill-1",
        runId: "1770000001000",
        createdAt: "2026-02-01T10:00:00.000Z",
        prompt: "Summarize invoice #42.",
        kind: "Billing",
        conceptsRead: ["Billing"],
      });

      const runSealedRef = await writeJobFixture({
        job: "job-sealed-1",
        runId: "1770000002000",
        createdAt: "2026-02-01T11:00:00.000Z",
        prompt: "Secret sealed eval prompt.",
        conceptsRead: ["Billing"],
      });

      // Two refuted evidences on the SAME open claim pointing to the SAME failing job -> must deduplicate to 1 TestCase!
      await writeRefutedEvidence({
        claimId: openClaim.id,
        checkId: openClaim.checks[0]!,
        conceptRef: concept.ref_id,
        runId: "1770000001000",
        runRef: run1Ref,
        content: "Missing invoice total",
        observedAtSec: 1_770_000_010,
      });
      await writeRefutedEvidence({
        claimId: openClaim.id,
        checkId: openClaim.checks[1]!,
        conceptRef: concept.ref_id,
        runId: "1770000001000",
        runRef: run1Ref,
        content: "Wrong currency format",
        observedAtSec: 1_770_000_020,
      });

      // Refuted evidence on the SEALED claim -> must NEVER generate a TestCase or appear in results!
      await writeRefutedEvidence({
        claimId: sealedClaim.id,
        checkId: sealedClaim.checks[0]!,
        conceptRef: concept.ref_id,
        runId: "1770000002000",
        runRef: runSealedRef,
        content: "Sealed failure",
        observedAtSec: 1_770_000_030,
        sealed: true,
      });

      const deps = {
        graph: { nodes: b.nodes, edges: b.edges },
        reader,
        dataDir,
        store,
        hasWorkflow: (w: string) => w === "job" || w === "builder",
      };

      // Dry-run first: writes nothing to the graph.
      const preview = await generateRefutedTestCases(deps, { dryRun: true });
      assert.equal(preview.dryRun, true);
      assert.equal(preview.added, 1, `preview=${JSON.stringify(preview)}`);
      assert.equal(preview.deduplicated, 1);
      assert.deepEqual(await reader.testCasesFor(openClaim.id, { includeSealed: false }), []);

      // Real run: creates 1 deduplicated TestCase on openClaim, 0 on sealedClaim.
      const res = await generateRefutedTestCases(deps);
      assert.equal(res.dryRun, false);
      assert.equal(res.claimsScanned, 1, "only the non-sealed claim is scanned");
      assert.equal(res.added, 1);
      assert.equal(res.deduplicated, 1, "second refuted evidence on same job deduplicates cleanly");
      assert.equal(res.claims[0]!.claimId, openClaim.id);

      const cases = await reader.testCasesFor(openClaim.id, { includeSealed: false });
      assert.equal(cases.length, 1);
      assert.equal(cases[0]!.workflow, "job");
      assert.deepEqual(cases[0]!.input, { prompt: "Summarize invoice #42.", kind: "Billing" });
      assert.equal(cases[0]!.cut, "2026-02-01T10:00:00.000Z");
      assert.deepEqual(cases[0]!.read, ["Billing"]);

      // Sealed claim has ZERO TestCases even when queried with includeSealed: true.
      assert.deepEqual(await reader.testCasesFor(sealedClaim.id, { includeSealed: true }), []);

      // Explicitly targeting the sealed claim id is refused/skipped without leaking anything.
      const sealedAttempt = await generateRefutedTestCases(deps, { claim: sealedClaim.id });
      assert.equal(sealedAttempt.claimsScanned, 0);
      assert.equal(sealedAttempt.added, 0);
      assert.equal(sealedAttempt.skipped.length, 1);
      assert.match(sealedAttempt.skipped[0]!.reason, /not found, retired, or sealed/);
      assert.deepEqual(await reader.testCasesFor(sealedClaim.id, { includeSealed: true }), []);

      // Re-running is 100% idempotent (0 added, deduplicated against existing linked TestCase).
      const second = await generateRefutedTestCases(deps, { claim: openClaim.id });
      assert.equal(second.added, 0);
      assert.equal(second.deduplicated, 1);
      assert.equal((await reader.testCasesFor(openClaim.id, { includeSealed: false })).length, 1);
    });

    it("caps and prioritizes newest + diverse failures, preserves static cases, and skips non-replayable jobs", async () => {
      const concept = await b.nodes.write({
        type: "Concept",
        data: { name: "Shipping", description: "Shipping rules", docs: "Use tracked shipping." },
      });
      const claim = await writer.addClaim({
        subjects: [{ kind: "concept", name: "Shipping" }],
        text: "Shipping orders include tracking numbers.",
        checks: [
          { name: "tracking-check", step_type: "exec", step_config: "{}", run_when: "run", policy: "always" },
          { name: "carrier-check", step_type: "exec", step_config: "{}", run_when: "run", policy: "always" },
        ],
      });
      const claimRow = (await reader.getClaim(claim.id, { includeSealed: false }))!;

      // Attach 1 hand-authored static TestCase (no cut).
      const staticCase = { workflow: "job", input: { prompt: "Static shipping test" } };
      const staticId = canonicalCaseId(staticCase);
      const staticNode = await b.nodes.write(
        {
          type: TESTCASE_TYPE,
          data: {
            id: staticId,
            name: "Static shipping test",
            case_workflow: "job",
            case_input: JSON.stringify(staticCase.input),
          },
        },
        "create",
      );
      await b.edges.write({ edge: CLAIM_EDGES.TESTS, source_ref_id: staticNode.ref_id, target_ref_id: claimRow.ref_id });

      // Two noisy failures on check 0 (newer) + one diverse failure on check 1 (slightly older).
      const rA1 = await writeJobFixture({
        job: "job-ship-a1",
        runId: "1771000001000",
        createdAt: "2026-02-10T10:00:00.000Z",
        prompt: "Ship order 1001",
        conceptsRead: ["Shipping"],
      });
      const rA2 = await writeJobFixture({
        job: "job-ship-a2",
        runId: "1771000002000",
        createdAt: "2026-02-10T12:00:00.000Z",
        prompt: "Ship order 1002",
        conceptsRead: ["Shipping"],
      });
      const rB1 = await writeJobFixture({
        job: "job-ship-b1",
        runId: "1771000003000",
        createdAt: "2026-02-10T09:00:00.000Z",
        prompt: "International customs quote",
        conceptsRead: ["Shipping"],
      });
      // Non-replayable jobs: trial job + blank prompt + missing job record.
      const trialJob = trialJobId("t0123456789");
      const rTrial = await writeJobFixture({
        job: trialJob,
        runId: "1771000004000",
        createdAt: "2026-02-10T13:00:00.000Z",
        prompt: "Trial replay prompt",
        trial: { case: "c-prev", claims: [claim.id] },
      });
      const rBlank = await writeJobFixture({
        job: "job-ship-blank",
        runId: "1771000005000",
        createdAt: "2026-02-10T14:00:00.000Z",
        prompt: "   ",
      });

      await writeRefutedEvidence({
        claimId: claim.id,
        checkId: claim.checks[0]!,
        conceptRef: concept.ref_id,
        runId: "1771000001000",
        runRef: rA1,
        content: "Missing tracking number",
        observedAtSec: 1_771_000_010,
      });
      await writeRefutedEvidence({
        claimId: claim.id,
        checkId: claim.checks[0]!,
        conceptRef: concept.ref_id,
        runId: "1771000002000",
        runRef: rA2,
        content: "Missing tracking number",
        observedAtSec: 1_771_000_020,
      });
      await writeRefutedEvidence({
        claimId: claim.id,
        checkId: claim.checks[1]!,
        conceptRef: concept.ref_id,
        runId: "1771000003000",
        runRef: rB1,
        content: "Unsupported carrier",
        observedAtSec: 1_771_000_005,
      });
      await writeRefutedEvidence({
        claimId: claim.id,
        checkId: claim.checks[0]!,
        conceptRef: concept.ref_id,
        runId: "1771000004000",
        runRef: rTrial,
        content: "Trial failure",
        observedAtSec: 1_771_000_030,
      });
      await writeRefutedEvidence({
        claimId: claim.id,
        checkId: claim.checks[0]!,
        conceptRef: concept.ref_id,
        runId: "1771000005000",
        runRef: rBlank,
        content: "Blank prompt failure",
        observedAtSec: 1_771_000_040,
      });

      const res = await generateRefutedTestCases(
        {
          graph: { nodes: b.nodes, edges: b.edges },
          reader,
          dataDir,
          store,
          hasWorkflow: () => true,
        },
        { claim: claim.id, maxCasesPerClaim: 3 },
      );

      assert.equal(res.added, 2);
      assert.equal(res.evicted, 0);
      assert.equal(res.skipped.length, 2, "trial job and blank prompt job both skipped");

      const active = await reader.testCasesFor(claim.id, { includeSealed: false });
      assert.equal(active.length, 3);
      assert.ok(active.some((t) => t.id === staticId), "static case preserved");
      assert.ok(active.some((t) => t.input["prompt"] === "Ship order 1002"), "newest from bucket A kept");
      assert.ok(active.some((t) => t.input["prompt"] === "International customs quote"), "diverse failure from bucket B kept");
      assert.ok(!active.some((t) => t.input["prompt"] === "Ship order 1001"), "older duplicate-mode failure from bucket A dropped under cap");
    });

    it("generated TestCases replay cleanly on-cut without mutating live graph state", async () => {
      // 1. Write a Concept BEFORE the failing job starts.
      await b.nodes.write({
        type: "Concept",
        data: { name: "PreCutRule", description: "Existed before the failing job", docs: "Original rule." },
      });
      await sleep(15);
      const cutIso = new Date().toISOString();
      await sleep(15);

      // 2. Write a Concept AFTER the failing job starts.
      await b.nodes.write({
        type: "Concept",
        data: { name: "PostCutRule", description: "Created after the failing job", docs: "Future rule." },
      });

      const claim = await writer.addClaim({
        subjects: [{ kind: "concept", name: "PreCutRule" }],
        text: "Replies follow PreCutRule.",
        checks: [{ name: "rule-check", step_type: "exec", step_config: "{}", run_when: "run", policy: "always" }],
      });
      const preConcept = (await b.reader.namesLike("Concept", "PreCutRule", 5)).find((n) => n.name === "PreCutRule")!;

      const runRef = await writeJobFixture({
        job: "job-replay-1",
        runId: "1772000001000",
        createdAt: cutIso,
        prompt: "Check the rules.",
        conceptsRead: ["PreCutRule"],
      });
      await writeRefutedEvidence({
        claimId: claim.id,
        checkId: claim.checks[0]!,
        conceptRef: preConcept.ref_id,
        runId: "1772000001000",
        runRef,
        content: "Ignored PreCutRule",
        observedAtSec: Math.floor(Date.now() / 1000),
      });

      const gen = await generateRefutedTestCases(
        { graph: { nodes: b.nodes, edges: b.edges }, reader, dataDir, store },
        { claim: claim.id },
      );
      assert.equal(gen.added, 1);
      const [tc] = await reader.testCasesFor(claim.id, { includeSealed: false });
      assert.ok(tc && tc.cut === cutIso);

      // 3. Replay the generated TestCase on-cut via runWorkflow:
      //    - sees PreCutRule (created before cut)
      //    - does NOT see PostCutRule (created after cut)
      //    - attempting to write to the graph is refused with REPLAY_REFUSED
      const probe = defineStep({
        type: "probe",
        input: z.object({}),
        output: z.any(),
        async run(_cfg, ctx: StepContext) {
          const g = (ctx.services as { graph: GraphBackend }).graph;
          const pre = await g.reader.namesLike("Concept", "PreCutRule", 5);
          const post = await g.reader.namesLike("Concept", "PostCutRule", 5);
          let writeErr = "";
          try {
            await g.nodes.write({ type: "Concept", data: { name: "ShouldNotExist", description: "bad", docs: "bad" } });
          } catch (err) {
            writeErr = (err as Error).message;
          }
          return {
            sawPre: pre.some((n) => n.name === "PreCutRule"),
            sawPost: post.some((n) => n.name === "PostCutRule"),
            writeErr,
          };
        },
      });
      const f = flow("job", { input: z.any(), steps: [step("probe", "probe", {})] });
      const replayed = await runWorkflow(f, tc.input, { probe } as StepRegistry, {
        services: { graph: b },
        trial: { case: tc.id, claims: [claim.id], cut: tc.cut, ...(tc.read?.length ? { pages: tc.read } : {}) },
      });
      assert.equal(replayed.status, "success", JSON.stringify(replayed.error));
      const out = replayed.output as { sawPre: boolean; sawPost: boolean; writeErr: string };
      assert.equal(out.sawPre, true, "pre-cut node is visible during replay");
      assert.equal(out.sawPost, false, "post-cut node is hidden during replay");
      assert.equal(out.writeErr, REPLAY_REFUSED, "graph write during on-cut replay is refused");

      // 4. Live graph is completely unmutated.
      const livePost = await b.reader.namesLike("Concept", "PostCutRule", 5);
      const liveBad = await b.reader.namesLike("Concept", "ShouldNotExist", 5);
      assert.equal(livePost.some((n) => n.name === "PostCutRule"), true);
      assert.equal(liveBad.some((n) => n.name === "ShouldNotExist"), false);
    });
  });
}

describe("knowledge/generate-cases lib step guards", () => {
  it("refuses inside a trial and without admin or budget, and delegates when authorized", async () => {
    await assert.rejects(
      () => generateCasesStep.run({ maxCasesPerClaim: 20, dryRun: true }, { trial: { case: "c1", claims: [] } } as unknown as StepContext),
      /refused inside a trial/,
    );
    await assert.rejects(
      () => generateCasesStep.run({ maxCasesPerClaim: 20, dryRun: true }, {} as unknown as StepContext),
      /admin's, or a budgeted job's/,
    );

    const called: unknown[] = [];
    const ctx = {
      runId: "r",
      workflow: "__run_step__",
      path: "__run_step__",
      scope: {},
      input: undefined,
      emit: async () => {},
      actor: "admin-user",
      app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true },
      services: {
        trials: {
          generateCases: async (opts: unknown) => {
            called.push(opts);
            return { ok: true, result: { claimsScanned: 1, added: 1, deduplicated: 0, evicted: 0, skipped: [], claims: [], dryRun: true } };
          },
        },
      },
    } as unknown as StepContext;
    // Mark as direct page call (not inside a workflow run).
    const res = await generateCasesStep.run({ claim: "c1", maxCasesPerClaim: 10, dryRun: true }, ctx);
    assert.equal(called.length, 1);
    assert.deepEqual(called[0], { claim: "c1", maxCasesPerClaim: 10, dryRun: true });
    assert.equal((res as { added: number }).added, 1);
  });
});
