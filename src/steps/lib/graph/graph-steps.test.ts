/**
 * LIVE end-to-end test for the graph/* lib steps against a throwaway Neo4j
 * (it wipes the database, seeds the Strut domain, and writes nodes). Skipped
 * unless STRUT_TEST_NEO4J_URI is set — see src/graph/test-util.ts. Runs with
 * embeddings off so no model download is needed (search is fulltext-only).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { buildRegistry } from "../../registry.js";
import { accessedNodesOf, type StepContext } from "../../../core.js";
import { Bolt } from "../../../graph/bolt.js";
import { closeGraphBackends } from "../../../graph/backend.js";
import { testGraphConfig, wipeGraph } from "../../../graph/test-util.js";
import { buildTools } from "../../../ai/tools.js";
import { MemoryRunStore } from "../../../store.js";

const cfg = testGraphConfig();
// The steps open their own Neo4j here (no graph on the bag), and its
// password is the boot env's: no step reads it (env.ts `hiddenFromSteps`).
// Each test file is its own process.
if (cfg) process.env["NEO4J_PASSWORD"] = cfg.password;
const STEP_TYPES = [
  "graph/get-ontology", "graph/get-ontology-type", "graph/graph-search", "graph/graph-get",
  "graph/graph-get-batched", "graph/graph-neighbors", "graph/graph-edges", "graph/register-namespace", "graph/create-node",
  "graph/edit-node", "graph/create-triplet", "graph/create-batch-triplet", "graph/create-schema", "graph/edit-edge",
  "graph/walk", "graph/move-node", "graph/delete-edge", "graph/delete-node", "graph/assert",
];

describe("graph/graph-get marks its `name` field as a node lookup typed by `node_type`", () => {
  it("zodToFields carries the lookup for the Run popover's typeahead, and nothing else grows it", async () => {
    const { zodToFields } = await import("../../../ai/schemaHelpers.js");
    const { default: graphGet } = await import("./graph-get.js");
    const fields = zodToFields(graphGet.input);
    const name = fields.find((f) => f.name === "name")!;
    assert.equal(name.kind, "string");
    assert.equal(name.required, false);
    assert.deepEqual(name.lookup, { typeField: "node_type" });
    assert.match(name.description ?? "", /the node's name/);
    for (const f of fields) if (f.name !== "name") assert.equal(f.lookup, undefined, f.name);
  });
});

describe("graph/* lib steps are discovered by the registry", () => {
  it("all eighteen graph steps are present, sourced from lib", async () => {
    const { registry, sources } = await buildRegistry();
    for (const t of STEP_TYPES) {
      assert.ok(registry[t], `missing ${t}`);
      assert.equal(sources[t], "lib");
    }
  });
});

describe("graph/* lib steps (live Neo4j)", { skip: cfg ? false : "STRUT_TEST_NEO4J_URI not set" }, () => {
  const secrets: Record<string, string> = {
    NEO4J_URI: cfg?.uri ?? "",
    NEO4J_USER: cfg?.user ?? "neo4j",
    STRUT_GRAPH_NAMESPACE: cfg?.namespace ?? "default",
    STRUT_GRAPH_EMBEDDINGS: "off",
  };
  const ctx = {
    runId: "test",
    path: "test",
    scope: {},
    input: undefined,
    emit: async () => {},
    services: { secrets: { get: async (n: string) => secrets[n] } },
  } as unknown as StepContext;
  type StepDef = { input: { parse(v: unknown): unknown }; run(cfg: unknown, ctx: StepContext): Promise<any> };
  let run: (type: string, input: unknown) => Promise<any>;
  /** The chat builder's `graph_get` tool, over the same registry and services. */
  let builderGet: (input: unknown) => Promise<any>;
  const NS = "test-ns";

  before(async () => {
    const bolt = new Bolt(cfg!);
    await wipeGraph(bolt);
    await bolt.close();
    const { registry } = await buildRegistry();
    run = (type, input) => {
      const def = registry[type] as unknown as StepDef;
      return def.run(def.input.parse(input), ctx);
    };
    const tools = buildTools({
      workspace: {} as any,
      registry,
      store: new MemoryRunStore(),
      getRegistry: async () => registry,
      services: ctx.services,
      graph: { cfg: { namespace: NS } } as any,
    }) as any;
    builderGet = (input) => tools.graph_get.execute(input);
  });
  after(async () => {
    await closeGraphBackends();
  });

  it("register-namespace is idempotent", async () => {
    assert.deepEqual(await run("graph/register-namespace", { namespace: NS }), { namespace: NS, registered: true });
    assert.deepEqual(await run("graph/register-namespace", { namespace: NS }), { namespace: NS, registered: true, alreadyExisted: true });
  });

  it("get-ontology / get-ontology-type expose the seeded Strut domain", async () => {
    const out = await run("graph/get-ontology", { include_edges: true, include_attributes: true });
    assert.ok(typeof out !== "string", out);
    assert.ok(out.domains.includes("strut"));
    assert.deepEqual(
      out.node_types.strut.map((n: any) => n.type).sort(),
      ["StrutAgentSession", "StrutApp", "StrutAppVersion", "StrutArtifact", "StrutChat", "StrutJob", "StrutProposal", "StrutRun", "StrutStep", "StrutStepVersion", "StrutToolCall", "StrutTurn", "StrutWorkflow", "StrutWorkflowStep", "StrutWorkflowVersion"],
    );
    assert.ok(out.edges.some((e: any) => e.edge_type === "VERSION_OF" && e.source_type === "StrutWorkflowVersion" && e.target_type === "StrutWorkflow"));
    const runType = out.node_types.strut.find((n: any) => n.type === "StrutRun");
    assert.equal(runType.attributes.run_id, "string");
    assert.equal(runType.inherited_attributes.name, "string");
    assert.equal(runType.raw, undefined);
    const rawOut = await run("graph/get-ontology", { include_edges: true, include_attributes: true, include_raw: true });
    assert.ok(typeof rawOut !== "string", rawOut);
    const rawRun = rawOut.node_types.strut.find((n: any) => n.type === "StrutRun");
    assert.equal(rawRun.raw.type, "StrutRun");
    assert.equal(rawRun.raw.domain, "Strut");
    const single = await run("graph/get-ontology-type", { type: "strutworkflow" });
    assert.deepEqual(Object.keys(single), ["attributes"]);
    assert.equal(single.attributes.name, "string");
    assert.equal(single.attributes.category, "?string");
    assert.match(await run("graph/get-ontology-type", { type: "Nope" }), /unknown type/);
  });

  let wfRef: string;
  let wfvRef: string;

  it("create-node: merge, validation, closed type set, namespace gate", async () => {
    let out = await run("graph/create-node", { node_type: "StrutWorkflow", namespace: NS, node_data: { name: "harvey-deliver", description: "Delivers legal memos" } });
    assert.equal(out.status, "Success");
    wfRef = out.ref_id;
    out = await run("graph/create-node", { node_type: "StrutWorkflow", namespace: NS, node_data: { name: "harvey-deliver" } });
    assert.equal(out.status, "Warning");
    assert.equal(out.ref_id, wfRef);
    assert.match(out.messages[0], /already exists/);
    assert.match(await run("graph/create-node", { node_type: "StrutWorkflow", namespace: NS, node_data: { name: "x", bogus: 1 } }), /UNKNOWN_ATTRIBUTE/);
    assert.match(await run("graph/create-node", { node_type: "Workflow", namespace: NS, node_data: { name: "x" } }), /UNKNOWN_TYPE/);
    assert.match(await run("graph/create-node", { node_type: "StrutWorkflow", namespace: "never-registered", node_data: { name: "x" } }), /INVALID_NAMESPACE/);
  });

  /** The seeded workflow and its version, as a step reports them. */
  const wfNode = () => ({ ref_id: wfRef, node_type: "StrutWorkflow", name: "harvey-deliver" });
  const wfvNode = () => ({ ref_id: wfvRef, node_type: "StrutWorkflowVersion", name: "harvey-deliver" });

  it("graph-get returns the jarvis envelope", async () => {
    const out = await run("graph/graph-get", { ref_id: wfRef, namespace: NS });
    assert.deepEqual(accessedNodesOf(out), [wfNode()], "provenance marker: the node that was asked for, by type and name");
    assert.equal(out.ref_id, wfRef);
    assert.equal(out.node_type, "StrutWorkflow");
    assert.equal(out.name, "harvey-deliver");
    assert.equal(out.properties.description, "Delivers legal memos");
    assert.ok(!("Data_Bank" in out.properties) && !("node_key" in out.properties));
    assert.deepEqual(out.edges, {});
    assert.match(await run("graph/graph-get", { ref_id: "nope" }), /node not found/);
  });

  it("graph-get by node_type + name: an exact key lookup, scoped to the namespace", async () => {
    // A near-namesake a search would rank beside it; the key tells them apart.
    const other = await run("graph/create-node", { node_type: "StrutWorkflow", namespace: NS, node_data: { name: "harvey-deliver-v2" } });
    const out = await run("graph/graph-get", { node_type: "StrutWorkflow", name: "harvey-deliver", namespace: NS });
    assert.equal(out.ref_id, wfRef);
    assert.equal(out.name, "harvey-deliver");
    assert.equal(out.properties.description, "Delivers legal memos");
    assert.deepEqual(accessedNodesOf(out), [wfNode()]);
    // The type is resolved like everywhere else; the name is exact (a workspace node is keyed on it as written).
    assert.equal((await run("graph/graph-get", { node_type: "strutworkflow", name: "harvey-deliver", namespace: NS })).ref_id, wfRef);
    assert.match(await run("graph/graph-get", { node_type: "StrutWorkflow", name: "Harvey Deliver", namespace: NS }), /node not found/);
    assert.equal((await run("graph/graph-get", { node_type: "StrutWorkflow", name: "harvey-deliver-v2", namespace: NS })).ref_id, other.ref_id);
    // Another namespace (here the deployment's default) does not hold it.
    assert.match(await run("graph/graph-get", { node_type: "StrutWorkflow", name: "harvey-deliver" }), /node not found: StrutWorkflow "harvey-deliver"/);
    assert.match(await run("graph/graph-get", { node_type: "StrutWorkflow", name: "nope", namespace: NS }), /node not found/);
    assert.match(await run("graph/graph-get", { node_type: "Nope", name: "x" }), /unknown node type "Nope"/);
    // Only types keyed by name; the rest are found by search and read by ref_id.
    assert.match(await run("graph/graph-get", { node_type: "StrutRun", name: "x" }), /StrutRun is keyed by run_id, not name/);
    assert.match(await run("graph/graph-get", { name: "harvey-deliver" }), /pass ref_id, or node_type \+ name/);
    assert.match(await run("graph/graph-get", {}), /pass ref_id, or node_type \+ name/);
    // The namesake goes, so the tests below see the graph they expect.
    const bolt = new Bolt(cfg!);
    await bolt.run(`MATCH (n {ref_id: $ref_id}) DETACH DELETE n`, { ref_id: other.ref_id });
    await bolt.close();
  });

  it("edit-node merges, deletes, refuses type changes and required removals", async () => {
    assert.deepEqual(await run("graph/edit-node", { ref_id: wfRef, node_data: { category: "smoke" }, properties_to_be_deleted: ["description"] }), {
      status: "Success", ref_id: wfRef, updated: ["category"], deleted: ["description"],
    });
    const out = await run("graph/graph-get", { ref_id: wfRef });
    assert.equal(out.properties.category, "smoke");
    assert.ok(!("description" in out.properties));
    assert.match(await run("graph/edit-node", { ref_id: wfRef, node_type: "StrutStep" }), /not supported/);
    assert.match(await run("graph/edit-node", { ref_id: wfRef, properties_to_be_deleted: ["name"] }), /MISSING_REQUIRED/);
    assert.match(await run("graph/edit-node", { ref_id: wfRef }), /invalid input/);
  });

  it("graph-search finds the workflow (fulltext, title boost, type filter)", async () => {
    const out = await run("graph/graph-search", { q: "harvey-deliver", namespace: NS, type: "StrutWorkflow" });
    assert.ok(Array.isArray(out) && out[0].ref_id === wfRef, JSON.stringify(out));
    assert.equal(accessedNodesOf(out), undefined, "a hit was SHOWN to the caller, not chosen by it: no provenance marker");
    assert.equal(out[0].name, "harvey-deliver");
    assert.equal(out[0].node_type, "StrutWorkflow");
    assert.deepEqual(out[0].edges, {});
    assert.match(await run("graph/graph-search", {}), /requires at least one/);
    assert.match(await run("graph/graph-search", { q: "x", domains: "legal" }), /INVALID_DOMAIN/);
  });

  it("graph-search: a code hit carries where it lives (file, start, end); a hit without them carries none", async () => {
    const schema = await run("graph/create-schema", {
      type: "Function",
      attributes: { name: "string", file: "string", start: "?int", end: "?int", description: "?string" },
      node_key: "name-file",
      index: ["name", "description"],
      domain: "CodeArtifact",
    });
    assert.equal(schema.status, "Success", JSON.stringify(schema));
    const file = "stakwork/hive/src/lib/auth/workspace-access.ts";
    const node = await run("graph/create-node", { node_type: "Function", namespace: NS, node_data: { name: "resolveWorkspaceAccess", file, start: 43, end: 120, description: "Decides what a user may see in a workspace" } });
    assert.equal(node.status, "Success", JSON.stringify(node));
    const bolt = new Bolt(cfg!);
    await bolt.run(`CALL db.awaitIndexes(60)`);
    await bolt.close();
    const out = await run("graph/graph-search", { q: "resolveWorkspaceAccess", namespace: NS, type: "Function" });
    assert.ok(Array.isArray(out) && out.length > 0, JSON.stringify(out));
    assert.deepEqual([out[0].name, out[0].file, out[0].start, out[0].end], ["resolveWorkspaceAccess", file, 43, 120]);
    const [wf] = await run("graph/graph-search", { q: "harvey-deliver", namespace: NS, type: "StrutWorkflow" });
    assert.deepEqual(["file", "start", "end"].filter((k) => k in wf), [], JSON.stringify(wf));
  });

  it("graph-search: a hit from a code index over git carries its repo and path, with its lines as stored", async () => {
    const schema = await run("graph/create-schema", {
      type: "IndexedFunction",
      attributes: { name: "string", repo: "string", path: "string", start: "?int", end: "?int" },
      index: ["name", "path"],
    });
    assert.equal(schema.status, "Success", JSON.stringify(schema));
    const repo = "https://github.com/acme/app";
    const node = await run("graph/create-node", { node_type: "IndexedFunction", namespace: NS, node_data: { name: "subscriptionIdOf", repo, path: "ui/src/lib/packages.ts", start: 437, end: 440 } });
    assert.equal(node.status, "Success", JSON.stringify(node));
    const bolt = new Bolt(cfg!);
    await bolt.run(`CALL db.awaitIndexes(60)`);
    await bolt.close();
    const [hit] = await run("graph/graph-search", { q: "subscriptionIdOf", namespace: NS, type: "IndexedFunction" });
    assert.deepEqual([hit.name, hit.repo, hit.path, hit.start, hit.end], ["subscriptionIdOf", repo, "ui/src/lib/packages.ts", 437, 440], JSON.stringify(hit));
    assert.equal("file" in hit, false);
  });

  it("create-triplet: inline side, idempotent edge, registry gate", async () => {
    let out = await run("graph/create-triplet", {
      source_type: "StrutWorkflowVersion",
      source_data: { name: "harvey-deliver", content_hash: "c-1", published_at: "2026-09-01T00:00:00Z" },
      target_ref_id: wfRef,
      edge_type: "version of",
      edge_data: { importance: 0.5 },
      namespace: NS,
    });
    assert.equal(out.status, "Success", JSON.stringify(out));
    assert.equal(out.edge_type, "VERSION_OF");
    assert.equal(out.target_ref_id, wfRef);
    wfvRef = out.source_ref_id;
    assert.deepEqual(accessedNodesOf(out), [wfvNode(), wfNode()], "both endpoints, described");
    out = await run("graph/create-triplet", { source_ref_id: wfvRef, target_ref_id: wfRef, edge_type: "VERSION_OF" });
    assert.equal(out.status, "Warning");
    assert.match(await run("graph/create-triplet", { source_ref_id: wfRef, target_ref_id: wfvRef, edge_type: "VERSION_OF" }), /WRONG_TYPE/);
    assert.match(await run("graph/create-triplet", { source_ref_id: wfRef, edge_type: "VERSION_OF" }), /invalid input/);
  });

  it("graph-neighbors: direction, importance, edge filter, per-neighbor counts", async () => {
    const out = await run("graph/graph-neighbors", { ref_id: wfRef, namespace: NS });
    assert.equal(out.length, 1);
    assert.deepEqual(accessedNodesOf(out), [wfNode()], "the expanded node — its neighbors were shown, not chosen");
    assert.deepEqual(out[0], { ref_id: wfvRef, node_type: "StrutWorkflowVersion", name: "harvey-deliver", edge_type: "VERSION_OF", direction: "reverse", edges: { VERSION_OF: 1 }, importance: 0.5 });
    assert.deepEqual(await run("graph/graph-neighbors", { ref_id: wfRef, edge_type: ["USES_STEP"] }), []);
  });

  it("graph-get-batched keeps order and isolates per-item errors", async () => {
    const out = await run("graph/graph-get-batched", { ref_ids: [wfRef, "nope", wfvRef, wfRef], namespace: NS });
    assert.equal(out.requested, 4);
    assert.equal(out.returned, 3, "deduped");
    assert.equal(out.nodes[0].ref_id, wfRef);
    assert.deepEqual(out.nodes[0].edges, { "<-VERSION_OF": 1 }, "the version points at the workflow");
    assert.match(out.nodes[1].error, /not found/);
    assert.equal(out.nodes[2].node_type, "StrutWorkflowVersion");
    assert.equal(out.truncated, false);
    assert.deepEqual(accessedNodesOf(out), [wfNode(), wfvNode()], "resolved nodes only");
  });

  it("create-batch-triplet: per-item outcomes, inline dedupe", async () => {
    const out = await run("graph/create-batch-triplet", {
      namespace: NS,
      triplets: [
        { source_ref_id: wfRef, target_ref_id: wfvRef, edge_type: "ACTIVE_VERSION" },
        { source_type: "StrutStep", source_data: { step_type: "smoke/step" }, target_ref_id: wfRef, edge_type: "USES_STEP" },
        { source_ref_id: wfvRef, target_type: "StrutStep", target_data: { step_type: "smoke/step" }, edge_type: "USES_STEP" },
        { source_ref_id: "nope", target_ref_id: wfRef, edge_type: "EXECUTED" },
      ],
    });
    assert.equal(out.requested, 4);
    assert.equal(out.succeeded, 2, JSON.stringify(out.results));
    assert.equal(out.results[0].status, "Success");
    assert.match(out.results[1].error, /WRONG_TYPE/);
    assert.equal(out.results[2].status, "Success");
    assert.match(out.results[3].error, /does not resolve/);
    assert.deepEqual(accessedNodesOf(out)!.map((n) => n.ref_id).sort(), [...new Set([wfRef, wfvRef, out.results[2].target_ref_id])].sort(), "endpoints of written edges");
    const steps = await run("graph/graph-search", { q: "smoke/step", type: "StrutStep", namespace: NS });
    assert.equal(steps.length, 1, "inline StrutStep created once");
  });

  it("edit-edge: by ref_id and by triple, deletes, refuses stamps / bad locators / missing edges", async () => {
    // The ACTIVE_VERSION edge written by the batch test above.
    let out = await run("graph/edit-edge", { source_ref_id: wfRef, edge_type: "active version", target_ref_id: wfvRef, edge_data: { strength: 0.75, note: "grounded" } });
    assert.equal(out.status, "Success", JSON.stringify(out));
    assert.equal(out.edge_type, "ACTIVE_VERSION");
    assert.deepEqual(out.updated, ["strength", "note"]);
    assert.deepEqual(accessedNodesOf(out), [wfNode(), wfvNode()], "both endpoints, described");
    const edgeRef = out.edge_ref_id;
    out = await run("graph/edit-edge", { edge_ref_id: edgeRef, edge_data: { strength: -0.4 }, properties_to_be_deleted: ["note"] });
    assert.deepEqual(out, { status: "Success", edge_ref_id: edgeRef, edge_type: "ACTIVE_VERSION", source_ref_id: wfRef, target_ref_id: wfvRef, updated: ["strength"], deleted: ["note"] });
    const bolt = new Bolt(cfg!);
    try {
      const rows = await bolt.run(`MATCH ()-[r {ref_id: $r}]->() RETURN properties(r) AS p`, { r: edgeRef });
      const p = rows[0]!["p"] as Record<string, unknown>;
      assert.equal(p["strength"], -0.4);
      assert.ok(!("note" in p));
      assert.equal(p["edge_key"], "active_version");
    } finally {
      await bolt.close();
    }
    assert.match(await run("graph/edit-edge", { edge_ref_id: edgeRef, edge_data: { ref_id: "x" } }), /UNKNOWN_ATTRIBUTE/);
    assert.match(await run("graph/edit-edge", { edge_ref_id: "nope", edge_data: { x: 1 } }), /NOT_FOUND/);
    assert.match(await run("graph/edit-edge", { source_ref_id: wfvRef, edge_type: "ACTIVE_VERSION", target_ref_id: wfRef, edge_data: { x: 1 } }), /NOT_FOUND/);
    assert.match(await run("graph/edit-edge", { edge_ref_id: edgeRef }), /invalid input/);
    assert.match(await run("graph/edit-edge", { source_ref_id: wfRef, edge_data: { x: 1 } }), /invalid input/);
    assert.match(await run("graph/edit-edge", { edge_ref_id: edgeRef, source_ref_id: wfRef, edge_type: "X", target_ref_id: wfvRef, edge_data: { x: 1 } }), /invalid input/);
  });

  it("create-schema: registers a type create-node can then write, extends it add-only, refuses Strut types and bad input", async () => {
    assert.match(await run("graph/create-node", { node_type: "Observation", namespace: NS, node_data: { description: "d" } }), /UNKNOWN_TYPE/);
    let out = await run("graph/create-schema", {
      type: "Observation",
      attributes: { description: "string", content: "?string", evidence_status: "?string" },
      node_key: "description",
      title_key: "description",
      description_key: "content",
    });
    assert.equal(out.status, "Success", JSON.stringify(out));
    assert.equal(out.created, true);
    assert.deepEqual([out.type, out.parent, out.key_spec], ["Observation", "Thing", "observation-description"], "node_key accepted as key_spec's old name");
    assert.equal(out.attributes.description, "?string", "core-name attribute reads optional; required via node_key");
    assert.equal(out.attributes.content, "?string");
    assert.equal(accessedNodesOf(out), undefined, "a Schema node is not data — no provenance marker");

    const node = await run("graph/create-node", { node_type: "Observation", namespace: NS, node_data: { description: "release notes mention vectors", evidence_status: "planned" } });
    assert.equal(node.status, "Success", JSON.stringify(node));
    assert.match(await run("graph/create-node", { node_type: "Observation", namespace: NS, node_data: { description: "x", strength: 1 } }), /UNKNOWN_ATTRIBUTE/);

    // Extend: add-only.
    out = await run("graph/create-schema", { type: "observation", attributes: { strength: "?float", description: "?string" } });
    assert.equal(out.status, "Warning");
    assert.equal(out.created, false);
    assert.deepEqual(out.added_attributes, ["strength"]);
    assert.equal(out.attributes.strength, "?float");
    assert.equal(out.key_spec, "observation-description");
    const edited = await run("graph/edit-node", { ref_id: node.ref_id, node_data: { strength: 0.75, evidence_status: "collected" } });
    assert.equal(edited.status, "Success", JSON.stringify(edited));
    const single = await run("graph/get-ontology-type", { type: "Observation" });
    assert.equal(single.attributes.strength, "?float");

    // Edge between the new type and a Strut type is still gated by the closed Strut registry (source is Strut)…
    assert.match(await run("graph/create-triplet", { source_ref_id: wfRef, target_ref_id: node.ref_id, edge_type: "EVIDENCED_BY", create_schema_if_missing: true }), /WRONG_TYPE/);
    // …but between two ontology types create_schema_if_missing registers the edge schema.
    const doc = await run("graph/create-schema", { type: "SourceDoc", attributes: { title: "string", url: "?string" }, node_key: "title" });
    assert.equal(doc.created, true);
    const trip = await run("graph/create-triplet", {
      source_ref_id: node.ref_id,
      target_type: "SourceDoc",
      target_data: { title: "Falkor release notes", url: "https://example.test" },
      edge_type: "HAS_SOURCE",
      edge_data: { authority_level: "expert" },
      create_schema_if_missing: true,
      namespace: NS,
    });
    assert.equal(trip.status, "Success", JSON.stringify(trip));

    assert.match(await run("graph/create-schema", { type: "StrutRun", attributes: {} }), /UNKNOWN_TYPE/);
    assert.match(await run("graph/create-schema", { type: "Sub", parent: "StrutRun", attributes: {} }), /closed registry/);
    assert.match(await run("graph/create-schema", { type: "Orphan", parent: "Nope", attributes: {} }), /does not exist/);
    assert.match(await run("graph/create-schema", { type: "Bad", attributes: { score: "number" } }), /WRONG_TYPE/);
    assert.match(await run("graph/create-schema", { type: "Bad", attributes: { a: "string" }, node_key: "b" }), /UNKNOWN_ATTRIBUTE/);
  });

  it("walk: gathers context over the seeded graph — real reader, scripted decider", async () => {
    // The decider is scripted (no model): versions are relevant, anything
    // else is not; expand a version when one is offered; enough after two
    // decisions. What's under test is the walk over the REAL reader — seeds,
    // neighbors with direction, provenance, and the per-hop events.
    const { graphCtx } = await import("./_shared.js");
    const { runWalk } = await import("./walk.js");
    const b = await graphCtx(ctx as any);
    const events: any[] = [];
    const wctx = { ...ctx, path: "wf/gather", emit: async (e: any) => { events.push(e); } } as unknown as StepContext;
    let decisions = 0;
    const evaluate = async ({ state, questions }: any) => {
      decisions++;
      const answers: Record<string, unknown> = {};
      for (const [id, q] of Object.entries<any>(questions)) {
        if (id.startsWith("relevant_")) {
          const c = state.candidates.find((x: any) => x.id === id.slice("relevant_".length));
          answers[id] = { type: "boolean", probability: c.type === "StrutWorkflowVersion" ? 0.9 : 0.2 };
        } else if (id === "next") {
          const keys = Object.keys(q.criteria);
          const choice = keys.find((k) => q.criteria[k].startsWith("StrutWorkflowVersion")) ?? keys.find((k) => k !== "none") ?? "none";
          answers[id] = { type: "choice", choice };
        } else if (id === "sufficient") {
          answers[id] = { type: "boolean", probability: decisions >= 2 ? 0.9 : 0 };
        }
      }
      return { answers, usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 } };
    };

    const out = await runWalk(
      { goal: "which versions does harvey-deliver have?", start: [wfRef], namespace: NS, maxHops: 4, maxNodes: 10, threshold: 0.5 },
      { reader: b.reader, evaluate: evaluate as any, ctx: wctx },
    );
    assert.equal(out.stopped, "sufficient", JSON.stringify(out.hops));
    // hop 0 judged the seed (a workflow: not kept) and expanded it; hop 1 judged its one
    // neighbor (the version — its two parallel edges collapse to one candidate; the
    // StrutStep hangs off the version, not the workflow).
    assert.deepEqual(out.hops.map((h) => [h.hop, h.expanded?.ref_id, h.candidates, h.kept, h.next?.ref_id]), [
      [0, undefined, 1, [], wfRef],
      [1, wfRef, 1, [wfvRef], wfvRef],
    ]);
    assert.equal(out.nodes.length, 1);
    const kept = out.nodes[0]!;
    assert.deepEqual([kept.ref_id, kept.node_type, kept.name, kept.relevance, kept.hop], [wfvRef, "StrutWorkflowVersion", "harvey-deliver", 0.9, 1]);
    assert.deepEqual(kept.via, { from: wfRef, edge_type: "VERSION_OF", direction: "reverse" }, "the importance-sorted first edge wins over ACTIVE_VERSION");
    assert.equal(kept.properties["content_hash"], "c-1");
    assert.ok(!("Data_Bank" in kept.properties) && !("node_key" in kept.properties), "the reader's envelope, internals stripped");
    assert.deepEqual(accessedNodesOf(out), [wfNode(), wfvNode()], "expanded + kept");
    assert.deepEqual(events.map((e) => [e.type, e.path]), [
      ["step.start", "wf/gather/001-hop"], ["step.end", "wf/gather/001-hop"],
      ["step.start", "wf/gather/002-hop"], ["step.end", "wf/gather/002-hop"],
    ]);
    assert.deepEqual(events[3].nodes, [wfNode(), wfvNode()], "hop 1 read the workflow and its version");
    // The live-viz deltas: hop 1's start carries the discovered subgraph, its end the verdicts.
    assert.deepEqual(events[2].input.candidates, [
      { ref_id: wfvRef, node_type: "StrutWorkflowVersion", name: "harvey-deliver", via: { from: wfRef, edge_type: "VERSION_OF", direction: "reverse" } },
    ]);
    assert.deepEqual(events[3].output.verdicts, [{ ref_id: wfvRef, relevance: 0.9, kept: true }]);
    assert.deepEqual([events[2].iteration, events[3].iteration], [1, 1]);
  });

  // Last: it adds nodes the tests above do not expect.
  it("graph-get children: the nodes it points to along one edge type, with descriptions, sorted by name", async () => {
    const step = async (step_type: string, description?: string) =>
      (await run("graph/create-triplet", {
        source_type: "StrutWorkflowVersion",
        source_data: { name: "toc", content_hash: "t-1", published_at: "2026-09-01T00:00:00Z" },
        target_type: "StrutStep",
        target_data: { step_type, ...(description ? { description } : {}) },
        edge_type: "USES_STEP",
        namespace: NS,
      })) as { status: string; source_ref_id: string; target_ref_id: string };
    const zeta = await step("zeta/step", "Second by name.");
    const alpha = await step("alpha/step", `First by name. ${"x".repeat(400)}`);
    const bare = await step("mid/step");
    assert.equal(bare.status, "Success", JSON.stringify(bare));
    const parent = zeta.source_ref_id;
    assert.equal(alpha.source_ref_id, parent, "one parent, three children");

    // The parent has a parent of its own: its count still equals the children listed.
    const up = await run("graph/create-triplet", {
      source_type: "StrutWorkflow", source_data: { name: "toc-wf" }, target_ref_id: parent, edge_type: "ACTIVE_VERSION", namespace: NS,
    });
    assert.equal(up.status, "Success", JSON.stringify(up));

    const out = await run("graph/graph-get", { ref_id: parent, children: "uses step", namespace: NS });
    assert.equal(out.ref_id, parent);
    assert.deepEqual(out.edges, { USES_STEP: 3, "<-ACTIVE_VERSION": 1 });
    assert.deepEqual(out.children.map((c: any) => c.name), ["alpha/step", "mid/step", "zeta/step"]);
    assert.deepEqual(out.children[2], { ref_id: zeta.target_ref_id, node_type: "StrutStep", name: "zeta/step", description: "Second by name." });
    assert.deepEqual(out.children[1], { ref_id: bare.target_ref_id, node_type: "StrutStep", name: "mid/step" }, "no description, no key");
    assert.equal(out.children[0].description.length, 301, "a long description is cut");
    assert.ok(!("children_truncated" in out));
    assert.deepEqual(accessedNodesOf(out), [{ ref_id: parent, node_type: "StrutWorkflowVersion", name: out.name }], "the node — never the table of contents it listed");

    // Outgoing edges only: the same edge, read from the child's side, lists nothing.
    const child = await run("graph/graph-get", { ref_id: zeta.target_ref_id, children: "USES_STEP", namespace: NS });
    assert.deepEqual(child.edges, { "<-USES_STEP": 1 }, "an incoming edge is marked, never counted as a child");
    assert.deepEqual(child.children, []);
    // An edge type the node has none of; and without the option the envelope is unchanged.
    assert.deepEqual((await run("graph/graph-get", { ref_id: parent, children: "VERSION_OF" })).children, []);
    assert.ok(!("children" in (await run("graph/graph-get", { ref_id: parent }))));

    // The builder's graph_get tool is this step: the same read, by ref_id or by name.
    assert.deepEqual(await builderGet({ ref_id: parent, children: "uses step", namespace: NS }), out);
    const byName = await builderGet({ node_type: "StrutWorkflow", name: "harvey-deliver", namespace: NS });
    assert.deepEqual(byName, await run("graph/graph-get", { ref_id: wfRef, namespace: NS }));
    assert.match(await builderGet({ node_type: "StrutWorkflow", name: "nope", namespace: NS }), /node not found/);
  });

  it("move-node: re-points the edge that places a node, either direction; refuses cycles, ambiguity, bad triples", async () => {
    assert.equal((await run("graph/create-schema", { type: "Topic", attributes: {} })).status, "Success");
    const topic = async (name: string) => (await run("graph/create-node", { node_type: "Topic", namespace: NS, node_data: { name } })).ref_id as string;
    const [root, a, b, a1, a1x] = [await topic("root"), await topic("a"), await topic("b"), await topic("a1"), await topic("a1x")];
    const link = async (source_ref_id: string, target_ref_id: string, edge_type = "PARENT_OF", extra = {}) => {
      const out = await run("graph/create-triplet", { source_ref_id, target_ref_id, edge_type, create_schema_if_missing: true, ...extra });
      assert.equal(out.status, "Success", JSON.stringify(out));
      return out.edge_ref_id as string;
    };
    await link(root, a);
    await link(root, b);
    const firstEdge = await link(a, a1, "PARENT_OF", { weight: 3, edge_data: { importance: 0.5 } });
    await link(a1, a1x);
    const children = async (ref_id: string) => (await run("graph/graph-get", { ref_id, children: "PARENT_OF" })).children.map((c: any) => c.name);

    // Reverse: (parent)-[PARENT_OF]->(node). a1 moves from a to b, its child with it.
    let out = await run("graph/move-node", { ref_id: a1, edge_type: "parent of", direction: "reverse", to_ref_id: b });
    assert.equal(out.status, "Success", JSON.stringify(out));
    assert.deepEqual(
      { ...out, edge_ref_id: undefined },
      { status: "Success", ref_id: a1, edge_type: "PARENT_OF", direction: "reverse", from_ref_id: a, to_ref_id: b, edge_ref_id: undefined, previous_edge_ref_id: firstEdge },
    );
    assert.deepEqual(
      accessedNodesOf(out),
      [[a1, "a1"], [a, "a"], [b, "b"]].map(([ref_id, name]) => ({ ref_id, node_type: "Topic", name })),
      "the node and both places, described",
    );
    const movedEdge = out.edge_ref_id;
    assert.deepEqual([await children(a), await children(b), await children(a1)], [[], ["a1"], ["a1x"]]);
    assert.deepEqual((await run("graph/graph-get", { ref_id: a })).edges, { "<-PARENT_OF": 1 }, "its own parent; the deleted edge to a1 is gone");
    assert.deepEqual(
      (await run("graph/graph-neighbors", { ref_id: a1 })).map((n: any) => [n.name, n.direction]).sort(),
      [["a1x", "forward"], ["b", "reverse"]],
      "the old parent is gone from the neighbors",
    );
    const bolt = new Bolt(cfg!);
    try {
      const gone = await bolt.run(`MATCH ()-[r {ref_id: $old}]->() RETURN count(r) AS c`, { old: firstEdge });
      assert.equal(gone[0]!["c"], 0, "the old edge is deleted");
      const rows = await bolt.run(`MATCH ()-[n {ref_id: $new}]->() RETURN properties(n) AS new, valueType(n.weight) AS wt`, { new: movedEdge });
      const { new: moved, wt } = rows[0]! as { new: Record<string, unknown>; wt: string };
      assert.deepEqual([moved["weight"], moved["importance"], moved["edge_key"], "is_muted" in moved], [3, 0.5, "parent_of", false], "properties carried over");
      assert.equal(wt, "INTEGER NOT NULL", "an Integer stays an Integer");
    } finally {
      await bolt.close();
    }

    // Already there; itself; under its own child; nothing placing it; a Strut source the registry refuses.
    out = await run("graph/move-node", { ref_id: a1, edge_type: "PARENT_OF", direction: "reverse", to_ref_id: b });
    assert.deepEqual([out.status, out.from_ref_id, out.edge_ref_id, out.messages], ["Warning", b, movedEdge, ["Already hangs there — nothing moved"]]);
    assert.equal(accessedNodesOf(out)!.length, 2);
    assert.match(await run("graph/move-node", { ref_id: a1, edge_type: "PARENT_OF", direction: "reverse", to_ref_id: a1 }), /under itself/);
    assert.match(await run("graph/move-node", { ref_id: a1, edge_type: "PARENT_OF", direction: "reverse", to_ref_id: a1x }), /WRONG_TYPE: .*cycle/);
    assert.match(await run("graph/move-node", { ref_id: root, edge_type: "PARENT_OF", direction: "reverse", to_ref_id: a }), /NOT_FOUND: .*nothing to move/);
    assert.match(await run("graph/move-node", { ref_id: a1, edge_type: "PARENT_OF", direction: "reverse", to_ref_id: wfRef }), /WRONG_TYPE/);
    assert.match(await run("graph/move-node", { ref_id: "nope", edge_type: "PARENT_OF", direction: "reverse", to_ref_id: a }), /NOT_FOUND: .*no node/);
    assert.deepEqual(await children(b), ["a1"], "a refused move writes nothing");

    // Two parents: which one moves must be named.
    await link(b, a1x);
    assert.match(await run("graph/move-node", { ref_id: a1x, edge_type: "PARENT_OF", direction: "reverse", to_ref_id: a }), /DUPLICATE_KEY: .*pass from_ref_id/);
    assert.match(await run("graph/move-node", { ref_id: a1x, edge_type: "PARENT_OF", direction: "reverse", from_ref_id: a, to_ref_id: root }), /NOT_FOUND/);
    out = await run("graph/move-node", { ref_id: a1x, edge_type: "PARENT_OF", direction: "reverse", from_ref_id: b, to_ref_id: a });
    assert.equal(out.status, "Success", JSON.stringify(out));
    assert.deepEqual([await children(a), await children(a1), await children(b)], [["a1x"], ["a1x"], ["a1"]]);

    // Back to a, where a legacy muted edge (from before moves deleted edges)
    // still points at a1: it is made live, not duplicated.
    const legacy = new Bolt(cfg!);
    try {
      await legacy.run(
        `MATCH (p:Data_Bank {ref_id: $a}), (n:Data_Bank {ref_id: $a1}) CREATE (p)-[:PARENT_OF {ref_id: "legacy-edge", edge_key: "parent_of", is_muted: true}]->(n)`,
        { a, a1 },
      );
      out = await run("graph/move-node", { ref_id: a1, edge_type: "PARENT_OF", direction: "reverse", to_ref_id: a });
      assert.equal(out.edge_ref_id, "legacy-edge");
      const live = await legacy.run(`MATCH (:Data_Bank {ref_id: $a})-[r:PARENT_OF]->(:Data_Bank {ref_id: $a1}) RETURN r.ref_id AS r, r.is_muted AS muted`, { a, a1 });
      assert.deepEqual(live, [{ r: "legacy-edge", muted: null }]);
    } finally {
      await legacy.close();
    }
    assert.deepEqual([await children(a), await children(b)], [["a1", "a1x"], []]);

    // Forward: (node)-[PART_OF]->(group).
    const [g1, g2, part] = [await topic("g1"), await topic("g2"), await topic("part")];
    await link(part, g1, "PART_OF");
    out = await run("graph/move-node", { ref_id: part, edge_type: "PART_OF", direction: "forward", to_ref_id: g2 });
    assert.deepEqual([out.status, out.from_ref_id, out.to_ref_id], ["Success", g1, g2], JSON.stringify(out));
    assert.deepEqual((await run("graph/graph-neighbors", { ref_id: part })).map((n: any) => [n.name, n.edge_type, n.direction]), [["g2", "PART_OF", "forward"]]);
    assert.match(await run("graph/move-node", { ref_id: part, edge_type: "PART_OF", direction: "reverse", to_ref_id: g1 }), /nothing to move/, "the direction is the node's side");
  });

  it("delete-edge: by ref_id and by triple, both endpoints stay; refuses bad locators, missing and ambiguous edges", async () => {
    const topic = async (name: string) => (await run("graph/create-node", { node_type: "Topic", namespace: NS, node_data: { name } })).ref_id as string;
    const [p, c1, c2] = [await topic("del-p"), await topic("del-c1"), await topic("del-c2")];
    const link = async (source_ref_id: string, target_ref_id: string, edge_type = "PARENT_OF") => {
      const out = await run("graph/create-triplet", { source_ref_id, target_ref_id, edge_type, create_schema_if_missing: true });
      assert.equal(out.status, "Success", JSON.stringify(out));
      return out.edge_ref_id as string;
    };
    const e1 = await link(p, c1);
    await link(p, c2);
    const children = async (ref_id: string) => (await run("graph/graph-get", { ref_id, children: "PARENT_OF" })).children.map((c: any) => c.name);

    let out = await run("graph/delete-edge", { edge_ref_id: e1 });
    assert.deepEqual(out, { status: "Success", edge_ref_id: e1, edge_type: "PARENT_OF", source_ref_id: p, target_ref_id: c1 });
    assert.deepEqual(
      accessedNodesOf(out),
      [[p, "del-p"], [c1, "del-c1"]].map(([ref_id, name]) => ({ ref_id, node_type: "Topic", name })),
      "both endpoints, described — they stay",
    );
    assert.deepEqual(await children(p), ["del-c2"]);
    assert.match(await run("graph/delete-edge", { edge_ref_id: e1 }), /NOT_FOUND/, "gone for good");

    out = await run("graph/delete-edge", { source_ref_id: p, edge_type: "parent of", target_ref_id: c2 });
    assert.deepEqual([out.status, out.edge_type, out.source_ref_id, out.target_ref_id], ["Success", "PARENT_OF", p, c2], JSON.stringify(out));
    assert.deepEqual(await children(p), []);
    assert.deepEqual((await run("graph/graph-get", { ref_id: c2 })).edges, {}, "the child has no edges left, and is still there");
    assert.match(await run("graph/delete-edge", { source_ref_id: p, edge_type: "PARENT_OF", target_ref_id: c2 }), /NOT_FOUND/);
    assert.match(await run("graph/delete-edge", {}), /invalid input/);
    assert.match(await run("graph/delete-edge", { source_ref_id: p, edge_type: "PARENT_OF" }), /invalid input/);
    assert.match(await run("graph/delete-edge", { edge_ref_id: "x", source_ref_id: p, edge_type: "PARENT_OF", target_ref_id: c2 }), /invalid input/);
    assert.match(await run("graph/delete-edge", { source_ref_id: p, edge_type: "not an edge!", target_ref_id: c2 }), /UNKNOWN_TYPE/);
  });

  it("delete-node: any type, its edges go with it (counted), the node is hidden; a miss is NOT_FOUND", async () => {
    const topic = async (name: string) => (await run("graph/create-node", { node_type: "Topic", namespace: NS, node_data: { name } })).ref_id as string;
    const [root, mid, leaf] = [await topic("dn-root"), await topic("dn-mid"), await topic("dn-leaf")];
    for (const [s, t] of [[root, mid], [mid, leaf]] as const) {
      assert.equal((await run("graph/create-triplet", { source_ref_id: s, target_ref_id: t, edge_type: "PARENT_OF", create_schema_if_missing: true })).status, "Success");
    }
    const out = await run("graph/delete-node", { ref_id: mid, namespace: NS });
    assert.deepEqual(out, { status: "Success", ref_id: mid, node_type: "Topic", name: "dn-mid", deleted_edges: 2 });
    assert.deepEqual(accessedNodesOf(out), [{ ref_id: mid, node_type: "Topic", name: "dn-mid" }], "the node as it was");
    assert.equal(await run("graph/graph-get", { ref_id: mid }), `node not found: ${mid}`, "hidden");
    assert.deepEqual((await run("graph/graph-get", { ref_id: root, children: "PARENT_OF" })).children, [], "the edge to it is gone");
    assert.deepEqual((await run("graph/graph-get", { ref_id: leaf })).edges, {}, "the child is cut loose, and stays");
    assert.match(await run("graph/delete-node", { ref_id: mid }), /NOT_FOUND: no live node/, "already deleted");
    assert.match(await run("graph/delete-node", { ref_id: "nope" }), /NOT_FOUND/);
    assert.match(await run("graph/delete-node", { ref_id: leaf, namespace: "never-registered" }), /INVALID_NAMESPACE/);
    // A Strut node too — any type.
    const sv = await run("graph/create-node", { node_type: "StrutStep", namespace: NS, node_data: { step_type: "dn/step" } });
    assert.equal(sv.status, "Success", JSON.stringify(sv));
    assert.deepEqual(await run("graph/delete-node", { ref_id: sv.ref_id, namespace: NS }), { status: "Success", ref_id: sv.ref_id, node_type: "StrutStep", name: "dn/step", deleted_edges: 0 });
  });
});

