/**
 * A type that says `erase_on_delete` (graph/create-schema, a package's type
 * file): a delete removes its node, every edge and its vector for good, on
 * both engines. Any other type's delete hides the node, as it always has.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { GraphBackend } from "./backend.js";
import type { Embedder } from "./node-writer.js";
import { createNodeSchema } from "./schema-crud.js";
import { seedStrutDomain } from "./schema-seed.js";
import { assertEdge } from "./temporal.js";
import { rawEdge, rawNode, testBackends } from "./test-util.js";
import { bindGraph, createGraphChangeFeed, type NodeWrite, type OnWrites } from "../graph-writes.js";
import deleteNodeStep from "../steps/lib/graph/delete-node.js";
import restoreNodeStep from "../steps/lib/graph/restore-node.js";

const embedder: Embedder = {
  async embed(texts: string[]) {
    return texts.map((t) => Array.from({ length: 384 }, (_, i) => ((t.charCodeAt(i % t.length) || 1) % 7) / 7 + 0.01));
  },
};

type Ctx = Record<string, unknown>;
const ctxOf = (graph: object): Ctx => ({ runId: "r-1", path: "t/s", workflow: "t", scope: {}, input: undefined, emit: async () => {}, services: { graph } });
type Step = { input: { parse(v: unknown): unknown }; run: (cfg: any, ctx: any) => Promise<unknown>; describe?: (cfg: any, ctx: any) => Promise<any> };
const run = (step: Step, cfg: Ctx, ctx: Ctx): Promise<any> => step.run(step.input.parse(cfg), ctx);

for (const tb of testBackends()) {
  describe(`erase_on_delete (${tb.name})`, { skip: tb.skip }, () => {
    let b: GraphBackend;
    before(async () => {
      b = await tb.open({ embedder });
    });
    after(async () => {
      await tb.close(b);
    });
    beforeEach(async () => {
      await tb.wipe(b);
      await seedStrutDomain(b);
      await createNodeSchema(b, b.schemas, { type: "Snippet", attributes: { body: "?string" }, domain: "code", erase_on_delete: true });
      await createNodeSchema(b, b.schemas, { type: "Note", attributes: { body: "?string" } });
      await b.schemas.createEdgeSchema("Snippet", "MENTIONS", "Note");
    });

    const two = async () => {
      const [s, n] = await b.nodes.writeMany([
        { type: "Snippet", data: { name: "parse", body: "function parse() {}" } },
        { type: "Note", data: { name: "Parsing", body: "how parsing works" } },
      ]);
      const e = await b.edges.write({ edge: "MENTIONS", source_ref_id: s!.ref_id, target_ref_id: n!.ref_id });
      return { snippet: s!.ref_id, note: n!.ref_id, edge: e.ref_id };
    };

    it("deletes a node of such a type for good, with its edges and vector; any other type's is hidden", async () => {
      const { snippet, note, edge } = await two();
      assert.ok(Array.isArray((await rawNode(b, snippet))!.props["text_embeddings"]), "it had a vector");

      assert.deepEqual(await b.nodes.deleteNode(snippet), { edges: 1, erased: true });
      assert.equal(await rawNode(b, snippet), null, "the node is gone, vector and all");
      assert.equal(await rawEdge(b, edge), null, "its edge too");
      assert.equal(await b.reader.getNode(snippet, { include_deleted: true }), null, "nothing for include_deleted");
      const found = await b.reader.search({ q: "parse", include_deleted: true });
      assert.ok(!found.nodes.some((n) => n.ref_id === snippet), "nothing for a search");

      // A type without the setting: hidden, as before.
      const hidden = await b.nodes.deleteNode(note);
      assert.ok(hidden && !hidden.erased);
      assert.ok(Number((await rawNode(b, note))!.props["deleted_at"]) > 0, "stamped, not erased");
      assert.equal(await b.reader.getNode(note), null);

      // A later create with the same identity is a new node.
      const again = await b.nodes.write({ type: "Snippet", data: { name: "parse" } });
      assert.equal(again.outcome, "created");
      assert.notEqual(again.ref_id, snippet);
    });

    it("a subtype inherits it, and an existing type takes it on as a rule", async () => {
      await createNodeSchema(b, b.schemas, { type: "Function", parent: "Snippet", attributes: {} });
      assert.equal((await b.schemas.schema("Function"))?.erase_on_delete, true);
      const fn = (await b.nodes.write({ type: "Function", data: { name: "main" } })).ref_id;
      assert.equal((await b.nodes.deleteNode(fn))?.erased, true);
      assert.equal(await rawNode(b, fn), null);

      const ext = await createNodeSchema(b, b.schemas, { type: "Note", attributes: {}, erase_on_delete: true });
      assert.deepEqual(ext.changed, ["erase_on_delete"]);
      const n = (await b.nodes.write({ type: "Note", data: { name: "Later" } })).ref_id;
      assert.equal((await b.nodes.deleteNode(n))?.erased, true);
      assert.equal(await rawNode(b, n), null);
    });

    it("graph/delete-node says so on its card and in its output; on: deleted gets the values and the feed the delete", async () => {
      const { snippet } = await two();
      const card = await deleteNodeStep.describe!({ ref_id: snippet }, ctxOf(b));
      assert.deepEqual(card.fields[1], { label: "Erased", value: "For good, with every edge. It can't be restored", danger: true });

      const fired: Array<readonly NodeWrite[]> = [];
      const onWrites: OnWrites = { fire: (writes) => void fired.push(writes) };
      const graphChanges = createGraphChangeFeed();
      const bound = bindGraph({ graph: b, onWrites, graphChanges }, { runId: "r-1", actor: "alice" });
      const out = await run(deleteNodeStep, { ref_id: snippet }, ctxOf(bound.services.graph));
      assert.equal(out.status, "Success", JSON.stringify(out));
      assert.deepEqual([out.erased, out.deleted_edges, out.node_type], [true, 1, "Snippet"]);
      await bound.reporter!.flush();
      assert.equal(await rawNode(b, snippet), null, "really gone");

      const [writes] = fired;
      assert.deepEqual(writes?.map((w) => [w.ref_id, w.type, w.op]), [[snippet, "Snippet", "deleted"]]);
      assert.equal(writes![0]!.node?.["name"], "parse", "its values as they were, read before the erase");
      assert.equal(writes![0]!.node?.["body"], "function parse() {}");
      const fed = (await graphChanges.read()).changes.find((c) => c.ref_id === snippet);
      assert.deepEqual([fed?.op, fed?.node_type], ["deleted", "Snippet"]);
    });

    if (tb.kind === "ladybug") {
      it("on a LadybugDB file the facts' search rows go too, and graph/restore-node says there is nothing to restore", async () => {
        const { snippet, note } = await two();
        await b.schemas.createEdgeSchema("Snippet", "EXPLAINED_BY", "Note", { temporal: true, cardinality: "many" });
        const fact = await assertEdge(b, b.schemas, { edge: "EXPLAINED_BY", source_ref_id: snippet, target_ref_id: note, text: "parse is explained by Parsing" });
        const rows = async () => Number((await b.query(`MATCH (t:Node {node_type: 'EdgeText'}) WHERE t.source_ref_id = $r OR t.target_ref_id = $r RETURN count(t) AS c`, { r: snippet }))[0]!["c"]);
        assert.equal(await rows(), 1);

        assert.deepEqual(await b.nodes.deleteNode(snippet), { edges: 2, erased: true });
        assert.equal(await rows(), 0, "its facts' search rows");
        assert.equal(await rawEdge(b, fact.ref_id), null);
        const facts = (await b.reader.search({ q: "parse is explained by Parsing", include_deleted: true })).facts ?? [];
        assert.deepEqual(facts, []);

        const r = await run(restoreNodeStep, { ref_id: snippet }, ctxOf(b));
        assert.match(JSON.stringify(r), /NOT_FOUND.*erase_on_delete is erased by its delete: there is nothing to restore/);
      });
    }
  });
}
