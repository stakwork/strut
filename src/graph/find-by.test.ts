/**
 * A type that says `find_by` (graph/create-schema, a package's type file):
 * the fields its nodes are looked up by. On Neo4j each gets an index on the
 * type's label; a LadybugDB file records the list and keeps no index.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { GraphBackend } from "./backend.js";
import { findNodes } from "./find.js";
import { createNodeSchema } from "./schema-crud.js";
import { seedStrutDomain } from "./schema-seed.js";
import { testBackends } from "./test-util.js";
import { exportTypes, parseTypeFile, typeFileText } from "../packages/graph-types.js";

/** The single-field range indexes Neo4j holds on a label, by field. */
async function indexedFields(b: GraphBackend, label: string): Promise<string[]> {
  const rows = await b.query(`SHOW INDEXES YIELD type, labelsOrTypes, properties WHERE type = 'RANGE' AND labelsOrTypes = [$label] RETURN properties`, { label });
  return rows.map((r) => r["properties"] as string[]).filter((p) => p.length === 1).map((p) => p[0]!).sort();
}

for (const tb of testBackends()) {
  describe(`find_by (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;
    before(async () => {
      b = await tb.open({});
    });
    after(async () => {
      await tb.close(b);
    });
    beforeEach(async () => {
      await tb.wipe(b);
      await seedStrutDomain(b);
    });

    it("keeps the list on the type, and on Neo4j an index for each field", async () => {
      const r = await createNodeSchema(b, b.schemas, { type: "Ticket", attributes: { status: "string", owner: "?string", tags: "?list" }, embed: false, find_by: ["status", "owner", "status"] });
      assert.equal(r.created, true);
      assert.deepEqual((await b.schemaSource.schemaRow("Ticket"))!.props["find_by"], ["owner", "status"]);
      if (b.kind === "neo4j") assert.deepEqual(await indexedFields(b, "Ticket"), ["node_key", "owner", "status"]);

      await b.nodes.writeMany([
        { type: "Ticket", data: { name: "a", status: "open", owner: "ana" } },
        { type: "Ticket", data: { name: "b", status: "done", owner: "ana" } },
        { type: "Ticket", data: { name: "c", status: "open", owner: "bo" } },
      ]);
      const open = await findNodes(b, { node_type: "Ticket", where: { status: "open" }, orderBy: "name" });
      assert.deepEqual(open.nodes.map((n) => n.name), ["a", "c"]);
      const anas = await findNodes(b, { node_type: "Ticket", where: { owner: "ana", status: "open" } });
      assert.deepEqual(anas.nodes.map((n) => n.name), ["a"]);
    });

    it("is set on a type that exists, and its indexes made, when it is given", async () => {
      await createNodeSchema(b, b.schemas, { type: "Chore", attributes: { status: "string", owner: "?string" }, embed: false });
      if (b.kind === "neo4j") assert.deepEqual(await indexedFields(b, "Chore"), ["node_key"]);

      const r = await createNodeSchema(b, b.schemas, { type: "Chore", attributes: {}, find_by: ["owner"] });
      assert.deepEqual(r.changed, ["find_by"]);
      assert.deepEqual((await b.schemaSource.schemaRow("Chore"))!.props["find_by"], ["owner"]);
      if (b.kind === "neo4j") assert.deepEqual(await indexedFields(b, "Chore"), ["node_key", "owner"]);

      // The same list again changes nothing; one without it leaves it as it is.
      assert.deepEqual((await createNodeSchema(b, b.schemas, { type: "Chore", attributes: {}, find_by: ["owner"] })).changed, []);
      await createNodeSchema(b, b.schemas, { type: "Chore", attributes: {} });
      assert.deepEqual((await b.schemaSource.schemaRow("Chore"))!.props["find_by"], ["owner"]);
    });

    it("refuses a field the type does not have, and one that holds many values", async () => {
      await assert.rejects(createNodeSchema(b, b.schemas, { type: "Errand", attributes: { status: "string" }, find_by: ["owner"] }), /find_by field owner is not a declared attribute/);
      await assert.rejects(createNodeSchema(b, b.schemas, { type: "Errand", attributes: { tags: "?list" }, find_by: ["tags"] }), /find_by field tags is a \?list/);
      assert.equal(await b.schemaSource.schemaRow("Errand"), null, "nothing was written");
    });

    it("travels in a package's type file, both ways", async () => {
      const parsed = parseTypeFile("Parcel", "graph/Parcel.yaml", "attributes:\n  status: string\n  owner: \"?string\"\nfind_by: [status, owner]\n");
      assert.deepEqual(parsed.input.find_by, ["status", "owner"]);
      assert.match(typeFileText(parsed), /find_by:\n {2}- status\n {2}- owner\n/);

      await createNodeSchema(b, b.schemas, parsed.input);
      const problems: string[] = [];
      const files = await exportTypes(b, ["Parcel"], new Set(), problems, new Set());
      assert.deepEqual(problems, []);
      assert.deepEqual(parseTypeFile("Parcel", "graph/Parcel.yaml", files.get("graph/Parcel.yaml")!).input.find_by, ["owner", "status"]);
    });
  });
}
