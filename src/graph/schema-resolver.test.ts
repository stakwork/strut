/**
 * Live tests for types outside strut's own: the live schema resolver, and
 * node/edge writes of runtime types (Document, the EvalSet chain the harvey
 * pipeline persists, …) validated from the `:Schema` meta-graph, whoever
 * wrote the Schema rows.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Bolt } from "./bolt.js";
import { seedStrutDomain } from "./schema-seed.js";
import { SchemaResolver } from "./schema-resolver.js";
import { GraphValidationError, NodeWriter, buildSearchText } from "./node-writer.js";
import { EdgeWriter } from "./edge-writer.js";
import { asEngine } from "./neo4j-engine.js";
import { Neo4jReader } from "./search.js";
import type { GraphBackend } from "./backend.js";
import { createNodeSchema } from "./schema-crud.js";
import { rawEdge, testBackends, testGraphConfig, wipeGraph } from "./test-util.js";

const cfg = testGraphConfig();

/** Schema rows as a Neo4j graph holds them — a flat property map on a
 *  `:Schema` node, `CHILD_OF` its parent — and their edge rules: what an
 *  older graph, a package or an import may have written, read the same way
 *  as the ones `createNodeSchema` makes. */
async function seedRuntimeTypes(bolt: Bolt): Promise<void> {
  const src = asEngine(bolt).schemaSource;
  const types: Array<Record<string, unknown>> = [
    { type: "Record", parent: "Thing", domain: "Library", node_key: "record-name", summary: "?string" },
    { type: "Document", parent: "Record", domain: "Library", node_key: "document-source_link", index: ["source_link", "title"], source_link: "string", title: "?string", status: "?string" },
    { type: "Fluent", parent: "Thing", domain: "Library", node_key: "fluent-name" },
    { type: "Turn", parent: "Thing", domain: "Library", node_key: "turn-turn_id", index: ["content", "tool"], turn_id: "string", content: "?string", tool: "?string" },
    { type: "EvalSet", parent: "Thing", domain: "Eval", node_key: "evalset-id", index: ["name", "description"], id: "string", recursion: "?boolean" },
    { type: "EvalRequirement", parent: "Thing", domain: "Eval", node_key: "evalrequirement-id", id: "string", contested: "?boolean" },
    { type: "EvalTrigger", parent: "Thing", domain: "Eval", node_key: "evaltrigger-id", id: "string", agent: "?string", environment: "?string", source: "?string", workflow_id: "?string", workflow_input: "?string", run_count: "?int" },
    // An index stored as one string naming no field: verbatim, and unusable.
    { type: "EvalTriggerOutput", parent: "Thing", domain: "Eval", node_key: "evaltriggeroutput-id", index: "evaltriggeroutput-id", id: "string", result: "?string", verdict: "?string", score: "?float", max_score: "?float", n_total: "?int", n_passed: "?int", report_url: "?string" },
    { type: "CriterionResult", parent: "Thing", domain: "Eval", node_key: "criterionresult-id", id: "string", criterion_id: "?string", title: "?string", verdict: "?string", reasoning: "?string" },
  ];
  for (const t of types) {
    await src.createSchema({ ...t, ref_id: randomUUID() });
    await src.ensureChildOf(String(t["type"]), String(t["parent"]), randomUUID());
  }
  for (const [s, e, t] of [
    ["Thing", "HAS_FLUENT", "Fluent"],
    ["EvalSet", "HAS_REQUIREMENT", "EvalRequirement"],
    ["EvalSet", "HAS_TRIGGER", "EvalTrigger"],
    ["EvalRequirement", "HAS_TRIGGER", "EvalTrigger"],
    ["EvalTrigger", "HAS_OUTPUT", "EvalTriggerOutput"],
    ["EvalTriggerOutput", "HAS_CRITERION_RESULT", "CriterionResult"],
    ["Document", "RELATED_TO", "Document"],
  ] as const) {
    await src.ensureEdgeSchema(s, e, t, { ref_id: randomUUID() });
  }
}

