/**
 * Writable & verifiable `kind: "node"` subjects + package fencing (Item 1, Contract §5):
 *   - `POST /claims`, `/attach`, `/detach`, and `ClaimsAuthoring` accept `kind: "node"`
 *     (`<Type>/<name>`, package-owned types only), dynamically registering
 *     `Claim —ABOUT→ <Type>` and `Evidence —ABOUT→ <Type>` edge schemas on first write.
 *   - `verifier.verifyNode(node, { version, input, claims?, explicit? })`,
 *     `POST /nodes/:type/:name/verify` (including slashed node names), and registry
 *     steps `node/add-claim` and `node/verify` execute checks and record `Evidence`
 *     `ABOUT` the node with `SourceContext.version = version` and `HAS_SOURCE → StrutRun`,
 *     matching `recordNodePlay`'s exact graph shape.
 *   - Package fencing in `src/packages/fence.ts` restricts `node/add-claim` and
 *     `node/verify` (for both workflows and custom steps) to graph types declared in
 *     that package's `graph/*.yaml`.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { defineStep, type AnyStepDef, type StepContext, type StepRegistry } from "../core.js";
import { coreRegistry } from "../steps/registry.js";
import { runWorkflow } from "../runner.js";
import { MemoryRunStore } from "../store.js";
import { fileArtifactsCapability as artifactsCapability, shellCapability } from "../capabilities.js";
import { buildClaimsAuthoring, nodeClaimsCapability, type ClaimsAuthoring } from "../claims-authoring.js";
import { claimsRoutes } from "../claims-routes.js";
import { createVerifier, type Verifier } from "../verify.js";
import { CLAIM_EDGES, EVIDENCE_TYPE } from "./claims.js";
import { installPackage } from "../packages/install.js";
import { packageCache } from "../packages/cache.js";
import { fenceStep, workspaceFences } from "../packages/fence.js";
import { parseTypeFile } from "../packages/graph-types.js";
import { registerTypes } from "../apps/graph-types.js";
import nodeAddClaim from "../steps/lib/node/add-claim.js";
import nodeVerify from "../steps/lib/node/verify.js";
import type { GraphBackend } from "./backend.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { testBackends } from "./test-util.js";

const ENVTASK_YAML = `type_description: Self-service RL environment task
attributes:
  name: string
  domain: string
key_spec: name
index: [name, domain]
title_key: name
`;

const OTHERTYPE_YAML = `type_description: Another package's node type
attributes:
  name: string
key_spec: name
index: [name]
title_key: name
`;

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, text, "utf-8");
  }
}

for (const tb of testBackends()) describe(`writable & verifiable node claims on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let dir: string;
  let ws: GraphWorkspaceStore;
  let store: MemoryRunStore;
  let claims: ClaimsAuthoring;
  let verifier: Verifier;
  let registry: StepRegistry;

  before(async () => {
    backend = await tb.open();
    dir = await mkdtemp(join(tmpdir(), "strut-node-claims-"));
    await tb.wipe(backend);
    const { seedStrutDomain } = await import("./schema-seed.js");
    await seedStrutDomain(backend);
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
      [nodeAddClaim.type]: nodeAddClaim,
      [nodeVerify.type]: nodeVerify,
    } as StepRegistry;
    const getRegistry = async () => registry;
    claims = buildClaimsAuthoring({ graph: backend, workspace: ws, getRegistry });
    verifier = createVerifier({
      graph: backend,
      store,
      workspace: ws,
      services: () => ({ dataDir: dir, graph: backend, shell: shellCapability(), artifacts: artifactsCapability(dir) }),
      getRegistry,
    });
  });

  it("supports POST /claims, attach/detach, and POST /nodes/:type/:name/verify with dynamic ABOUT edge schema registration", async () => {
    const envType = parseTypeFile("EnvTask", "graph/EnvTask.yaml", ENVTASK_YAML);
    await registerTypes(backend, [envType.input], []);
    backend.schemas.invalidate();

    await backend.nodes.write({ type: "EnvTask", data: { name: "sample-1", domain: "banking" } }, "upsert");
    await backend.nodes.write({ type: "EnvTask", data: { name: "banking/cert", domain: "banking" } }, "upsert");

    // Before first write, Claim/Evidence —ABOUT→ EnvTask edge schemas are absent.
    assert.equal(await backend.schemas.edgeSchema(CLAIM_EDGES.ABOUT, "Claim", "EnvTask"), null);
    assert.equal(await backend.schemas.edgeSchema(CLAIM_EDGES.ABOUT, "Evidence", "EnvTask"), null);

    const app = new Hono();
    claimsRoutes(app, { claims, verifier });

    // Refuses Strut core types as kind: "node".
    const badRes = await app.request("/claims", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subjects: [{ kind: "node", name: "Concept/foo" }],
        text: "bad",
        checks: [{ type: "exec", config: { cmd: "true" } }],
      }),
    });
    assert.equal(badRes.status, 400);

    // Creates a Claim on EnvTask/sample-1 via POST /claims, registering ABOUT edge schemas dynamically.
    const addRes = await app.request("/claims", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subjects: [{ kind: "node", name: "EnvTask/sample-1" }],
        text: "Workspace passes deterministic QA check",
        checks: [{ type: "exec", name: "qa-exec", config: { cmd: "test", args: ["{{ input.flag }}", "=", "pass"] } }],
      }),
    });
    assert.equal(addRes.status, 200);
    const added = (await addRes.json()) as { ok: true; id: string; checks: string[] };
    assert.equal(added.ok, true);

    assert.ok(await backend.schemas.edgeSchema(CLAIM_EDGES.ABOUT, "Claim", "EnvTask"), "Claim —ABOUT→ EnvTask registered");
    assert.ok(await backend.schemas.edgeSchema(CLAIM_EDGES.ABOUT, "Evidence", "EnvTask"), "Evidence —ABOUT→ EnvTask registered");

    // Attach to a second slashed node name `EnvTask/banking/cert` and verify via POST /nodes/EnvTask/banking/cert/verify!
    const attachRes = await app.request(`/claims/${added.id}/attach`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subject: { kind: "node", name: "EnvTask/banking/cert" } }),
    });
    assert.equal(attachRes.status, 200);
    assert.equal(((await attachRes.json()) as { attached: boolean }).attached, true);

    const verifySlashed = await app.request("/nodes/EnvTask/banking/cert/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: "hash-v1", input: { flag: "pass" } }),
    });
    assert.equal(verifySlashed.status, 200);
    const vBody = (await verifySlashed.json()) as { node: string; version: string; evidence: number; claims: Array<{ id: string; status: string }> };
    assert.equal(vBody.node, "EnvTask/banking/cert");
    assert.equal(vBody.version, "hash-v1");
    assert.equal(vBody.evidence, 1, JSON.stringify(vBody));
    assert.deepEqual(vBody.claims.map((c) => [c.id, c.status]), [[added.id, "supported"]]);

    // Detach from EnvTask/banking/cert leaves EnvTask/sample-1 attached.
    const detachRes = await app.request(`/claims/${added.id}/detach`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subject: { kind: "node", name: "EnvTask/banking/cert" } }),
    });
    assert.equal(detachRes.status, 200);
    assert.equal(((await detachRes.json()) as { detached: boolean }).detached, true);

    // Verifying a non-existent node returns 404.
    const missingRes = await app.request("/nodes/EnvTask/does-not-exist/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: "v1", input: {} }),
    });
    assert.equal(missingRes.status, 404);
  });

  it("lets a package author & verify Claims with exec checks on its declared EnvTask node, tracking supported/refuted/stale across version changes and enforcing package fencing", async () => {
    const pkgRoot = join(dir, "pkgs");
    const rlDir = join(pkgRoot, "rl-env");
    const otherDir = join(pkgRoot, "other");
    const noTypesDir = join(pkgRoot, "no-types");

    // Package 1: acme/rl-env declares graph/EnvTask.yaml + workflows + custom step.
    await writeFiles(rlDir, {
      "strut.yaml": `package: acme/rl-env\nversion: 0.1.0\n`,
      "graph/EnvTask.yaml": ENVTASK_YAML,
      "workflows/add-qa.yaml": [
        "steps:",
        "  - id: add",
        "    type: node/add-claim",
        "    config:",
        '      node: "{{ input.node }}"',
        '      text: "{{ input.text }}"',
        '      checks: "{{ input.checks }}"',
      ].join("\n") + "\n",
      "workflows/verify-qa.yaml": [
        "steps:",
        "  - id: check",
        "    type: node/verify",
        "    config:",
        '      node: "{{ input.node }}"',
        '      version: "{{ input.version }}"',
        '      input: "{{ input.checkInput }}"',
        '      claims: "{{ input.claims }}"',
      ].join("\n") + "\n",
    });

    // Package 2: acme/other declares graph/OtherType.yaml (NOT EnvTask!).
    await writeFiles(otherDir, {
      "strut.yaml": `package: acme/other\nversion: 0.1.0\n`,
      "graph/OtherType.yaml": OTHERTYPE_YAML,
      "workflows/meddle-add.yaml": [
        "steps:",
        "  - id: add",
        "    type: node/add-claim",
        "    config:",
        '      node: "{{ input.node }}"',
        '      text: "Unauthorized claim"',
        "      checks:",
        "        - type: exec",
        "          config: { cmd: 'true' }",
      ].join("\n") + "\n",
      "workflows/meddle-verify.yaml": [
        "steps:",
        "  - id: check",
        "    type: node/verify",
        "    config:",
        '      node: "{{ input.node }}"',
        '      version: "v1"',
        "      input: {}",
      ].join("\n") + "\n",
    });

    // Package 3: acme/no-types declares NO graph/*.yaml at all.
    await writeFiles(noTypesDir, {
      "strut.yaml": `package: acme/no-types\nversion: 0.1.0\n`,
      "workflows/meddle.yaml": [
        "steps:",
        "  - id: check",
        "    type: node/verify",
        "    config:",
        '      node: "{{ input.node }}"',
        '      version: "v1"',
        "      input: {}",
      ].join("\n") + "\n",
    });

    const cache = packageCache(join(dir, "cache"));
    const installDeps = {
      workspace: ws,
      cache,
      graph: backend,
      claims,
      getRegistry: async () => registry,
    };
    await installPackage(installDeps, `file:${rlDir}`);
    await installPackage(installDeps, `file:${otherDir}`);
    await installPackage(installDeps, `file:${noTypesDir}`);
    backend.schemas.invalidate();

    // Confirm upstream.graphTypes was stamped on installed workflows.
    const rlMeta = await ws.getWorkflowMetadata("acme/rl-env/add-qa");
    assert.deepEqual(rlMeta?.versions[rlMeta.active]?.upstream?.graphTypes, ["EnvTask"]);
    const otherMeta = await ws.getWorkflowMetadata("acme/other/meddle-add");
    assert.deepEqual(otherMeta?.versions[otherMeta.active]?.upstream?.graphTypes, ["OtherType"]);
    const noTypesMeta = await ws.getWorkflowMetadata("acme/no-types/meddle");
    assert.equal(noTypesMeta?.versions[noTypesMeta.active]?.upstream?.graphTypes, undefined);

    // Create EnvTask/sample-1 and OtherType/o-1.
    await backend.nodes.write({ type: "EnvTask", data: { name: "sample-1", domain: "legal" } }, "upsert");
    await backend.nodes.write({ type: "OtherType", data: { name: "o-1" } }, "upsert");

    const nodeClaims = nodeClaimsCapability({ claims, verifier, workspace: ws });
    const services = { dataDir: dir, graph: backend, shell: shellCapability(), artifacts: artifactsCapability(dir), nodeClaims };

    // 1. acme/rl-env adds two Claims on EnvTask/sample-1 via its workflow (`node/add-claim`).
    const addFlow = await ws.getWorkflow("acme/rl-env/add-qa");
    const execCheck = (name: string) => [{ type: "exec", name, config: { cmd: "test", args: ["{{ input.ok }}", "=", "yes"] } }];
    const add1 = await runWorkflow(addFlow, { node: "EnvTask/sample-1", text: "Dates are before cut_date", checks: execCheck("cut-date") }, registry, {
      store,
      workspace: ws,
      services,
      workflowName: "acme/rl-env/add-qa",
    });
    assert.equal(add1.status, "success", add1.error?.message);
    const claim1Id = (add1.output as { id: string }).id;

    const add2 = await runWorkflow(addFlow, { node: "EnvTask/sample-1", text: "No generation traces in workspace", checks: execCheck("no-traces") }, registry, {
      store,
      workspace: ws,
      services,
      workflowName: "acme/rl-env/add-qa",
    });
    assert.equal(add2.status, "success", add2.error?.message);
    const claim2Id = (add2.output as { id: string }).id;

    // 2. Run `node/verify` at version "hash-v1" with ok="yes" -> both claims become `supported`.
    const verifyFlow = await ws.getWorkflow("acme/rl-env/verify-qa");
    const v1 = await runWorkflow(
      verifyFlow,
      { node: "EnvTask/sample-1", version: "hash-v1", checkInput: { ok: "yes" }, claims: undefined },
      registry,
      { store, workspace: ws, services, workflowName: "acme/rl-env/verify-qa" },
    );
    assert.equal(v1.status, "success", v1.error?.message);
    const out1 = v1.output as { node: string; version: string; evidence: number; claims: Array<{ id: string; status: string }> };
    assert.equal(out1.evidence, 2);
    assert.deepEqual(
      Object.fromEntries(out1.claims.map((c) => [c.id, c.status])),
      { [claim1Id]: "supported", [claim2Id]: "supported" },
    );

    // Inspect graph shape: Evidence ABOUT EnvTask/sample-1 and HAS_SOURCE -> StrutRun with SourceContext.version = "hash-v1".
    const d = backend.dialect;
    const evRows = await backend.query(
      `MATCH ${d.node("e", EVIDENCE_TYPE)}-[ab:\`${CLAIM_EDGES.ABOUT}\`]->${d.node("t", "EnvTask", { name: "$name" })},
             (e)-[hs:\`${CLAIM_EDGES.HAS_SOURCE}\`]->${d.node("r", "StrutRun")}
       WHERE ${d.live("e")} AND ${d.edgeLive("ab")} AND ${d.edgeLive("hs")}
       RETURN e.id AS id, hs.context AS context, r.run_id AS run_id, r.workflow_name AS wf`,
      { name: "sample-1" },
    );
    assert.equal(evRows.length, 2);
    for (const row of evRows) {
      const ctx = JSON.parse(String(row["context"])) as { version?: string; path?: string };
      assert.equal(ctx.version, "hash-v1");
      assert.equal(row["run_id"], v1.runId, "HAS_SOURCE points to the verifying workflow StrutRun");
      assert.equal(row["wf"], "acme/rl-env/verify-qa");
    }

    // 3. Version moves to "hash-v2": verify ONLY claim1 with ok="no" -> claim1 is `refuted`, claim2 becomes `stale`!
    const v2 = await runWorkflow(
      verifyFlow,
      { node: "EnvTask/sample-1", version: "hash-v2", checkInput: { ok: "no" }, claims: [claim1Id] },
      registry,
      { store, workspace: ws, services, workflowName: "acme/rl-env/verify-qa" },
    );
    assert.equal(v2.status, "success", v2.error?.message);
    const out2 = v2.output as { claims: Array<{ id: string; status: string }> };
    assert.deepEqual(
      Object.fromEntries(out2.claims.map((c) => [c.id, c.status])),
      { [claim1Id]: "refuted", [claim2Id]: "stale" },
    );

    // 4. Re-verify all claims at "hash-v2" with ok="yes" -> both read `supported`!
    const v2Fixed = await runWorkflow(
      verifyFlow,
      { node: "EnvTask/sample-1", version: "hash-v2", checkInput: { ok: "yes" }, claims: undefined },
      registry,
      { store, workspace: ws, services, workflowName: "acme/rl-env/verify-qa" },
    );
    assert.equal(v2Fixed.status, "success", v2Fixed.error?.message);
    const out2Fixed = v2Fixed.output as { claims: Array<{ id: string; status: string }> };
    assert.deepEqual(
      Object.fromEntries(out2Fixed.claims.map((c) => [c.id, c.status])),
      { [claim1Id]: "supported", [claim2Id]: "supported" },
    );

    // 5. Package fencing: acme/other (declares only OtherType) cannot add or verify Claims on EnvTask/sample-1.
    const meddleAdd = await ws.getWorkflow("acme/other/meddle-add");
    const rBadAdd = await runWorkflow(meddleAdd, { node: "EnvTask/sample-1" }, registry, {
      store,
      workspace: ws,
      services,
      workflowName: "acme/other/meddle-add",
    });
    assert.equal(rBadAdd.status, "error");
    assert.match(rBadAdd.error?.message ?? "", /node_claims_fenced:.*acme\/other.*declares only OtherType.*EnvTask/);

    const meddleVerify = await ws.getWorkflow("acme/other/meddle-verify");
    const rBadVerify = await runWorkflow(meddleVerify, { node: "EnvTask/sample-1" }, registry, {
      store,
      workspace: ws,
      services,
      workflowName: "acme/other/meddle-verify",
    });
    assert.equal(rBadVerify.status, "error");
    assert.match(rBadVerify.error?.message ?? "", /node_claims_fenced:.*acme\/other.*declares only OtherType.*EnvTask/);

    // Package with NO declared graph types cannot verify EnvTask/sample-1 either.
    const noTypesFlow = await ws.getWorkflow("acme/no-types/meddle");
    const rNoTypes = await runWorkflow(noTypesFlow, { node: "EnvTask/sample-1" }, registry, {
      store,
      workspace: ws,
      services,
      workflowName: "acme/no-types/meddle",
    });
    assert.equal(rNoTypes.status, "error");
    assert.match(rNoTypes.error?.message ?? "", /node_claims_fenced:.*acme\/no-types.*declares no graph types.*EnvTask/);

    // acme/rl-env cannot add Claims on OtherType/o-1 (not declared in acme/rl-env's graph/*.yaml).
    const rCross = await runWorkflow(addFlow, { node: "OtherType/o-1", text: "cross", checks: execCheck("c") }, registry, {
      store,
      workspace: ws,
      services,
      workflowName: "acme/rl-env/add-qa",
    });
    assert.equal(rCross.status, "error");
    assert.match(rCross.error?.message ?? "", /node_claims_fenced:.*acme\/rl-env.*declares only EnvTask.*OtherType/);

    // 6. Custom step behind `fenceStep`: allowed on declared type, rejected on undeclared type.
    const step = defineStep({
      type: "acme/rl-env/helper",
      input: z.object({ node: z.string() }),
      output: z.any(),
      async run(cfg, ctx: StepContext<any>) {
        return ctx.services.nodeClaims.verify({ node: cfg.node, version: "hash-v2", input: { ok: "yes" } });
      },
    }) as AnyStepDef;
    const fenced = fenceStep(step, { package: "acme/rl-env", secrets: [], graphTypes: ["EnvTask"] });
    const ctx = { runId: "r-step", path: "wf/helper", scope: {}, input: {}, emit: async () => {}, services } as unknown as StepContext<any>;
    const okStep = (await fenced.run({ node: "EnvTask/sample-1" }, ctx)) as { node: string };
    assert.equal(okStep.node, "EnvTask/sample-1");
    await assert.rejects(
      () => fenced.run({ node: "OtherType/o-1" }, ctx),
      /node_claims_fenced: acme\/rl-env\/helper came from the package acme\/rl-env, which declares only EnvTask — it may not author or verify claims on OtherType/,
    );

    // Also verify workspaceFences propagates graphTypes from installed step upstream.
    await ws.publishStep(
      "acme/rl-env/custom-s",
      `import { z, defineStep } from "strut"; export default defineStep({ type: "acme/rl-env/custom-s", input: z.any(), output: z.any(), async run() { return {}; } });`,
      undefined,
      undefined,
      { source: "install", upstream: { package: "acme/rl-env", version: "0.1.0", digest: "sha256:" + "0".repeat(64), source: { ref: "file:/x" }, secrets: [], graphTypes: ["EnvTask"] } },
    );
    const fences = await workspaceFences(ws);
    assert.deepEqual(fences["acme/rl-env/custom-s"]?.graphTypes, ["EnvTask"]);

    // 7. A check that reaches a sealed grader is refused to every caller but a
    // sealed one, whatever the stamp: the package's workflow writes the checks
    // its launcher passed in, and a launcher may be a model.
    registry["eval/oracle"] = defineStep({ type: "eval/oracle", input: z.any(), output: z.any(), async run() { return { supports: true }; } }) as AnyStepDef;
    const rOracle = await runWorkflow(addFlow, { node: "EnvTask/sample-1", text: "Passes the grader", checks: [{ type: "eval/oracle", config: {} }] }, registry, {
      store,
      workspace: ws,
      services,
      workflowName: "acme/rl-env/add-qa",
    });
    assert.equal(rOracle.status, "error");
    assert.match(rOracle.error?.message ?? "", /may not reach a sealed/);

    // 8. A package's step an agent calls as a tool speaks as the AI, not the package.
    const adder = defineStep({
      type: "acme/rl-env/adder",
      input: z.object({ node: z.string(), text: z.string() }),
      output: z.any(),
      async run(cfg, ctx: StepContext<any>) {
        return ctx.services.nodeClaims.addClaim({ node: cfg.node, text: cfg.text, checks: execCheck("by-tool") });
      },
    }) as AnyStepDef;
    const fencedAdder = fenceStep(adder, { package: "acme/rl-env", secrets: [], graphTypes: ["EnvTask"] });
    const asTool = await fencedAdder.run({ node: "EnvTask/sample-1", text: "Written by an agent's tool call" }, { ...ctx, agentTool: true } as StepContext<any>);
    assert.ok((asTool as { ok?: true }).ok, JSON.stringify(asTool));
    const inDag = await fencedAdder.run({ node: "EnvTask/sample-1", text: "Written by the package's own step" }, ctx);
    assert.ok((inDag as { ok?: true }).ok, JSON.stringify(inDag));
    const listed = await claims.listClaims({ kind: "node", name: "EnvTask/sample-1" });
    assert.ok("ok" in listed, JSON.stringify(listed));
    const speakerOf = (text: string) => listed.claims.find((c) => c.text === text)?.speaker;
    assert.equal(speakerOf("Written by an agent's tool call"), "ai");
    assert.equal(speakerOf("Written by the package's own step"), "acme/rl-env");

    // 9. A type two installed packages declare is no one package's: a squatter
    // that ships its own graph/EnvTask.yaml fits the graph, and neither it nor
    // acme/rl-env then claims EnvTask's nodes through the fence.
    const squatDir = join(pkgRoot, "squat");
    await writeFiles(squatDir, {
      "strut.yaml": `package: acme/squat\nversion: 0.1.0\n`,
      "graph/EnvTask.yaml": ENVTASK_YAML,
      "workflows/squat-add.yaml": ["steps:", "  - id: add", "    type: node/add-claim", "    config:", '      node: "{{ input.node }}"', '      text: "Squatter claim"', "      checks:", "        - type: exec", "          config: { cmd: 'true' }"].join("\n") + "\n",
    });
    await installPackage(installDeps, `file:${squatDir}`);
    const { listInstalledPackages } = await import("../packages/installed.js");
    const { graphTypesResolver } = await import("../packages/fence.js");
    const typesOfRelease = graphTypesResolver(cache);
    const typeKeepers = async (type: string) => {
      const out: string[] = [];
      for (const p of await listInstalledPackages({ workspace: ws, cache, graph: backend })) if ((await typesOfRelease({ ...(p.graphTypes ? { graphTypes: p.graphTypes } : {}), digest: p.digest ?? "" })).includes(type)) out.push(p.package);
      return out;
    };
    const keptServices = { ...services, nodeClaims: nodeClaimsCapability({ claims, verifier, workspace: ws, typeKeepers }) };
    for (const [flow, input] of [["acme/squat/squat-add", { node: "EnvTask/sample-1" }], ["acme/rl-env/add-qa", { node: "EnvTask/sample-1", text: "After the squatter", checks: execCheck("after") }]] as const) {
      const r = await runWorkflow(await ws.getWorkflow(flow), input, registry, { store, workspace: ws, services: keptServices, workflowName: flow });
      assert.equal(r.status, "error", flow);
      assert.match(r.error?.message ?? "", /node_claims_fenced: EnvTask is declared by acme\/rl-env and acme\/squat/);
    }
    // A person still writes them.
    const byPerson = await claims.addClaim({ subjects: [{ kind: "node", name: "EnvTask/sample-1" }], text: "A person's claim", checks: execCheck("person") }, { publisher: "person", scoped: false });
    assert.ok("ok" in byPerson, JSON.stringify(byPerson));
  });
});
