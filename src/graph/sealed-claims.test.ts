/**
 * Sealed Claims (Item 1, Contract §1):
 *   - Sealed `Claim`, `Check`, and `Evidence` nodes (and their edges) live in
 *     the reserved namespace `SEALED_CLAIMS_NAMESPACE = "sealed"` with zero
 *     schema changes to Jarvis-shared `Claim` / `Check` / `Evidence`.
 *   - `TestCase` stays in the default namespace so one replay feeds both public
 *     and sealed Claims.
 *   - Ordinary `graph/*` reads (`graph/graph-search`, `graph/graph-get`,
 *     `graph/graph-neighbors`, `graph/find`, `graph/query`), `meta/list-claims`,
 *     `meta/verify-run`, and unauthenticated/non-`includeSealed` `GET /claims`
 *     never see sealed Claims, Checks, or Evidence, and reject explicit
 *     `namespace: "sealed"`.
 *   - `verifyRun` executes sealed Checks and records sealed Evidence.
 *   - `ai` publishers are refused `sealed: true` and sealed Check closures;
 *     admin edits (`editClaim`, `addCheck`, `editCheck`) inherit the parent
 *     Claim's namespace.
 *   - `knowledge/add-check` supports optional `checks` and `sealed: true` for
 *     non-`ai` admin/package workflows; `knowledge/{checks,compare,claims}`
 *     require `includeSealed: true` and refuse it inside `ctx.trial`.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { defineStep, type StepContext, type StepRegistry } from "../core.js";
import { coreRegistry } from "../steps/registry.js";
import { runWorkflow } from "../runner.js";
import { MemoryRunStore } from "../store.js";
import { buildAuthoringCapability, AI_PUBLISHER } from "../authoring.js";
import { buildClaimsAuthoring, type ClaimActor, type ClaimsAuthoring } from "../claims-authoring.js";
import { claimsRoutes } from "../claims-routes.js";
import { createVerifier, type Verifier } from "../verify.js";
import { createKnowledge, type KnowledgeCapability } from "../knowledge.js";
import { createTrials, type TrialsCapability } from "../trials.js";
import { createBranches } from "../branches.js";
import { projectRun } from "./projector.js";
import { SEALED_CLAIMS_NAMESPACE, CLAIM_TYPE, CHECK_TYPE, EVIDENCE_TYPE, TESTCASE_TYPE, assertSealedNamespaceFree } from "./claims.js";
import { EvalRawQueryRefused, PAGE_CALL, SEALED_NAMESPACE, mayQueryRaw, withEval } from "./scope.js";
import { holdStep } from "../packages/fence.js";
import { nodeClaimsCapability } from "../claims-authoring.js";
import { readQuery } from "./query.js";
import { findNodes } from "./find.js";
import graphSearch from "../steps/lib/graph/graph-search.js";
import graphGet from "../steps/lib/graph/graph-get.js";
import graphNeighbors from "../steps/lib/graph/graph-neighbors.js";
import graphFind from "../steps/lib/graph/find.js";
import graphQuery from "../steps/lib/graph/query.js";
import metaListClaims from "../steps/lib/meta/list-claims.js";
import knowledgeAddCheck from "../steps/lib/knowledge/add-check.js";
import knowledgeCases from "../steps/lib/knowledge/cases.js";
import knowledgeChecks from "../steps/lib/knowledge/checks.js";
import knowledgeCompare from "../steps/lib/knowledge/compare.js";
import knowledgeClaims from "../steps/lib/knowledge/claims.js";
import knowledgeTest from "../steps/lib/knowledge/test.js";
import type { GraphBackend } from "./backend.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { seedConceptSchema, testBackends } from "./test-util.js";

/** The one job with a budget on file in these tests (`jobs.budget`). */
const BUDGETED_JOB = "exp-job-1";
const jobsWithBudget = { budget: async (job: string) => (job === BUDGETED_JOB ? { usd: 100, spentUsd: 0, leftUsd: 100 } : undefined) };

const RUBRIC_TEXT = "SECRET_RUBRIC_NEEDLE_ALPHA must cite section 9B verbatim";
const CHECK_NAME = "SECRET_CHECK_BETA";
const EVIDENCE_REASONING = "SECRET_EVIDENCE_REASONING_GAMMA verified section 9B";
const PUBLIC_TEXT = "PUBLIC_CLAIM_VISIBLE_DELTA";
const PUBLIC_REASONING = "PUBLIC_EVIDENCE_EPSILON";

const sealedGraderStep = defineStep({
  type: "test/sealed-grader",
  sealed: true,
  input: z.object({ verdict: z.boolean().default(true), note: z.string().default(EVIDENCE_REASONING) }),
  output: z.any(),
  async run(cfg) {
    return { supports: cfg.verdict, content: cfg.note };
  },
});

const plainCheckStep = defineStep({
  type: "test/plain-check",
  input: z.object({ note: z.string().default(PUBLIC_REASONING) }),
  output: z.any(),
  async run(cfg) {
    return { supports: true, content: cfg.note };
  },
});

const boomStep = defineStep({
  type: "test/boom",
  input: z.object({ text: z.string() }),
  output: z.any(),
  async run(cfg) {
    throw new Error(`cannot answer "${cfg.text}"`);
  },
});

const echoStep = defineStep({
  type: "test/echo",
  input: z.object({ text: z.string() }),
  output: z.any(),
  async run(cfg) {
    return { echoed: cfg.text };
  },
});

