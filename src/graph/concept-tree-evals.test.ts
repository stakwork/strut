/**
 * Whole-tree Concept versioning, remote Concept provenance, multi-Concept
 * `knowledge/test` + atomic `knowledge/use`, budgeted-job gating, `TestCase.params`,
 * and statistical `pass_rate` compare (Item 2; Contracts §2 & §3).
 *
 * Covers all 5 verification points on both Ladybug and live Neo4j:
 *   (a) grandchild Concept edit invalidation via `treeVersion` (`scope: "tree"`),
 *   (b) routing-miss observation via `RunTrial.root` + custom Concept readers,
 *   (c) `SourceContext.remoteConcepts` read-only stamping on peer Concept reads,
 *   (d) multi-Concept `knowledge/test` (`changes` + `from`), atomic `knowledge/use`,
 *       `TestCase.params`, and budgeted-job gating (`budgetJob && !trial`),
 *   (e) exact Clopper–Pearson / Fisher exact values + fractional `pass_rate` rollup
 *       across multi-`Claim` `TestCase`s.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineStep, withAccessedNodes, type AnyStepDef, type StepContext, type StepRegistry } from "../core.js";
import { createRegistry } from "../steps/registry.js";
import { createStrut, type Strut } from "../createStrut.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";
import { MemorySecretStore } from "../secret-store.js";
import { peerStore, peersCapability } from "../peers.js";
import { buildClaimsAuthoring, type ClaimActor, type ClaimsAuthoring } from "../claims-authoring.js";
import { createVerifier, type Verifier } from "../verify.js";
import { createKnowledge, rollupCasesAndSuite, type KnowledgeCapability, type KnowledgeCompare } from "../knowledge.js";
import { createTrials, type TrialsCapability } from "../trials.js";
import { createBranches, branchNamespace } from "../branches.js";
import type { ConceptSources, PageSource } from "../concept-sources.js";
import { grantWidenedBy } from "../closure.js";
import { runWorkflow } from "../runner.js";
import { projectionsSettled } from "./projector.js";
import { PAGE_CALL } from "./scope.js";
import {
  claimCountOf,
  clopperPearsonLow,
  compareClaimStats,
  fisherExactTwoSided,
  testCaseId,
  type CaseRunVerdict,
} from "./claims.js";
import { conceptTreeVersionOf, conceptVersionOf, readConceptTreeVersion, readConceptVersion } from "./concept-version.js";
import type { GraphBackend } from "./backend.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { seedConceptSchema, testBackends } from "./test-util.js";
import graphGet from "../steps/lib/graph/graph-get.js";
import knowledgeChecks from "../steps/lib/knowledge/checks.js";
import knowledgeAddCheck from "../steps/lib/knowledge/add-check.js";
import knowledgeCases from "../steps/lib/knowledge/cases.js";
import knowledgeTrial from "../steps/lib/knowledge/trial.js";
import knowledgeTest from "../steps/lib/knowledge/test.js";
import knowledgeUse from "../steps/lib/knowledge/use.js";
import knowledgeSample from "../steps/lib/knowledge/sample.js";
import knowledgeCompare from "../steps/lib/knowledge/compare.js";

// ── Pure unit tests ──────────────────────────────────────────────────────────

describe("conceptTreeVersionOf & testCaseId (pure)", () => {
  it("conceptTreeVersionOf hashes root + all descendants deterministically regardless of order", () => {
    const nodes = [
      { name: "Firm", description: "Firm root", docs: "Root rules", parents: [] },
      { name: "Litigation", description: "Litigation", docs: "Lit rules", parents: ["Firm"] },
      { name: "Discovery", description: "Discovery", docs: "Disc rules", parents: ["Litigation", "Firm"] },
    ];
    const h1 = conceptTreeVersionOf(nodes);
    assert.match(h1, /^[a-f0-9]{12}$/);
    const h2 = conceptTreeVersionOf([
      { ...nodes[2]!, parents: ["Firm", "Litigation", "Firm"] },
      nodes[0]!,
      nodes[1]!,
    ]);
    assert.equal(h2, h1, "node order and parent order/duplicates do not change the hash");
    // Editing grandchild docs changes subtree hash.
    const hGrand = conceptTreeVersionOf([
      nodes[0]!,
      nodes[1]!,
      { ...nodes[2]!, docs: "Updated discovery rules" },
    ]);
    assert.notEqual(hGrand, h1);
    // Reparenting changes subtree hash.
    const hReparent = conceptTreeVersionOf([
      nodes[0]!,
      nodes[1]!,
      { ...nodes[2]!, parents: ["Litigation"] },
    ]);
    assert.notEqual(hReparent, h1);
    // Adding or removing a node changes subtree hash.
    assert.notEqual(conceptTreeVersionOf(nodes.slice(0, 2)), h1);
  });

  it("testCaseId is backward-compatible without params and distinguishes non-empty params", () => {
    const base = testCaseId("solver", { task: "t1", k: 2 });
    assert.equal(testCaseId("solver", { k: 2, task: "t1" }), base);
    assert.equal(testCaseId("solver", { task: "t1", k: 2 }, undefined), base);
    assert.equal(testCaseId("solver", { task: "t1", k: 2 }, {}), base);
    const pA = testCaseId("solver", { task: "t1", k: 2 }, { model: "claude", temp: 0 });
    const pASwapped = testCaseId("solver", { task: "t1", k: 2 }, { temp: 0, model: "claude" });
    const pB = testCaseId("solver", { task: "t1", k: 2 }, { model: "gpt", temp: 0 });
    assert.equal(pA, pASwapped, "params key order does not change testCaseId");
    assert.notEqual(pA, base);
    assert.notEqual(pA, pB);
  });
});

describe("Clopper–Pearson, Fisher exact, and fractional pass_rate rollup (pure)", () => {
  it("clopperPearsonLow matches exact reference values (plans/claim-trials.md §2)", () => {
    assert.equal(clopperPearsonLow(0, 0), null);
    assert.equal(clopperPearsonLow(0, 6), 0);
    // 6/6 → 0.05^(1/6) ≈ 0.60696 (0.607)
    assert.ok(Math.abs(clopperPearsonLow(6, 6)! - 0.606962231) < 1e-6);
    assert.equal(Number(clopperPearsonLow(6, 6)!.toFixed(3)), 0.607);
    // 20/20 → 0.861; 59/59 → 0.950; 299/299 → 0.990
    assert.ok(Math.abs(clopperPearsonLow(20, 20)! - Math.pow(0.05, 1 / 20)) < 1e-12);
    assert.ok(Math.abs(clopperPearsonLow(59, 59)! - Math.pow(0.05, 1 / 59)) < 1e-12);
    assert.ok(Math.abs(clopperPearsonLow(299, 299)! - Math.pow(0.05, 1 / 299)) < 1e-12);
    // Partial pass rates: R qbeta(0.05, k, n - k + 1)
    assert.ok(Math.abs(clopperPearsonLow(3, 4)! - 0.2486046) < 1e-6);
    assert.ok(Math.abs(clopperPearsonLow(5, 10)! - 0.2224411) < 1e-6);
    assert.ok(Math.abs(clopperPearsonLow(1, 1)! - 0.05) < 1e-12);
    assert.deepEqual(claimCountOf(6, 6), { passed: 6, judged: 6, low: clopperPearsonLow(6, 6) });
  });

  it("fisherExactTwoSided and compareClaimStats match exact reference values", () => {
    // 4/4 vs 0/4 → two tables as unlikely as the observed one: 2/70 = 0.0286 (< 0.05)
    const p4 = fisherExactTwoSided(0, 4, 4, 4)!;
    assert.ok(Math.abs(p4 - 2 / 70) < 1e-12);
    const better4 = compareClaimStats({ passed: 0, judged: 4 }, { passed: 4, judged: 4 });
    assert.equal(better4.outcome, "better");
    assert.equal(better4.shareDelta, 1);
    assert.equal(better4.p, p4);

    // The same p either way: a two-sided test never picks the direction after seeing it.
    const worse4 = compareClaimStats({ passed: 4, judged: 4 }, { passed: 0, judged: 4 });
    assert.equal(worse4.outcome, "worse");
    assert.equal(worse4.shareDelta, -1);
    assert.equal(worse4.p, p4);

    // 3/3 vs 0/3 → 2/20 = 0.1 → "same" (one-sided it would have read 0.05)
    assert.ok(Math.abs(fisherExactTwoSided(0, 3, 3, 3)! - 0.1) < 1e-12);
    assert.equal(compareClaimStats({ passed: 0, judged: 3 }, { passed: 3, judged: 3 }).outcome, "same");

    // 5/5 vs 0/5 → 2/252 ≈ 0.0079 → "better"
    assert.ok(Math.abs(fisherExactTwoSided(0, 5, 5, 5)! - 2 / 252) < 1e-12);
    assert.equal(compareClaimStats({ passed: 0, judged: 5 }, { passed: 5, judged: 5 }).outcome, "better");

    // An asymmetric table (R's fisher.test(matrix(c(1,4,4,1),2)) → 0.2063)
    assert.ok(Math.abs(fisherExactTwoSided(1, 5, 4, 5)! - 0.2063492) < 1e-6);

    // Equal shares → p = 1, outcome = "same"
    const eq = compareClaimStats({ passed: 2, judged: 4 }, { passed: 2, judged: 4 });
    assert.deepEqual(eq, { outcome: "same", p: 1, shareDelta: 0 });

    // Unmeasured → null, outcome = "unmeasured"
    assert.deepEqual(compareClaimStats({ passed: 0, judged: 0 }, { passed: 4, judged: 4 }), { outcome: "unmeasured", p: null, shareDelta: null });

    // Large N (> 250) uses the log-hypergeometric path cleanly without overflow
    const pBig = fisherExactTwoSided(100, 200, 150, 200)!;
    assert.ok(pBig > 0 && pBig < 1e-6);
  });

  it("rollupCasesAndSuite averages per-run pass rates and computes unweighted suite mean", () => {
    // Case A: 2 runs on main — run m1 gets 3/4 (0.75), run m2 gets 1/2 (0.50, e.g. 2 criteria notEvaluated) → mean = 0.625.
    //         1 run on branch — run b1 gets 4/4 (1.0) → mean = 1.0.
    // Case B: 1 run on main — run m3 gets 1/1 (1.0) → mean = 1.0.
    //         1 run on branch — run b2 gets 1/1 (1.0) → mean = 1.0.
    const mainVerdicts: CaseRunVerdict[] = [
      { caseId: "case-a", runId: "m1", workflow: "solver", supports: true },
      { caseId: "case-a", runId: "m1", workflow: "solver", supports: true },
      { caseId: "case-a", runId: "m1", workflow: "solver", supports: true },
      { caseId: "case-a", runId: "m1", workflow: "solver", supports: false },
      { caseId: "case-a", runId: "m2", workflow: "solver", supports: true },
      { caseId: "case-a", runId: "m2", workflow: "solver", supports: false },
      { caseId: "case-b", runId: "m3", workflow: "solver", supports: true },
    ];
    const branchVerdicts: CaseRunVerdict[] = [
      { caseId: "case-a", runId: "b1", workflow: "solver", supports: true },
      { caseId: "case-a", runId: "b1", workflow: "solver", supports: true },
      { caseId: "case-a", runId: "b1", workflow: "solver", supports: true },
      { caseId: "case-a", runId: "b1", workflow: "solver", supports: true },
      { caseId: "case-b", runId: "b2", workflow: "solver", supports: true },
    ];
    const caseMeta = new Map([
      ["case-a", { workflow: "solver", name: "Task A" }],
      ["case-b", { workflow: "solver", name: "Task B" }],
    ]);
    const { cases, suite } = rollupCasesAndSuite({
      mainVerdicts,
      branchVerdicts,
      caseMeta,
      totals: { passed_main: 5, judged_main: 7, passed_branch: 5, judged_branch: 5 },
    });
    assert.equal(cases.length, 2);
    assert.deepEqual(cases[0], {
      caseId: "case-a",
      workflow: "solver",
      name: "Task A",
      main: { runs: 2, passed: 4, judged: 6, mean_pass_rate: 0.625 },
      branch: { runs: 1, passed: 4, judged: 4, mean_pass_rate: 1 },
    });
    assert.deepEqual(cases[1], {
      caseId: "case-b",
      workflow: "solver",
      name: "Task B",
      main: { runs: 1, passed: 1, judged: 1, mean_pass_rate: 1 },
      branch: { runs: 1, passed: 1, judged: 1, mean_pass_rate: 1 },
    });
    // Unweighted mean across Case A (0.625) and Case B (1.0) = 0.8125 (NOT pooled 5/7 = 0.7143).
    assert.equal(suite.main_pass_rate, 0.8125);
    assert.equal(suite.branch_pass_rate, 1);
    assert.equal(suite.delta, 0.1875);
    assert.equal(suite.passed_main, 5);
    assert.equal(suite.judged_main, 7);
    assert.equal(suite.passed_branch, 5);
    assert.equal(suite.judged_branch, 5);
    // The suite's p counts runs (a run passed when every verdict on it did):
    // main m1 ✗, m2 ✗, m3 ✓; branch b1 ✓, b2 ✓ — never the 7 correlated verdicts.
    assert.deepEqual([suite.runs_main, suite.runs_passed_main, suite.runs_branch, suite.runs_passed_branch], [3, 1, 2, 2]);
    assert.equal(suite.p, fisherExactTwoSided(1, 3, 2, 2));
  });
});

// ── Live graph integration tests (Ladybug + Neo4j) ───────────────────────────

const sealedCheckStep = defineStep({
  type: "test/item2-sealed-check",
  sealed: true,
  input: z.object({ needle: z.string(), text: z.any() }),
  output: z.any(),
  async run(cfg) {
    const ok = String(cfg.text ?? "").includes(cfg.needle);
    return { supports: ok, content: ok ? `found ${cfg.needle}` : `missing ${cfg.needle}` };
  },
});

const plainCheckStep = defineStep({
  type: "test/item2-plain-check",
  input: z.object({ needle: z.string(), text: z.any() }),
  output: z.any(),
  async run(cfg) {
    const ok = String(cfg.text ?? "").includes(cfg.needle);
    return { supports: ok, content: ok ? `found ${cfg.needle}` : `missing ${cfg.needle}` };
  },
});

const routingCheckStep = defineStep({
  type: "test/item2-routing-check",
  input: z.object({ requiredConcept: z.string(), concepts: z.any() }),
  output: z.any(),
  async run(cfg) {
    const opened = Array.isArray(cfg.concepts) ? cfg.concepts.map(String) : [];
    const ok = opened.includes(cfg.requiredConcept);
    return { supports: ok, content: ok ? `opened ${cfg.requiredConcept}` : `missed ${cfg.requiredConcept} (opened: ${opened.join(", ") || "none"})` };
  },
});

for (const tb of testBackends()) describe(`Item 2 Concept-tree evals on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let dir: string;
  let ws: GraphWorkspaceStore;
  let store: MemoryRunStore;
  let claims: ClaimsAuthoring;
  let verifier: Verifier;
  let knowledge: KnowledgeCapability;
  let trials: TrialsCapability;
  let branches: ReturnType<typeof createBranches>;
  let registry: StepRegistry;
  let extraServices: Record<string, unknown> = {};
  /** The jobs with a budget on file here: an experiment's (what lifts the caps and opens the knowledge steps). */
  const jobsWithBudget = { budget: async (job: string) => (job.startsWith("exp-job-") ? { usd: 100, spentUsd: 0, leftUsd: 100 } : undefined) };
  const admin: ClaimActor = { publisher: "person", scoped: false, concepts: true };

  /** Custom Concept-reader step (uses typed `graph.reader` so it works on main AND Concept branches;
   *  emits `withAccessedNodes` with `version` only, no `treeVersion`, proving verifyWork fills `treeVersion`). */
  const customConceptReader = defineStep({
    type: "test/custom-concept-reader",
    input: z.object({ name: z.string() }),
    output: z.any(),
    async run(cfg, ctx) {
      const g = (ctx.services as { graph: GraphBackend }).graph;
      const schema = await g.schemas.schema("Concept");
      if (!schema) return { text: "" };
      const { composeNodeKey } = await import("./node-writer.js");
      const raw = await g.reader.getNodeByKey("Concept", composeNodeKey(schema, { name: cfg.name }));
      if (!raw) return { text: "" };
      const props = (raw.properties ?? {}) as Record<string, unknown>;
      const kids = await g.reader.neighbors(raw.ref_id, { edge_types: ["PARENT_OF"], direction: "forward", limit: 100 });
      const version = conceptVersionOf({
        name: String(props["name"] ?? cfg.name),
        description: typeof props["description"] === "string" ? props["description"] : null,
        docs: typeof props["docs"] === "string" ? props["docs"] : null,
        children: (kids.nodes ?? [])
          .filter((c) => c.ref_id !== raw.ref_id && c.node_type === "Concept")
          .map((c) => {
            const p = (c.properties ?? {}) as Record<string, unknown>;
            return { name: String(p["name"] ?? ""), description: typeof p["description"] === "string" ? p["description"] : null };
          }),
      });
      return withAccessedNodes({ text: String(props["docs"] ?? "") }, [
        { ref_id: raw.ref_id, node_type: "Concept", name: String(props["name"] ?? cfg.name), version },
      ]);
    },
  });

  /** Custom remote Concept-reader step emitting peer provenance via `withAccessedNodes`. */
  const customRemoteReader = defineStep({
    type: "test/custom-remote-reader",
    input: z.object({ peer: z.string(), name: z.string(), version: z.string() }),
    output: z.any(),
    async run(cfg) {
      return withAccessedNodes({ ok: true }, [
        { ref_id: `remote-${cfg.name}`, node_type: "Concept", name: cfg.name, peer: cfg.peer, version: cfg.version },
      ]);
    },
  });

  /** Reads an entire local Concept subtree (root + children + grandchildren) via typed `graph.reader`
   *  (branch-safe!) and emits `withAccessedNodes`: the root with `version` and `treeVersion`, and
   *  every page under it it read, as a step says what it read. */
  const readSubtreeStep = defineStep({
    type: "test/read-subtree",
    input: z.object({ root: z.string(), model: z.string().optional(), skipOpen: z.boolean().optional() }),
    output: z.any(),
    async run(cfg, ctx) {
      const g = (ctx.services as { graph: GraphBackend }).graph;
      const schema = await g.schemas.schema("Concept");
      if (!schema) return { text: "", model: cfg.model ?? "default" };
      const { composeNodeKey } = await import("./node-writer.js");
      const rootNode = await g.reader.getNodeByKey("Concept", composeNodeKey(schema, { name: cfg.root }));
      if (!rootNode) return { text: "", model: cfg.model ?? "default" };
      const rootProps = (rootNode.properties ?? {}) as Record<string, unknown>;
      const parts: string[] = [String(rootProps["docs"] ?? "")];
      const nodes = new Map<string, { name: string; description: string; docs: string; parents: Set<string> }>();
      nodes.set(rootNode.ref_id, {
        name: String(rootProps["name"] ?? cfg.root),
        description: typeof rootProps["description"] === "string" ? rootProps["description"] : "",
        docs: typeof rootProps["docs"] === "string" ? rootProps["docs"] : "",
        parents: new Set(),
      });
      const directChildren: Array<{ name: string; description: string }> = [];
      for (let level = [{ ref_id: rootNode.ref_id, name: String(rootProps["name"] ?? cfg.root) }]; level.length; ) {
        const next: Array<{ ref_id: string; name: string }> = [];
        for (const cur of level) {
          const kids = await g.reader.neighbors(cur.ref_id, { edge_types: ["PARENT_OF"], direction: "forward", limit: 100 });
          for (const k of kids.nodes ?? []) {
            if (k.ref_id === cur.ref_id || k.node_type !== "Concept") continue;
            const p = (k.properties ?? {}) as Record<string, unknown>;
            const kName = String(p["name"] ?? "");
            const kDesc = typeof p["description"] === "string" ? p["description"] : "";
            const kDocs = typeof p["docs"] === "string" ? p["docs"] : "";
            if (cur.ref_id === rootNode.ref_id) directChildren.push({ name: kName, description: kDesc });
            let entry = nodes.get(k.ref_id);
            if (!entry) {
              entry = { name: kName, description: kDesc, docs: kDocs, parents: new Set() };
              nodes.set(k.ref_id, entry);
              parts.push(`${kName}: ${kDocs}`);
              next.push({ ref_id: k.ref_id, name: kName });
            }
            entry.parents.add(cur.name);
          }
        }
        level = next;
      }
      const out = { text: parts.join("\n"), model: cfg.model ?? "default" };
      if (cfg.skipOpen) return out;
      const version = conceptVersionOf({
        name: String(rootProps["name"] ?? cfg.root),
        description: typeof rootProps["description"] === "string" ? rootProps["description"] : null,
        docs: typeof rootProps["docs"] === "string" ? rootProps["docs"] : null,
        children: directChildren,
      });
      const treeVersion = conceptTreeVersionOf([...nodes.values()].map((n) => ({ name: n.name, description: n.description, docs: n.docs, parents: [...n.parents] })));
      return withAccessedNodes(out, [
        { ref_id: rootNode.ref_id, node_type: "Concept", name: cfg.root, version, treeVersion },
        ...[...nodes.entries()].filter(([ref]) => ref !== rootNode.ref_id).map(([ref_id, n]) => ({ ref_id, node_type: "Concept", name: n.name })),
      ]);
    },
  });

  const stepCtx = (over: Partial<StepContext> = {}): StepContext =>
    ({
      runId: "r-test",
      path: "wf/step",
      scope: {},
      input: {},
      emit: async () => {},
      services: { graph: backend, knowledge, trials, jobs: jobsWithBudget, ...extraServices },
      ...over,
    }) as StepContext;

  const mkConcept = async (name: string, docs: string, parentRef?: string, description?: string) => {
    const { ref_id } = await backend.nodes.write({
      type: "Concept",
      data: { name, docs, ...(description ? { description } : {}) },
    });
    if (parentRef) await backend.edges.write({ edge: "PARENT_OF", source_ref_id: parentRef, target_ref_id: ref_id });
    return ref_id;
  };

  const settled = async (concept: string, ms = 30_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await trials.checks(concept, { includeSealed: true });
      assert.ok(v, `missing concept "${concept}"`);
      if (!v.running.length) return v;
      if (Date.now() > end) throw new Error(`batch for "${concept}" timed out`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  before(async () => {
    backend = await tb.open();
    await tb.wipe(backend);
    const { seedStrutDomain } = await import("./schema-seed.js");
    await seedStrutDomain(backend);
    await seedConceptSchema(backend);
    backend.schemas.invalidate();
  });

  after(async () => {
    await tb.close(backend);
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await tb.clear(backend);
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = await mkdtemp(join(tmpdir(), "strut-item2-"));
    extraServices = {};
    ws = new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") });
    store = new MemoryRunStore();
    registry = await createRegistry([
      sealedCheckStep,
      plainCheckStep,
      routingCheckStep,
      customConceptReader,
      customRemoteReader,
      readSubtreeStep,
    ] as AnyStepDef[]);
    const getRegistry = async () => registry;
    branches = createBranches({ dataDir: dir, graph: backend, inFlight: () => false });
    claims = buildClaimsAuthoring({ graph: backend, workspace: ws, branches, getRegistry });
    verifier = createVerifier({
      graph: backend,
      store,
      workspace: ws,
      branches,
      services: () => ({ dataDir: dir, graph: backend, branches, ...extraServices }),
      getRegistry,
    });
    knowledge = createKnowledge({ graph: backend, claims, verifier, store, branches });
    trials = createTrials({
      dataDir: dir,
      graph: backend,
      claims,
      verifier,
      store,
      branches,
      hasWorkflow: async (name) => !!(await ws.getWorkflow(name).catch(() => null)),
      validateParams: async (wfName, params) => {
        const flow = await ws.getWorkflow(wfName).catch(() => null);
        return flow ? grantWidenedBy(flow, params, registry) : null;
      },
      budget: async (job) => jobsWithBudget.budget(job),
      run: async (wfName, input, opts) => {
        const flow = await ws.getWorkflow(wfName);
        if (opts.params && Object.keys(opts.params).length) {
          const widened = grantWidenedBy(flow, opts.params, registry);
          if (widened) throw new Error(`params may not widen grants: ${widened}`);
        }
        const hash = await ws.getWorkflowHash(wfName);
        return runWorkflow(flow, input, registry, {
          store,
          workspace: ws,
          services: { dataDir: dir, graph: backend, branches, knowledge, trials, ...extraServices },
          workflowHash: hash ?? undefined,
          branch: opts.branch,
          trial: opts.trial,
          params: opts.params,
        });
      },
    });
    // Publish a minimal `concept-check` workflow (non-sealed, matching strut's system seed)
    // so budgeted jobs adding default `concept-check` Claims resolve cleanly.
    await ws.publishWorkflow(
      "concept-check",
      "v1",
      ["name: concept-check", "steps:", "  - id: out", "    type: pack", '    config: { supports: true, content: "ok" }'].join("\n"),
      "stub concept-check",
      undefined,
      "system",
      { source: "seed" },
    );
  });

  it("(a) grandchild Concept edit invalidates tree-scoped verdicts via treeVersion while node-scoped stays backward-compatible", async () => {
    const firm = await mkConcept("Firm", "Firm root rules.");
    const lit = await mkConcept("Litigation", "Litigation rules.", firm, "Litigation");
    const disc = await mkConcept("Discovery", "OLD_GRANDCHILD_RULE", lit, "Discovery");

    const v1 = await readConceptVersion(backend, firm);
    const tv1 = await readConceptTreeVersion(backend, firm);
    assert.ok(v1 && tv1 && v1 !== tv1);

    // Custom Concept-reader step (stamps only `version`, NOT `treeVersion`): verifyWork fills in `treeVersion`!
    const wfYaml = [
      "name: custom-reader-wf",
      "steps:",
      "  - id: read",
      "    type: test/custom-concept-reader",
      '    config: { name: "Firm" }',
      "  - id: out",
      "    type: pack",
      '    config: { text: "{{ read.text }}" }',
    ].join("\n");
    await ws.publishWorkflow("custom-reader-wf", "v1", wfYaml, "reads firm", undefined, "person", { source: "api" });

    const added = await claims.addClaim(
      {
        subjects: [{ kind: "concept", name: "Firm" }],
        text: "Includes Firm root rules",
        checks: [{ type: "test/item2-plain-check", config: { needle: "Firm root", text: "{{ input.output.text }}" } }],
      },
      admin,
    );
    assert.ok("ok" in added);

    // A tree's version is an eval's measure: a trial's run records it (an ordinary one pays nothing for it).
    const flow = await ws.getWorkflow("custom-reader-wf");
    const run1 = await runWorkflow(flow, {}, registry, {
      store,
      workspace: ws,
      services: { dataDir: dir, graph: backend },
      workflowHash: (await ws.getWorkflowHash("custom-reader-wf")) ?? undefined,
      trial: { case: "case-a", claims: [added.id] },
    });
    assert.equal(run1.status, "success");
    await verifier.verifyRun("custom-reader-wf", run1.runId);

    const evs = await claims.reader.evidenceFor(added.id, { kind: "concept", name: "Firm" });
    assert.equal(evs.length, 1);
    assert.equal(evs[0]!.source?.context?.version, v1);
    assert.equal(evs[0]!.source?.context?.treeVersion, tv1, "treeVersion stamped even when custom reader emitted version alone");

    assert.equal((await claims.reader.statusFor({ kind: "concept", name: "Firm" }, { scope: "node" }))[0]!.status.status, "supported");
    assert.equal((await claims.reader.statusFor({ kind: "concept", name: "Firm" }, { scope: "tree" }))[0]!.status.status, "supported");

    // Edit grandchild Concept `Discovery`!
    await backend.nodes.update(disc, { set: { docs: "NEW_GRANDCHILD_RULE" } });
    const v2 = await readConceptVersion(backend, firm);
    const tv2 = await readConceptTreeVersion(backend, firm);
    assert.equal(v2, v1, "single-Concept version of Firm does not change on grandchild edit");
    assert.notEqual(tv2, tv1, "whole-tree version of Firm changes on grandchild edit");

    // Single-Concept scope stays supported (backward-compatible), while tree scope invalidates to stale!
    const nodeStatus = await claims.listClaims({ kind: "concept", name: "Firm" }, { scope: "node" });
    const treeStatus = await claims.listClaims({ kind: "concept", name: "Firm" }, { scope: "tree" });
    assert.ok("ok" in nodeStatus && "ok" in treeStatus);
    assert.equal(nodeStatus.claims[0]!.status, "supported");
    assert.equal(treeStatus.claims[0]!.status, "stale", "grandchild edit invalidates old verdicts under scope: tree");

    // Branch editing only the grandchild shows `changed: true` on `knowledge/compare { tree: "Firm", scope: "tree" }` (an eval's measure; a tree's compare reads each Concept's own version by default).
    await branches.create({ name: "grand-edit", from: "main" });
    const branchDisc = await claims.reader.pageOn("Discovery", "grand-edit");
    assert.ok(branchDisc);
    await backend.nodes.update(branchDisc!, { set: { docs: "BRANCH_GRANDCHILD_RULE" } });
    const cmpTree = (await knowledge.compare!({ branch: "grand-edit", tree: "Firm", scope: "tree" })) as KnowledgeCompare;
    assert.equal(cmpTree.scope, "tree");
    assert.equal(cmpTree.claims.length, 1);
    assert.equal(cmpTree.claims[0]!.changed, true, "tree compare detects grandchild change");
    const cmpNode = (await knowledge.compare!({ branch: "grand-edit", concept: "Firm" })) as KnowledgeCompare;
    assert.equal(cmpNode.scope, "node");
    assert.equal(cmpNode.claims[0]!.changed, false, "node compare only hashes Firm + direct children names/descriptions");
  });

  it("(b) routing-miss coverage: RunTrial.root observes target Concept root even when solver misses opening it or a new child", async () => {
    const firm = await mkConcept("Firm", "Firm guidelines.");
    const sibling = await mkConcept("Other", "Unrelated Concept.");

    // Solver workflow that opens ONLY "Other" (never opens "Firm" or newly added child "FirmBriefs"!).
    const solverYaml = [
      "name: miss-solver",
      "steps:",
      "  - id: wrong",
      "    type: test/custom-concept-reader",
      '    config: { name: "Other" }',
      "  - id: out",
      "    type: pack",
      '    config: { text: "{{ wrong.text }}" }',
    ].join("\n");
    await ws.publishWorkflow("miss-solver", "v1", solverYaml, "misses Firm", undefined, "person", { source: "api" });

    const added = await claims.addClaim(
      {
        subjects: [{ kind: "concept", name: "Firm" }],
        text: "Solver opens newly added FirmBriefs Concept",
        checks: [{ type: "test/item2-routing-check", config: { requiredConcept: "FirmBriefs", concepts: "{{ input.concepts }}" } }],
      },
      admin,
    );
    assert.ok("ok" in added);

    // Branch adds new child Concept `FirmBriefs` under `Firm`.
    await branches.create({ name: "add-briefs", from: "main" });
    const bNs = branchNamespace("add-briefs");
    const bFirm = await claims.reader.pageOn("Firm", "add-briefs");
    const { ref_id: bBriefs } = await backend.nodes.write({ type: "Concept", data: { name: "FirmBriefs", description: "Brief checklist", docs: "Check citations." } }, "upsert", { namespace: bNs });
    await backend.edges.write({ edge: "PARENT_OF", source_ref_id: bFirm!, target_ref_id: bBriefs, namespace: bNs });
    const expectedVersion = await readConceptVersion(backend, bFirm!);
    const expectedTreeVersion = await readConceptTreeVersion(backend, bFirm!);

    // Run as a trial with `root: "Firm"` — solver never opens Firm or FirmBriefs!
    const caseId = testCaseId("miss-solver", { q: "draft brief" });
    const flow = await ws.getWorkflow("miss-solver");
    const run = await runWorkflow(flow, { q: "draft brief" }, registry, {
      store,
      workspace: ws,
      services: { dataDir: dir, graph: backend, branches },
      workflowHash: (await ws.getWorkflowHash("miss-solver")) ?? undefined,
      branch: "add-briefs",
      trial: { case: caseId, claims: [added.id], root: "Firm" },
    });
    assert.equal(run.status, "success");
    const verified = await verifier.verifyRun("miss-solver", run.runId);
    assert.equal(verified.evidence, 1, "routing-miss trial still records a verdict on Firm");

    const evs = await claims.reader.evidenceFor(added.id, { kind: "concept", name: "Firm" });
    assert.equal(evs.length, 1);
    assert.equal(evs[0]!.strength, -1, "routing check catches that FirmBriefs was missed");
    assert.match(evs[0]!.content ?? "", /missed FirmBriefs/);
    assert.equal(evs[0]!.source?.context?.version, expectedVersion);
    assert.equal(evs[0]!.source?.context?.treeVersion, expectedTreeVersion);
    assert.equal(evs[0]!.source?.context?.branch, "add-briefs");
    assert.equal(evs[0]!.source?.context?.case, caseId);
    assert.equal(evs[0]!.source?.context?.trial, true);
    void firm;
    void sibling;
  });

  it("(c) remote Concept provenance: peer graph/graph-get propagates version and verifyWork stamps SourceContext.remoteConcepts read-only", async () => {
    // Boot a live peer Strut server ("openlaw") holding remote Concept "Law" -> "Motions".
    const savedApi = process.env["STRUT_API_KEY"];
    const savedPeer = process.env["STRUT_PEER_KEY"];
    const peerDir = await mkdtemp(join(tmpdir(), "strut-item2-peer-"));
    const peerBackend = await tb.open();
    // Use an isolated peer namespace when Neo4j shares one DB, or separate Ladybug DB!
    let peerStrut: Strut | undefined;
    try {
      const PEER_KEY = "item2-peer-key";
      process.env["STRUT_API_KEY"] = "item2-full-key";
      process.env["STRUT_PEER_KEY"] = PEER_KEY;
      if (tb.kind === "ladybug") {
        await tb.wipe(peerBackend);
        const { seedStrutDomain } = await import("./schema-seed.js");
        await seedStrutDomain(peerBackend);
        await seedConceptSchema(peerBackend);
      }
      const { ref_id: lawRef } = await peerBackend.nodes.write({
        type: "Concept",
        data: { name: "Law", description: "Federal law", docs: "Federal civil procedure rules." },
      });
      const { ref_id: motRef } = await peerBackend.nodes.write({
        type: "Concept",
        data: { name: "Motions", description: "Motion practice", docs: "Rule 12(b)(6)." },
      });
      await peerBackend.edges.write({ edge: "PARENT_OF", source_ref_id: lawRef, target_ref_id: motRef });
      const peerLawVersion = await readConceptVersion(peerBackend, lawRef);
      assert.ok(peerLawVersion);

      peerStrut = await createStrut({
        workspace: new WorkspaceManager(join(peerDir, "ws")),
        graph: peerBackend,
        store: new MemoryRunStore(),
        serveUi: false,
        scheduler: false,
        enableChat: false,
        concepts: false,
        views: false,
        jamie: false,
        knowledge: false,
        job: false,
        orchestrator: false,
        builder: false,
      });
      const port = await peerStrut.listen(0, "127.0.0.1");
      const pStore = peerStore(new MemorySecretStore());
      await pStore.set({ id: "openlaw", baseUrl: `http://127.0.0.1:${port}`, token: PEER_KEY });
      extraServices = { peers: peersCapability(pStore) };

      // Local Concept "Firm" with a Claim; NO local Concept or Claim for "Law"!
      await mkConcept("Firm", "Apply remote Law faithfully.");
      const added = await claims.addClaim(
        {
          subjects: [{ kind: "concept", name: "Firm" }],
          text: "Cites remote Law",
          checks: [{ type: "test/item2-plain-check", config: { needle: "Federal civil procedure", text: "{{ input.output.law }}" } }],
        },
        admin,
      );
      assert.ok("ok" in added);

      // Workflow 1: opens local "Firm" + reads remote "openlaw:Law" via graph/graph-get { peer } + custom remote reader.
      const hybridYaml = [
        "name: hybrid-solver",
        "steps:",
        "  - id: firm",
        "    type: test/custom-concept-reader",
        '    config: { name: "Firm" }',
        "  - id: law",
        "    type: graph/graph-get",
        '    config: { node_type: "Concept", name: "Law", children: "PARENT_OF", peer: "openlaw" }',
        "  - id: custom",
        "    type: test/custom-remote-reader",
        '    config: { peer: "openlaw", name: "Rule 12(b)", version: "custom-v9" }',
        "  - id: out",
        "    type: pack",
        '    config: { firm: "{{ firm.text }}", law: "{{ law.properties.docs }}" }',
      ].join("\n");
      await ws.publishWorkflow("hybrid-solver", "v1", hybridYaml, "hybrid", undefined, "person", { source: "api" });

      const run1 = await runWorkflow(await ws.getWorkflow("hybrid-solver"), {}, registry, {
        store,
        workspace: ws,
        services: { dataDir: dir, graph: backend, ...extraServices },
        workflowHash: (await ws.getWorkflowHash("hybrid-solver")) ?? undefined,
      });
      assert.equal(run1.status, "success", JSON.stringify(run1.error));
      await verifier.verifyRun("hybrid-solver", run1.runId);

      const evs = await claims.reader.evidenceFor(added.id, { kind: "concept", name: "Firm" });
      assert.equal(evs.length, 1);
      assert.equal(evs[0]!.strength, 1);
      assert.deepEqual(evs[0]!.source?.context?.remoteConcepts, {
        "openlaw:Law": peerLawVersion,
        "openlaw:Rule 12(b)": "custom-v9",
      });

      // Workflow 2: reads ONLY remote "openlaw:Law" (no local Concept, no RunTrial.root) → writes zero local Concept Evidence!
      const remoteOnlyYaml = [
        "name: remote-only",
        "steps:",
        "  - id: law",
        "    type: graph/graph-get",
        '    config: { node_type: "Concept", name: "Law", peer: "openlaw" }',
      ].join("\n");
      await ws.publishWorkflow("remote-only", "v1", remoteOnlyYaml, "remote only", undefined, "person", { source: "api" });
      const run2 = await runWorkflow(await ws.getWorkflow("remote-only"), {}, registry, {
        store,
        workspace: ws,
        services: { dataDir: dir, graph: backend, ...extraServices },
        workflowHash: (await ws.getWorkflowHash("remote-only")) ?? undefined,
      });
      assert.equal(run2.status, "success");
      const v2 = await verifier.verifyRun("remote-only", run2.runId);
      assert.equal(v2.evidence, 0, "remote peer Concepts never trigger local Concept claims");
    } finally {
      await peerStrut?.close();
      await tb.close(peerBackend);
      await rm(peerDir, { recursive: true, force: true });
      if (savedApi === undefined) delete process.env["STRUT_API_KEY"];
      else process.env["STRUT_API_KEY"] = savedApi;
      if (savedPeer === undefined) delete process.env["STRUT_PEER_KEY"];
      else process.env["STRUT_PEER_KEY"] = savedPeer;
    }
  });

  it("(d) multi-Concept knowledge/test (changes + from), atomic knowledge/use, TestCase.params, and budgeted-job gating", async () => {
    const firm = await mkConcept("Firm", "Firm root.");
    await mkConcept("Playbook", "OLD_PLAYBOOK", firm, "Playbook");
    await mkConcept("Legacy", "LEGACY_DROP_ME", firm, "Legacy");

    // Solver reads whole Firm subtree AND echoes its `params.model`.
    const solverYaml = [
      "name: tree-solver",
      "params:",
      "  model: default-model",
      "  tools: [exec]",
      "steps:",
      "  - id: sub",
      "    type: test/read-subtree",
      '    config: { root: "Firm", model: "{{ params.model }}" }',
      "  - id: out",
      "    type: pack",
      '    config: { text: "{{ sub.text }}", model: "{{ sub.model }}" }',
    ].join("\n");
    await ws.publishWorkflow("tree-solver", "v1", solverYaml, "tree solver", undefined, "person", { source: "api" });
    // Agent workflow with narrow default `agentTools` to test `grantWidenedBy` on `TestCase.params`.
    const agentWfYaml = [
      "name: narrow-agent",
      "params:",
      "  tools: [log]",
      "steps:",
      "  - id: a",
      "    type: agent",
      '    config: { prompt: "hi", agentTools: "{{ params.tools }}" }',
    ].join("\n");
    await ws.publishWorkflow("narrow-agent", "v1", agentWfYaml, "narrow agent", undefined, "person", { source: "api" });

    // Budgeted job contexts vs admin page vs trial vs unbudgeted.
    const adminPageCtx = stepCtx({ workflow: PAGE_CALL, path: PAGE_CALL, app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true }, actor: "ada" });
    const budgetJobCtx = stepCtx({ budgetJob: "exp-job-1", actor: "ada", agentTool: true });
    const trialWithBudgetCtx = stepCtx({ budgetJob: "exp-job-1", trial: { case: "c0", claims: [] }, actor: "ada" });
    const plainCtx = stepCtx({ actor: "ada" });

    // 1. Budgeted job CAN add a non-sealed claim via knowledge/add-check, while sealed: true and sealed Check closures stay refused!
    const addedByJob = (await knowledgeAddCheck.run(
      { concept: "Firm", text: "Includes UPDATED_PLAYBOOK and BRIEF_V2" },
      budgetJobCtx,
    )) as { ok: true; id: string };
    assert.equal(addedByJob.ok, true);
    // Replace with deterministic plain check for fast offline test, and verify budgeted job cannot add sealed claim or sealed check closure.
    await claims.retireClaim(addedByJob.id, admin);
    await assert.rejects(
      () => knowledgeAddCheck.run({ concept: "Firm", text: "secret attempt", sealed: true }, budgetJobCtx),
      /sealed/i,
    );
    await assert.rejects(
      () =>
        knowledgeAddCheck.run(
          { concept: "Firm", text: "sealed check attempt", checks: [{ type: "test/item2-sealed-check", config: { needle: "x", text: "x" } }] },
          budgetJobCtx,
        ),
      /sealed/i,
    );

    // Add deterministic check as admin page.
    const claim = (await knowledgeAddCheck.run(
      {
        concept: "Firm",
        text: "Tree has BRIEF_V2 and uses custom model",
        checks: [{ type: "test/item2-plain-check", config: { needle: "BRIEF_V2", text: "{{ input.output.text }}" } }],
      },
      adminPageCtx,
    )) as { ok: true; id: string };

    // 2. TestCase.params: budgeted job sets cases with `params`; widening `agentTools` is refused!
    await assert.rejects(
      () =>
        knowledgeCases.run(
          { claim: claim.id, cases: [{ workflow: "narrow-agent", input: {}, params: { tools: ["log", "exec"] } }] },
          budgetJobCtx,
        ),
      /widen/,
    );
    const setRes = (await knowledgeCases.run(
      {
        claim: claim.id,
        cases: [{ workflow: "tree-solver", input: { task: "brief" }, params: { model: "alt-family-v1" } }],
      },
      budgetJobCtx,
    )) as { ok: true; cases: Array<{ id: string; params?: Record<string, unknown> }> };
    assert.equal(setRes.ok, true);
    assert.deepEqual(setRes.cases[0]!.params, { model: "alt-family-v1" });
    assert.equal(setRes.cases[0]!.id, testCaseId("tree-solver", { task: "brief" }, { model: "alt-family-v1" }));

    // 3. Unbudgeted non-admin AND trial-with-budgetJob are refused across knowledge/{cases,trial,test,sample,add-check,use} (and checks/compare in trial).
    for (const ctx of [plainCtx, trialWithBudgetCtx]) {
      await assert.rejects(() => knowledgeCases.run({ claim: claim.id, cases: [] }, ctx));
      await assert.rejects(() => knowledgeTrial.run({ claim: claim.id, n: 1 }, ctx));
      await assert.rejects(() => knowledgeTest.run({ root: "Firm", changes: [{ concept: "Playbook", docs: "x" }], n: 1 }, ctx));
      await assert.rejects(() => knowledgeSample.run({ workflow: "tree-solver", run: "1" }, ctx));
      await assert.rejects(() => knowledgeAddCheck.run({ concept: "Firm", text: "nope" }, ctx));
      await assert.rejects(() => knowledgeUse.run({ test: "t1" }, ctx));
    }
    await assert.rejects(() => knowledgeChecks.run({ concept: "Firm" }, trialWithBudgetCtx), /trial/);
    await assert.rejects(() => knowledgeCompare.run({ branch: "nope", concept: "Firm" }, trialWithBudgetCtx), /trial/);

    // 4. Multi-Concept `knowledge/test` t1 via budgeted job: edit Playbook, add Briefs under Firm, remove Legacy.
    const t1 = (await knowledgeTest.run(
      {
        root: "Firm",
        changes: [
          { concept: "Playbook", docs: "UPDATED_PLAYBOOK" },
          { concept: "Briefs", docs: "BRIEF_V1", description: "Brief guide", parent: "Firm" },
          { concept: "Legacy", docs: null },
        ],
        n: 2,
      },
      budgetJobCtx,
    )) as { ok: true; test: string; batch: { total: number } };
    assert.equal(t1.ok, true);
    assert.equal(t1.batch.total, 4, "2 base + 2 changed samples");
    const afterT1 = await settled("Firm");
    assert.deepEqual(await branches.list(), [], "test branch dropped after t1 settles");
    const t1View = afterT1.tests.find((x) => x.id === t1.test)!;
    assert.ok(t1View && t1View.root === "Firm" && t1View.live === true);
    assert.equal(t1View.page.samples[claim.id]!.length, 2);
    assert.equal(t1View.change.samples[claim.id]!.length, 2);
    assert.ok(t1View.change.samples[claim.id]!.every((s) => s.supports === false), "BRIEF_V1 does not yet contain BRIEF_V2");

    // Verify `TestCase.params` actually reached the solver run!
    const sampleRunId = t1View.change.samples[claim.id]![0]!.run;
    const sampleOpened = (await knowledgeSample.run({ workflow: "tree-solver", run: sampleRunId }, budgetJobCtx)) as {
      output?: { text: string; model: string };
    };
    assert.equal(sampleOpened.output?.model, "alt-family-v1", "TestCase.params forwarded to solver run");
    assert.ok(sampleOpened.output?.text.includes("UPDATED_PLAYBOOK"));
    assert.ok(sampleOpened.output?.text.includes("BRIEF_V1"));
    assert.ok(!sampleOpened.output?.text.includes("LEGACY_DROP_ME"), "removed Concept absent on branch");

    // 5. Chain `knowledge/test` t2 (`from: t1.test`) updating `Briefs` (added in t1!) to `BRIEF_V2`!
    const t2 = (await knowledgeTest.run(
      {
        root: "Firm",
        from: t1.test,
        changes: [{ concept: "Briefs", docs: "BRIEF_V2" }],
        n: 2,
      },
      budgetJobCtx,
    )) as { ok: true; test: string; batch: { total: number } };
    assert.equal(t2.ok, true);
    assert.equal(t2.batch.total, 2, "base side reused t1's 2 verdicts at t1.sides[1].treeVersion, running only 2 on changed side!");
    const afterT2 = await settled("Firm");
    assert.deepEqual(await branches.list(), [], "both test-<id> and test-<id>-base branches cleaned up");
    const t2View = afterT2.tests.find((x) => x.id === t2.test)!;
    assert.equal(t2View.from, t1.test);
    assert.equal(t2View.live, true);
    assert.deepEqual(t2View.page.samples[claim.id]!.map((s) => s.supports), [false, false]);
    assert.deepEqual(t2View.change.samples[claim.id]!.map((s) => s.supports), [true, true]);

    // 6. `knowledge/use` stays restricted to admin page or accepted proposal — refused for budgeted job directly!
    await assert.rejects(() => knowledgeUse.run({ test: t2.test }, budgetJobCtx), /is an admin's/);

    // 7. Atomic `knowledge/use`: if ANY Concept in `changes` is from git with no writable checkout, refuse BEFORE ANY WRITE!
    const gitSource: PageSource = { name: "Playbook", set: "pkg/acme/legal/", file: "Playbook.md", why: "not opened as a repo" };
    const guardedTrials = createTrials({
      dataDir: dir,
      graph: backend,
      claims,
      verifier,
      store,
      branches,
      sources: {
        fromGit: async (names: Iterable<string>) => {
          const m = new Map<string, PageSource>();
          for (const n of names) if (n === "Playbook") m.set(n, gitSource);
          return m;
        },
        pageOf: async () => null,
        propose: async () => ({ proposed: [], skipped: [] }),
      } as unknown as ConceptSources,
      hasWorkflow: async () => true,
      run: async () => {
        throw new Error("should not run");
      },
    });
    const refusedUse = await guardedTrials.use({ test: t2.test, proposer: { workflow: "job", runId: "r1", path: "p" } });
    assert.ok("error" in refusedUse);
    assert.match(refusedUse.error, /Playbook.*not opened as a repo/);
    // Verify atomic refusal: NONE of the ordinary changes (Briefs, Legacy) were written to main!
    const briefsBefore = await claims.reader.subjectRefId({ kind: "concept", name: "Briefs" });
    const legacyBefore = await claims.reader.subjectRefId({ kind: "concept", name: "Legacy" });
    assert.equal(briefsBefore, null, "Briefs was NOT created on main when atomic use refused");
    assert.ok(legacyBefore, "Legacy was NOT deleted on main when atomic use refused");

    // 8. Accepted proposal (`ctx.proposal`) calls `knowledge/use` on t2 → lands ALL cumulative changes (t1 + t2) atomically!
    const proposalCtx = stepCtx({
      proposal: { id: "prop-1", step: "knowledge/use", by: { workflow: "job", runId: "r1", path: "p" } } as unknown as StepContext["proposal"],
      actor: "ada",
    });
    const used = (await knowledgeUse.run({ test: t2.test }, proposalCtx)) as { ok: true; landed?: true };
    assert.deepEqual(used, { ok: true, landed: true });

    // Confirm all 3 cumulative changes landed on main: Playbook updated, Briefs created under Firm with BRIEF_V2, Legacy deleted!
    const d = backend.dialect;
    const pbRow = (await backend.query(`MATCH ${d.node("c", "Concept", { namespace: "$ns", name: "$name" })} WHERE ${d.live("c")} RETURN c.docs AS docs`, { ns: backend.namespace, name: "Playbook" }))[0];
    assert.equal(pbRow?.["docs"], "UPDATED_PLAYBOOK");
    const brRow = (await backend.query(`MATCH ${d.node("p", "Concept", { namespace: "$ns", name: "$root" })}-[r:PARENT_OF]->${d.node("c", "Concept", { namespace: "$ns", name: "$child" })} WHERE ${d.edgeLive("r")} AND ${d.live("c")} RETURN c.docs AS docs`, { ns: backend.namespace, root: "Firm", child: "Briefs" }))[0];
    assert.equal(brRow?.["docs"], "BRIEF_V2");
    assert.equal(await claims.reader.subjectRefId({ kind: "concept", name: "Legacy" }), null, "Legacy removed on main");
  });

  const ok = <T extends { ok: true }>(r: T | { error: string }): T => {
    assert.ok(!("error" in r), "error" in r ? r.error : "");
    return r as T;
  };

  it("(f) a multi-Concept test can be used, run again and undone; a change that leaves a Concept under nothing is refused; a trial's root is its claim's tree", async () => {
    const firm = await mkConcept("Firm", "Firm root.");
    const playbook = await mkConcept("Playbook", "PLAYBOOK", firm);
    await mkConcept("Clause", "CLAUSE", playbook);
    await mkConcept("Legacy", "LEGACY", firm, "Old guide");
    await mkConcept("Elsewhere", "ELSEWHERE");
    await ws.publishWorkflow(
      "tree-solver-f",
      "v1",
      ["name: tree-solver-f", "steps:", "  - id: sub", "    type: test/read-subtree", '    config: { root: "Firm" }', "  - id: out", "    type: pack", '    config: { text: "{{ sub.text }}" }'].join("\n"),
      "tree solver",
      undefined,
      "person",
      { source: "api" },
    );
    const adminPageCtx = stepCtx({ workflow: PAGE_CALL, path: PAGE_CALL, app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true }, actor: "ada" });
    const claim = (await knowledgeAddCheck.run(
      { concept: "Firm", text: "The tree keeps its legacy guide", checks: [{ type: "test/item2-plain-check", config: { needle: "LEGACY", text: "{{ input.output.text }}" } }] },
      adminPageCtx,
    )) as { ok: true; id: string };
    ok(await trials.setCases({ claim: claim.id, cases: [{ workflow: "tree-solver-f", input: { task: "f" } }] }));

    // Under nothing: a parent removed while a Concept under it stays, or a new one put under it.
    const keepsChild = await trials.test({ root: "Firm", changes: [{ concept: "Playbook", docs: null }], n: 1 });
    assert.ok("error" in keepsChild && /removing "Playbook" would leave "Clause" under nothing/.test(keepsChild.error), JSON.stringify(keepsChild));
    const underRemoved = await trials.test({ root: "Firm", changes: [{ concept: "Legacy", docs: null }, { concept: "Briefs", docs: "B", parent: "Legacy" }], n: 1 });
    assert.ok("error" in underRemoved && /"Briefs" is put under "Legacy", which the same change removes/.test(underRemoved.error), JSON.stringify(underRemoved));

    // A trial's root is its claim's Concept or one above it, never an unrelated tree.
    const elsewhere = await trials.trial({ claim: claim.id, n: 1, root: "Elsewhere" });
    assert.ok("error" in elsewhere && /is not "Firm" or a Concept above it/.test(elsewhere.error), JSON.stringify(elsewhere));

    // Remove Legacy and describe Playbook; test it, use it.
    const t = ok(await trials.test({ root: "Firm", changes: [{ concept: "Legacy", docs: null }, { concept: "Playbook", docs: "PLAYBOOK_V2", description: "Now described" }], n: 1 }));
    await settled("Firm");
    ok(await trials.use({ test: t.test, by: "ada" }));
    assert.equal(await claims.reader.subjectRefId({ kind: "concept", name: "Legacy" }), null);

    // Run again: the side it was tried against now puts Legacy back under Firm on its branch,
    // so its samples land on that side's tree, as the first run's did.
    const again = ok(await trials.test({ test: t.test, n: 1 }));
    assert.equal(again.batch.total, 2);
    const view = (await settled("Firm")).tests.find((x) => x.id === t.test)!;
    assert.equal(view.page.samples[claim.id]!.length + view.change.samples[claim.id]!.length, 4, "each side holds both runs' samples");

    // Use it again: undone, Legacy back under Firm and Playbook's description cleared.
    ok(await trials.use({ test: t.test, by: "ada" }));
    const d = backend.dialect;
    const under = await backend.query(
      `MATCH ${d.node("p", "Concept", { namespace: "$ns", name: "$parent" })}-[r:PARENT_OF]->${d.node("c", "Concept", { namespace: "$ns", name: "$child" })} WHERE ${d.edgeLive("r")} AND ${d.live("c")} RETURN c.docs AS docs, c.description AS description`,
      { ns: backend.namespace, parent: "Firm", child: "Legacy" },
    );
    assert.deepEqual([under[0]?.["docs"], under[0]?.["description"]], ["LEGACY", "Old guide"]);
    const pb = (await backend.query(`MATCH ${d.node("c", "Concept", { namespace: "$ns", name: "$name" })} WHERE ${d.live("c")} RETURN c.docs AS docs, c.description AS description`, { ns: backend.namespace, name: "Playbook" }))[0];
    assert.equal(pb?.["docs"], "PLAYBOOK");
    assert.ok(!pb?.["description"], "the description the test added is cleared");
  });

  it("(e) statistical compare & fractional pass_rate rollup across multi-Claim TestCases (including sealed Claims)", async () => {
    const firm = await mkConcept("Firm", "BASE_RULES");
    await mkConcept("Checklist", "CHECKLIST_V1", firm, "Checklist");

    const solverYaml = [
      "name: eval-solver",
      "steps:",
      "  - id: sub",
      "    type: test/read-subtree",
      '    config: { root: "Firm" }',
      "  - id: out",
      "    type: pack",
      '    config: { text: "{{ sub.text }} {{ input.task }}" }',
    ].join("\n");
    await ws.publishWorkflow("eval-solver", "v1", solverYaml, "eval solver", undefined, "person", { source: "api" });

    // 4 Claims on Firm (2 public, 2 sealed; policy: "manual" so each only fires on
    // trial cases that test it, matching real rubric Claims):
    //   c1 (public): always passes ("BASE_RULES")
    //   c2 (public): always passes ("CHECKLIST_")
    //   c3 (sealed): passes only on branch ("CHECKLIST_V2")
    //   c4 (sealed): passes only on branch ("CHECKLIST_V2")
    const mkClaim = async (text: string, needle: string, sealed: boolean) => {
      const r = await claims.addClaim(
        {
          subjects: [{ kind: "concept", name: "Firm" }],
          text,
          sealed,
          checks: [{ type: sealed ? "test/item2-sealed-check" : "test/item2-plain-check", policy: "manual", config: { needle, text: "{{ input.output.text }}" } }],
        },
        admin,
      );
      assert.ok("ok" in r, "error" in r ? r.error : "");
      return r.id;
    };
    const c1 = await mkClaim("Cites base rules", "BASE_RULES", false);
    const c2 = await mkClaim("Cites checklist", "CHECKLIST_", false);
    const c3 = await mkClaim("Rubric criterion 3 (sealed)", "CHECKLIST_V2", true);
    const c4 = await mkClaim("Rubric criterion 4 (sealed)", "CHECKLIST_V2", true);

    // Case A tests ALL 4 claims (main: 2/4 = 0.50 per run; branch: 4/4 = 1.00 per run).
    // Case B tests ONLY c1 & c2 (main: 2/2 = 1.00 per run; branch: 2/2 = 1.00 per run).
    const caseA = { workflow: "eval-solver", input: { task: "case-A" } };
    const caseB = { workflow: "eval-solver", input: { task: "case-B" } };
    const caseAId = testCaseId(caseA.workflow, caseA.input);
    const caseBId = testCaseId(caseB.workflow, caseB.input);
    await trials.setCases({ claim: c1, cases: [caseA, caseB] });
    await trials.setCases({ claim: c2, cases: [caseA, caseB] });
    await trials.setCases({ claim: c3, cases: [caseA] });
    await trials.setCases({ claim: c4, cases: [caseA] });

    // Create candidate branch editing child Concept `Checklist` to `CHECKLIST_V2`.
    await branches.create({ name: "better-tree", from: "main" });
    const branchChecklist = await claims.reader.pageOn("Checklist", "better-tree");
    await backend.nodes.update(branchChecklist!, { set: { docs: "CHECKLIST_V2" } });

    // Run 4 trial runs of Case A and 4 trial runs of Case B on BOTH main and branch.
    const flow = await ws.getWorkflow("eval-solver");
    const hash = (await ws.getWorkflowHash("eval-solver")) ?? undefined;
    for (const branch of [undefined, "better-tree"] as const) {
      for (let i = 0; i < 4; i++) {
        for (const [c, claimIds] of [
          [caseA, [c1, c2, c3, c4]],
          [caseB, [c1, c2]],
        ] as const) {
          const cid = testCaseId(c.workflow, c.input);
          const r = await runWorkflow(flow, c.input, registry, {
            store,
            workspace: ws,
            services: { dataDir: dir, graph: backend, branches },
            workflowHash: hash,
            ...(branch ? { branch } : {}),
            trial: { case: cid, claims: [...claimIds], root: "Firm" },
          });
          assert.equal(r.status, "success");
          await verifier.verifyRun("eval-solver", r.runId);
        }
      }
    }

    // The optimizer's budgeted job compares the open claims alone; a sealed harness (an eval's own workflow) sees them all.
    const optimizer = (await knowledgeCompare.run({ branch: "better-tree", tree: "Firm", scope: "tree" }, stepCtx({ budgetJob: "exp-job-2", agentTool: true }))) as KnowledgeCompare;
    assert.ok(optimizer.claims.every((x) => !x.sealed), "no sealed claim reaches the optimizer");
    const harnessCtx = stepCtx({ workflow: "grader", frame: { workflow: "grader", sealed: true } });
    const cmp = (await knowledgeCompare.run({ branch: "better-tree", tree: "Firm", scope: "tree" }, harnessCtx)) as KnowledgeCompare;
    assert.equal(cmp.scope, "tree");
    assert.equal(cmp.claims.length, 4);

    // Every Claim sees `changed: true` because child Checklist changed `treeVersion`.
    for (const row of cmp.claims) assert.equal(row.changed, true);

    const row3 = cmp.claims.find((x) => x.id === c3)!;
    const row4 = cmp.claims.find((x) => x.id === c4)!;
    for (const r of [row3, row4]) {
      assert.equal(r.sealed, true);
      assert.deepEqual(r.main.count, { passed: 0, judged: 4, low: 0 });
      assert.deepEqual(r.branch.count, { passed: 4, judged: 4, low: Math.pow(0.05, 1 / 4) });
      assert.ok(Math.abs(r.p! - 2 / 70) < 1e-12, `expected two-sided p = 2/70, got ${r.p}`);
      assert.equal(r.shareDelta, 1);
      assert.equal(r.outcome, "better");
    }
    const row1 = cmp.claims.find((x) => x.id === c1)!;
    assert.equal(row1.outcome, "same");
    assert.equal(row1.p, 1);
    assert.equal(row1.shareDelta, 0);
    assert.deepEqual(row1.main.count, { passed: 8, judged: 8, low: Math.pow(0.05, 1 / 8) });

    // Per-TestCase fractional pass_rate rollups:
    const cmpA = cmp.cases.find((x) => x.caseId === caseAId)!;
    const cmpB = cmp.cases.find((x) => x.caseId === caseBId)!;
    assert.ok(cmpA && cmpB);
    assert.deepEqual(cmpA.main, { runs: 4, passed: 8, judged: 16, mean_pass_rate: 0.5 });
    assert.deepEqual(cmpA.branch, { runs: 4, passed: 16, judged: 16, mean_pass_rate: 1 });
    assert.deepEqual(cmpB.main, { runs: 4, passed: 8, judged: 8, mean_pass_rate: 1 });
    assert.deepEqual(cmpB.branch, { runs: 4, passed: 8, judged: 8, mean_pass_rate: 1 });

    // Suite reward rollup: unweighted mean across Case A (0.5) & Case B (1.0) = 0.75 → 1.0 (delta +0.25).
    assert.equal(cmp.suite.main_pass_rate, 0.75);
    assert.equal(cmp.suite.branch_pass_rate, 1);
    assert.equal(cmp.suite.delta, 0.25);
    assert.equal(cmp.suite.passed_main, 16);
    assert.equal(cmp.suite.judged_main, 24);
    assert.equal(cmp.suite.passed_branch, 24);
    assert.equal(cmp.suite.judged_branch, 24);
    // Over runs: main's case-A runs each fail a claim (4 of 8 runs pass), the branch's all pass (8 of 8).
    assert.deepEqual([cmp.suite.runs_main, cmp.suite.runs_passed_main, cmp.suite.runs_branch, cmp.suite.runs_passed_branch], [8, 4, 8, 8]);
    assert.equal(cmp.suite.p, fisherExactTwoSided(4, 8, 8, 8));

    // Also verify `ClaimListing.count` on `listClaims(..., { scope: "tree", includeSealed: true })`.
    const listed = await claims.listClaims({ kind: "concept", name: "Firm" }, { scope: "tree", includeSealed: true });
    assert.ok("ok" in listed);
    const listedC1 = listed.claims.find((x) => x.id === c1)!;
    assert.deepEqual(listedC1.count, { passed: 8, judged: 8, low: Math.pow(0.05, 1 / 8) });
  });
});
