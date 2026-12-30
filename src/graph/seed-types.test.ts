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

    it("seeds Cause in the Epistemic domain with 5 Whys fields, OBSERVED_IN / CAUSE_CHILD_OF / IMPLICATES, and no collision with EVIDENCED_BY", async () => {
      const causeSchema = (await b.schemas.schema("Cause"))!;
      assert.equal(causeSchema.parent, "Thing");
      assert.equal(causeSchema.key_spec, "cause-identity_key");
      assert.equal(causeSchema.embed, true);
      for (const attr of ["identity_key", "name", "description", "mechanism", "why_chain", "root_kind", "cause_type", "target_ref"]) {
        assert.ok(attr in causeSchema.attributes, `Cause.${attr}`);
      }
      assert.ok(typeof (await b.reader.getSchema("Cause"))?.["type_description"] === "string");

      // Cause appears in the epistemic domain alongside Claim, Check, Evidence, and TestCase.
      const { schemas: epistemicSchemas } = await b.reader.listSchemas({ domains: ["epistemic"] });
      assert.deepEqual(
        epistemicSchemas.map((s) => s.type).sort(),
        ["Cause", "Check", "Claim", "Evidence", "TestCase"],
      );

      // Edge-rule ancestor walk: OBSERVED_IN and IMPLICATES target Thing; CAUSE_CHILD_OF targets Cause.
      assert.ok(await b.schemas.edgeSchema("OBSERVED_IN", "Cause", "Evidence"));
      assert.ok(await b.schemas.edgeSchema("OBSERVED_IN", "Cause", "Error"));
      assert.ok(await b.schemas.edgeSchema("OBSERVED_IN", "Cause", "StrutRun"));
      assert.ok(await b.schemas.edgeSchema("CAUSE_CHILD_OF", "Cause", "Cause"));
      assert.ok(await b.schemas.edgeSchema("IMPLICATES", "Cause", "Concept"));
      assert.ok(await b.schemas.edgeSchema("IMPLICATES", "Cause", "StrutWorkflow"));

      // End-to-end write + deduplication on identity_key.
      const whyChain = JSON.stringify([
        "Why 1: Build failed on Neo4j shard",
        "Why 2: Schema count test expected 38 instead of 39",
        "Why 3: New seed type was not reflected in Neo4j test",
        "Why 4: Local unit test skipped Neo4j shard",
        "Why 5: Concept lacked explicit checklist for Neo4j schema count files",
      ]);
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
          why_chain: whyChain,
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

      // Write Claim -[EVIDENCED_BY { strength, context }]-> Evidence AND Cause -[OBSERVED_IN { janitor_run_id, excerpt, session_turn }]-> same Evidence.
      const claim = await b.nodes.write({ type: "Claim", data: { id: "c_cause_test", name: "CI passes", claim_text: "All Neo4j shards pass" } });
      const ev = await b.nodes.write({ type: "Evidence", data: { id: "e_cause_test", name: "Shard 2 failed", content: "expected 38, got 39", evidence_mode: "observed", evidence_status: "collected" } });
      const concept = await b.nodes.write({ type: "Concept", data: { name: "Neo4j Schema Count Tests Break on New Strut Node Types", description: "Update schema counts" } });

      assert.equal((await b.edges.write({ edge: "EVIDENCED_BY", source_ref_id: claim.ref_id, target_ref_id: ev.ref_id, properties: { strength: -1, context: "ci-shard-2" } })).created, true);
      assert.equal(
        (await b.edges.write({
          edge: "OBSERVED_IN",
          source_ref_id: cause.ref_id,
          target_ref_id: ev.ref_id,
          properties: { janitor_run_id: "janitor-run-42", excerpt: "expected 38, got 39", session_turn: 3 },
        })).created,
        true,
      );
      assert.equal((await b.edges.write({ edge: "CAUSE_CHILD_OF", source_ref_id: cause.ref_id, target_ref_id: parentCause.ref_id })).created, true);
      assert.equal((await b.edges.write({ edge: "IMPLICATES", source_ref_id: cause.ref_id, target_ref_id: concept.ref_id })).created, true);

      // Verify OBSERVED_IN properties round-trip without colliding with EVIDENCED_BY.
      const obsNeighbors = await b.reader.neighbors(cause.ref_id, { edge_types: ["OBSERVED_IN"], direction: "forward" });
      assert.equal(obsNeighbors.edges.length, 1);
      assert.equal(obsNeighbors.edges[0]!.target, ev.ref_id);
      assert.equal(obsNeighbors.edges[0]!.properties["janitor_run_id"], "janitor-run-42");
      assert.equal(obsNeighbors.edges[0]!.properties["excerpt"], "expected 38, got 39");
      assert.equal(obsNeighbors.edges[0]!.properties["session_turn"], 3);

      const evNeighbors = await b.reader.neighbors(claim.ref_id, { edge_types: ["EVIDENCED_BY"], direction: "forward" });
      assert.equal(evNeighbors.edges.length, 1);
      assert.equal(evNeighbors.edges[0]!.target, ev.ref_id);
      assert.equal(evNeighbors.edges[0]!.properties["strength"], -1);
      assert.equal(evNeighbors.edges[0]!.properties["context"], "ci-shard-2");

      const childNeighbors = await b.reader.neighbors(cause.ref_id, { edge_types: ["CAUSE_CHILD_OF"], direction: "forward" });
      assert.equal(childNeighbors.edges.length, 1);
      assert.equal(childNeighbors.edges[0]!.target, parentCause.ref_id);

      const impNeighbors = await b.reader.neighbors(cause.ref_id, { edge_types: ["IMPLICATES"], direction: "forward" });
      assert.equal(impNeighbors.edges.length, 1);
      assert.equal(impNeighbors.edges[0]!.target, concept.ref_id);
    });
  });
}