describe("the live resolver + writes of runtime types (live Neo4j)", { skip: cfg ? false : "STRUT_TEST_NEO4J_URI not set" }, () => {
  let bolt: Bolt;
  let resolver: SchemaResolver;
  let nodes: NodeWriter;
  let edges: EdgeWriter;
  before(async () => {
    bolt = new Bolt(cfg!);
    await bolt.verify();
    await wipeGraph(bolt);
    await seedStrutDomain(bolt);
    await seedRuntimeTypes(bolt);
    resolver = new SchemaResolver(bolt);
    nodes = new NodeWriter(bolt, { resolver });
    edges = new EdgeWriter(bolt, { resolver });
  });
  after(async () => {
    await bolt?.close();
  });

  it("resolves types case-insensitively (Schema.type → labels), Strut types exactly", async () => {
    assert.equal(await resolver.resolveType("evalset"), "EvalSet");
    assert.equal(await resolver.resolveType(" document "), "Document");
    assert.equal(await resolver.resolveType("StrutRun"), "StrutRun");
    assert.equal(await resolver.resolveType("strutrun"), "StrutRun", "falls through to Schema.type");
    assert.equal(await resolver.resolveType("Nope"), null);
    assert.equal(await resolver.resolveType("*"), null);
  });

  it("a LEGACY case-variant label with no Schema never shadows the real type (swarm38's Evalset/EvalSet)", async () => {
    // A long-lived graph carries labels from earlier node generations
    // next to the schema-backed ones (swarm38 lists Evalset/Evaltrigger/…
    // with zero nodes; Neo4j 5 drops label tokens once unused, so keep one
    // legacy node per label alive here — the resolver must not be fooled
    // either way).
    await bolt.run(`CREATE (a:Evalset {ref_id: "legacy-1"}), (b:Evaltrigger {ref_id: "legacy-2"})`);
    const labels = await bolt.run(`CALL db.labels() YIELD label WHERE toLower(label) = "evalset" RETURN collect(label) AS l`);
    assert.ok((labels[0]!["l"] as string[]).includes("Evalset"), "the legacy spelling is a registered label");
    resolver.invalidate();
    assert.equal(await resolver.resolveType("EvalSet"), "EvalSet");
    assert.equal(await resolver.resolveType("evalset"), "EvalSet");
    assert.equal(await resolver.resolveType("EvalTrigger"), "EvalTrigger");
    assert.ok(await resolver.schema("EvalSet"), "the EvalSet Schema resolves through the legacy label");
    // A write of the type — the exact call that failed on swarm38.
    const r = await nodes.write({ type: "EvalSet", data: { id: "legacy-label-probe", name: "probe" } }, "create");
    assert.ok(r.ref_id);
    const written = await bolt.run(`MATCH (n:EvalSet {id: "legacy-label-probe"}) RETURN labels(n) AS l`);
    assert.ok((written[0]!["l"] as string[]).includes("EvalSet"));
    assert.ok(!(written[0]!["l"] as string[]).includes("Evalset"));
  });

  it("reads the no-embed mark: a Schema's `embed: false` is a mark, not an attribute; strut's two execution records carry it in code only", async () => {
    assert.equal((await resolver.schema("Turn"))!.embed, true, "unmarked");
    await bolt.run(`MATCH (s:Schema {type: "Turn"}) SET s.embed = false`);
    resolver.invalidate();
    try {
      const turn = (await resolver.schema("Turn"))!;
      assert.equal(turn.embed, false);
      assert.ok(!("embed" in turn.attributes));
      assert.deepEqual(turn.index, ["content", "tool"], "keyword text unchanged");
      assert.equal((await resolver.schema("StrutToolCall"))!.embed, false);
      assert.equal((await resolver.schema("StrutTurn"))!.embed, false);
      assert.equal((await resolver.schema("StrutRun"))!.embed, true);
      assert.equal((await resolver.schema("Document"))!.embed, true);
      const seeded = await bolt.run(`MATCH (s:Schema) WHERE s.type IN ["StrutToolCall", "StrutTurn"] RETURN collect(s.embed) AS e`);
      assert.deepEqual(seeded[0]!["e"], [], "never flattened onto the Schema node");
    } finally {
      await bolt.run(`MATCH (s:Schema {type: "Turn"}) REMOVE s.embed`);
      resolver.invalidate();
    }
  });

  it("merges CHILD_OF ancestors, exposes index/domain, forces name optional", async () => {
    const doc = (await resolver.schema("document"))!;
    assert.equal(doc.type, "Document");
    assert.equal(doc.parent, "Record");
    assert.equal(doc.key_spec, "document-source_link");
    assert.deepEqual(doc.index, ["source_link", "title"]);
    // `source_link` is a Schema core key (SCHEMA_CORE_PROPERTIES), so its
    // required check skips it (optional here); presence is enforced via
    // node_key.
    assert.equal(doc.attributes["source_link"], "?string");
    assert.equal(doc.attributes["title"], "?string");
    assert.equal(doc.attributes["summary"], "?string", "the parent's attribute, inherited");
    assert.equal(doc.attributes["name"], "?string", "Thing's `name: string` is never required");
    assert.equal(doc.attributes["description"], "?string", "core-key description still validates as an attribute");
    assert.ok(!("index" in doc.attributes) && !("icon" in doc.attributes));
    assert.deepEqual(doc.domainLabels, ["Domain_library"]);
    assert.equal(doc.isStrut, false);
    const eto = (await resolver.schema("EvalTriggerOutput"))!;
    assert.deepEqual(eto.index, ["evaltriggeroutput-id"], "string index kept verbatim (get_index_fields)");
    const strut = (await resolver.schema("StrutRun"))!;
    assert.equal(strut.isStrut, true);
    assert.deepEqual(strut.domainLabels, ["Domain_strut"]);
    assert.equal(await resolver.schema("Nope"), null);
  });

  it("edge schemas: exact, ancestor walks, wildcard, and rejection", async () => {
    assert.equal((await resolver.edgeSchema("HAS_TRIGGER", "EvalSet", "EvalTrigger"))?.via, "exact");
    assert.equal((await resolver.edgeSchema("has_trigger", "evalset", "EVALTRIGGER"))?.via, "exact", "case-insensitive");
    // Thing -[HAS_FLUENT]-> Fluent is declared on the root: any type inherits it.
    const anc = await resolver.edgeSchema("HAS_FLUENT", "Document", "Fluent");
    assert.equal(anc?.via, "ancestor");
    assert.equal(anc?.source, "Document");
    assert.equal(await resolver.edgeSchema("RELATED_TO", "Document", "EvalSet"), null, "an edge needs a rule: no allowlist");
    assert.equal(await resolver.edgeSchema("HAS_CRITERION_RESULT", "EvalSet", "CriterionResult"), null);
    assert.equal(await resolver.edgeSchema("MAPS_TO", "Document", "EvalSet"), null);
    const w = await resolver.createEdgeSchema("*", "MAPS_TO", "*");
    assert.equal(w.created, true);
    assert.equal((await resolver.edgeSchema("MAPS_TO", "Document", "EvalSet"))?.via, "wildcard");
    const c = await resolver.createEdgeSchema("EvalSet", "HAS_NOTE", "Document");
    assert.equal(c.created, true);
    assert.equal((await resolver.createEdgeSchema("EvalSet", "has note", "Document")).created, false, "idempotent, normalized");
    assert.equal((await resolver.edgeSchema("HAS_NOTE", "EvalSet", "Document"))?.via, "exact");
    await assert.rejects(resolver.createEdgeSchema("EvalSet", "HAS_X", "Nope"), /does not exist/);
    await assert.rejects(resolver.createEdgeSchema("EvalSet", "bad-type", "Document"), /invalid edge type/);
  });

  let docRef: string;

  it("writes a Document: labels, node_key, explicit-index Data_Bank, case-insensitive type", async () => {
    const r = await nodes.write({ type: "document", data: { source_link: "/tmp/matter/Data Room.pdf", title: "Data Room" } });
    assert.equal(r.outcome, "created");
    assert.equal(r.node_type, "Document");
    assert.equal(r.key, "document-tmpmatterdataroompdf");
    docRef = r.ref_id;
    const rows = await bolt.run(`MATCH (n:Data_Bank {ref_id: $r}) RETURN labels(n) AS l, properties(n) AS p`, { r: docRef });
    assert.deepEqual([...(rows[0]!["l"] as string[])].sort(), ["Data_Bank", "Document", "Domain_library", "Node"]);
    const p = rows[0]!["p"] as Record<string, unknown>;
    assert.equal(p["Data_Bank"], "/tmp/matter/Data Room.pdf\nData Room");
    assert.deepEqual(p["_search_fields_used"], ["source_link", "title"]);
    assert.equal(p["namespace"], "default");
    const again = await nodes.write({ type: "Document", data: { source_link: "/tmp/matter/Data Room.pdf" } });
    assert.equal(again.outcome, "existing");
    assert.equal(again.ref_id, docRef);
    await assert.rejects(nodes.write({ type: "Document", data: { source_link: "/x", bogus: 1 } }), (e: unknown) => e instanceof GraphValidationError && e.code === "UNKNOWN_ATTRIBUTE");
    await assert.rejects(nodes.write({ type: "Document", data: { title: "no key" } }), (e: unknown) => e instanceof GraphValidationError && e.code === "MISSING_REQUIRED");
    await assert.rejects(nodes.write({ type: "Nope", data: { name: "x" } }), (e: unknown) => e instanceof GraphValidationError && e.code === "UNKNOWN_TYPE");
    // Completion-marker update (the harvey ingest dedupe): status is a Document attr.
    await nodes.update(docRef, { set: { status: "ingested" } });
    const got = await new Neo4jReader(bolt).getNode(docRef);
    assert.equal(got?.properties["status"], "ingested");
  });

  it("the fallback Data_Bank when the schema's index is unusable", async () => {
    const eto = (await resolver.schema("EvalTriggerOutput"))!;
    assert.deepEqual(buildSearchText(eto, { id: "output-1", result: "pass", score: 3, n_total: 5, report_url: "http://x" }), {
      text: "pass\n3\n5",
      fields: ["result", "score", "n_total"],
    });
  });

  it("persists the harvey eval chain through DB-validated edges (+ unique_source_id stamp)", async () => {
    const ns = "task-slug";
    const [evalset, req, trigger, output, crit] = await nodes.writeMany(
      [
        { type: "EvalSet", data: { id: ns, name: "Task", description: "desc", recursion: true } },
        { type: "EvalRequirement", data: { id: `${ns}-c1`, name: "Crit 1", description: "must", contested: false } },
        { type: "EvalTrigger", data: { id: "trigger-1", agent: "harvey-deliver", environment: "strut-lab", source: "strut", workflow_id: "harvey-deliver", workflow_input: "{}", run_count: 1 } },
        { type: "EvalTriggerOutput", data: { id: "output-1", result: "pass", verdict: "pass", score: 1, max_score: 1, n_total: 1, n_passed: 1 } },
        { type: "CriterionResult", data: { id: "crit-1", criterion_id: "c1", title: "Crit 1", verdict: "pass", reasoning: "ok" } },
      ],
      "create",
      { namespace: ns },
    );
    assert.ok(evalset && req && trigger && output && crit);
    const rs = await edges.writeMany([
      { edge: "HAS_REQUIREMENT", source_ref_id: evalset!.ref_id, target_ref_id: req!.ref_id },
      { edge: "HAS_TRIGGER", source_ref_id: evalset!.ref_id, target_ref_id: trigger!.ref_id },
      { edge: "HAS_OUTPUT", source_ref_id: trigger!.ref_id, target_ref_id: output!.ref_id },
      { edge: "HAS_CRITERION_RESULT", source_ref_id: output!.ref_id, target_ref_id: crit!.ref_id },
      { edge: "HAS_TRIGGER", source_ref_id: req!.ref_id, target_ref_id: trigger!.ref_id },
    ]);
    assert.deepEqual(rs.map((r) => r.created), [true, true, true, true, true]);
    assert.deepEqual(rs.map((r) => r.edge_key), ["has_requirement", "has_trigger", "has_output", "has_criterion_result", "has_trigger"]);
    await assert.rejects(edges.write({ edge: "HAS_OUTPUT", source_ref_id: evalset!.ref_id, target_ref_id: trigger!.ref_id }), (e: unknown) => e instanceof GraphValidationError && e.code === "WRONG_TYPE");
    // Namespace scoping + counts read back.
    const reader = new Neo4jReader(bolt, { resolver });
    assert.deepEqual(await reader.connectionCounts(evalset!.ref_id), [
      { edge_type: "HAS_REQUIREMENT", target_type: "EvalRequirement", direction: "out", count: 1 },
      { edge_type: "HAS_TRIGGER", target_type: "EvalTrigger", direction: "out", count: 1 },
    ]);
    // unique_source_id lands on the edge when both endpoints share it.
    const [a, b] = await nodes.writeMany([
      { type: "Document", data: { source_link: "/u/a", unique_source_id: "batch:9" } },
      { type: "Document", data: { source_link: "/u/b", unique_source_id: "batch:9" } },
    ]);
    const rel = await edges.write({ edge: "RELATED_TO", source_ref_id: a!.ref_id, target_ref_id: b!.ref_id });
    const props = await bolt.run(`MATCH ()-[r {ref_id: $r}]->() RETURN properties(r) AS p`, { r: rel.ref_id });
    assert.equal((props[0]!["p"] as Record<string, unknown>)["unique_source_id"], "batch:9");
  });

  it("search + ontology cover runtime types (type filter is case-insensitive)", async () => {
    await bolt.run(`CALL db.awaitIndexes(60)`);
    const reader = new Neo4jReader(bolt, { resolver });
    const r = await reader.search({ q: "Data Room", types: ["document"], domains: ["library"] });
    assert.equal(r.nodes[0]?.ref_id, docRef);
    assert.equal(r.nodes[0]?.node_type, "Document");
    const onto = await reader.listSchemas({ domains: ["eval"] });
    assert.ok(onto.schemas.some((s) => s.type === "EvalSet"));
    assert.ok(onto.edges.some((e) => e.edge_type === "HAS_TRIGGER" && e.source_type === "EvalSet"));
    const single = await reader.getSchema("evaltrigger");
    assert.equal(single?.attributes["id"], "string");
    assert.equal(single?.attributes["agent"], "?string");
  });
});

