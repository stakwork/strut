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
import { SEALED_CLAIMS_NAMESPACE, CLAIM_TYPE, CHECK_TYPE, EVIDENCE_TYPE, TESTCASE_TYPE } from "./claims.js";
import { SealedRawQueryRefused, PAGE_CALL } from "./scope.js";
import { readQuery } from "./query.js";
import { findNodes } from "./find.js";
import graphSearch from "../steps/lib/graph/graph-search.js";
import graphGet from "../steps/lib/graph/graph-get.js";
import graphNeighbors from "../steps/lib/graph/graph-neighbors.js";
import graphFind from "../steps/lib/graph/find.js";
import graphQuery from "../steps/lib/graph/query.js";
import metaListClaims from "../steps/lib/meta/list-claims.js";
import knowledgeAddCheck from "../steps/lib/knowledge/add-check.js";
import knowledgeChecks from "../steps/lib/knowledge/checks.js";
import knowledgeCompare from "../steps/lib/knowledge/compare.js";
import knowledgeClaims from "../steps/lib/knowledge/claims.js";
import type { GraphBackend } from "./backend.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { seedConceptSchema, testBackends } from "./test-util.js";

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
      workflowIsAi: async (name) => {
        const meta = await ws.getWorkflowMetadata(name).catch(() => null);
        if (!meta) return true;
        if (meta.publisher === "ai") return true;
        const active = meta.versions?.[meta.active];
        return active?.source === "agent" || active?.source === "builder";
      },
      run: async (wfName, input, opts) => {
        const flow = await ws.getWorkflow(wfName);
        const hash = await ws.getWorkflowHash(wfName);
        return runWorkflow(flow, input, registry, {
          store,
          workspace: ws,
          services: { dataDir: dir, graph: backend, knowledge, trials },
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
      services: { dataDir: dir, graph: backend, knowledge, trials },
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

    // 5. graph/query: raw Cypher is refused while sealed claims exist.
    await assert.rejects(
      () => readQuery(backend, `MATCH ${d.node("c", CLAIM_TYPE)} RETURN c.claim_text AS t`),
      SealedRawQueryRefused,
    );
    await assert.rejects(
      () => graphQuery.run({ cypher: `MATCH ${d.node("c", CLAIM_TYPE)} RETURN c.claim_text AS t` }, stepCtx()),
      /sealed claims/i,
    );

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
      claimsRoutes(app, { claims, verifier });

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

  it("supports sealed knowledge/add-check with custom checks, keeps TestCase in default namespace, and gates includeSealed on knowledge/{checks,compare,claims}", async () => {
    await backend.nodes.write({ type: "Concept", data: { name: "Firm", description: "Firm rules", docs: "Original rules." } }, "upsert");
    const wfYaml = `name: solver\nsteps:\n  - id: out\n    type: test/echo\n    config:\n      text: "{{ input.q }}"\n`;
    await ws.publishWorkflow("solver", "v1", wfYaml, "solver", undefined, "person", { source: "api" });
    await ws.publishWorkflow("acme/rl-env/importer", "v1", wfYaml, "importer", undefined, "acme/rl-env", { source: "install" });
    await ws.publishWorkflow("ai-wf", "v1", wfYaml, "ai wf", undefined, "ai", { source: "agent" });

    // Non-AI package workflow calls knowledge/add-check with sealed: true and a sealed grader check.
    const added = (await knowledgeAddCheck.run(
      {
        concept: "Firm",
        text: RUBRIC_TEXT,
        sealed: true,
        checks: [{ type: "test/sealed-grader", name: CHECK_NAME, config: { verdict: true, note: EVIDENCE_REASONING } }],
      },
      stepCtx({ workflow: "acme/rl-env/importer", frame: { workflow: "acme/rl-env/importer" }, package: "acme/rl-env" }),
    )) as { ok: true; id: string };
    assert.equal(added.ok, true);

    // AI-authored workflow calling knowledge/add-check is refused.
    await assert.rejects(
      () =>
        knowledgeAddCheck.run(
          { concept: "Firm", text: "ai attempt", sealed: true, checks: [{ type: "test/sealed-grader", config: {} }] },
          stepCtx({ workflow: "ai-wf", frame: { workflow: "ai-wf" } }),
        ),
      /admin/i,
    );

    // Public claim on the same Concept + shared TestCase in default namespace.
    const pubAdded = await trials.addCheck({ concept: "Firm", text: PUBLIC_TEXT, checks: [{ type: "test/plain-check", config: {} }] });
    assert.ok("ok" in pubAdded);
    const sharedCase = { workflow: "solver", input: { q: "case-1" } };
    const sc1 = await trials.setCases({ claim: added.id, cases: [sharedCase] });
    const sc2 = await trials.setCases({ claim: pubAdded.id, cases: [sharedCase] });
    assert.ok("ok" in sc1 && "ok" in sc2);
    assert.equal(sc1.cases[0]!.id, sc2.cases[0]!.id);

    // Verify TestCase lives in default namespace (not "sealed") and links both public and sealed claims.
    const d = backend.dialect;
    const tcRows = await backend.query(
      `MATCH ${d.node("t", TESTCASE_TYPE, { id: "$id" })} RETURN t.namespace AS ns`,
      { id: sc1.cases[0]!.id },
    );
    assert.equal(tcRows[0]?.["ns"], backend.namespace, "TestCase stays in default namespace");
    assert.deepEqual((await claims.reader.claimsOfTestCase(sc1.cases[0]!.id, { includeSealed: true })).sort(), [added.id, pubAdded.id].sort());
    assert.deepEqual(await claims.reader.claimsOfTestCase(sc1.cases[0]!.id), [pubAdded.id]);

    // knowledge/{checks,compare,claims}: default hides sealed; includeSealed refused in ctx.trial (even with budgetJob!) and for ordinary callers; allowed for admin page and budgeted job.
    await branches.create({ name: "exp-1", from: "main" });
    const adminPageCtx = stepCtx({ workflow: PAGE_CALL, path: PAGE_CALL, app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true } });
    const budgetJobCtx = stepCtx({ budgetJob: "exp-job-1" });
    const trialWithBudgetCtx = stepCtx({ budgetJob: "exp-job-1", trial: { case: sc1.cases[0]!.id, claims: [added.id] } });
    const plainCtx = stepCtx();

    // Default (no includeSealed) returns only the public claim.
    const checksDef = (await knowledgeChecks.run({ concept: "Firm" }, plainCtx)) as { checks: Array<{ id: string }> };
    assert.deepEqual(checksDef.checks.map((c) => c.id), [pubAdded.id]);
    const claimsDef = (await knowledgeClaims.run({}, plainCtx)) as { concepts: Array<{ claims: Array<{ id: string }> }> };
    assert.deepEqual(claimsDef.concepts[0]!.claims.map((c) => c.id), [pubAdded.id]);
    const cmpDef = (await knowledgeCompare.run({ branch: "exp-1", concept: "Firm" }, plainCtx)) as { claims: Array<{ id: string }> };
    assert.deepEqual(cmpDef.claims.map((c) => c.id), [pubAdded.id]);

    // includeSealed: true refused for plain caller and inside ctx.trial (even when budgetJob is set).
    for (const ctx of [plainCtx, trialWithBudgetCtx]) {
      await assert.rejects(() => knowledgeChecks.run({ concept: "Firm", includeSealed: true }, ctx), /includeSealed/);
      await assert.rejects(() => knowledgeClaims.run({ includeSealed: true }, ctx), /includeSealed/);
      await assert.rejects(() => knowledgeCompare.run({ branch: "exp-1", concept: "Firm", includeSealed: true }, ctx), /includeSealed/);
    }

    // includeSealed: true succeeds for admin app screen and budgeted job outside trial.
    for (const ctx of [adminPageCtx, budgetJobCtx]) {
      const checksAll = (await knowledgeChecks.run({ concept: "Firm", includeSealed: true }, ctx)) as { checks: Array<{ id: string }> };
      assert.equal(checksAll.checks.length, 2);
      assert.ok(checksAll.checks.some((c) => c.id === added.id));
      const claimsAll = (await knowledgeClaims.run({ includeSealed: true }, ctx)) as { concepts: Array<{ claims: Array<{ id: string }> }> };
      assert.equal(claimsAll.concepts[0]!.claims.length, 2);
      const cmpAll = (await knowledgeCompare.run({ branch: "exp-1", concept: "Firm", includeSealed: true }, ctx)) as { claims: Array<{ id: string }> };
      assert.equal(cmpAll.claims.length, 2);
    }
  });
});
