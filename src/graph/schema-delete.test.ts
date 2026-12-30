/**
 * Schema impact preview, tombstoned soft-delete, and permanent purge on both
 * Neo4j and LadybugDB backends (`src/graph/schema-crud.ts`).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { GraphBackend } from "./backend.js";
import { GraphValidationError } from "./node-writer.js";
import {
  createNodeSchema,
  purgeNodeSchema,
  schemaImpact,
  schemaProtection,
  softDeleteNodeSchema,
} from "./schema-crud.js";
import { seedStrutDomain } from "./schema-seed.js";
import { testBackends } from "./test-util.js";

describe("schemaProtection (pure)", () => {
  it("flags Thing, wildcard, Strut system types, and internal plumbing types", () => {
    for (const t of ["Thing", "thing", "*", "StrutRun", "strutrun", "StrutWorkflow", "Schema", "EdgeText", "Merge"]) {
      const p = schemaProtection(t);
      assert.equal(p.protected, true, t);
      assert.equal(p.system, true, t);
      assert.ok(p.reason, t);
    }
    for (const t of ["Widget", "Person", "Concept", "CustomNote"]) {
      const p = schemaProtection(t);
      assert.equal(p.protected, false, t);
      assert.equal(p.system, false, t);
      assert.equal(p.reason, null, t);
    }
  });
});

for (const tb of testBackends()) {
  describe(`schema impact, soft-delete, and permanent purge (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;

    before(async () => {
      b = await tb.open({ embeddings: false });
      await tb.wipe(b);
      if (b.kind === "neo4j") await seedStrutDomain(b);
      b.schemas.invalidate();
    });

    after(async () => {
      await tb.close(b);
    });

    it("reports impact counts, child schemas, and protected status", async () => {
      await createNodeSchema(b, b.schemas, { type: "Vehicle", attributes: { make: "?string" }, domain: "entity" });
      await createNodeSchema(b, b.schemas, { type: "ElectricCar", parent: "Vehicle", attributes: { range_km: "?int" }, domain: "entity" });
      await b.schemas.createEdgeSchema("ElectricCar", "OWNED_BY", "Vehicle");

      const v1 = await b.nodes.write({ type: "Vehicle", data: { name: "v1", make: "Base" } });
      const c1 = await b.nodes.write({ type: "ElectricCar", data: { name: "ev1", range_km: 400 } });
      const c2 = await b.nodes.write({ type: "ElectricCar", data: { name: "ev2", range_km: 500 } });
      await b.edges.write({ edge: "OWNED_BY", source_ref_id: c1.ref_id, target_ref_id: v1.ref_id });
      // Soft-delete one ElectricCar instance to verify live vs deleted split.
      await b.nodes.deleteNode(c2.ref_id);

      const parentImpact = await schemaImpact(b, b.schemas, "Vehicle");
      assert.equal(parentImpact.type, "Vehicle");
      assert.equal(parentImpact.node_count, 1);
      assert.equal(parentImpact.deleted_node_count, 0);
      assert.equal(parentImpact.total_node_count, 1);
      assert.equal(parentImpact.edge_count, 1);
      assert.deepEqual(parentImpact.child_schemas, ["ElectricCar"]);
      assert.equal(parentImpact.protected, false);
      assert.equal(parentImpact.system, false);
      assert.equal(parentImpact.can_soft_delete, false, "blocked by active child schema");
      assert.equal(parentImpact.can_permanent_delete, false, "blocked by active child schema");

      const childImpact = await schemaImpact(b, b.schemas, "electriccar");
      assert.equal(childImpact.type, "ElectricCar");
      assert.equal(childImpact.node_count, 1);
      assert.equal(childImpact.deleted_node_count, 1);
      assert.equal(childImpact.total_node_count, 2);
      assert.equal(childImpact.edge_count, 1);
      assert.deepEqual(childImpact.child_schemas, []);
      assert.equal(childImpact.can_soft_delete, true);
      assert.equal(childImpact.can_permanent_delete, true);

      const strutImpact = await schemaImpact(b, b.schemas, "StrutRun");
      assert.equal(strutImpact.protected, true);
      assert.equal(strutImpact.system, true);
      assert.equal(strutImpact.can_soft_delete, false);
      assert.equal(strutImpact.can_permanent_delete, false);

      await assert.rejects(
        schemaImpact(b, b.schemas, "NoSuchSchema"),
        (e: unknown) => e instanceof GraphValidationError && e.code === "NOT_FOUND",
      );
    });

    it("refuses deleting Strut system types, Thing, and types with active child schemas", async () => {
      for (const sys of ["StrutRun", "Thing", "*"]) {
        await assert.rejects(
          softDeleteNodeSchema(b, b.schemas, sys),
          (e: unknown) => e instanceof GraphValidationError && e.code === "UNKNOWN_TYPE",
          `soft-delete ${sys}`,
        );
        await assert.rejects(
          purgeNodeSchema(b, b.schemas, sys, { confirm_permanent: true }),
          (e: unknown) => e instanceof GraphValidationError && e.code === "UNKNOWN_TYPE",
          `purge ${sys}`,
        );
      }

      // Vehicle has active child ElectricCar from previous test.
      await assert.rejects(
        softDeleteNodeSchema(b, b.schemas, "Vehicle"),
        (e: unknown) => e instanceof GraphValidationError && e.code === "WRONG_TYPE" && /ElectricCar/.test(e.message),
      );
      await assert.rejects(
        purgeNodeSchema(b, b.schemas, "Vehicle", { confirm_permanent: true }),
        (e: unknown) => e instanceof GraphValidationError && e.code === "WRONG_TYPE" && /ElectricCar/.test(e.message),
      );
    });

    it("soft-deletes a schema (tombstone + live instances), hides it from live reads, and unblocks parent", async () => {
      const soft = await softDeleteNodeSchema(b, b.schemas, "ElectricCar");
      assert.equal(soft.type, "ElectricCar");
      assert.equal(soft.mode, "soft");
      assert.equal(soft.already_deleted, false);
      assert.equal(soft.deleted_nodes, 1, "only the 1 remaining live instance was soft-deleted");
      assert.ok(soft.deleted_at > 0);

      // Live schema lookup no longer sees ElectricCar; raw schema lookup sees tombstone.
      assert.equal(await b.schemaSource.schemaRow("ElectricCar", { live: true }), null);
      const raw = await b.schemaSource.schemaRow("ElectricCar", { live: false });
      assert.ok(raw, "tombstoned Schema node still exists");
      assert.equal(raw.props["is_deleted"], true);
      assert.equal(Number(raw.props["deleted_at"]), soft.deleted_at);

      // listSchemas hides tombstoned schema unless includeDeleted is true.
      const liveList = await b.reader.listSchemas();
      assert.ok(!liveList.schemas.some((s) => s.type === "ElectricCar"));
      const fullList = await b.reader.listSchemas({ includeDeleted: true });
      const tomb = fullList.schemas.find((s) => s.type === "ElectricCar");
      assert.ok(tomb, "includeDeleted lists tombstoned schema");
      assert.equal(tomb["is_deleted"], true);

      // Idempotent second soft-delete keeps original deleted_at and deletes 0 more nodes.
      const again = await softDeleteNodeSchema(b, b.schemas, "ElectricCar");
      assert.equal(again.already_deleted, true);
      assert.equal(again.deleted_nodes, 0);
      assert.equal(again.deleted_at, soft.deleted_at);

      // Impact on soft-deleted schema: cannot soft-delete again, CAN permanent-purge.
      const afterImpact = await schemaImpact(b, b.schemas, "ElectricCar");
      assert.equal(afterImpact.is_deleted, true);
      assert.equal(afterImpact.node_count, 0);
      assert.equal(afterImpact.total_node_count, 2);
      assert.equal(afterImpact.can_soft_delete, false);
      assert.equal(afterImpact.can_permanent_delete, true);

      // Parent Vehicle now has no active child schemas and can be soft-deleted!
      const parentImpact = await schemaImpact(b, b.schemas, "Vehicle");
      assert.deepEqual(parentImpact.child_schemas, []);
      assert.equal(parentImpact.can_soft_delete, true);
    });

    it("permanently purges instances, vectors, edges, and the Schema node only with confirm_permanent: true", async () => {
      // Missing confirmation is refused.
      await assert.rejects(
        purgeNodeSchema(b, b.schemas, "ElectricCar", { confirm_permanent: false }),
        (e: unknown) => e instanceof GraphValidationError && e.code === "MISSING_REQUIRED" && e.attribute === "confirm_permanent",
      );

      // Purge the already soft-deleted ElectricCar (2 total instances).
      const purgedChild = await purgeNodeSchema(b, b.schemas, "ElectricCar", { confirm_permanent: true });
      assert.equal(purgedChild.type, "ElectricCar");
      assert.equal(purgedChild.mode, "permanent");
      assert.equal(purgedChild.deleted_nodes, 2);
      assert.equal(purgedChild.purged_schema, true);

      assert.equal(await b.schemaSource.schemaRow("ElectricCar", { live: false }), null);
      await assert.rejects(
        schemaImpact(b, b.schemas, "ElectricCar"),
        (e: unknown) => e instanceof GraphValidationError && e.code === "NOT_FOUND",
      );

      // Direct permanent purge of a live schema with instances, vectors, and edges.
      await createNodeSchema(b, b.schemas, { type: "TempNote", attributes: { body: "?string" }, domain: "entity" });
      const n1 = await b.nodes.write({ type: "TempNote", data: { name: "t1", body: "hello" } });
      const n2 = await b.nodes.write({ type: "TempNote", data: { name: "t2", body: "world" } });
      await b.schemas.createEdgeSchema("TempNote", "LINKS_TO", "TempNote");
      await b.edges.write({ edge: "LINKS_TO", source_ref_id: n1.ref_id, target_ref_id: n2.ref_id });

      // Attach a vector directly to verify vectors are purged with the instances.
      const vec = Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
      if (b.kind === "neo4j") {
        await b.bolt.run(`MATCH (n:TempNote {ref_id: $r}) SET n.text_embeddings = $v`, { r: n1.ref_id, v: vec });
      } else {
        await b.tx((tx) => tx.run(`MATCH (n:Node {ref_id: $r}) SET n.text_embeddings = CAST($v AS FLOAT[384])`, { r: n1.ref_id, v: vec }));
      }

      const purgedLive = await purgeNodeSchema(b, b.schemas, "TempNote", { confirm_permanent: true });
      assert.equal(purgedLive.deleted_nodes, 2);
      assert.equal(purgedLive.deleted_edges, 1);
      assert.equal(purgedLive.purged_schema, true);

      // Neither the Schema nor any instances remain.
      assert.equal(await b.schemaSource.schemaRow("TempNote", { live: false }), null);
      const remaining = await b.tx((tx) => b.nodeEngine.ofType(tx, "TempNote"));
      assert.equal(remaining.length, 0);
    });
  });
}