/**
 * What both engines must agree on: the ten types a Ladybug file is seeded
 * with resolve the same way, the claim edges and the Concept tree write
 * through the shared writers, and both take runtime types and edge types
 * (plans/memory-in-workspace-graph.md, PR A).
 */
for (const tb of testBackends()) {
  describe(`type and edge resolution on ${tb.name}`, { skip: tb.skip }, () => {
    const neo = tb.kind === "neo4j";
    let backend: GraphBackend;
    before(async () => {
      backend = await tb.open();
      await tb.wipe(backend);
      const seed = await seedStrutDomain(backend);
      assert.equal(seed.mode, neo ? "standalone" : "file", "the file seeded its Strut types at open");
    });
    after(async () => {
      await tb.close(backend);
    });

    it("resolves the seeded types case-insensitively; the dropped Strut types are unknown to the file", async () => {
      const r = backend.schemas;
      assert.equal(await r.resolveType("strutrun"), "StrutRun");
      assert.equal(await r.resolveType(" claim "), "Claim");
      assert.equal(await r.resolveType("CONCEPT"), "Concept");
      assert.equal(await r.resolveType("Nope"), null);
      assert.equal(await r.resolveType("StrutToolCall"), neo ? "StrutToolCall" : null);
      const check = (await r.schema("Check"))!;
      assert.equal(check.key_spec, "check-id");
      assert.equal(check.attributes["freshness_days"], "?int");
      assert.equal(check.attributes["created_at"], undefined, "the core stamp is no attribute");
      const concept = (await r.schema("concept"))!;
      assert.equal(concept.key_spec, "concept-name");
      assert.deepEqual(concept.index, ["name", "description", "docs"]);
      assert.equal(concept.isStrut, false);
      assert.equal((await r.schema("StrutJob"))!.isStrut, true);
      assert.equal((await r.schema("StrutStep"))!.exact_key, true);
    });

    it("edge rules: the claim edges and the Concept tree on both, and no edge without a rule", async () => {
      const r = backend.schemas;
      assert.ok(await r.edgeSchema("TESTS", "Check", "Claim"));
      assert.ok(await r.edgeSchema("EVIDENCED_BY", "Claim", "Evidence"));
      assert.ok(await r.edgeSchema("PRODUCED_BY", "Evidence", "Check"));
      assert.ok(await r.edgeSchema("CHILD_OF", "Concept", "Concept"));
      // The rules know the direction.
      assert.equal(await r.edgeSchema("TESTS", "Claim", "Check"), null, "the other way round");
      assert.equal(await r.edgeSchema("RELATED_TO", "Concept", "Concept"), null);
      assert.equal(await r.edgeSchema("MAPS_TO", "Concept", "Concept"), null);
      assert.equal((await r.edgeSchema("ABOUT", "Claim", "StrutWorkflow"))?.via, "exact");
    });

    it("writes the claim chain and a Concept tree through the shared writers", async () => {
      const { nodes, edges } = backend;
      const [wf, wfv, run, claim, check, ev, root, child] = (
        await nodes.writeMany([
          { type: "StrutWorkflow", data: { name: "wf" } },
          { type: "StrutWorkflowVersion", data: { name: "wf", content_hash: "h1", published_at: 1 } },
          { type: "StrutRun", data: { run_id: "r1", workflow_name: "wf", run_status: "success", started_at: 1 } },
          { type: "Claim", data: { id: "c1", name: "it holds", claim_text: "it holds", belief_valid_from: 1 } },
          { type: "Check", data: { id: "k1", name: "always", run_when: "run", policy: "always" } },
          { type: "Evidence", data: { id: "e1", name: "it holds", evidence_mode: "observed", evidence_status: "collected", observed_at: 2 } },
          { type: "Concept", data: { name: "Job", description: "the root" } },
          { type: "Concept", data: { name: "Plan Mode", docs: "how a plan is made" } },
        ])
      ).map((r) => r.ref_id) as string[];
      const rs = await edges.writeMany([
        { edge: "ABOUT", source_ref_id: claim!, target_ref_id: wf! },
        { edge: "TESTS", source_ref_id: check!, target_ref_id: claim! },
        { edge: "EVIDENCED_BY", source_ref_id: claim!, target_ref_id: ev!, properties: { strength: 1 } },
        { edge: "PRODUCED_BY", source_ref_id: ev!, target_ref_id: check! },
        { edge: "ABOUT", source_ref_id: ev!, target_ref_id: wfv! },
        { edge: "HAS_SOURCE", source_ref_id: ev!, target_ref_id: run!, properties: { context: "{}" } },
        { edge: "CHILD_OF", source_ref_id: child!, target_ref_id: root! },
      ]);
      assert.deepEqual(rs.map((r) => r.created), [true, true, true, true, true, true, true]);
      assert.equal((await rawEdge(backend, rs[2]!.ref_id))!.props["strength"], 1);
      await assert.rejects(nodes.write({ type: "Claim", data: { id: "c2", name: "x", claim_text: "t", bogus: 1 } }), (e: unknown) => e instanceof GraphValidationError && e.code === "UNKNOWN_ATTRIBUTE");
      await assert.rejects(nodes.write({ type: "Concept", data: { description: "no name" } }), (e: unknown) => e instanceof GraphValidationError && e.code === "MISSING_REQUIRED");
    });

    it("both take a runtime type and edge type: the node and the edge write and read back", async () => {
      const made = await createNodeSchema(backend, backend.schemas, { type: "FieldNote", attributes: { description: "string", pages: "?int" } });
      assert.equal(made.created, true);
      assert.equal((await backend.schemas.schema("fieldnote"))?.attributes["pages"], "?int");
      const r = await backend.schemas.createEdgeSchema("FieldNote", "CITES", "Concept");
      assert.equal(r.created, true);
      const [note, concept] = (await backend.nodes.writeMany([
        { type: "FieldNote", data: { name: "on webhooks", description: "notes", pages: 3 } },
        { type: "Concept", data: { name: "Webhooks" } },
      ])).map((x) => x.ref_id);
      const edge = await backend.edges.write({ edge: "CITES", source_ref_id: note!, target_ref_id: concept! });
      assert.equal(edge.created, true);
      assert.equal((await backend.reader.getNode(note!))?.properties["pages"], 3);
      assert.deepEqual((await backend.reader.neighbors(note!, { edge_types: ["CITES"] })).edges.map((e) => e.edge_type), ["CITES"]);
      await assert.rejects(backend.edges.write({ edge: "QUOTES", source_ref_id: note!, target_ref_id: concept! }), (e: unknown) => e instanceof GraphValidationError);
    });
  });
}
