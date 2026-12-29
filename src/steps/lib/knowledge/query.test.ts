/**
 * knowledge/query — admin-gated read-only Cypher for `strut/knowledge` —
 * on both engines (`testBackends()`): a Ladybug file always, a throwaway
 * Neo4j when STRUT_TEST_NEO4J_URI is set (wiped).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { StepContext } from "../../../core.js";
import type { GraphBackend } from "../../../graph/backend.js";
import { seedStrutDomain } from "../../../graph/schema-seed.js";
import { seedConceptSchema, testBackends } from "../../../graph/test-util.js";
import { grantRefusal } from "../../../apps/tools.js";
import { isSealedStep } from "../../../sealed.js";
import { createRegistry } from "../../registry.js";
import step from "./query.js";

const LONG = "x".repeat(2_000);
const VEC = Array.from({ length: 384 }, (_, i) => i / 384);

const adminCtx = (b: GraphBackend): StepContext =>
  ({
    workflow: "__run_step__",
    app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true },
    services: { graph: b },
  }) as unknown as StepContext;

for (const tb of testBackends()) {
  describe(`knowledge/query (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;
    const concepts = () =>
      b.kind === "neo4j"
        ? "MATCH (n:Concept) WHERE n.namespace = $ns"
        : "MATCH (n:Node {node_type: 'Concept'}) WHERE n.deleted_at IS NULL";
    const edgeMatch = () =>
      b.kind === "neo4j"
        ? "MATCH (a:Concept)-[r:PARENT_OF]->(c:Concept) WHERE a.namespace = $ns"
        : "MATCH (a:Node {node_type: 'Concept'})-[r:PARENT_OF]->(c:Node {node_type: 'Concept'}) WHERE a.deleted_at IS NULL AND c.deleted_at IS NULL";
    const params = (extra: Record<string, unknown> = {}) => (b.kind === "neo4j" ? { ns: b.namespace, ...extra } : extra);
    const run = (input: Record<string, unknown>, ctx: StepContext = adminCtx(b)) =>
      step.run(step.input.parse(input), ctx);

    before(async () => {
      b = await tb.open();
      await tb.wipe(b);
      if (b.kind === "neo4j") await seedStrutDomain(b);
      await seedConceptSchema(b);
      const alpha = await b.nodes.write({ type: "Concept", data: { name: "Alpha", docs: LONG } });
      const beta = await b.nodes.write({ type: "Concept", data: { name: "Beta", docs: "child" } });
      await b.nodes.write({ type: "Concept", data: { name: "Gamma", docs: "other" } });
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: alpha.ref_id, target_ref_id: beta.ref_id });
      // Attach an embedding vector on Alpha so compaction is exercised on both engines.
      if (b.kind === "neo4j") {
        await b.bolt.run("MATCH (n:Concept {ref_id: $id}) SET n.text_embeddings = $vec", { id: alpha.ref_id, vec: VEC });
      } else {
        await b.lbug.exclusive((w) =>
          w("MATCH (n:Node {ref_id: $id}) SET n.text_embeddings = CAST($vec AS FLOAT[384])", { id: alpha.ref_id, vec: VEC }),
        );
      }
    });
    after(() => tb.close(b));

    it("returns structured rows with params for an admin first-party page", async () => {
      const out = await run({
        cypher: `${concepts()} AND n.name <> $skip RETURN n.name AS name ORDER BY name`,
        params: params({ skip: "Beta" }),
      });
      assert.deepEqual(out.columns, ["name"]);
      assert.deepEqual(out.rows, [{ name: "Alpha" }, { name: "Gamma" }]);
      assert.equal(out.rowCount, 2);
      assert.equal(out.truncated, false);
      assert.equal(typeof out.elapsedMs, "number");
    });

    it("returns uniform node and edge metadata for downstream graph visualization", async () => {
      const out = await run({
        cypher: `${edgeMatch()} RETURN a, r, c`,
        params: params(),
      });
      assert.deepEqual(out.columns, ["a", "r", "c"]);
      assert.equal(out.rowCount, 1);
      const row = out.rows[0]!;
      const a = row["a"] as { elementId: string; labels: string[]; properties: Record<string, unknown> };
      const r = row["r"] as {
        elementId: string;
        type: string;
        startNodeElementId: string;
        endNodeElementId: string;
        properties: Record<string, unknown>;
      };
      const c = row["c"] as { elementId: string; labels: string[]; properties: Record<string, unknown> };

      assert.equal(typeof a.elementId, "string");
      assert.ok(a.labels.includes("Concept"));
      assert.equal(a.properties["name"], "Alpha");
      assert.equal(a.properties["docs"], LONG, "strings kept whole for debugging");
      assert.equal(a.properties["text_embeddings"], "[vector: 384 numbers]", "embeddings compacted");

      assert.equal(typeof c.elementId, "string");
      assert.ok(c.labels.includes("Concept"));
      assert.equal(c.properties["name"], "Beta");

      assert.equal(typeof r.elementId, "string");
      assert.equal(r.type, "PARENT_OF");
      assert.equal(r.startNodeElementId, a.elementId);
      assert.equal(r.endNodeElementId, c.elementId);
    });

    it("enforces maxRows and reports truncated", async () => {
      const out = await run({
        cypher: `${concepts()} RETURN n.name AS name ORDER BY name`,
        params: params(),
        maxRows: 2,
      });
      assert.deepEqual(
        out.rows.map((r) => r["name"]),
        ["Alpha", "Beta"],
      );
      assert.equal(out.rowCount, 2);
      assert.equal(out.truncated, true);
    });

    it("rejects write Cypher and leaves the graph unchanged", async () => {
      await assert.rejects(
        run({ cypher: "CREATE (n:Concept {name: 'Delta'}) RETURN n" }),
        /read-only Cypher: "CREATE" is not allowed/,
      );
      await assert.rejects(
        run({ cypher: `${concepts()} SET n.name = 'Mutated' RETURN n`, params: params() }),
        /read-only Cypher: "SET" is not allowed/,
      );
      const out = await run({ cypher: `${concepts()} RETURN count(n) AS n`, params: params() });
      assert.equal(Number(out.rows[0]!["n"]), 3);
    });

    it("surfaces syntax errors from the engine", async () => {
      await assert.rejects(run({ cypher: "MATCH (n RETURN n" }));
    });

    it("refuses non-admin, third-party, workflow and nested callers", async () => {
      const q = { cypher: `${concepts()} RETURN count(n) AS n`, params: params() };
      const denied: Array<[string, StepContext]> = [
        [
          "member on strut/knowledge",
          {
            workflow: "__run_step__",
            app: { name: "strut/knowledge", version: "v1", firstParty: true },
            services: { graph: b },
          } as unknown as StepContext,
        ],
        [
          "third-party app even with admin flag",
          {
            workflow: "__run_step__",
            app: { name: "custom/app", version: "v1", admin: true },
            services: { graph: b },
          } as unknown as StepContext,
        ],
        [
          "nested call from a workflow",
          {
            workflow: "__run_step__",
            nested: true,
            app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true },
            services: { graph: b },
          } as unknown as StepContext,
        ],
        [
          "workflow run",
          {
            workflow: "some-workflow",
            app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true },
            services: { graph: b },
          } as unknown as StepContext,
        ],
        [
          "bare call with no app",
          {
            workflow: "__run_step__",
            services: { graph: b },
          } as unknown as StepContext,
        ],
      ];
      for (const [label, ctx] of denied) {
        await assert.rejects(run(q, ctx), /knowledge\/query is an admin's/, label);
      }
    });
  });
}

describe("knowledge/query and graph/query at the app door", () => {
  it("registers knowledge/query unsealed, grants it only when listed, and keeps graph/query refused", async () => {
    const registry = await createRegistry([]);
    assert.ok(registry["knowledge/query"], "knowledge/query is a lib step");
    assert.equal(isSealedStep("knowledge/query", registry), false, "not sealed so strut/knowledge can grant it");

    const withoutGrant = { grants: { workflows: [], steps: ["graph/find"] } } as unknown as Parameters<typeof grantRefusal>[2];
    assert.match(grantRefusal("knowledge/query", {}, withoutGrant, registry) ?? "", /not granted/);

    const withGrant = { grants: { workflows: [], steps: ["knowledge/query", "graph/query"] } } as unknown as Parameters<typeof grantRefusal>[2];
    assert.equal(grantRefusal("knowledge/query", {}, withGrant, registry), null);
    assert.match(grantRefusal("graph/query", {}, withGrant, registry) ?? "", /not a thing a page does/);
  });
});
