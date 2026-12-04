import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { StepContext } from "../../../core.js";
import addPage from "./add-page.js";

/** A graph that knows each node's type by its ref_id, and nothing else. */
const ctxWith = (types: Record<string, string>) =>
  ({
    runId: "r0",
    path: "a",
    services: { graph: { kind: "neo4j", reader: { getNode: async (ref: string) => (types[ref] ? { node_type: types[ref], properties: { name: ref } } : null) } } },
  }) as unknown as StepContext;

const answer = async (cfg: Record<string, unknown>, ctx: StepContext) => (await addPage.answerGated!(addPage.input.parse(cfg), ctx)) as { status?: string; note?: string } | undefined;

describe("knowledge/add-page adds a page and nothing else", () => {
  const ctx = ctxWith({ job: "Concept", tea: "Concept", sfo: "Airport" });

  it("a Concept under a Concept by PARENT_OF goes on to be proposed", async () => {
    assert.equal(await answer({ source_ref_id: "job", edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Release Notes" } }, ctx), undefined);
    assert.equal(await answer({ source_ref_id: "job", edge_type: "parent of", target_ref_id: "tea" }, ctx), undefined, "an existing page put under a parent, the link in any case");
    assert.equal(await answer({ source_ref_id: "gone", edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "X" } }, ctx), undefined, "a node it cannot read is the triplet's to answer");
  });

  it("another node, at either end, or another link is refused before it is proposed, and run refuses it too", async () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ source_ref_id: "job", edge_type: "PARENT_OF", target_type: "Airport", target_data: { name: "SFO" } }, /the page's type is Airport/],
      [{ source_ref_id: "job", edge_type: "PARENT_OF", target_ref_id: "sfo" }, /the page's type is Airport/],
      [{ source_ref_id: "sfo", edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Gates" } }, /the parent's type is Airport/],
      [{ source_type: "Person", source_data: { name: "Ann" }, edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Ann's notes" } }, /the parent's type is Person/],
      [{ source_ref_id: "job", edge_type: "RELATES_TO", target_ref_id: "tea" }, /the link is RELATES_TO/],
    ];
    for (const [cfg, why] of cases) {
      const a = await answer(cfg, ctx);
      assert.equal(a?.status, "refused", JSON.stringify(cfg));
      assert.match(a!.note!, /^Nothing written: knowledge_add_page adds a page, a Concept under a Concept by PARENT_OF, and /);
      assert.match(a!.note!, why);
      assert.match(a!.note!, /Other nodes and links go in through a workflow's graph\/\* steps\.$/);
      assert.deepEqual(await addPage.run(addPage.input.parse(cfg), ctx), a, "run answers the same, ungated");
    }
  });
});
