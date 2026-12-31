import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CLAIM_EDGES } from "../claims.js";
import { SEED_EDGES, SEED_TYPES } from "../seed-types.js";
import { STRUT_EDGES, STRUT_SCHEMAS } from "../strut-schemas.js";
import { EDGE_COLUMNS, EDGE_TYPE_COLUMNS, GENERIC_COLUMNS, LADYBUG_EDGES, LADYBUG_EDGE_TYPES, LADYBUG_SCHEMAS, LADYBUG_STRUT_TYPES, SCHEMA_COLUMNS, ladybugEdge, ladybugSchema, nodeColumns, ontologySeed } from "./registry.js";

describe("ladybug registry — the ontology seed (plans/ladybug-backend.md §3, ruling 6 as amended 2026-10-28)", () => {
  it("holds exactly the seeded types, and the Strut ones without Thing's vestiges or per-stem vectors", () => {
    assert.deepEqual(
      LADYBUG_SCHEMAS.map((s) => s.type),
      [
        ...LADYBUG_STRUT_TYPES,
        "Claim", "Check", "Evidence", "TestCase", "Cause", "ClaimTemplate", "Concept", "Person", "Plan", "PlanStep", "Usage", "Error",
        "Content", "Video", "Article", "SocialMediaPost", "WebPage", "TextContent", "Image",
        "Account", "Topic",
        "Lingo", "EdgeText", "Merge", "Mishearing",
      ],
    );
    for (const t of ["StrutAgentSession", "StrutToolCall", "StrutChat", "StrutTurn", "Self", "Thing", "Document"]) assert.equal(ladybugSchema(t), null, t);
    assert.equal(ladybugSchema("strutrun")?.type, "StrutRun", "case-insensitive");
    const wf = ladybugSchema("StrutWorkflow")!;
    assert.equal(wf.attributes["name"], "string");
    assert.equal(wf.attributes["description"], "?string", "Thing's name and description stay");
    for (const k of ["weight", "is_muted", "unique_source_id", "image_url"]) assert.ok(!(k in wf.attributes), k);
    assert.deepEqual(ladybugSchema("StrutStep")!.vector_index, []);
    assert.equal(ladybugSchema("StrutStep")!.exact_key, true, "the workspace types keep their exact keys");
    assert.deepEqual(STRUT_SCHEMAS.filter((s) => !LADYBUG_STRUT_TYPES.includes(s.type)).map((s) => s.type), ["StrutAgentSession", "StrutToolCall", "StrutChat", "StrutTurn"]);
  });

  it("declares the claim types with the fields claims.ts reads, and Concept without jarvis's string timestamps", () => {
    const claim = ladybugSchema("Claim")!;
    assert.equal(claim.key_spec, "claim-id");
    assert.deepEqual(Object.keys(claim.attributes).sort(), [
      "belief_valid_from", "belief_valid_to", "claim_text", "claim_type", "evidence_budget_usd",
      "id", "impact_frequency", "impact_tier", "impact_total_usd", "impact_unit_usd", "name", "speaker_name",
    ]);
    assert.equal(claim.attributes["belief_valid_from"], "?datetime");
    assert.equal(claim.attributes["impact_total_usd"], "?float");
    assert.equal(claim.attributes["evidence_budget_usd"], "?float");
    const claimTemplate = ladybugSchema("ClaimTemplate")!;
    assert.equal(claimTemplate.key_spec, "claimtemplate-id");
    assert.equal(claimTemplate.embed, true);
    assert.deepEqual(claimTemplate.index, ["name", "description", "claim_type"]);
    assert.equal(claimTemplate.attributes["claim_type"], "string");
    assert.equal(claimTemplate.attributes["budget_ratio"], "?float");
    assert.equal(claimTemplate.attributes["collection_stages"], "?string");
    assert.equal(claimTemplate.attributes["tinker_enabled"], "?boolean");
    assert.equal(claimTemplate.attributes["tinker_model_id"], "?string");
    assert.equal(claimTemplate.attributes["retired_at"], "?datetime");
    const testCase = ladybugSchema("TestCase")!;
    assert.equal(testCase.key_spec, "testcase-id");
    assert.deepEqual(Object.keys(testCase.attributes).sort(), ["case_cut", "case_input", "case_pages", "case_params", "case_person", "case_read", "case_start", "case_workflow", "id", "name"]);
    assert.equal(testCase.embed, false, "found from its claims, never by search");
    const check = ladybugSchema("Check")!;
    assert.equal(check.attributes["created_at"], undefined, "when a check was written is the core created_at");
    assert.equal(check.attributes["freshness_days"], "?int");
    const evidence = ladybugSchema("Evidence")!;
    assert.deepEqual(evidence.index, ["name", "description", "content"]);
    const concept = ladybugSchema("Concept")!;
    assert.equal(concept.key_spec, "concept-name");
    assert.equal(concept.attributes["name"], "string");
    for (const k of ["created_at", "last_updated", "documentation"]) assert.ok(!(k in concept.attributes), k);
    for (const s of LADYBUG_SCHEMAS) assert.equal(s.isStrut, s.type.startsWith("Strut"));
    assert.equal(claim.role, "claim");
    assert.equal(concept.role, "concept");
  });

  it("the base types: the user is a Person marked is_owner, keyed by ref_id and named by email; a Lingo word is keyed by ref_id too", () => {
    const person = ladybugSchema("Person")!;
    assert.equal(person.key_spec, "ref_id", "two people may share a name");
    assert.deepEqual(person.identifiers, ["email", "actor"]);
    assert.equal(person.role, "entity");
    assert.equal(person.attributes["is_owner"], "?boolean");
    const lingo = ladybugSchema("Lingo")!;
    assert.equal(lingo.key_spec, "ref_id", "a word with no Latin letters is a word too");
    assert.equal(lingo.role, "entity");
    const seeded = ontologySeed().schemas.find((f) => f["type"] === "Person")!;
    assert.deepEqual([seeded["role"], seeded["identifiers"], seeded["key_spec"]], ["entity", ["email", "actor"], "ref_id"]);
  });

  it("edges: the kept Strut rows, the six claim edges, the Concept tree — and nothing to a dropped type", () => {
    const kept = new Set(LADYBUG_SCHEMAS.map((s) => s.type));
    for (const e of LADYBUG_EDGES) {
      assert.ok(kept.has(e.source) && (kept.has(e.target) || e.target === "Thing"), `${e.source}-[${e.edge}]->${e.target}`);
    }
    assert.deepEqual(
      LADYBUG_EDGES.filter((e) => e.target === "Thing"),
      [
        { edge: "ABOUT", source: "Cause", target: "Thing" },
        { edge: "CAUSED", source: "Cause", target: "Thing" },
        { edge: "HAS_SOURCE", source: "Cause", target: "Thing" },
        { edge: "ABOUT", source: "Concept", target: "Thing" },
      ],
      "a Cause may point to any node via ABOUT / CAUSED / HAS_SOURCE, and a page may be about any node",
    );
    for (const e of STRUT_EDGES) {
      const inFile = kept.has(e.source) && kept.has(e.target);
      assert.equal(ladybugEdge(e.edge, e.source, e.target) !== null, inFile, `${e.source}-[${e.edge}]->${e.target}`);
    }
    for (const edge of Object.values(CLAIM_EDGES)) assert.ok(LADYBUG_EDGE_TYPES.includes(edge), edge);
    assert.ok(ladybugEdge("CHILD_OF", "Concept", "Concept"));
    assert.ok(ladybugEdge("PARENT_OF", "Concept", "Concept"), "the tree the seeded pages and graph-get's `children` walk");
    for (const t of ["StrutRun", "StrutWorkflowVersion", "StrutStepVersion"]) assert.ok(ladybugEdge("HAS_SOURCE", "Evidence", t), `a publish check's evidence has the version as its source: ${t}`);
    assert.equal(ladybugEdge("CHILD_OF", "Concept", "StrutRun"), null);
    assert.equal(ladybugEdge("ACCESSED", "StrutToolCall", "Concept"), null);
    assert.ok(ladybugEdge("ACCESSED", "StrutRun", "Concept"), "what a run read, from the run itself");
    assert.equal(ladybugEdge("PUBLISHED_BY", "StrutStepVersion", "Person"), null, "a row nothing wrote, gone");
    assert.equal(ladybugEdge("RELATED_TO", "Concept", "Concept"), null, "no jarvis allowlist");
    assert.deepEqual(LADYBUG_EDGE_TYPES, ["ABOUT", "ACCESSED", "ACTIVE_VERSION", "AFTER", "APPLIED_BY", "AUTHORED", "AUTHORED_BY", "CAUSED", "CHILD_OF", "DELIVERED", "DEPENDS_ON", "DERIVED_FROM", "EVIDENCED_BY", "EXECUTED", "FIRST_STEP", "FIXED", "HAS_ACCOUNT", "HAS_ARTIFACT", "HAS_CHILD_STEP", "HAS_EDIT", "HAS_SOURCE", "HAS_STEP", "IN_JOB", "IN_RUN", "LAUNCHED", "NEXT", "NEXT_EDIT", "PARENT_OF", "PRODUCED_BY", "PROMOTED_FROM", "PUBLISHED", "RELATED_TO", "STARTED", "STEP_TYPE", "SUPERSEDES", "TESTS", "USES_STEP", "USES_WORKFLOW", "VERSION_OF"]);
    assert.ok(ladybugEdge("FIRST_STEP", "StrutWorkflowVersion", "StrutWorkflowStep"));
    assert.ok(ladybugEdge("NEXT", "StrutWorkflowStep", "StrutWorkflowStep"));
    assert.ok(ladybugEdge("STEP_TYPE", "StrutWorkflowStep", "StrutStep"));
    assert.ok(ladybugEdge("HAS_CHILD_STEP", "StrutWorkflowStep", "StrutWorkflowStep"));
    assert.ok(ladybugEdge("LAUNCHED", "Person", "StrutRun"), "who launched a run themself");
    assert.ok(ladybugEdge("STARTED", "Person", "StrutJob"), "who started a job");
    for (const t of ["StrutWorkflow", "StrutApp", "StrutArtifact"]) assert.ok(ladybugEdge("ABOUT", "Error", t), `where an error happened: ${t}`);
    assert.ok(ladybugEdge("CAUSED", "StrutArtifact", "Error") && ladybugEdge("CAUSED", "StrutJob", "Error") && ladybugEdge("FIXED", "StrutJob", "Error"));
    for (const v of ["StrutWorkflowVersion", "StrutStepVersion", "StrutAppVersion"]) assert.ok(ladybugEdge("PUBLISHED", "Person", v) && ladybugEdge("PUBLISHED", "StrutJob", v), `who and what published a version: ${v}`);
    // A job's plan (plans/plan-nodes.md): the job that keeps it, its items, their order, the jobs that did them.
    assert.ok(ladybugEdge("IN_JOB", "Plan", "StrutJob") && ladybugEdge("HAS_STEP", "Plan", "PlanStep") && ladybugEdge("AFTER", "PlanStep", "PlanStep") && ladybugEdge("IN_JOB", "PlanStep", "StrutJob"));
    assert.ok(ladybugEdge("ABOUT", "Usage", "StrutApp") && ladybugEdge("ABOUT", "Usage", "StrutWorkflow"));
    // Apps (plans/apps.md §1.3): the version → app pair and the workflows a version's grants name.
    assert.ok(ladybugEdge("VERSION_OF", "StrutAppVersion", "StrutApp") && ladybugEdge("ACTIVE_VERSION", "StrutApp", "StrutAppVersion") && ladybugEdge("USES_WORKFLOW", "StrutAppVersion", "StrutWorkflow"));
  });

  it("columns: one per attribute and one per Schema field, no conflicts, no jarvis stamps but a seeded Concept's source", () => {
    const cols = nodeColumns();
    for (const s of LADYBUG_SCHEMAS) for (const k of Object.keys(s.attributes)) assert.ok(cols[k], `${s.type}.${k}`);
    assert.equal(cols["created_at"], "INT64");
    assert.equal(cols["id"], "STRING");
    assert.equal(cols["freshness_days"], "INT64");
    assert.equal(cols["sample_rate"], "DOUBLE");
    assert.equal(cols["max_run_cost_usd"], "DOUBLE");
    assert.equal(cols["tier"], "STRING");
    assert.equal(cols["step_id"], "STRING");
    assert.equal(cols["step_path"], "STRING");
    assert.equal(cols["step_index"], "INT64");
    assert.equal(cols["when_gate"], "BOOL");
    assert.equal(cols["parent_step_id"], "STRING");
    assert.equal(cols["config_json"], "STRING");
    assert.equal(cols["unique_source_id"], "STRING", "a seeded Concept's stamp (concept-seed.ts)");
    for (const k of ["is_deleted", "is_muted", "relevancy_score", "weight", "_search_fields_used", "input_embeddings", "attrs"]) assert.ok(!(k in cols), k);
    for (const k of Object.keys(GENERIC_COLUMNS)) assert.ok(cols[k], k);
    for (const [k, t] of Object.entries(SCHEMA_COLUMNS)) assert.equal(cols[k], t, `the Schema field ${k}`);
    assert.equal(cols["attributes"], "STRING", "a type's declared attributes are one JSON column");
    assert.equal(cols["aliases"], "STRING[]");
    assert.ok(Object.keys(cols).length > 80 && Object.keys(cols).length < 300, `${Object.keys(cols).length} columns`);
    assert.deepEqual(Object.keys(EDGE_COLUMNS), ["ref_id", "edge_key", "namespace", "created_by", "created_at", "updated_at", "deleted_at", "deleted_from", "deleted_until", "weight", "importance"]);
    assert.deepEqual(EDGE_TYPE_COLUMNS, { EVIDENCED_BY: { strength: "DOUBLE", context: "STRING" }, HAS_SOURCE: { context: "STRING", start_time: "INT64", end_time: "INT64", post_url: "STRING" }, CAUSED: { how: "STRING", at: "INT64" }, FIXED: { how: "STRING", at: "INT64" } }, "the claim columns and an error's, on their own edges only");
    assert.ok(!("cardinality" in SCHEMA_COLUMNS), "cardinality is an edge type's rule, never a node type's");
    assert.equal(SCHEMA_COLUMNS["identifiers"], "STRING[]");
  });

  it("the seed: Thing, then every type as the flat Schema map it is written from, the edges, and a stamp that follows its content", () => {
    const seed = ontologySeed();
    assert.deepEqual(seed.schemas.map((s) => s["type"]), ["Thing", ...LADYBUG_SCHEMAS.map((s) => s.type)]);
    const thing = seed.schemas[0]!;
    assert.equal(thing["parent"], undefined, "the root");
    assert.equal(thing["name"], "string");
    for (const k of ["weight", "is_muted", "unique_source_id", "image_url"]) assert.ok(!(k in thing), `no jarvis stamp ${k} on Thing`);
    const run = seed.schemas.find((s) => s["type"] === "StrutRun")!;
    assert.equal(run["parent"], "Thing");
    assert.equal(run["domain"], "Strut");
    assert.equal(run["run_id"], "string", "attributes flat beside the core keys");
    assert.equal(run["embed"], true);
    const wfStep = seed.schemas.find((s) => s["type"] === "StrutWorkflowStep")!;
    assert.equal(wfStep["exact_key"], true);
    assert.equal(wfStep["embed"], false);
    assert.equal(wfStep["untyped_search"], false);
    assert.equal(seed.schemas.find((s) => s["type"] === "StrutStep")!["exact_key"], true);
    assert.equal(seed.schemas.find((s) => s["type"] === "Claim")!["domain"], "Epistemic");
    const seededCause = seed.schemas.find((s) => s["type"] === "Cause")!;
    assert.equal(seededCause["domain"], "Epistemic");
    assert.equal(seededCause["key_spec"], "cause-identity_key");
    assert.ok(typeof seededCause["type_description"] === "string");
    const seededClaimTemplate = seed.schemas.find((s) => s["type"] === "ClaimTemplate")!;
    assert.equal(seededClaimTemplate["domain"], "Epistemic");
    assert.equal(seededClaimTemplate["key_spec"], "claimtemplate-id");
    assert.ok(typeof seededClaimTemplate["type_description"] === "string");
    assert.equal(seed.edges, LADYBUG_EDGES);
    assert.match(seed.id, /^ladybug_ontology_seed:[0-9a-f]{16}$/);
    assert.equal(ontologySeed().id, seed.id, "the same content, the same stamp");
  });

  it("the seed's stamp is pinned: a new stamp re-seeds every file's Schema rows at its next open", () => {
    // Change this only with a change to the seed's content you mean to ship.
    assert.equal(ontologySeed().id, "ladybug_ontology_seed:e16097c39043cdc4");
  });

  it("seeds Content, its kinds of media, Account, and Topic with descriptions and edges", () => {
    const content = ladybugSchema("Content")!;
    assert.equal(content.key_spec, "ref_id");
    assert.deepEqual(content.identifiers ?? [], [], "url is a field, never an identifier");
    assert.equal(content.embed, true);
    assert.equal(content.parent, "Thing");
    assert.ok(content.type_description);
    assert.equal(ladybugSchema("Video")!.parent, "Content");
    assert.equal(ladybugSchema("SocialMediaPost")!.parent, "Content");
    for (const t of ["YouTubeVideo", "XPost", "SocialMediaAccount"]) assert.equal(ladybugSchema(t), null, `${t}: a package's`);
    assert.equal(ladybugSchema("Account")!.key_spec, "account-platform-handle");
    const topic = ladybugSchema("Topic")!;
    assert.equal(topic.parent, "Thing");
    assert.equal(topic.key_spec, "topic-name");
    assert.equal(topic.role, "entity");
    assert.equal(topic.embed, true);
    assert.ok(topic.type_description);
    assert.ok(ladybugEdge("AUTHORED_BY", "Content", "Account"));
    assert.ok(ladybugEdge("HAS_ACCOUNT", "Person", "Account"));
    assert.ok(ladybugEdge("RELATED_TO", "Content", "Topic"));
    const seededContent = ontologySeed().schemas.find((s) => s["type"] === "Content")!;
    assert.equal(seededContent["domain"], "Content");
    assert.equal(seededContent["type_description"], content.type_description);
    const seededTopic = ontologySeed().schemas.find((s) => s["type"] === "Topic")!;
    assert.equal(seededTopic["domain"], "Content");
    assert.equal(seededTopic["type_description"], topic.type_description);
  });

  it("holds the types and edge rules both engines seed (seed-types.ts), in place", () => {
    const at = LADYBUG_SCHEMAS.findIndex((s) => s.type === SEED_TYPES[0]!.type);
    assert.deepEqual(LADYBUG_SCHEMAS.slice(at, at + SEED_TYPES.length), SEED_TYPES);
    const e = LADYBUG_EDGES.findIndex((x) => x === SEED_EDGES[0]);
    assert.deepEqual(LADYBUG_EDGES.slice(e, e + SEED_EDGES.length), SEED_EDGES);
  });
});
