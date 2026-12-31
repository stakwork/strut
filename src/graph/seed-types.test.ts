/**
 * The types both engines seed (seed-types.ts, plans/ontology.md): a fresh
 * graph with no jarvis library holds Claim, Check, Evidence and Concept
 * with their keys and rules, allows every edge the claim layer and the
 * Concept tree write, and takes strut's own Concept pages. The claims
 * suites (claims, claims-authoring, verify) run on this seed too.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { seedConcepts, STRUT_CONCEPTS } from "../concept-seed.js";
import type { GraphBackend } from "./backend.js";
import { seedStrutDomain } from "./schema-seed.js";
import { SEED_EDGES, SEED_TYPES } from "./seed-types.js";
import { testBackends } from "./test-util.js";

for (const tb of testBackends()) {
  describe(`the seed types on a fresh graph (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;
    before(async () => {
      b = await tb.open();
      await tb.wipe(b);
      // A Ladybug file seeds them at open; Neo4j at boot.
      if (b.kind === "neo4j") await seedStrutDomain(b);
    });
    after(async () => {
      await tb.close(b);
    });

    it("holds Claim, Check, Evidence and Concept with jarvis's key specs and strut's attributes", async () => {
      for (const t of SEED_TYPES) {
        const s = await b.schemas.schema(t.type);
        assert.ok(s, t.type);
        assert.equal(s.type, t.type);
        assert.equal(s.key_spec, t.key_spec, t.type);
        assert.equal(s.role, t.role, t.type);
        for (const k of Object.keys(t.attributes)) assert.ok(k in s.attributes, `${t.type}.${k}`);
      }
    });

    it("allows every edge the claim layer and the Concept tree write", async () => {
      for (const e of SEED_EDGES) assert.ok(await b.schemas.edgeSchema(e.edge, e.source, e.target), `${e.source}-[${e.edge}]->${e.target}`);
    });

    it("takes strut's own Concept pages and their tree", async () => {
      const out = await seedConcepts(b, [STRUT_CONCEPTS]);
      const byName = Object.fromEntries(out.map((o) => [o.name, o]));
      for (const name of ["Job", "Workflow Builder", "App"]) assert.equal(byName[name]?.action, "create", name);
      const kids = await b.query(
        `MATCH ${b.dialect.node("p", "Concept", { ref_id: "$ref" })}-[:PARENT_OF]->${b.dialect.node("c", "Concept")} RETURN c.name AS name`,
        { ref: byName["Workflow Builder"]!.ref_id },
      );
      assert.deepEqual(kids.map((r) => r["name"]).sort(), ["App"]);
    });

    it("seeds Content, its kinds of media, and Account with inheritance, descriptions, and edges", async () => {
      // A kind inherits Content's attributes: SocialMediaPost -> Content.
      const postSchema = (await b.schemas.schema("SocialMediaPost"))!;
      assert.equal(postSchema.parent, "Content");
      assert.equal(postSchema.key_spec, "ref_id");
      assert.deepEqual(postSchema.identifiers ?? [], [], "url is a field, never an identifier");
      assert.equal(postSchema.embed, true);
      for (const attr of ["url", "source", "external_id", "text", "published_at", "ingested_at", "raw_metadata", "views", "likes", "reposts", "bookmarks"]) {
        assert.ok(attr in postSchema.attributes, `SocialMediaPost.${attr}`);
      }
      const videoSchema = (await b.schemas.schema("Video"))!;
      for (const attr of ["url", "text", "duration_seconds", "transcript", "views", "likes", "comments"]) {
        assert.ok(attr in videoSchema.attributes, `Video.${attr}`);
      }

      const acctSchema = (await b.schemas.schema("Account"))!;
      assert.equal(acctSchema.key_spec, "account-platform-handle");
      for (const attr of ["platform", "handle", "profile_url", "verified", "followers_count"]) {
        assert.ok(attr in acctSchema.attributes, `Account.${attr}`);
      }

      // A kind takes Content's edge rules through the CHILD_OF ancestor walk.
      assert.ok(await b.schemas.edgeSchema("AUTHORED_BY", "SocialMediaPost", "Account"));
      assert.ok(await b.schemas.edgeSchema("AUTHORED_BY", "Video", "Account"));
      assert.ok(await b.schemas.edgeSchema("HAS_ACCOUNT", "Person", "Account"));

      // No type for one platform: a package carries those.
      for (const t of ["YouTubeVideo", "XPost", "SocialMediaAccount"]) assert.ok(!(await b.schemas.schema(t)), t);

      // Descriptions and Content domain in ontology listing.
      const { schemas } = await b.reader.listSchemas({ domains: ["content"] });
      assert.deepEqual(
        schemas.map((s) => s.type).sort(),
        ["Article", "Content", "Image", "SocialMediaPost", "TextContent", "Topic", "Video", "WebPage"],
      );
      assert.ok(typeof schemas.find((s) => s.type === "SocialMediaPost")?.["type_description"] === "string");
      assert.ok(typeof (await b.reader.getSchema("Account"))?.["type_description"] === "string");

      // End-to-end write flow: SocialMediaPost -[AUTHORED_BY]-> Account <-[HAS_ACCOUNT]- Person.
      const post = await b.nodes.write({
        type: "SocialMediaPost",
        data: {
          name: "A post about the Content ontology",
          url: "https://social.example/@ada/1234567890",
          source: "social.example",
          external_id: "1234567890",
          text: "Shipping the default Content and Account ontology.",
          views: 12400,
          likes: 310,
          reposts: 42,
          published_at: 1797500000,
          ingested_at: 1797550000,
        },
      });
      const acct = await b.nodes.write({
        type: "Account",
        data: { name: "@ada", platform: "social.example", handle: "ada", profile_url: "https://social.example/@ada" },
      });
      const person = await b.nodes.write({ type: "Person", data: { name: "Ada Lovelace" } });

      assert.equal((await b.edges.write({ edge: "AUTHORED_BY", source_ref_id: post.ref_id, target_ref_id: acct.ref_id })).created, true);
      assert.equal((await b.edges.write({ edge: "HAS_ACCOUNT", source_ref_id: person.ref_id, target_ref_id: acct.ref_id })).created, true);

      // Parts of a piece share its URL: a clip of a video is its own node.
      const video = await b.nodes.write({ type: "Video", data: { name: "A talk", url: "https://video.example/watch/42" } });
      const clip = await b.nodes.write({ type: "Video", data: { name: "A clip of the talk", url: "https://video.example/watch/42" } });
      assert.notEqual(clip.ref_id, video.ref_id);
    });

    it("seeds Topic with name keying, alt_names, and RELATED_TO from Content subtypes", async () => {
      const topicSchema = (await b.schemas.schema("Topic"))!;
      assert.equal(topicSchema.parent, "Thing");
      assert.equal(topicSchema.key_spec, "topic-name");
      assert.equal(topicSchema.role, "entity");
      assert.equal(topicSchema.embed, true);
      assert.equal(typeof (await b.reader.getSchema("Topic"))?.["type_description"], "string");
      for (const attr of ["name", "description", "alt_names"]) {
        assert.ok(attr in topicSchema.attributes, `Topic.${attr}`);
      }

      // Edge-rule inheritance: Content -[RELATED_TO]-> Topic applies to subtypes like TextContent and Video.
      assert.ok(await b.schemas.edgeSchema("RELATED_TO", "Content", "Topic"));
      assert.ok(await b.schemas.edgeSchema("RELATED_TO", "TextContent", "Topic"));
      assert.ok(await b.schemas.edgeSchema("RELATED_TO", "Video", "Topic"));

      // End-to-end write flow: transcript section -[RELATED_TO]-> Topic, deduplicated by name.
      const topic = await b.nodes.write({
        type: "Topic",
        data: {
          name: "ufo sightings",
          description: "Reports and discussions of unidentified flying objects",
          alt_names: ["UAP", "unidentified aerial phenomena"],
        },
      });
      const sameTopic = await b.nodes.write({
        type: "Topic",
        data: { name: "UFO Sightings" },
      });
      assert.equal(sameTopic.ref_id, topic.ref_id);

      const section = await b.nodes.write({
        type: "TextContent",
        data: {
          name: "Podcast transcript segment: UFO sightings",
          text: "Guest discusses recent UFO sightings reported by pilots.",
        },
      });
      assert.equal((await b.edges.write({ edge: "RELATED_TO", source_ref_id: section.ref_id, target_ref_id: topic.ref_id })).created, true);
    });

    it("seeds Cause in the Epistemic domain with existing directional edges (PARENT_OF, ABOUT, CAUSED, HAS_SOURCE) and no collision with EVIDENCED_BY", async () => {
      const causeSchema = (await b.schemas.schema("Cause"))!;
      assert.equal(causeSchema.parent, "Thing");
      assert.equal(causeSchema.key_spec, "cause-identity_key");
      assert.equal(causeSchema.embed, true);
      for (const attr of ["identity_key", "name", "description", "mechanism", "root_kind", "cause_type", "target_ref", "diagnosis_run_id"]) {
        assert.ok(attr in causeSchema.attributes, `Cause.${attr}`);
      }
      assert.ok(typeof (await b.reader.getSchema("Cause"))?.["type_description"] === "string");

      // Cause appears in the epistemic domain alongside Claim, Check, Evidence, TestCase, and ClaimTemplate.
      const { schemas: epistemicSchemas } = await b.reader.listSchemas({ domains: ["epistemic"] });
      assert.deepEqual(
        epistemicSchemas.map((s) => s.type).sort(),
        ["Cause", "Check", "Claim", "ClaimTemplate", "Evidence", "TestCase"],
      );

      // Edge-rule ancestor walk: existing directional edges work without Cause-specific edge types.
      assert.ok(await b.schemas.edgeSchema("PARENT_OF", "Cause", "Cause"));
      assert.ok(await b.schemas.edgeSchema("ABOUT", "Cause", "Concept"));
      assert.ok(await b.schemas.edgeSchema("ABOUT", "Cause", "StrutWorkflow"));
      assert.ok(await b.schemas.edgeSchema("CAUSED", "Cause", "Error"));
      assert.ok(await b.schemas.edgeSchema("CAUSED", "Cause", "Evidence"));
      assert.ok(await b.schemas.edgeSchema("HAS_SOURCE", "Cause", "Evidence"));
      assert.ok(await b.schemas.edgeSchema("HAS_SOURCE", "Cause", "StrutRun"));

      // End-to-end write + deduplication on identity_key.
      const parentCause = await b.nodes.write({
        type: "Cause",
        data: {
          identity_key: "concept:graph-schema-tests-root",
          name: "Schema count test drift",
          description: "Recurring drift between seeded schemas and Neo4j schema count assertions.",
          root_kind: "concept",
          cause_type: "concept_issue",
        },
      });
      const cause = await b.nodes.write({
        type: "Cause",
        data: {
          identity_key: "concept:neo4j-schema-count-checklist",
          name: "Missing Neo4j schema count checklist",
          description: "Adding a seed type breaks Neo4j schema count assertions when tests are not updated together.",
          mechanism: "Neo4j CI shards assert exact schema counts; omitting them breaks graph shards.",
          root_kind: "concept",
          cause_type: "concept_issue",
          target_ref: "Neo4j Schema Count Tests Break on New Strut Node Types",
        },
      });
      const sameCause = await b.nodes.write({
        type: "Cause",
        data: {
          identity_key: "concept:neo4j-schema-count-checklist",
          name: "Missing Neo4j schema count checklist",
        },
      });
      assert.equal(sameCause.ref_id, cause.ref_id, "Cause deduplicates on identity_key");

      // Write Claim -[EVIDENCED_BY { strength, context }]-> Evidence alongside Cause's existing directional edges.
      const claim = await b.nodes.write({ type: "Claim", data: { id: "c_cause_test", name: "CI passes", claim_text: "All Neo4j shards pass" } });
      const ev = await b.nodes.write({ type: "Evidence", data: { id: "e_cause_test", name: "Shard 2 failed", content: "expected 38, got 39", evidence_mode: "observed", evidence_status: "collected" } });
      const err = await b.nodes.write({ type: "Error", data: { error_key: "err_cause_test", title: "Schema count mismatch", error_kind: "run", error_place: "workflow:ci", error_message: "expected 38, got 39", first_seen_at: 1798590000, last_seen_at: 1798590000, seen_count: 1 } });
      const concept = await b.nodes.write({ type: "Concept", data: { name: "Neo4j Schema Count Tests Break on New Strut Node Types", description: "Update schema counts" } });

      assert.equal((await b.edges.write({ edge: "EVIDENCED_BY", source_ref_id: claim.ref_id, target_ref_id: ev.ref_id, properties: { strength: -1, context: "ci-shard-2" } })).created, true);
      assert.equal((await b.edges.write({ edge: "PARENT_OF", source_ref_id: parentCause.ref_id, target_ref_id: cause.ref_id })).created, true);
      assert.equal((await b.edges.write({ edge: "ABOUT", source_ref_id: cause.ref_id, target_ref_id: concept.ref_id })).created, true);
      assert.equal((await b.edges.write({ edge: "CAUSED", source_ref_id: cause.ref_id, target_ref_id: err.ref_id, properties: { how: "diagnosed", at: 1798590000 } })).created, true);
      assert.equal((await b.edges.write({ edge: "HAS_SOURCE", source_ref_id: cause.ref_id, target_ref_id: ev.ref_id, properties: { context: "run-42: expected 38, got 39" } })).created, true);

      // Verify all directional edges round-trip cleanly without colliding with EVIDENCED_BY.
      const parentNeighbors = await b.reader.neighbors(parentCause.ref_id, { edge_types: ["PARENT_OF"], direction: "forward" });
      assert.equal(parentNeighbors.edges.length, 1);
      assert.equal(parentNeighbors.edges[0]!.target, cause.ref_id);

      const aboutNeighbors = await b.reader.neighbors(cause.ref_id, { edge_types: ["ABOUT"], direction: "forward" });
      assert.equal(aboutNeighbors.edges.length, 1);
      assert.equal(aboutNeighbors.edges[0]!.target, concept.ref_id);

      const causedNeighbors = await b.reader.neighbors(cause.ref_id, { edge_types: ["CAUSED"], direction: "forward" });
      assert.equal(causedNeighbors.edges.length, 1);
      assert.equal(causedNeighbors.edges[0]!.target, err.ref_id);
      assert.equal(causedNeighbors.edges[0]!.properties["how"], "diagnosed");
      assert.equal(causedNeighbors.edges[0]!.properties["at"], 1798590000);

      const srcNeighbors = await b.reader.neighbors(cause.ref_id, { edge_types: ["HAS_SOURCE"], direction: "forward" });
      assert.equal(srcNeighbors.edges.length, 1);
      assert.equal(srcNeighbors.edges[0]!.target, ev.ref_id);
      assert.equal(srcNeighbors.edges[0]!.properties["context"], "run-42: expected 38, got 39");

      const evNeighbors = await b.reader.neighbors(claim.ref_id, { edge_types: ["EVIDENCED_BY"], direction: "forward" });
      assert.equal(evNeighbors.edges.length, 1);
      assert.equal(evNeighbors.edges[0]!.target, ev.ref_id);
      assert.equal(evNeighbors.edges[0]!.properties["strength"], -1);
      assert.equal(evNeighbors.edges[0]!.properties["context"], "ci-shard-2");
    });

    it("seeds ClaimTemplate in Epistemic domain and extends Claim, Check, and Evidence with add-only impact/cost/timing fields and reused edges", async () => {
      const ctSchema = (await b.schemas.schema("ClaimTemplate"))!;
      assert.equal(ctSchema.parent, "Thing");
      assert.equal(ctSchema.key_spec, "claimtemplate-id");
      assert.equal(ctSchema.embed, true);
      assert.deepEqual(ctSchema.index, ["name", "description", "claim_type"]);
      for (const attr of [
        "id", "name", "description", "claim_type", "subject_kinds", "default_impact_tier",
        "budget_ratio", "collection_stages", "tinker_enabled", "tinker_model_id", "publisher", "retired_at",
      ]) {
        assert.ok(attr in ctSchema.attributes, `ClaimTemplate.${attr}`);
      }
      assert.ok(typeof (await b.reader.getSchema("ClaimTemplate"))?.["type_description"] === "string");

      const claimSchema = (await b.schemas.schema("Claim"))!;
      for (const attr of ["claim_type", "impact_unit_usd", "impact_frequency", "impact_total_usd", "impact_tier", "evidence_budget_usd"]) {
        assert.equal(claimSchema.attributes[attr]?.startsWith("?"), true, `Claim.${attr} is optional`);
      }
      const checkSchema = (await b.schemas.schema("Check"))!;
      for (const attr of ["evidence_kind", "estimated_cost_usd", "reliability_error_bar", "collect_delay_hours", "observation_window_hours"]) {
        assert.equal(checkSchema.attributes[attr]?.startsWith("?"), true, `Check.${attr} is optional`);
      }
      const evidenceSchema = (await b.schemas.schema("Evidence"))!;
      for (const attr of ["evidence_kind", "collection_cost_usd", "confidence_interval"]) {
        assert.equal(evidenceSchema.attributes[attr]?.startsWith("?"), true, `Evidence.${attr} is optional`);
      }

      // Reused generic directional edges (zero new edge types).
      assert.ok(await b.schemas.edgeSchema("USES_WORKFLOW", "ClaimTemplate", "StrutWorkflow"));
      assert.ok(await b.schemas.edgeSchema("DERIVED_FROM", "Claim", "ClaimTemplate"));
      assert.ok(await b.schemas.edgeSchema("PARENT_OF", "ClaimTemplate", "ClaimTemplate"));
      assert.ok(await b.schemas.edgeSchema("SUPERSEDES", "ClaimTemplate", "ClaimTemplate"));

      // End-to-end write + deduplication on claimtemplate-id and reused edge traversal.
      const parentTpl = await b.nodes.write({
        type: "ClaimTemplate",
        data: {
          id: "tpl_behavioral_root",
          name: "Behavioral Root Template",
          description: "Base template for behavioral claims",
          claim_type: "behavioral",
          default_impact_tier: "medium",
          budget_ratio: 0.1,
          tinker_enabled: false,
        },
      });
      const priorTpl = await b.nodes.write({
        type: "ClaimTemplate",
        data: {
          id: "tpl_ui_journey_v1",
          name: "UI Journey Check v1",
          claim_type: "ui_journey",
          retired_at: 1798500000,
        },
      });
      const tpl = await b.nodes.write({
        type: "ClaimTemplate",
        data: {
          id: "tpl_ui_journey_v2",
          name: "UI Journey Check v2",
          description: "Synthetic UI journey verification with delayed drift check",
          claim_type: "ui_journey",
          subject_kinds: JSON.stringify(["StrutApp", "StrutWorkflow"]),
          default_impact_tier: "high",
          budget_ratio: 0.1,
          collection_stages: JSON.stringify([
            { stage: "immediate-ui", evidence_kind: "synthetic_ui", trigger: "immediate", delay_hours: 0, estimated_cost_usd: 0.05, reliability_error_bar: 0.15 },
          ]),
          tinker_enabled: true,
          tinker_model_id: "tinker/ui-judge-v1",
          publisher: "system",
        },
      });
      const sameTpl = await b.nodes.write({
        type: "ClaimTemplate",
        data: { id: "tpl_ui_journey_v2", name: "UI Journey Check v2", claim_type: "ui_journey" },
      });
      assert.equal(sameTpl.ref_id, tpl.ref_id, "ClaimTemplate deduplicates on id");

      const wf = await b.nodes.write({ type: "StrutWorkflow", data: { name: "ui-journey-collector" } });
      const claim = await b.nodes.write({
        type: "Claim",
        data: {
          id: "c_tpl_test",
          name: "Checkout flow succeeds",
          claim_text: "Users can complete checkout without error",
          claim_type: "ui_journey",
          impact_unit_usd: 50,
          impact_frequency: 10,
          impact_total_usd: 500,
          impact_tier: "high",
          evidence_budget_usd: 50,
        },
      });
      const check = await b.nodes.write({
        type: "Check",
        data: {
          id: "k_tpl_test",
          name: "Playwright checkout check",
          evidence_kind: "synthetic_ui",
          estimated_cost_usd: 0.05,
          reliability_error_bar: 0.15,
          collect_delay_hours: 0,
          observation_window_hours: 24,
        },
      });
      const ev = await b.nodes.write({
        type: "Evidence",
        data: {
          id: "e_tpl_test",
          name: "Checkout journey passed",
          content: "All 5 steps succeeded",
          evidence_mode: "observed",
          evidence_status: "collected",
          evidence_kind: "synthetic_ui",
          collection_cost_usd: 0.04,
          confidence_interval: 0.15,
        },
      });

      assert.equal((await b.edges.write({ edge: "USES_WORKFLOW", source_ref_id: tpl.ref_id, target_ref_id: wf.ref_id })).created, true);
      assert.equal((await b.edges.write({ edge: "PARENT_OF", source_ref_id: parentTpl.ref_id, target_ref_id: tpl.ref_id })).created, true);
      assert.equal((await b.edges.write({ edge: "SUPERSEDES", source_ref_id: tpl.ref_id, target_ref_id: priorTpl.ref_id })).created, true);
      assert.equal((await b.edges.write({ edge: "DERIVED_FROM", source_ref_id: claim.ref_id, target_ref_id: tpl.ref_id })).created, true);
      assert.equal((await b.edges.write({ edge: "TESTS", source_ref_id: check.ref_id, target_ref_id: claim.ref_id })).created, true);
      assert.equal((await b.edges.write({ edge: "EVIDENCED_BY", source_ref_id: claim.ref_id, target_ref_id: ev.ref_id, properties: { strength: 1 } })).created, true);
      assert.equal((await b.edges.write({ edge: "PRODUCED_BY", source_ref_id: ev.ref_id, target_ref_id: check.ref_id })).created, true);

      // Verify round-trip read of new fields and edges.
      const readClaim = await b.reader.getNode(claim.ref_id);
      assert.equal(readClaim?.properties["impact_total_usd"], 500);
      assert.equal(readClaim?.properties["evidence_budget_usd"], 50);
      const readCheck = await b.reader.getNode(check.ref_id);
      assert.equal(readCheck?.properties["evidence_kind"], "synthetic_ui");
      assert.equal(readCheck?.properties["reliability_error_bar"], 0.15);
      const readEv = await b.reader.getNode(ev.ref_id);
      assert.equal(readEv?.properties["collection_cost_usd"], 0.04);
      assert.equal(readEv?.properties["confidence_interval"], 0.15);

      const wfNeighbors = await b.reader.neighbors(tpl.ref_id, { edge_types: ["USES_WORKFLOW"], direction: "forward" });
      assert.equal(wfNeighbors.edges.length, 1);
      assert.equal(wfNeighbors.edges[0]!.target, wf.ref_id);

      const derivedNeighbors = await b.reader.neighbors(claim.ref_id, { edge_types: ["DERIVED_FROM"], direction: "forward" });
      assert.equal(derivedNeighbors.edges.length, 1);
      assert.equal(derivedNeighbors.edges[0]!.target, tpl.ref_id);
    });
  });
}