for (const tb of testBackends()) describe(`sealed claims on ${tb.name}`, { skip: tb.skip }, () => {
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
  const admin: ClaimActor = { publisher: "person", scoped: false, concepts: true };
  const aiScoped: ClaimActor = { publisher: AI_PUBLISHER, scoped: true };
  const aiUnscoped: ClaimActor = { publisher: AI_PUBLISHER, scoped: false, concepts: true };

  before(async () => {
    backend = await tb.open();
    dir = await mkdtemp(join(tmpdir(), "strut-sealed-claims-"));
    await tb.wipe(backend);
    const { seedStrutDomain } = await import("./schema-seed.js");
    await seedStrutDomain(backend);
    await seedConceptSchema(backend);
    backend.schemas.invalidate();
  });

  after(async () => {
    await tb.close(backend);
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await tb.clear(backend);
    ws = new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") });
    store = new MemoryRunStore();
    registry = {
      ...coreRegistry(),
      [sealedGraderStep.type]: sealedGraderStep,
      [plainCheckStep.type]: plainCheckStep,
      [echoStep.type]: echoStep,
      [boomStep.type]: boomStep,
      [graphSearch.type]: graphSearch,
      [graphGet.type]: graphGet,
      [graphNeighbors.type]: graphNeighbors,
      [graphFind.type]: graphFind,
      [graphQuery.type]: graphQuery,
      [metaListClaims.type]: metaListClaims,
      [knowledgeAddCheck.type]: knowledgeAddCheck,
      [knowledgeChecks.type]: knowledgeChecks,
      [knowledgeCompare.type]: knowledgeCompare,
      [knowledgeClaims.type]: knowledgeClaims,
    } as StepRegistry;
    const getRegistry = async () => registry;
    branches = createBranches({ dataDir: dir, graph: backend });
    claims = buildClaimsAuthoring({ graph: backend, workspace: ws, branches, getRegistry });
    verifier = createVerifier({
      graph: backend,
      store,
      workspace: ws,
      branches,
      services: () => ({ dataDir: dir, graph: backend }),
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
      budget: async (job) => (job === BUDGETED_JOB ? { usd: 100, spentUsd: 0, leftUsd: 100 } : undefined),
      run: async (wfName, input, opts) => {
        const flow = await ws.getWorkflow(wfName);
        const hash = await ws.getWorkflowHash(wfName);
        return runWorkflow(flow, input, registry, {
          store,
          workspace: ws,
          services: { dataDir: dir, graph: backend, knowledge, trials, branches },
          workflowHash: hash ?? undefined,
          branch: opts.branch,
          trial: opts.trial,
        });
      },
    });
  });

  const stepCtx = (extra: Partial<StepContext<any>> = {}): StepContext<any> =>
    ({
      runId: "r-test",
      path: "test/step",
      scope: {},
      input: {},
      emit: async () => {},
      services: { dataDir: dir, graph: backend, knowledge, trials, jobs: jobsWithBudget },
      ...extra,
    }) as unknown as StepContext<any>;

  it("hides sealed Claim text, Check config, and Evidence reasoning from all graph/* reads, meta/list-claims, and unauthenticated GET /claims while verifyRun executes and records Evidence", async () => {
    const wfYaml = `name: solver-flow\nsteps:\n  - id: out\n    type: test/echo\n    config:\n      text: "{{ input.prompt }}"\n`;
    await ws.publishWorkflow("solver-flow", "v1", wfYaml, "solver workflow", undefined, "ai", { source: "agent" });

    // Add one public claim and one sealed claim with a sealed grader check.
    const pub = await claims.addClaim(
      {
        subjects: [{ kind: "workflow", name: "solver-flow" }],
        text: PUBLIC_TEXT,
        checks: [{ type: "test/plain-check", name: "public-check", config: { note: PUBLIC_REASONING } }],
      },
      admin,
    );
    assert.ok("ok" in pub, "error" in pub ? pub.error : "");

    const sealed = await claims.addClaim(
      {
        subjects: [{ kind: "workflow", name: "solver-flow" }],
        text: RUBRIC_TEXT,
        sealed: true,
        checks: [{ type: "test/sealed-grader", name: CHECK_NAME, config: { verdict: true, note: EVIDENCE_REASONING } }],
      },
      admin,
    );
    assert.ok("ok" in sealed, "error" in sealed ? sealed.error : "");

    // Execute the workflow, project its run, and verify it.
    const flow = await ws.getWorkflow("solver-flow");
    const hash = await ws.getWorkflowHash("solver-flow");
    const run = await runWorkflow(flow, { prompt: "hello" }, registry, {
      store,
      workspace: ws,
      services: { dataDir: dir, graph: backend },
      workflowHash: hash ?? undefined,
    });
    assert.equal(run.status, "success");
    await projectRun(backend, store, "solver-flow", run.runId);

    const verified = await verifier.verifyRun("solver-flow", run.runId, { explicit: true });
    assert.equal(verified.evidence, 2, "verifyRun executes BOTH public and sealed checks");
    assert.equal(verified.checks.length, 2);
    assert.ok(verified.checks.some((c) => c.claimId === sealed.id && c.sealed === true && "ran" in c.lastVerify));

    // Confirm raw graph storage: sealed Claim, Check, and Evidence live in namespace "sealed".
    const sealedClaimRow = await claims.reader.getClaim(sealed.id, { includeSealed: true });
    assert.ok(sealedClaimRow?.sealed === true);
    const sealedCheckRow = await claims.reader.getCheck(sealed.checks[0]!, { includeSealed: true });
    assert.ok(sealedCheckRow?.sealed === true);
    const sealedEvRows = await claims.reader.evidenceFor(sealed.id, { kind: "workflow", name: "solver-flow" }, { includeSealed: true });
    assert.equal(sealedEvRows.length, 1);
    assert.equal(sealedEvRows[0]!.content, EVIDENCE_REASONING);

    const d = backend.dialect;
    const nsRows = await backend.query(
      `MATCH ${d.node("e", EVIDENCE_TYPE, { id: "$id" })} RETURN e.namespace AS ns`,
      { id: sealedEvRows[0]!.id },
    );
    assert.equal(nsRows[0]?.["ns"], SEALED_CLAIMS_NAMESPACE);

    // 1. graph/graph-search: neither rubric text, check name, nor evidence reasoning leaks.
    for (const q of ["SECRET_RUBRIC_NEEDLE_ALPHA", "SECRET_CHECK_BETA", "SECRET_EVIDENCE_REASONING_GAMMA"]) {
      const res = await graphSearch.run({ q, limit: 20 }, stepCtx());
      assert.ok(!JSON.stringify(res).includes(q), `graph/graph-search must not leak ${q}`);
    }
    const typedSearch = await graphSearch.run({ q: "SECRET_RUBRIC_NEEDLE_ALPHA", type: "Claim,Check,Evidence", limit: 20 }, stepCtx());
    assert.ok(!JSON.stringify(typedSearch).includes("SECRET_RUBRIC_NEEDLE_ALPHA"));
    const explicitNsSearch = await graphSearch.run({ q: "SECRET", namespace: SEALED_CLAIMS_NAMESPACE, limit: 10 }, stepCtx());
    assert.match(String(explicitNsSearch), /INVALID_NAMESPACE|reserved/i, "graph/graph-search rejects namespace: sealed");

    // 2. graph/graph-get: sealed Claim, Check, and Evidence ref_ids are invisible, and namespace: "sealed" is rejected.
    for (const ref_id of [sealedClaimRow!.ref_id, sealedCheckRow!.ref_id, sealedEvRows[0]!.ref_id]) {
      const got = await graphGet.run({ ref_id, required: false }, stepCtx());
      assert.equal(typeof got, "string", `graph/graph-get must not return sealed node ${ref_id}`);
      assert.match(String(got), /not found/i);
    }
    const wfRef = await claims.reader.subjectRefId({ kind: "workflow", name: "solver-flow" });
    assert.ok(wfRef);
    const badGet = await graphGet.run({ ref_id: wfRef!, namespace: SEALED_CLAIMS_NAMESPACE, required: false }, stepCtx());
    assert.match(String(badGet), /INVALID_NAMESPACE|reserved/i, "graph/graph-get rejects namespace: sealed");

    // 3. graph/graph-neighbors: traversing from workflow, run, or sealed claim exposes zero sealed nodes.
    const wfNeighbors = await graphNeighbors.run({ ref_id: wfRef! }, stepCtx());
    const wfNeighborsText = JSON.stringify(wfNeighbors);
    assert.ok(wfNeighborsText.includes(PUBLIC_TEXT), "public claim is visible as a neighbor");
    assert.ok(!wfNeighborsText.includes(RUBRIC_TEXT), "sealed claim must not appear in workflow neighbors");
    assert.ok(!wfNeighborsText.includes(sealedClaimRow!.ref_id));
    const sealedNeighbors = await graphNeighbors.run({ ref_id: sealedClaimRow!.ref_id }, stepCtx());
    assert.ok(!JSON.stringify(sealedNeighbors).includes(RUBRIC_TEXT));
    const badNeighbors = await graphNeighbors.run({ ref_id: wfRef!, namespace: SEALED_CLAIMS_NAMESPACE }, stepCtx());
    assert.match(String(badNeighbors), /INVALID_NAMESPACE|reserved/i, "graph/graph-neighbors rejects namespace: sealed");

    // 4. graph/find: Claim, Check, and Evidence finds hide sealed nodes and reject namespace: "sealed".
    for (const node_type of [CLAIM_TYPE, CHECK_TYPE, EVIDENCE_TYPE]) {
      const found = await findNodes(backend, { node_type });
      const text = JSON.stringify(found);
      assert.ok(!text.includes(RUBRIC_TEXT) && !text.includes(CHECK_NAME) && !text.includes(EVIDENCE_REASONING), `graph/find(${node_type}) hides sealed`);
      await assert.rejects(() => findNodes(backend, { node_type, namespace: SEALED_CLAIMS_NAMESPACE }), /reserved/i);
      const stepRes = await graphFind.run({ node_type, namespace: SEALED_CLAIMS_NAMESPACE }, stepCtx());
      assert.match(String(stepRes), /reserved/i);
    }

    // 5. graph/query: raw Cypher is NOT refused for anyone outside an eval while
    // sealed claims exist (regular users pay nothing); an eval's run (a trial, a job
    // that runs trials) reads with raw queries off; a reader held to a list that does
    // not name `sealed` is refused, as for any namespace it cannot read.
    const raw = await readQuery(backend, `MATCH ${d.node("c", CLAIM_TYPE)} RETURN c.id AS id`);
    assert.ok(raw.rowCount >= 1, "an ordinary raw query runs while sealed claims exist");
    const ordinaryStep = await graphQuery.run({ cypher: `MATCH ${d.node("c", CLAIM_TYPE)} RETURN count(c) AS n` }, stepCtx());
    assert.ok(typeof ordinaryStep === "object", "graph/query answers an ordinary caller");
    await assert.rejects(() => readQuery(withEval(backend, () => true), `MATCH ${d.node("c", CLAIM_TYPE)} RETURN c.claim_text AS t`), EvalRawQueryRefused);
    await assert.rejects(
      () => graphQuery.run({ cypher: `MATCH ${d.node("c", CLAIM_TYPE)} RETURN c.claim_text AS t` }, stepCtx({ services: { graph: withEval(backend, () => true) } })),
      /eval/i,
      "graph/query refuses inside an eval's run",
    );
    let evalNow = false;
    const sometimes = withEval(backend, () => evalNow);
    assert.ok((await readQuery(sometimes, `MATCH ${d.node("c", CLAIM_TYPE)} RETURN c.id AS id`)).rowCount >= 1, "a job that runs no eval queries");
    evalNow = true;
    await assert.rejects(() => readQuery(sometimes, `MATCH ${d.node("c", CLAIM_TYPE)} RETURN c.id AS id`), EvalRawQueryRefused, "asked at each query: once its job runs an eval");
    assert.equal(await mayQueryRaw({ namespaces: ["default"] }, backend.reader, backend.namespace, async () => true), false, "a list that does not name sealed does not cover a graph that holds it");
    assert.equal(await mayQueryRaw({ namespaces: ["default", SEALED_NAMESPACE] }, backend.reader, backend.namespace, async () => true), true);
    assert.equal(SEALED_NAMESPACE, SEALED_CLAIMS_NAMESPACE, "scope.ts keeps the reserved name as text");

    // 6. meta/list-claims & meta/verify-run hide sealed claims.
    const authoring = buildAuthoringCapability({ workspace: ws, store, getRegistry: async () => registry, claims, verifier });
    const metaListed = (await metaListClaims.run(
      { subject: { kind: "workflow", name: "solver-flow" } },
      stepCtx({ services: { authoring } }),
    )) as { ok: true; claims: Array<{ id: string; text: string }> };
    assert.equal(metaListed.ok, true);
    assert.deepEqual(metaListed.claims.map((c) => c.id), [pub.id]);
    assert.ok(!JSON.stringify(metaListed).includes(RUBRIC_TEXT));

    const metaVerified = (await authoring.verifyRun("solver-flow", run.runId)) as { checks: Array<{ claimId: string }> };
    assert.ok(!metaVerified.checks.some((c) => c.claimId === sealed.id), "meta/verify-run strips sealed check entries");

    // 7. GET /claims & GET /workflows/:name/evidence auth & includeSealed matrix.
    const prevKey = process.env["STRUT_API_KEY"];
    const prevPeerKey = process.env["STRUT_PEER_KEY"];
    process.env["STRUT_API_KEY"] = "admin-secret-key";
    process.env["STRUT_PEER_KEY"] = "peer-secret-key";
    try {
      const app = new Hono();
      const asked: unknown[] = [];
      const trials = { samples: async (workflow: string, o: unknown) => (asked.push([workflow, o]), { samples: [] }) };
      claimsRoutes(app, { claims, verifier, trials });

      // Default GET /claims (no includeSealed) hides sealed claims.
      const defaultRes = await app.request("/claims?kind=workflow&name=solver-flow");
      assert.equal(defaultRes.status, 200);
      const defaultBody = (await defaultRes.json()) as { claims: Array<{ id: string }> };
      assert.deepEqual(defaultBody.claims.map((c) => c.id), [pub.id]);

      // Unauthenticated GET /claims?includeSealed=true is rejected 401.
      const unauthSealed = await app.request("/claims?kind=workflow&name=solver-flow&includeSealed=true");
      assert.equal(unauthSealed.status, 401);

      // Peer-key GET /claims?includeSealed=true is rejected 401 (admin key required).
      const peerSealed = await app.request("/claims?kind=workflow&name=solver-flow&includeSealed=true", {
        headers: { authorization: "Bearer peer-secret-key" },
      });
      assert.equal(peerSealed.status, 401);

      // Authenticated admin GET /claims?includeSealed=true returns both public and sealed with evidence.
      const adminSealed = await app.request("/claims?kind=workflow&name=solver-flow&includeSealed=true", {
        headers: { authorization: "Bearer admin-secret-key" },
      });
      assert.equal(adminSealed.status, 200);
      const adminBody = (await adminSealed.json()) as { claims: Array<{ id: string; text: string; sealed?: true; status: string; latest?: { content?: string } }> };
      assert.equal(adminBody.claims.length, 2);
      const gotSealed = adminBody.claims.find((c) => c.id === sealed.id);
      assert.ok(gotSealed);
      assert.equal(gotSealed!.sealed, true);
      assert.equal(gotSealed!.text, RUBRIC_TEXT);
      assert.equal(gotSealed!.status, "supported");
      assert.equal(gotSealed!.latest?.content, EVIDENCE_REASONING);

      // GET /workflows/:name/evidence also hides sealed evidence unless admin passes includeSealed=true.
      const evDefault = (await (await app.request("/workflows/solver-flow/evidence")).json()) as { evidence: Array<{ claim: { id: string } }> };
      assert.deepEqual(evDefault.evidence.map((e) => e.claim.id), [pub.id]);
      assert.equal((await app.request("/workflows/solver-flow/evidence?includeSealed=true")).status, 401);
      const evAdmin = (await (await app.request("/workflows/solver-flow/evidence?includeSealed=true", {
        headers: { authorization: "Bearer admin-secret-key" },
      })).json()) as { evidence: Array<{ claim: { id: string } }> };
      assert.equal(evAdmin.evidence.length, 2);
      assert.ok(evAdmin.evidence.some((e) => e.claim.id === sealed.id));

      // A workflow's samples are everything its model saw: the admin key alone reads them, sealed claims or not.
      assert.equal((await app.request("/workflows/solver-flow/samples")).status, 401);
      assert.equal((await app.request("/workflows/solver-flow/samples", { headers: { authorization: "Bearer peer-secret-key" } })).status, 401);
      const admin = { headers: { authorization: "Bearer admin-secret-key" } };
      assert.equal((await app.request("/workflows/solver-flow/samples?transcripts=1&includeSealed=true&branch=main&limit=5", admin)).status, 200);
      assert.equal((await app.request("/workflows/solver-flow/samples?limit=201", admin)).status, 400);
      assert.deepEqual(asked, [["solver-flow", { limit: 5, branch: "main", includeSealed: true, transcripts: true }]]);
    } finally {
      if (prevKey === undefined) delete process.env["STRUT_API_KEY"];
      else process.env["STRUT_API_KEY"] = prevKey;
      if (prevPeerKey === undefined) delete process.env["STRUT_PEER_KEY"];
      else process.env["STRUT_PEER_KEY"] = prevPeerKey;
    }
  });

  it("refuses sealed: true and sealed Check closures for ai publisher, and inherits sealed namespace on editClaim/addCheck/editCheck", async () => {
    const wfYaml = `name: candidate\nsteps:\n  - id: out\n    type: test/echo\n    config:\n      text: "ok"\n`;
    await ws.publishWorkflow("candidate", "v1", wfYaml, "candidate", undefined, "ai", { source: "agent" });

    // AI publisher cannot author sealed claims or sealed check closures.
    for (const ai of [aiScoped, aiUnscoped]) {
      const r1 = await claims.addClaim(
        { subjects: [{ kind: "workflow", name: "candidate" }], text: "cannot seal", sealed: true, checks: [{ type: "test/plain-check", config: {} }] },
        ai,
      );
      assert.ok("error" in r1);
      assert.match(r1.error, /sealed claims cannot be authored by an AI publisher/i);

      const r2 = await claims.addClaim(
        { subjects: [{ kind: "workflow", name: "candidate" }], text: "cannot embed grader", checks: [{ type: "test/sealed-grader", config: {} }] },
        ai,
      );
      assert.ok("error" in r2);
      assert.match(r2.error, /sealed/i);
    }

    // Admin creates a sealed claim, then edits the claim, adds a check, and edits a check: all stay in "sealed".
    const made = await claims.addClaim(
      { subjects: [{ kind: "workflow", name: "candidate" }], text: "original sealed", sealed: true, checks: [{ type: "test/sealed-grader", config: { verdict: true } }] },
      admin,
    );
    assert.ok("ok" in made);

    // AI cannot edit, retire, add checks to, or inspect the sealed claim.
    assert.ok("error" in (await claims.editClaim(made.id, "tampered", aiScoped)));
    assert.ok("error" in (await claims.retireClaim(made.id, aiScoped)));
    assert.ok("error" in (await claims.addCheck(made.id, { type: "test/plain-check", config: {} }, aiScoped)));

    const edited = await claims.editClaim(made.id, "updated sealed", admin);
    assert.ok("ok" in edited && edited.superseded === made.id);
    const addedCheck = await claims.addCheck(edited.id, { type: "test/sealed-grader", name: "second-grader", config: { verdict: true } }, admin);
    assert.ok("ok" in addedCheck);
    const editedCheck = await claims.editCheck(addedCheck.id, { name: "second-grader-v2" }, admin);
    assert.ok("ok" in editedCheck);

    // Successor claim and added/edited checks are ALL sealed and hidden from default reads.
    assert.equal((await claims.reader.getClaim(edited.id, { includeSealed: true }))?.sealed, true);
    assert.equal(await claims.reader.getClaim(edited.id), null);
    assert.equal((await claims.reader.getCheck(editedCheck.id, { includeSealed: true }))?.sealed, true);
    assert.equal(await claims.reader.getCheck(editedCheck.id), null);
    const listedDefault = await claims.listClaims({ kind: "workflow", name: "candidate" });
    assert.ok("ok" in listedDefault && listedDefault.claims.length === 0);
    const listedSealed = await claims.listClaims({ kind: "workflow", name: "candidate" }, { includeSealed: true });
    assert.ok("ok" in listedSealed && listedSealed.claims.length === 1 && listedSealed.claims[0]!.id === edited.id);
  });

  it("seals by caller identity alone: a person's admin page and a sealed workflow create and read sealed claims; an ordinary workflow, an agent, a budgeted job (the optimizer) and a trial never do", async () => {
    await backend.nodes.write({ type: "Concept", data: { name: "Firm", description: "Firm rules", docs: "Original rules." } }, "upsert");
    const wfYaml = `name: solver\nsteps:\n  - id: out\n    type: test/echo\n    config:\n      text: "{{ input.q }}"\n`;
    await ws.publishWorkflow("solver", "v1", wfYaml, "solver", undefined, "person", { source: "api" });

    const adminPageCtx = stepCtx({ workflow: PAGE_CALL, path: PAGE_CALL, app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true } });
    const harnessCtx = stepCtx({ workflow: "grader", frame: { workflow: "grader", sealed: true } });
    const agentInHarnessCtx = stepCtx({ workflow: "grader", frame: { workflow: "grader", sealed: true }, agentTool: true });
    const ordinaryWorkflowCtx = stepCtx({ workflow: "solver", frame: { workflow: "solver" } });
    const budgetedJobCtx = stepCtx({ budgetJob: BUDGETED_JOB, job: BUDGETED_JOB, workflow: "job", frame: { workflow: "job" } });
    const unbudgetedJobCtx = stepCtx({ budgetJob: "just-a-job", job: "just-a-job", workflow: "job", frame: { workflow: "job" } });
    const trialCtx = stepCtx({ workflow: "grader", frame: { workflow: "grader", sealed: true }, trial: { case: "c", claims: [] } });
    const sealedAdd = (text: string) => ({ concept: "Firm", text, sealed: true, checks: [{ type: "test/sealed-grader", name: CHECK_NAME, config: { verdict: true, note: EVIDENCE_REASONING } }] });

    // CREATE: a sealed harness and the admin page may seal a claim.
    const added = (await knowledgeAddCheck.run(sealedAdd(RUBRIC_TEXT), harnessCtx)) as { ok: true; id: string };
    assert.equal(added.ok, true);
    const byAdmin = (await knowledgeAddCheck.run(sealedAdd("admin's sealed rubric"), adminPageCtx)) as { ok: true; id: string };
    assert.equal(byAdmin.ok, true);
    // ...nobody else: an agent inside the harness, the optimizer's budgeted job, an ordinary workflow, a job with no budget, a trial.
    await assert.rejects(() => knowledgeAddCheck.run(sealedAdd("agent's"), agentInHarnessCtx), /sealed claim|admin/i);
    await assert.rejects(() => knowledgeAddCheck.run(sealedAdd("optimizer's"), budgetedJobCtx), /sealed claim/i);
    await assert.rejects(() => knowledgeAddCheck.run(sealedAdd("workflow's"), ordinaryWorkflowCtx), /admin's, or a budgeted job's/i);
    await assert.rejects(() => knowledgeAddCheck.run(sealedAdd("no budget"), unbudgetedJobCtx), /admin's, or a budgeted job's/i, "a job is budgeted only when a budget was read");
    await assert.rejects(() => knowledgeAddCheck.run(sealedAdd("solver's"), trialCtx), /trial/i);
    // A budgeted job adds OPEN claims, as the AI.
    const open = (await knowledgeAddCheck.run({ concept: "Firm", text: PUBLIC_TEXT, checks: [{ type: "test/plain-check", config: {} }] }, budgetedJobCtx)) as { ok: true; id: string };
    assert.equal(open.ok, true);
    assert.equal((await claims.reader.getClaim(open.id))?.speaker_name, AI_PUBLISHER);
    // Identity is the context's, never the input's: trials.addCheck takes no publisher.
    const viaCap = await trials.addCheck({ concept: "Firm", text: "a custom step's try", sealed: true, checks: [{ type: "test/plain-check", config: {} }] }, ordinaryWorkflowCtx);
    assert.ok("error" in viaCap && /sealed claim/i.test(viaCap.error));

    // Shared TestCase in the default namespace, linking open and sealed claims.
    const sharedCase = { workflow: "solver", input: { q: "case-1" } };
    const sc1 = await trials.setCases({ claim: added.id, cases: [sharedCase] });
    const sc2 = await trials.setCases({ claim: open.id, cases: [sharedCase] });
    assert.ok("ok" in sc1 && "ok" in sc2);
    assert.equal(sc1.cases[0]!.id, sc2.cases[0]!.id);
    const d = backend.dialect;
    const tcRows = await backend.query(`MATCH ${d.node("t", TESTCASE_TYPE, { id: "$id" })} RETURN t.namespace AS ns`, { id: sc1.cases[0]!.id });
    assert.equal(tcRows[0]?.["ns"], backend.namespace, "TestCase stays in default namespace");
    assert.deepEqual(await claims.reader.claimsOfTestCase(sc1.cases[0]!.id), [open.id]);

    // READ: knowledge/{checks,claims,compare} show sealed claims to the admin page and a sealed harness alone.
    await branches.create({ name: "exp-1", from: "main" });
    const ids = async (ctx: StepContext<any>) => {
      const checks = ((await knowledgeChecks.run({ concept: "Firm" }, ctx)) as { checks: Array<{ id: string }> }).checks.map((c) => c.id).sort();
      const listed = ((await knowledgeClaims.run({}, ctx)) as { concepts: Array<{ claims: Array<{ id: string }> }> }).concepts.flatMap((c) => c.claims.map((x) => x.id)).sort();
      const compared = ((await knowledgeCompare.run({ branch: "exp-1", concept: "Firm" }, ctx)) as { claims: Array<{ id: string }> }).claims.map((c) => c.id).sort();
      assert.deepEqual(listed, checks);
      assert.deepEqual(compared, checks);
      return checks;
    };
    const all = [added.id, byAdmin.id, open.id].sort();
    assert.deepEqual(await ids(adminPageCtx), all);
    assert.deepEqual(await ids(harnessCtx), all);
    for (const ctx of [stepCtx(), ordinaryWorkflowCtx, agentInHarnessCtx, budgetedJobCtx, unbudgetedJobCtx]) {
      assert.deepEqual(await ids(ctx), [open.id], "the optimizer, an agent and an ordinary caller see open claims alone");
    }
    // No parameter widens it.
    const asked = (await knowledgeChecks.run({ concept: "Firm", includeSealed: true } as never, budgetedJobCtx)) as { checks: Array<{ id: string }> };
    assert.deepEqual(asked.checks.map((c) => c.id), [open.id]);
    await assert.rejects(() => knowledgeChecks.run({ concept: "Firm" }, trialCtx), /trial/i);

    // A HIDDEN task: a case sealed claims alone test. The optimizer may not have it by setting that claim's cases…
    await ws.publishWorkflow("breaks", "v1", wfYaml.replace("name: solver", "name: breaks").replace("test/echo", "test/boom"), "breaks", undefined, "person", { source: "api" });
    const hiddenCase = { workflow: "breaks", input: { q: "nobody tells the optimizer" } };
    const both = await trials.setCases({ claim: added.id, cases: [sharedCase, hiddenCase] });
    assert.ok("ok" in both);
    const hiddenId = both.cases.find((c) => c.id !== sc1.cases[0]!.id)!.id;
    assert.deepEqual([...(await claims.reader.openTestCases([sc1.cases[0]!.id, hiddenId]))], [sc1.cases[0]!.id]);
    await assert.rejects(() => knowledgeCases.run({ claim: added.id, cases: [] }, budgetedJobCtx), /sealed/);
    assert.equal((await claims.reader.testCasesFor(added.id, { includeSealed: true })).length, 2, "nothing was changed");
    // …nor by running it: a test names it by its id, and a run of it that fails says no more than that.
    const tested = async (ctx: StepContext<any>) => {
      const r = (await knowledgeTest.run({ concept: "Firm", docs: `Changed for ${ctx.job ?? "an admin"}.`, n: 1 }, ctx)) as { cases: Array<{ id: string; request?: string }> };
      for (let i = 0; i < 200 && (await trials.checks("Firm"))!.running.length; i++) await new Promise((r) => setTimeout(r, 50));
      return Object.fromEntries(r.cases.map((c) => [c.id, c.request]));
    };
    const forJob = await tested(budgetedJobCtx);
    assert.deepEqual(Object.keys(forJob).sort(), [sc1.cases[0]!.id, hiddenId].sort());
    assert.equal(forJob[hiddenId], undefined);
    assert.match(forJob[sc1.cases[0]!.id]!, /case-1/);
    const problemFor = async (ctx: StepContext<any>) => ((await knowledgeChecks.run({ concept: "Firm" }, ctx)) as { problem?: string }).problem!;
    assert.match(await problemFor(budgetedJobCtx), /a hidden task's run failed/);
    assert.doesNotMatch(await problemFor(budgetedJobCtx), /nobody tells/);
    assert.match(await problemFor(adminPageCtx), /cannot answer "nobody tells the optimizer"/);
    assert.match((await tested(adminPageCtx))[hiddenId]!, /nobody tells/);
  });

  it("node claims and custom steps take identity from the run, never the input: a custom step can neither seal nor read sealed, and node/verify strips sealed outcomes", async () => {
    const { parseTypeFile } = await import("../packages/graph-types.js");
    const { registerTypes } = await import("../apps/graph-types.js");
    const envType = parseTypeFile("EnvTask", "graph/EnvTask.yaml", "type_description: task\nattributes:\n  name: string\nkey_spec: name\nindex: [name]\ntitle_key: name\n");
    await registerTypes(backend, [envType.input], []);
    backend.schemas.invalidate();
    await backend.nodes.write({ type: "EnvTask", data: { name: "t1" } }, "upsert");
    const nodeClaims = nodeClaimsCapability({ claims, verifier, workspace: ws });
    const node = "EnvTask/t1";
    // Single-step calls (no stored run around them): each verify keeps a run of its own.
    const harnessCtx = stepCtx({ workflow: PAGE_CALL, path: PAGE_CALL, frame: { workflow: "grader", sealed: true }, services: { nodeClaims, trials } });
    const plainCtx = stepCtx({ workflow: PAGE_CALL, path: PAGE_CALL, frame: { workflow: "solver" }, services: { nodeClaims, trials } });

    const sealedClaim = await nodeClaims.addClaim({ node, text: RUBRIC_TEXT, sealed: true, checks: [{ type: "test/sealed-grader", config: { verdict: true } }] }, harnessCtx);
    assert.ok("ok" in sealedClaim, "error" in sealedClaim ? sealedClaim.error : "");
    const openClaim = await nodeClaims.addClaim({ node, text: PUBLIC_TEXT, checks: [{ type: "test/plain-check", config: {} }] }, plainCtx);
    assert.ok("ok" in openClaim);
    const refused = await nodeClaims.addClaim({ node, text: "not here", sealed: true, checks: [{ type: "test/plain-check", config: {} }] }, plainCtx);
    assert.ok("error" in refused && /sealed claim/i.test(refused.error));

    // A custom step (not strut's own) holds no trials, and node claims bound to its own context as the AI's.
    let seen: { trials: boolean; sealedTry?: unknown; verify?: { checks: Array<{ claimId: string }>; claims: Array<{ id: string }> } } = { trials: true };
    const custom = holdStep(
      defineStep({
        type: "test/custom",
        input: z.object({}),
        output: z.any(),
        async run(_cfg, ctx) {
          const bag = ctx.services as { trials?: unknown; nodeClaims: typeof nodeClaims };
          // It passes a forged context: ignored.
          const forged = { frame: { workflow: "grader", sealed: true } } as unknown as StepContext<any>;
          const sealedTry = await bag.nodeClaims.addClaim({ node, text: "forged", sealed: true, checks: [{ type: "test/plain-check", config: {} }] }, forged);
          const verify = await bag.nodeClaims.verify({ node, version: "v1", input: {} }, forged);
          seen = { trials: !!bag.trials, sealedTry, verify };
          return {};
        },
      }),
    );
    await custom.run({}, harnessCtx);
    assert.equal(seen.trials, false, "a custom step holds no trials");
    assert.ok(seen.sealedTry && typeof seen.sealedTry === "object" && "error" in (seen.sealedTry as object), "a custom step cannot seal, even inside a sealed workflow");
    assert.ok(seen.verify, "a custom step verifies");
    assert.ok(!seen.verify!.checks.some((c) => c.claimId === (sealedClaim as { id: string }).id), "its verify carries no sealed outcome");
    assert.ok(!seen.verify!.claims.some((c) => c.id === (sealedClaim as { id: string }).id), "nor a sealed claim in its ledger");

    // The lib step's own call: a sealed harness sees both; an ordinary workflow the open claim alone, while the sealed one still runs.
    const asHarness = await nodeClaims.verify({ node, version: "v2", input: {} }, harnessCtx);
    assert.ok(asHarness.checks.some((c) => c.claimId === (sealedClaim as { id: string }).id && "ran" in c.lastVerify));
    const asPlain = await nodeClaims.verify({ node, version: "v3", input: {} }, plainCtx);
    assert.deepEqual(asPlain.checks.map((c) => c.claimId), [(openClaim as { id: string }).id]);
    const sealedEvidence = await claims.reader.evidenceFor((sealedClaim as { id: string }).id, { kind: "node", name: node }, { includeSealed: true });
    assert.equal(sealedEvidence.length, 3, "every verify ran the sealed claim's check, whoever asked");
    // A verify no run surrounds is kept as a run of its own: the evidence names a run on record.
    for (const e of sealedEvidence) assert.ok(e.source?.run_id && (await store.getRunSummary(e.source.run_key ?? "", e.source.run_id)), "its source run is on record");

    // Reading, sharing and taking off: to anyone but a sealed caller the sealed claim is not there.
    await backend.nodes.write({ type: "EnvTask", data: { name: "t2" } }, "upsert");
    const sealedId = (sealedClaim as { id: string }).id;
    const plainList = await nodeClaims.list({ node }, plainCtx);
    assert.ok("ok" in plainList, JSON.stringify(plainList));
    assert.deepEqual(plainList.claims.map((c) => c.id), [(openClaim as { id: string }).id]);
    const harnessList = await nodeClaims.list({ node }, harnessCtx);
    assert.ok("ok" in harnessList && harnessList.claims.some((c) => c.id === sealedId && c.sealed), "a sealed harness reads it");
    const plainAttach = await nodeClaims.attach({ node: "EnvTask/t2", claim: sealedId }, plainCtx);
    assert.ok("error" in plainAttach && /not found/.test(plainAttach.error), JSON.stringify(plainAttach));
    const plainRemove = await nodeClaims.remove({ node, claim: sealedId }, plainCtx);
    assert.ok("error" in plainRemove && /is not on EnvTask\/t1/.test(plainRemove.error), JSON.stringify(plainRemove));
    assert.ok(await claims.reader.getClaim(sealedId, { includeSealed: true }), "and it stands");
  });

  it("regular users pay nothing: a person's edit reads nothing extra, sealed claims live only in sealed things, and the reserved namespace is checked at boot", async () => {
    // 1. A person's retire reads no claim before the writer does; the AI's reads the one it must hide sealed ones from.
    let reads = 0;
    const counted = new Proxy(backend, { get: (t, k) => (k === "query" ? async (c: string, p?: Record<string, unknown>) => (reads++, t.query(c, p)) : Reflect.get(t, k)) }) as GraphBackend;
    const countedClaims = buildClaimsAuthoring({ graph: counted, workspace: ws, branches, getRegistry: async () => registry });
    await ws.publishWorkflow("plain-wf", "v1", `name: plain-wf\nsteps:\n  - id: out\n    type: test/echo\n    config:\n      text: "x"\n`, "plain", undefined, "person", { source: "api" });
    const mk = async (text: string) => {
      const r = await claims.addClaim({ subjects: [{ kind: "workflow", name: "plain-wf" }], text, checks: [{ type: "test/plain-check", config: {} }] }, admin);
      assert.ok("ok" in r);
      return r.id;
    };
    const [c1, c2] = [await mk("one"), await mk("two")];
    reads = 0;
    assert.ok("ok" in (await countedClaims.retireClaim(c1, admin)));
    const byPerson = reads;
    reads = 0;
    assert.ok("ok" in (await countedClaims.retireClaim(c2, aiUnscoped)));
    assert.equal(byPerson, reads - 1, "a person's edit does no claim-visibility read");

    // 2. A `claims:` block seals a claim only in a sealed workflow's own YAML.
    const block = (name: string, sealed: boolean) =>
      `name: ${name}\n${sealed ? "sealed: true\n" : ""}steps:\n  - id: out\n    type: test/echo\n    config:\n      text: "x"\nclaims:\n  - text: "${name} rubric"\n    sealed: true\n    checks:\n      - type: test/plain-check\n        config: {}\n`;
    await ws.publishWorkflow("ordinary-wf", "v1", block("ordinary-wf", false), "ordinary", undefined, "person", { source: "api" });
    await ws.publishWorkflow("harness-wf", "v1", block("harness-wf", true), "harness", undefined, "person", { source: "api" });
    const outcomes = await claims.reconcileWorkflowClaims(["ordinary-wf", "harness-wf"]);
    const ordinary = outcomes.find((x) => x.name === "ordinary-wf")!;
    const harness = outcomes.find((x) => x.name === "harness-wf")!;
    assert.match(ordinary.error ?? "", /sealed workflow/i, "an ordinary workflow's YAML is read by the AI: no sealed claim in it");
    assert.equal(harness.added, 1);
    assert.equal((await claims.reader.claimsFor({ kind: "workflow", name: "harness-wf" }, { includeSealed: true }))[0]?.sealed, true);
    assert.equal((await claims.reader.claimsFor({ kind: "workflow", name: "ordinary-wf" }, { includeSealed: true })).length, 0);

    // 3. A package's files are public: its sealed claims are never written (nor duplicated, nor made open), its open ones are.
    await ws.publishWorkflow("acme/pkg/flow", "v1", `name: acme/pkg/flow\nsteps:\n  - id: out\n    type: test/echo\n    config:\n      text: "x"\n`, "pkg", undefined, "acme/pkg", { source: "install" });
    const entry = {
      subject: { kind: "workflow" as const, name: "acme/pkg/flow" },
      claims: [
        { text: "package rubric", sealed: true, checks: [{ type: "test/plain-check", config: {} }] },
        { text: "package open claim", checks: [{ type: "test/plain-check", config: {} }] },
      ],
    };
    for (let i = 0; i < 2; i++) {
      const [out] = await claims.applyPackageClaims([entry], "acme/pkg");
      assert.match(out!.error ?? "", /1 sealed claim\(s\) not written/);
    }
    const pkgClaims = await claims.reader.claimsFor({ kind: "workflow", name: "acme/pkg/flow" }, { includeSealed: true });
    assert.deepEqual(pkgClaims.map((c) => [c.claim_text, !!c.sealed]), [["package open claim", false]], "written once, open, and no sealed claim from a file");

    // 4. The reserved namespace is free of anything else: boot passes here.
    await assertSealedNamespaceFree(backend);
    if (tb.name === "ladybug") {
      await backend.nodes.write({ type: "Concept", data: { name: "Squatter", docs: "x" } }, "create", { namespace: SEALED_CLAIMS_NAMESPACE });
      await assert.rejects(() => assertSealedNamespaceFree(backend), /namespace named "sealed" of its own/);
    }
  });

  it("raw Cypher is off only in an eval's runs: a trial's, and a job's once it touches a Concept's checks", async () => {
    await backend.nodes.write({ type: "Concept", data: { name: "Firm", description: "Firm rules", docs: "Original rules." } }, "upsert");
    const solverYaml = `name: solver\nsteps:\n  - id: out\n    type: test/echo\n    config:\n      text: "{{ input.q }}"\n`;
    await ws.publishWorkflow("solver", "v1", solverYaml, "solver", undefined, "person", { source: "api" });
    const d = backend.dialect;
    const rawYaml = `name: raw-reader\nsteps:\n  - id: q\n    type: graph/query\n    config:\n      cypher: "MATCH ${d.node("c", CLAIM_TYPE).replace(/"/g, '\\"')} RETURN count(c) AS n"\n`;
    await ws.publishWorkflow("raw-reader", "v1", rawYaml, "raw", undefined, "person", { source: "api" });
    const rawRun = async (job: string, trial?: { case: string; claims: string[] }) =>
      runWorkflow(await ws.getWorkflow("raw-reader"), {}, registry, { store, workspace: ws, services: { dataDir: dir, graph: backend, trials, knowledge }, job, ...(trial ? { trial } : {}) });

    const harnessCtx = stepCtx({ workflow: "grader", frame: { workflow: "grader", sealed: true } });
    const sealed = (await knowledgeAddCheck.run({ concept: "Firm", text: RUBRIC_TEXT, sealed: true, checks: [{ type: "test/plain-check", config: {} }] }, harnessCtx)) as { id: string };
    const open = (await knowledgeAddCheck.run({ concept: "Firm", text: PUBLIC_TEXT, checks: [{ type: "test/plain-check", config: {} }] }, harnessCtx)) as { id: string };
    const shared = { workflow: "solver", input: { q: "x" } };
    assert.ok("ok" in (await trials.setCases({ claim: sealed.id, cases: [shared] })));
    assert.ok("ok" in (await trials.setCases({ claim: open.id, cases: [shared] })));

    // A job no knowledge door has seen (exp-job-1 has, in the tests above).
    const EXPERIMENT = "exp-job-fresh";
    // Before any eval, the experiment's job reads raw like anyone.
    assert.equal(trials.isEvalJob(EXPERIMENT), false);
    assert.equal((await rawRun(EXPERIMENT)).status, "success");
    // A job that reads a Concept's checks works on evals from that first touch,
    // before any trial: whether sealed claims judge it or not, so the refusal
    // says nothing of what is sealed.
    const reading = "reads-checks-job";
    await knowledgeChecks.run({ concept: "Firm" }, stepCtx({ job: reading, budgetJob: reading }));
    assert.equal(trials.isEvalJob(reading), true);
    assert.equal((await rawRun(reading)).status, "error");
    // Strut's admin page is no job that optimizes: reading checks marks nothing.
    await knowledgeChecks.run({ concept: "Firm" }, stepCtx({ job: "admin-page-job", workflow: PAGE_CALL, path: PAGE_CALL, app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true } }));
    assert.equal(trials.isEvalJob("admin-page-job"), false);
    // It starts a trial: from then on its runs read through typed reads.
    assert.ok("ok" in (await trials.trial({ claim: open.id, n: 1, budgetJob: EXPERIMENT })));
    assert.equal(trials.isEvalJob(EXPERIMENT), true);
    const refused = await rawRun(EXPERIMENT);
    assert.equal(refused.status, "error");
    assert.match(refused.error?.message ?? "", /eval/i);
    // Another job, and a person, read as before; a trial's own run never does.
    assert.equal((await rawRun("someone-elses-job")).status, "success");
    const inTrial = await rawRun("someone-elses-job", { case: "c", claims: [] });
    assert.equal(inTrial.status, "error");
    // The solver's trial log names the open claims alone.
    for (let i = 0; i < 100 && (await trials.checks("Firm"))!.running.length; i++) await new Promise((r) => setTimeout(r, 50));
    const runIds = await store.listRuns("solver");
    assert.ok(runIds.length >= 1, "the trial ran");
    for (const runId of runIds) {
      const start = (await store.getRunEvents("solver", runId)).find((e) => e.type === "run.start") as { trial?: { claims: string[] } } | undefined;
      if (start?.trial) assert.ok(!start.trial.claims.includes(sealed.id), "a trial's log never names a sealed claim");
    }
  });
});
