/**
 * `countGraph` — `graph/count`'s nodes and edges by type — on both engines
 * (`testBackends()`): a Ladybug file always, a throwaway Neo4j when
 * STRUT_TEST_NEO4J_URI is set (wiped). What it counts, what every read
 * hides, a reader's list, and the step over it.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { GraphBackend } from "./backend.js";
import { CountError, countGraph } from "./count.js";
import { scopedBackend } from "./scope.js";
import { seedStrutDomain } from "./schema-seed.js";
import { seedConceptSchema, setNodeProps, testBackends } from "./test-util.js";
import { writeEdge } from "../steps/lib/graph/_shared.js";
import graphCount from "../steps/lib/graph/count.js";

for (const tb of testBackends()) {
  describe(`countGraph (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;
    before(async () => {
      b = await tb.open();
      await tb.wipe(b);
      if (b.kind === "neo4j") await seedStrutDomain(b);
      await seedConceptSchema(b);
      const ref: Record<string, string> = {};
      for (const name of ["Medicine", "Ethics", "Law", "Muted", "Gone"]) ref[name] = (await b.nodes.write({ type: "Concept", data: { name } })).ref_id;
      const parent = (from: string, to: string) => writeEdge(b, { edge_type: "PARENT_OF", source_ref_id: ref[from]!, target_ref_id: ref[to]!, create_schema_if_missing: true });
      await parent("Medicine", "Ethics");
      await parent("Medicine", "Law");
      // Edges to nodes that do not count do not count either.
      await parent("Medicine", "Muted");
      await parent("Medicine", "Gone");
      await setNodeProps(b, ref["Muted"]!, b.kind === "neo4j" ? { is_muted: true } : { deleted_at: 1 });
      await setNodeProps(b, ref["Gone"]!, { deleted_at: 1 });
    });
    after(() => tb.close(b));

    it("counts live nodes and the edges between them by type, with the totals", async () => {
      const r = await countGraph(b);
      assert.equal(r.nodes.by_type["Concept"], 3);
      assert.equal(r.edges.by_type["PARENT_OF"], 2);
      assert.equal(r.nodes.total, Object.values(r.nodes.by_type).reduce((s, n) => s + n, 0));
      assert.equal(r.edges.total, Object.values(r.edges.by_type).reduce((s, n) => s + n, 0));
      for (const hidden of ["Schema", "EdgeText", "Merge"]) assert.equal(r.nodes.by_type[hidden], undefined, `${hidden} is not data`);
      const counts = Object.values(r.nodes.by_type);
      assert.deepEqual(counts, [...counts].sort((x, y) => y - x), "largest first");
    });

    it("reads one namespace, and refuses the sealed one", async () => {
      const other = await countGraph(b, { namespace: "elsewhere" });
      assert.deepEqual(other, { namespace: "elsewhere", nodes: { total: 0, by_type: {} }, edges: { total: 0, by_type: {} } });
      await assert.rejects(countGraph(b, { namespace: "sealed" }), (e: Error) => e instanceof CountError && /reserved/.test(e.message));
    });

    it("holds to a reader's list: a hidden namespace counts nothing, a hidden domain's types are left out", async () => {
      const none = await countGraph(scopedBackend(b, { namespaces: ["shared"] }));
      assert.equal(none.nodes.total, 0);
      assert.equal(none.edges.total, 0);
      // A file's Concept is in no domain: only a Neo4j's (`General`) can be hidden by one.
      const label = (await b.schemas.schema("Concept"))!.domainLabels[0];
      if (!label) return;
      const hidden = await countGraph(scopedBackend(b, { namespaces: ["*"], exclude_domains: [label.replace(/^Domain_/i, "").toLowerCase()] }));
      assert.equal(hidden.nodes.by_type["Concept"], undefined);
      assert.equal(hidden.edges.by_type["PARENT_OF"], undefined, "its edges go with it");
    });

    it("graph/count is the step over it, and says an error back instead of throwing", async () => {
      const ctx = { services: { graph: b } } as never;
      const r = (await graphCount.run({} as never, ctx)) as { nodes: { by_type: Record<string, number> } };
      assert.equal(r.nodes.by_type["Concept"], 3);
      assert.match(String(await graphCount.run({ namespace: "sealed" } as never, ctx)), /^graph\/count failed: namespace "sealed" is reserved/);
    });
  });
}
