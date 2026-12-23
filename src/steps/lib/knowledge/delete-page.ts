import { z } from "zod";
import type { StrutCapabilities } from "../../../capabilities.js";
import { defineStep, withAccessedNodes, type StepContext } from "../../../core.js";
import { CONCEPT_TYPE } from "../../../graph/seed-types.js";
import { describeNodes, errText, graphCtx, namesOf } from "../graph/_shared.js";
import { requireTree } from "./_shared.js";
import { takeRefused, tendedRoot } from "./_tree.js";

/** Why this Concept is not deleted, or undefined. */
async function refusal(cfg: { ref_id: string }, ctx: StepContext<StrutCapabilities>): Promise<Record<string, unknown> | undefined> {
  const root = await tendedRoot(ctx);
  const why = root ? await takeRefused(cfg.ref_id, root, ctx) : "only a dream deletes a Concept here, and only in the tree it tends";
  if (why) return { status: "refused", note: `Nothing deleted: ${why}.` };
  const { edges } = await (await graphCtx(ctx)).reader.neighbors(cfg.ref_id, { node_types: [CONCEPT_TYPE], edge_types: ["PARENT_OF"], direction: "forward" });
  if (!edges.length) return undefined;
  const name = (await namesOf(ctx, [cfg.ref_id])).get(cfg.ref_id) ?? cfg.ref_id;
  return { status: "refused", note: `Nothing deleted: ${name} has Concepts under it, which would be cut loose. Deal with those first.` };
}

/**
 * The way to take a page OUT of the Concept tree, for the dream that tends it
 * and nobody else: one leaf of ITS tree, by ref_id. Which tree that is, the
 * run's own log says (_tree.ts), never the call, so no words the dream reads
 * can point it elsewhere.
 *
 * A person can undo it on either engine. The delete hides the page and keeps
 * its edges (`graph/delete-node` takes them on Neo4j), so adding a Concept of
 * the same name again brings back the one that was deleted: its ref_id, its
 * text where none is given, its parent, its claims and what it is about. The
 * text is in the history too, as of every change.
 */
export default defineStep({
  type: "knowledge/delete-page",
  effect: "write",
  // Sealed: the dream's alone, as the check asks again.
  sealed: true,
  description:
    "Take ONE Concept out of the tree you tend, by its ref_id (as knowledge_page gave it): one that says nothing true any more, or whose text now stands on another Concept. Write what is still true on the Concept that keeps it first; the claims on this one go with it. " +
    "Refused for the root, a Concept with Concepts under it, one outside your tree, one whose text comes from git, and anything that is not a Concept.",
  input: z.object({
    ref_id: z.string().describe("The Concept's ref_id."),
    reason: z.string().optional().describe("Why, in a few words: kept on the deleted Concept."),
  }),
  output: z.any(),
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    const name = (await namesOf(ctx, [cfg.ref_id])).get(cfg.ref_id) ?? cfg.ref_id;
    return {
      title: `Delete Concept: ${name}`,
      ...(cfg.reason ? { summary: cfg.reason } : {}),
      fields: [{ label: "Concept", value: name, kind: "ref" as const, danger: true }],
      actions: { accept: "Delete", reject: "Keep" },
    };
  },
  async answerGated(cfg, ctx: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/delete-page");
    return refusal(cfg, ctx);
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/delete-page");
    const no = await refusal(cfg, ctx);
    if (no) return no;
    try {
      const b = await graphCtx(ctx);
      const [node] = await describeNodes(b, [cfg.ref_id]); // before: a deleted node is hidden
      await b.nodes.deleteNode(cfg.ref_id, { keepEdges: true, ...(cfg.reason ? { reason: cfg.reason } : {}) });
      return withAccessedNodes({ status: "Success", ref_id: cfg.ref_id, name: node?.name ?? "" }, node ? [node] : []);
    } catch (e) {
      return errText("knowledge/delete-page", e);
    }
  },
});
