import { z } from "zod";
import type { StrutCapabilities } from "../../../capabilities.js";
import { defineStep, type StepContext } from "../../../core.js";
import { CONCEPT_TYPE } from "../../../graph/seed-types.js";
import deleteNode from "../graph/delete-node.js";
import { graphCtx, namesOf } from "../graph/_shared.js";
import { requireTree } from "./_shared.js";

type Cfg = Parameters<typeof deleteNode.run>[0];

/** Why this page may not go, or undefined. */
async function refusal(cfg: Pick<Cfg, "ref_id">, ctx: StepContext<StrutCapabilities>): Promise<Record<string, unknown> | undefined> {
  const no = (why: string) => ({ status: "refused", note: `Nothing deleted: ${why}` });
  const b = await graphCtx(ctx);
  const node = await b.reader.getNode(cfg.ref_id).catch(() => null);
  if (node?.node_type !== CONCEPT_TYPE) return no(node ? `${node.name ?? cfg.ref_id} is a ${node.node_type}, and only a Concept is deleted here.` : `no Concept has the ref_id ${cfg.ref_id}.`);
  const name = node.name ?? cfg.ref_id;
  const source = ctx.branch ? null : await ctx.services.conceptSources?.fromGitByRef(cfg.ref_id);
  if (source) return no(`the text of ${name} comes from git (${source.set}${source.file}), and it is put back on every start.`);
  const { edges } = await b.reader.neighbors(cfg.ref_id, { node_types: [CONCEPT_TYPE], edge_types: ["PARENT_OF"] });
  if (edges.some((e) => e.source === cfg.ref_id)) return no(`${name} has Concepts under it, which would be cut loose. Deal with those first.`);
  if (!edges.length) return no(`${name} is a root, not a Concept of a tree.`);
  return undefined;
}

/**
 * The way to take a page OUT of the Concept tree, for what tends it (the
 * dream): one leaf, by its ref_id. `graph/delete-node` deletes any node, and
 * an agent whose material is what people wrote is not handed that. Refused
 * for anything but a Concept, a page from git (it comes back), a root, and a
 * page with others under it. What it said stays in the history.
 */
export default defineStep({
  type: "knowledge/delete-page",
  effect: "write",
  sealed: true,
  description:
    "Take ONE Concept out of the tree, by its ref_id (as knowledge_page gave it): one nothing uses, or one whose text now stands on another Concept. Write what is still true on the Concept that keeps it first; the claims on this one go with it. " +
    "Refused for a Concept with Concepts under it, a root, one whose text comes from git, and anything that is not a Concept. Its text stays in the history.",
  input: z.object({
    ref_id: z.string().describe("The Concept's ref_id."),
    reason: z.string().optional().describe("Why, in a few words: kept on the deleted Concept."),
  }),
  output: z.any(),
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    const card = await deleteNode.describe?.(cfg as Cfg, ctx);
    const name = (await namesOf(ctx, [cfg.ref_id])).get(cfg.ref_id) ?? cfg.ref_id;
    return { ...card, title: `Delete Concept: ${name}`, ...(cfg.reason ? { summary: cfg.reason } : {}) };
  },
  async answerGated(cfg, ctx: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/delete-page");
    return refusal(cfg, ctx);
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    requireTree(ctx, "knowledge/delete-page");
    return (await refusal(cfg, ctx)) ?? deleteNode.run(cfg as Cfg, ctx);
  },
});
