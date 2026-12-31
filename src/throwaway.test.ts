import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pagesOver } from "./throwaway.js";
import type { ConceptFilePage, ConceptFiles } from "./concept-seed.js";
import { MODEL_SECRET } from "./journeys/recorded.js";

describe("a branch's pages over the ones strut ships", () => {
  const job: ConceptFilePage = { ref_id: "file:Job.md", name: "Job", attributes: { description: "What a job is" }, docs: "Shipped wording.", parents: [], children: [{ ref_id: "file:App.md", name: "App" }] };
  const shipped: ConceptFiles = { get: async (n) => (n.toLowerCase().replace(/[^a-z0-9]+/g, "") === "job" ? job : undefined) };

  it("a page strut ships keeps its place with the branch's wording; one it does not ship is new; the rest are as shipped", async () => {
    const over = pagesOver(shipped, [{ name: "job", docs: "Branch wording." }, { name: "Brand New", docs: "Only here." }]);
    const read = await over.get("Job");
    assert.deepEqual([read?.docs, read?.attributes, read?.children.map((c) => c.name)], ["Branch wording.", { description: "What a job is" }, ["App"]]);
    assert.deepEqual(await over.get("brand new"), { ref_id: "file:branch/brandnew", name: "Brand New", attributes: {}, docs: "Only here.", parents: [], children: [] });
    assert.equal(await over.get("Nowhere"), undefined);
    assert.equal((await pagesOver(shipped, []).get("Job"))?.docs, "Shipped wording.");
  });

  it("on a graph of its own, a branch's wording is the page a read finds there: the one strut seeded rewritten, a new one made", async () => {
    const { openThrowaway } = await import("./throwaway.js");
    const { createRegistry } = await import("./steps/registry.js");
    const t = await openThrowaway({ registry: await createRegistry([]), admin: "strut", label: "branch pages", graph: true, pages: [{ name: "Job", docs: "Branch wording." }, { name: "Brand New", docs: "Only here." }] });
    try {
      // graph/find reads the graph alone: never the files a read falls back to.
      const docs = async (name: string) => ((await t.step("graph/find", { node_type: "Concept", where: { name }, limit: 1 })) as { nodes: Array<{ properties: { docs?: string } }> }).nodes[0]?.properties.docs;
      assert.equal(await docs("Job"), "Branch wording.");
      assert.equal(await docs("Brand New"), "Only here.");
      assert.ok(await docs("Workflow Builder"), "the other pages strut ships are seeded as they are");
    } finally {
      await t.close();
    }
  });
});

describe("what a throwaway strut's model calls may read", () => {
  it("model keys, the default model and the host's provider records; nothing else", () => {
    for (const name of ["ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "STRUT_LLM_MODEL", "STRUT_PROVIDERS"]) assert.ok(MODEL_SECRET.test(name), name);
    for (const name of ["STRUT_API_KEY", "GITHUB_TOKEN", "STRUT_PROVIDERS_X", "X_STRUT_PROVIDERS"]) assert.ok(!MODEL_SECRET.test(name), name);
  });
});
