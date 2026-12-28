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
});

describe("what a throwaway strut's model calls may read", () => {
  it("model keys, the default model and the host's provider records; nothing else", () => {
    for (const name of ["ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "STRUT_LLM_MODEL", "STRUT_PROVIDERS"]) assert.ok(MODEL_SECRET.test(name), name);
    for (const name of ["STRUT_API_KEY", "GITHUB_TOKEN", "STRUT_PROVIDERS_X", "X_STRUT_PROVIDERS"]) assert.ok(!MODEL_SECRET.test(name), name);
  });
});
