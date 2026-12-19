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
  });
}