// ── graph/project: the run/chat projector as a step ─────────────────────────

describe("graph/project step", () => {
  it("is discovered by the registry, sourced from lib", async () => {
    const { registry, sources } = await buildRegistry();
    assert.ok(registry["graph/project"]);
    assert.equal(sources["graph/project"], "lib");
  });

  it("projects a file workspace's runs into the graph (live Neo4j)", { skip: cfg ? false : "STRUT_TEST_NEO4J_URI not set" }, async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { FileWorkspaceStore } = await import("../../../workspace.js");
    const { FileRunStore } = await import("../../../store.js");
    const { openGraphBackend } = await import("../../../graph/backend.js");

    const dataDir = await mkdtemp(join(tmpdir(), "strut-project-step-"));
    // The step lists workflows from the DEFAULT workspace (the graph since
    // PR #1632); this case seeds a FILE workspace at dataDir, so pin fs.
    const prevBackend = process.env["STRUT_WORKSPACE_BACKEND"];
    process.env["STRUT_WORKSPACE_BACKEND"] = "fs";
    try {
      const ws = new FileWorkspaceStore(dataDir);
      await ws.publishWorkflow("wf", "v1", { steps: [{ id: "a", type: "log", config: { message: "x" } }] });
      const store = new FileRunStore(dataDir);
      const base = { runId: "1700000000000", path: "wf" };
      await store.append("wf", base.runId, { ...base, ts: new Date().toISOString(), type: "run.start", input: {} });
      await store.append("wf", base.runId, { ...base, ts: new Date().toISOString(), type: "run.end", output: "ok" });

      const bolt = new Bolt(cfg!);
      await wipeGraph(bolt);
      await bolt.close();
      const secrets: Record<string, string> = {
        NEO4J_URI: cfg!.uri, NEO4J_USER: cfg!.user,
        STRUT_GRAPH_NAMESPACE: cfg!.namespace, STRUT_GRAPH_EMBEDDINGS: "off",
      };
      const ctx = {
        runId: "test", path: "test", scope: {}, input: undefined, emit: async () => {},
        services: { secrets: { get: async (n: string) => secrets[n] } },
      } as unknown as StepContext;
      const { registry } = await buildRegistry();
      const def = registry["graph/project"] as unknown as { input: { parse(v: unknown): unknown }; run(cfg: unknown, ctx: StepContext): Promise<any> };

      const out = await def.run(def.input.parse({ dataDir }), ctx);
      assert.ok(typeof out !== "string", out);
      assert.deepEqual([out.workflows, out.runs, out.chats, out.skipped], [["wf"], 1, 0, 0]);
      const again = await def.run(def.input.parse({ dataDir }), ctx);
      assert.deepEqual([again.runs, again.skipped], [0, 1], "settled run skipped on re-run");

      const b = await openGraphBackend({ ...cfg!, namespace: cfg!.namespace }, { embeddings: false, skipBoot: true });
      const rows = await b.bolt.run(`MATCH (r:StrutRun) RETURN r.run_id AS id, r.run_status AS s`);
      assert.deepEqual(rows, [{ id: base.runId, s: "success" }]);
    } finally {
      if (prevBackend === undefined) delete process.env["STRUT_WORKSPACE_BACKEND"];
      else process.env["STRUT_WORKSPACE_BACKEND"] = prevBackend;
      await closeGraphBackends();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
