import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Bolt } from "./bolt.js";
import { seedStrutDomain, flattenSchema, STRUT_MIGRATION_ID, DOMAIN_VECTOR_INDEX, GLOBAL_VECTOR_INDEX, SEARCH_TEXT_INDEX, domainSearchTextIndex } from "./schema-seed.js";
import { SchemaResolver } from "./schema-resolver.js";
import { CONTENT_TYPE, SEED_EDGES, SEED_TYPES, VOCABULARY_TYPES } from "./seed-types.js";
import { THING_SCHEMA, STRUT_EDGES, STRUT_SCHEMAS, assertLibraryWellFormed, vectorIndexName } from "./strut-schemas.js";
import { graphSnapshot, schemaObjectNames, testGraphConfig, wipeGraph } from "./test-util.js";

const cfg = testGraphConfig();

describe("strut-schemas (pure)", () => {
  it("library is well-formed", () => {
    assertLibraryWellFormed();
    assert.equal(STRUT_SCHEMAS.length, 16);
    assert.equal(STRUT_EDGES.length, 39, "39 since StrutArtifactEdit HAS_EDIT, NEXT_EDIT, APPLIED_BY");
    assert.deepEqual(STRUT_EDGES.filter((e) => e.ladybugOnly).map((e) => `${e.source}-[${e.edge}]->${e.target}`), ["StrutRun-[ACCESSED]->Thing"]);
    const wfStep = STRUT_SCHEMAS.find((s) => s.type === "StrutWorkflowStep")!;
    assert.equal(wfStep.key_spec, "strutworkflowstep-workflow_name-content_hash-step_path");
    assert.equal(wfStep.exact_key, true);
    assert.equal(wfStep.embed, false);
    assert.equal(wfStep.untyped_search, false);
    assert.equal(STRUT_SCHEMAS.find((s) => s.type === "StrutStep")!.attributes["tier"], "?string");
    for (const [edge, source, target] of [
      ["FIRST_STEP", "StrutWorkflowVersion", "StrutWorkflowStep"],
      ["NEXT", "StrutWorkflowStep", "StrutWorkflowStep"],
      ["STEP_TYPE", "StrutWorkflowStep", "StrutStep"],
      ["HAS_CHILD_STEP", "StrutWorkflowStep", "StrutWorkflowStep"],
    ]) {
      assert.ok(STRUT_EDGES.some((e) => e.edge === edge && e.source === source && e.target === target), `${source}-[${edge}]->${target}`);
    }
  });

  it("flattens attributes onto the top level with no attributes blob", () => {
    const flat = flattenSchema(STRUT_SCHEMAS[0]!);
    assert.equal(flat["attributes"], undefined);
    assert.equal(flat["name"], "string");
    assert.equal(flat["type"], "StrutWorkflow");
    assert.deepEqual(flat["index"], ["name", "description"]);
    const thing = flattenSchema(THING_SCHEMA);
    assert.equal(thing["name"], "string");
    assert.equal(thing["description"], "?string");
    assert.equal(thing["attributes"], undefined);
  });

  it("rejects a node_key token that is optional", () => {
    const bad = { ...STRUT_SCHEMAS[0]!, attributes: { ...STRUT_SCHEMAS[0]!.attributes, name: "?string" as const } };
    assert.throws(() => assertLibraryWellFormed([bad], []), /must be required/);
  });

  it("rejects an unknown edge endpoint without a note", () => {
    assert.throws(() => assertLibraryWellFormed(STRUT_SCHEMAS, [{ edge: "X", source: "StrutRun", target: "Nope" }]), /not a Strut type/);
  });
});

