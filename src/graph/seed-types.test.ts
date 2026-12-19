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

    it("seeds Content, its media and source subtypes, and Account with inheritance, descriptions, and edges", async () => {
      // Subtype attribute inheritance: XPost -> SocialMediaPost -> Content, YouTubeVideo -> Video -> Content, SocialMediaAccount -> Account.
      const xpostSchema = (await b.schemas.schema("XPost"))!;
      assert.equal(xpostSchema.parent, "SocialMediaPost");
      assert.equal(xpostSchema.key_spec, "ref_id");
      assert.deepEqual(xpostSchema.identifiers, ["url"]);
      assert.equal(xpostSchema.embed, true);
      for (const attr of ["url", "source", "external_id", "text", "published_at", "ingested_at", "raw_metadata", "views", "likes", "reposts", "bookmarks"]) {
        assert.ok(attr in xpostSchema.attributes, `XPost.${attr}`);
      }

      const ytSchema = (await b.schemas.schema("YouTubeVideo"))!;
      assert.equal(ytSchema.parent, "Video");
      for (const attr of ["url", "text", "duration_seconds", "transcript", "views", "likes", "comments"]) {
        assert.ok(attr in ytSchema.attributes, `YouTubeVideo.${attr}`);
      }

      const smAcctSchema = (await b.schemas.schema("SocialMediaAccount"))!;
      assert.equal(smAcctSchema.parent, "Account");
      assert.equal(smAcctSchema.key_spec, "socialmediaaccount-platform-handle");
      for (const attr of ["platform", "handle", "profile_url", "verified", "followers_count"]) {
        assert.ok(attr in smAcctSchema.attributes, `SocialMediaAccount.${attr}`);
      }

      // Edge-rule inheritance via CHILD_OF ancestor walk.
      assert.ok(await b.schemas.edgeSchema("AUTHORED_BY", "XPost", "SocialMediaAccount"));
      assert.ok(await b.schemas.edgeSchema("AUTHORED_BY", "YouTubeVideo", "SocialMediaAccount"));
      assert.ok(await b.schemas.edgeSchema("HAS_ACCOUNT", "Person", "SocialMediaAccount"));

      // Descriptions and Content domain in ontology listing.
      const { schemas } = await b.reader.listSchemas({ domains: ["content"] });
      assert.deepEqual(
        schemas.map((s) => s.type).sort(),
        ["Article", "Content", "FacebookPost", "Image", "RedditPost", "SocialMediaPost", "TextContent", "TikTokPost", "Topic", "Video", "VimeoVideo", "WebPage", "XPost", "YouTubeVideo"],
      );
      assert.ok(typeof schemas.find((s) => s.type === "XPost")?.["type_description"] === "string");
      assert.ok(typeof (await b.reader.getSchema("Account"))?.["type_description"] === "string");

      // End-to-end write flow: XPost -[AUTHORED_BY]-> SocialMediaAccount <-[HAS_ACCOUNT]- Person.
      const post = await b.nodes.write({
        type: "XPost",
        data: {
          name: "Paul Itoi on X: Default Content ontology",
          url: "https://x.com/paulitoi/status/1234567890",
          source: "x.com",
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
        type: "SocialMediaAccount",
        data: {
          name: "@paulitoi",
          platform: "x.com",
          handle: "paulitoi",
          profile_url: "https://x.com/paulitoi",
        },
      });
      const person = await b.nodes.write({
        type: "Person",
        data: { name: "Paul Itoi" },
      });

      assert.equal((await b.edges.write({ edge: "AUTHORED_BY", source_ref_id: post.ref_id, target_ref_id: acct.ref_id })).created, true);
      assert.equal((await b.edges.write({ edge: "HAS_ACCOUNT", source_ref_id: person.ref_id, target_ref_id: acct.ref_id })).created, true);

      // URL identifier prevents duplicate ingests of the same URL.
      await assert.rejects(
        b.nodes.write({
          type: "XPost",
          data: { name: "Duplicate post", url: "https://x.com/paulitoi/status/1234567890" },
        }),
        /identifier|url/i,
      );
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