describe("seedStrutDomain (live Neo4j)", { skip: cfg ? false : "STRUT_TEST_NEO4J_URI not set" }, () => {
  let bolt: Bolt;
  before(async () => {
    bolt = new Bolt(cfg!);
    await bolt.verify();
  });
  after(async () => {
    await bolt?.close();
  });
  beforeEach(async () => {
    await wipeGraph(bolt);
  });

  it("standalone: seeds Thing + the Strut and seed types + edges + indexes, and is idempotent", async () => {
    const r1 = await seedStrutDomain(bolt);
    assert.equal(r1.mode, "standalone");
    assert.deepEqual(r1.createdSchemas.sort(), [...STRUT_SCHEMAS, ...SEED_TYPES, ...VOCABULARY_TYPES].map((s) => s.type).sort());
    // Every row but the Ladybug-only one: Neo4j's seed as before. Then every
    // seed type's rule but CHILD_OF's: on
    // Neo4j the type tree's own CHILD_OF links (Concept to Thing) already
    // allow it, through the ancestor walk. 21 since an app's claims
    // (plans/journey-claims.md): ABOUT StrutApp, and ABOUT and HAS_SOURCE
    // StrutAppVersion; 23 since a Person's LAUNCHED and STARTED; 27 since a
    // plan's IN_JOB, HAS_STEP and AFTER and a step's IN_JOB. A package
    // node's two rules are registered when its first claim is, never seeded
    // (plans/workspace-journey-claims.md). 32 since a Usage line's two ABOUT
    // (src/usage.ts); 35 since a Person's PUBLISHED, one per kind of version;
    // 38 since an Error's ABOUT, one per kind of place; 39 since what a
    // Concept is ABOUT; 44 since Cause's four edges; 48 since ClaimTemplate's
    // four reused edges (USES_WORKFLOW, DERIVED_FROM, PARENT_OF, SUPERSEDES).
    // Last, a Jamie turn's speaker.
    const seedRows = SEED_EDGES.filter((e) => e.edge !== "CHILD_OF").map((e) => `${e.source}-[${e.edge}]->${e.target}`);
    assert.equal(seedRows.length, 48);
    assert.deepEqual(r1.createdEdgeSchemas, [...STRUT_EDGES.filter((e) => !e.ladybugOnly).map((e) => `${e.source}-[${e.edge}]->${e.target}`), ...seedRows, "Person-[SENT]->StrutAgentSession"]);
    assert.deepEqual(r1.foreign, {});
    assert.ok(!r1.createdEdgeSchemas.includes("StrutRun-[ACCESSED]->Thing"));

    const snap1 = await graphSnapshot(bolt);

    // Meta-graph shape.
    const thing = snap1.nodes.filter((n) => n.labels.includes("Schema") && n.properties["type"] === "Thing");
    assert.equal(thing.length, 1);
    assert.equal(thing[0]!.properties["name"], "string");
    assert.equal(thing[0]!.properties["node_key"], "thing-name");
    assert.ok(typeof thing[0]!.properties["ref_id"] === "string");
    const schemas = snap1.nodes.filter((n) => n.labels.includes("Schema"));
    assert.equal(schemas.length, 1 + STRUT_SCHEMAS.length + SEED_TYPES.length + VOCABULARY_TYPES.length);
    for (const s of schemas) {
      assert.deepEqual(s.labels, ["Schema"], "Schema nodes carry no other label");
      assert.equal(s.properties["attributes"], undefined);
      assert.equal(s.properties["exact_key"], undefined, "strut's key rule never reaches the Schema node");
    }
    const run = schemas.find((s) => s.properties["type"] === "StrutRun")!;
    assert.equal(run.properties["domain"], "Strut");
    assert.equal(run.properties["parent"], "Thing");
    assert.equal(run.properties["run_id"], "string");
    assert.deepEqual(run.properties["index"], ["workflow_name", "run_status", "summary"]);
    const wfStep = schemas.find((s) => s.properties["type"] === "StrutWorkflowStep")!;
    assert.equal(wfStep.properties["domain"], "Strut");
    assert.equal(wfStep.properties["node_key"], "strutworkflowstep-workflow_name-content_hash-step_path");
    assert.equal(wfStep.properties["untyped_search"], false);
    assert.equal(wfStep.properties["step_index"], "int");
    assert.equal(wfStep.properties["when_gate"], "?boolean");
    const stepSchema = schemas.find((s) => s.properties["type"] === "StrutStep")!;
    assert.equal(stepSchema.properties["tier"], "?string");
    const claim = schemas.find((s) => s.properties["type"] === "Claim")!;
    assert.equal(claim.properties["node_key"], "claim-id");
    assert.equal(claim.properties["domain"], "Epistemic");
    assert.equal(claim.properties["role"], "claim");
    assert.equal(claim.properties["claim_text"], "string");
    const cause = schemas.find((s) => s.properties["type"] === "Cause")!;
    assert.equal(cause.properties["node_key"], "cause-identity_key");
    assert.equal(cause.properties["domain"], "Epistemic");
    assert.equal(cause.properties["identity_key"], "string");
    assert.equal(cause.properties["mechanism"], "?string");
    assert.equal(cause.properties["root_kind"], "?string");
    assert.equal(cause.properties["cause_type"], "?string");
    assert.equal(cause.properties["target_ref"], "?string");
    const claimTemplate = schemas.find((s) => s.properties["type"] === "ClaimTemplate")!;
    assert.equal(claimTemplate.properties["node_key"], "claimtemplate-id");
    assert.equal(claimTemplate.properties["domain"], "Epistemic");
    assert.equal(claimTemplate.properties["claim_type"], "string");
    assert.equal(claimTemplate.properties["budget_ratio"], "?float");
    assert.equal(claimTemplate.properties["collection_stages"], "?string");
    assert.equal(claimTemplate.properties["tinker_enabled"], "?boolean");
    assert.equal(claimTemplate.properties["tinker_model_id"], "?string");
    assert.equal(claimTemplate.properties["retired_at"], "?datetime");
    assert.equal(claim.properties["impact_total_usd"], "?float");
    assert.equal(claim.properties["evidence_budget_usd"], "?float");
    const check = schemas.find((s) => s.properties["type"] === "Check")!;
    assert.equal(check.properties["evidence_kind"], "?string");
    assert.equal(check.properties["estimated_cost_usd"], "?float");
    assert.equal(check.properties["reliability_error_bar"], "?float");
    assert.equal(check.properties["collect_delay_hours"], "?float");
    assert.equal(check.properties["observation_window_hours"], "?float");
    const evidence = schemas.find((s) => s.properties["type"] === "Evidence")!;
    assert.equal(evidence.properties["evidence_kind"], "?string");
    assert.equal(evidence.properties["collection_cost_usd"], "?float");
    assert.equal(evidence.properties["confidence_interval"], "?float");
    const concept = schemas.find((s) => s.properties["type"] === "Concept")!;
    assert.equal(concept.properties["node_key"], "concept-name");
    assert.equal(concept.properties["domain"], "General");
    const childOf = snap1.rels.filter((r) => r.type === "CHILD_OF");
    assert.equal(childOf.length, schemas.length - 1, "every type but Thing");
    const expectedParent = new Map<string, string>(
      [...STRUT_SCHEMAS, ...SEED_TYPES, ...VOCABULARY_TYPES].map((s) => [s.type, s.parent ?? "Thing"]),
    );
    for (const r of childOf) {
      const fromType = (r.from as { type: string }).type;
      assert.equal((r.to as { type: string }).type, expectedParent.get(fromType) ?? "Thing", fromType);
      assert.ok(typeof r.properties["ref_id"] === "string");
      assert.deepEqual(Object.keys(r.properties), ["ref_id"]);
    }
    const contentSchema = schemas.find((s) => s.properties["type"] === "Content")!;
    assert.equal(contentSchema.properties["domain"], "Content");
    assert.equal(contentSchema.properties["node_key"], "ref_id");
    assert.equal(contentSchema.properties["identifiers"], undefined, "url is a field, never an identifier");
    assert.ok(typeof contentSchema.properties["type_description"] === "string");
    const accountSchema = schemas.find((s) => s.properties["type"] === "Account")!;
    assert.equal(accountSchema.properties["domain"], "Entity");
    assert.equal(accountSchema.properties["node_key"], "account-platform-handle");
    assert.ok(typeof accountSchema.properties["type_description"] === "string");
    const accessed = snap1.rels.filter((r) => r.type === "ACCESSED");
    assert.deepEqual(accessed.map((r) => (r.from as { type: string }).type).sort(), ["StrutProposal", "StrutToolCall"]);
    for (const r of accessed) assert.equal((r.to as { type: string }).type, "Thing");
    assert.deepEqual(snap1.rels.filter((r) => r.type === "PUBLISHED_BY"), []);
    const ledger = snap1.nodes.find((n) => n.labels.includes("Migration"))!;
    assert.equal(ledger.properties["migration_id"], STRUT_MIGRATION_ID);
    assert.equal(typeof ledger.properties["executed_at"], "number");

    // Domain registered by existence.
    const domains = await bolt.run(`MATCH (s:Schema) WHERE s.domain IS NOT NULL RETURN DISTINCT toLower(s.domain) AS d`);
    assert.deepEqual(domains.map((d) => d["d"]).sort(), ["content", "entity", "epistemic", "general", "strut"]);

    // Constraints + indexes.
    const names = await schemaObjectNames(bolt);
    for (const s of [...STRUT_SCHEMAS, ...SEED_TYPES, ...VOCABULARY_TYPES]) assert.ok(names.constraints.includes(`unique_${s.type.toLowerCase()}_node_key`), s.type);
    assert.ok(names.constraints.includes("unique_node_key_global"));
    assert.ok(names.constraints.includes("migration_id_unique"));
    assert.ok(names.indexes.includes(DOMAIN_VECTOR_INDEX));
    assert.ok(names.indexes.includes(GLOBAL_VECTOR_INDEX));
    // One keyword index over every node's search text, the same text per
    // domain, and no attribute index.
    assert.ok(names.indexes.includes(SEARCH_TEXT_INDEX));
    for (const d of ["content", "entity", "epistemic", "general", "strut"]) assert.ok(names.indexes.includes(domainSearchTextIndex(d)), d);
    assert.deepEqual(names.indexes.filter((i) => i.endsWith("_attribute_index_v2")), []);
    assert.ok(names.indexes.includes(vectorIndexName("StrutWorkflowVersion", "input_schema")));
    assert.ok(names.indexes.includes(vectorIndexName("StrutStep", "output_schema")));
    const vec = (snap1.indexes as Array<Record<string, unknown>>).find((i) => i["name"] === DOMAIN_VECTOR_INDEX)!;
    assert.deepEqual(vec["labelsOrTypes"], ["Domain_strut"]);
    assert.deepEqual(vec["properties"], ["text_embeddings"]);
    const dataBankRefId = (snap1.constraints as Array<Record<string, unknown>>).find(
      (c) => JSON.stringify(c["labelsOrTypes"]) === '["Data_Bank"]' && JSON.stringify(c["properties"]) === '["ref_id"]',
    );
    assert.ok(dataBankRefId, "Data_Bank ref_id uniqueness");
    // What is looked up by its `id` has an index on it: a lookup never reads every node of the type.
    const byId = (snap1.indexes as Array<Record<string, unknown>>).filter((i) => JSON.stringify(i["properties"]) === '["id"]').map((i) => (i["labelsOrTypes"] as string[])[0]);
    assert.deepEqual(byId.sort(), ["Check", "Claim", "ClaimTemplate", "Evidence", "TestCase"]);

    // Every edge the claim layer and the Concept tree write is allowed.
    const resolver = new SchemaResolver(bolt);
    for (const e of SEED_EDGES) assert.ok(await resolver.edgeSchema(e.edge, e.source, e.target), `${e.source}-[${e.edge}]->${e.target}`);

    // Idempotence: second run → nothing created, graph byte-identical.
    const r2 = await seedStrutDomain(bolt);
    assert.equal(r2.mode, "shared");
    assert.deepEqual(r2.createdSchemas, []);
    assert.deepEqual(r2.reconciled, {});
    assert.deepEqual(r2.createdEdgeSchemas, []);
    const snap2 = await graphSnapshot(bolt);
    assert.deepEqual(snap2, snap1);
  });

  it("standalone: a seed type's row from before an attribute was added gains it at the next boot, add-only", async () => {
    await seedStrutDomain(bolt);
    // A graph seeded before `Concept.step` (plans/recent-work.md §2) and `Concept.types`.
    await bolt.run(`MATCH (s:Schema {type: 'Concept'}) REMOVE s.step, s.types`);
    const r = await seedStrutDomain(bolt);
    assert.deepEqual(r.reconciled, { Concept: ["step", "types"] });
    const [row] = await bolt.run(`MATCH (s:Schema {type: 'Concept'}) RETURN s.step AS step, s.types AS types`);
    assert.deepEqual([row!["step"], row!["types"]], ["?string", "?list"]);
    assert.deepEqual((await seedStrutDomain(bolt)).reconciled, {});
  });

  it("tolerates a graph whose Data_Bank(ref_id) is a plain index, not a constraint", async () => {
    await bolt.run(`CREATE INDEX data_bank_ref_id_plain IF NOT EXISTS FOR (n:Data_Bank) ON (n.ref_id)`);
    const r = await seedStrutDomain(bolt);
    assert.equal(r.mode, "standalone");
    assert.equal(r.skippedSchemaObjects.length, 1, JSON.stringify(r.skippedSchemaObjects));
    assert.match(r.skippedSchemaObjects[0]!, /cannot be created until the index has been dropped|already exists/);
    const names = await schemaObjectNames(bolt);
    assert.ok(names.indexes.includes("data_bank_ref_id_plain"), "the graph's own index left in place");
    assert.equal(names.constraints.filter((c) => /data_bank/i.test(c)).length, 0);
    const r2 = await seedStrutDomain(bolt);
    assert.equal(r2.skippedSchemaObjects.length, 1, "still skipped, still no throw");
  });

  it("shared: leaves a held Thing and a Person keyed by its name untouched, and add-only reconciles an existing Strut schema", async () => {
    // A graph that has its own Thing (different colours, extra key), a
    // Person a box declared keyed by its name, the global constraints, and
    // a pre-existing StrutRun schema missing one attribute + carrying an
    // extra key.
    const thingRef = randomUUID();
    const heldThing = { ...flattenSchema(THING_SCHEMA), primary_color: "#000000", some_extra_key: "x" };
    await bolt.run(`CREATE (s:Schema) SET s = $t, s.ref_id = $r`, { t: heldThing, r: thingRef });
    const personRef = randomUUID();
    await bolt.run(
      `CREATE (s:Schema {type: "Person", parent: "Thing", node_key: "person-name", name: "string", index: ["name"], ref_id: $r})
       WITH s MATCH (t:Schema {type: "Thing"}) MERGE (s)-[:CHILD_OF {ref_id: $e}]->(t)`,
      { r: personRef, e: randomUUID() },
    );
    await bolt.run(`CREATE CONSTRAINT unique_node_key_global IF NOT EXISTS FOR (n:Node) REQUIRE (n.node_key, n.namespace) IS UNIQUE`);
    const runSchema = STRUT_SCHEMAS.find((s) => s.type === "StrutRun")!;
    const { summary: _dropped, ...partialAttrs } = runSchema.attributes;
    const staleRun = { ...flattenSchema({ ...runSchema, attributes: partialAttrs }), extra_key: 1, index: ["workflow_name"] };
    const staleRef = randomUUID();
    await bolt.run(`CREATE (s:Schema) SET s = $t, s.ref_id = $r`, { t: staleRun, r: staleRef });

    const before = await graphSnapshot(bolt);
    const r = await seedStrutDomain(bolt);
    assert.equal(r.mode, "shared");
    // Every seed type but the Person keyed by its name: not ours.
    assert.equal(r.createdSchemas.length, STRUT_SCHEMAS.length - 1 + SEED_TYPES.length - 1 + VOCABULARY_TYPES.length);
    assert.ok(!r.createdSchemas.includes("StrutRun") && !r.createdSchemas.includes("Person"));
    assert.deepEqual(r.foreign, { Person: "Person: keyed by person-name, not ref_id" });
    assert.ok(!r.createdEdgeSchemas.some((e) => e.startsWith("Person-")), "no rule of ours on a Person that is not ours");
    assert.deepEqual(r.reconciled, { StrutRun: ["summary"] });

    const after = await graphSnapshot(bolt);
    // The held nodes are byte-identical.
    const thingBefore = before.nodes.find((n) => n.properties["type"] === "Thing");
    const thingAfter = after.nodes.find((n) => n.properties["type"] === "Thing");
    assert.deepEqual(thingAfter, thingBefore);
    const personBefore = before.nodes.find((n) => n.properties["type"] === "Person");
    const personAfter = after.nodes.find((n) => n.properties["type"] === "Person");
    assert.deepEqual(personAfter, personBefore);
    // Pre-existing StrutRun: only the missing key was added; ref_id, index,
    // and the extra key survive.
    const runAfter = after.nodes.find((n) => n.properties["type"] === "StrutRun")!;
    assert.equal(runAfter.properties["ref_id"], staleRef);
    assert.equal(runAfter.properties["summary"], "?string");
    assert.equal(runAfter.properties["extra_key"], 1);
    assert.deepEqual(runAfter.properties["index"], ["workflow_name"]);
    // Every pre-existing schema object still exists.
    const names = await schemaObjectNames(bolt);
    assert.ok(names.constraints.includes("unique_node_key_global"));

    // And a second run is a no-op.
    const r2 = await seedStrutDomain(bolt);
    assert.deepEqual(r2.createdSchemas, []);
    assert.deepEqual(r2.reconciled, {});
    assert.deepEqual(await graphSnapshot(bolt), after);
  });

  it("a Content a box declared keyed by its name is left as it is, with every seed type under it", async () => {
    await seedStrutDomain(bolt);
    // A graph where `Content` was declared before it was a seed type.
    await bolt.run(`MATCH (s:Schema) WHERE s.domain = "Content" DETACH DELETE s`);
    await bolt.run(
      `CREATE (s:Schema {type: "Content", parent: "Thing", node_key: "content-name", name: "string", index: ["name"], ref_id: $r})
       WITH s MATCH (t:Schema {type: "Thing"}) MERGE (s)-[:CHILD_OF {ref_id: $e}]->(t)`,
      { r: randomUUID(), e: randomUUID() },
    );
    const before = (await graphSnapshot(bolt)).nodes.find((n) => n.properties["type"] === CONTENT_TYPE);
    const r = await seedStrutDomain(bolt);
    const under: string[] = [];
    for (const t of SEED_TYPES) if (t.parent === CONTENT_TYPE || under.includes(t.parent ?? "")) under.push(t.type);
    assert.ok(under.length > 0);
    assert.match(r.foreign[CONTENT_TYPE] ?? "", /keyed by content-name, not ref_id/);
    for (const t of under) {
      assert.ok(!r.createdSchemas.includes(t), t);
      assert.match(r.foreign[t] ?? "", /parent .* is foreign/, t);
    }
    assert.ok(!r.createdEdgeSchemas.some((e) => e.startsWith(`${CONTENT_TYPE}-`)), "no rule of ours on a Content that is not ours");
    assert.deepEqual((await graphSnapshot(bolt)).nodes.find((n) => n.properties["type"] === CONTENT_TYPE), before);
  });
});
