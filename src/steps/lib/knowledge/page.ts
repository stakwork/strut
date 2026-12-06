import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { requireKnowledge } from "./_shared.js";

export default defineStep({
  type: "knowledge/page",
  effect: "read",
  description:
    "One Concept as whoever TENDS the tree reads it, by its exact name: { ref_id, name, description, docs, parents, children: [{ name, description, has_claims }], " +
    "claims: [{ id, text, status, speaker, latest }] }. `description` is the one line an agent sees BEFORE it opens the Concept, in its parent's list; `docs` is what it reads once it has. " +
    "`claims` are the sentences this Concept's readers must hold to, each with what the evidence says: supported, refuted, stale (the Concept changed since it was last checked) or unknown. " +
    "Reading a Concept this way is not opening it: work that follows a Concept opens it with graph_graph_get, and is checked against its claims. " +
    "A string when there is no Concept of that name. `text: true` adds the same Concept as one block of text, for a prompt.",
  input: z.object({
    name: z.string().describe('The Concept\'s exact name, e.g. "Personal".'),
    text: z.boolean().optional().default(false).describe("Also return the Concept as one block of text (`text`), for a workflow that puts it in a prompt."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const page = await requireKnowledge(ctx, "knowledge/page").page(cfg.name);
    if (!page) return `no Concept named "${cfg.name}": names are exact, as a parent's Concept lists them`;
    if (!cfg.text) return page;
    const { renderKnowledgePage } = await import("../../../knowledge.js");
    return { ...page, text: renderKnowledgePage(page) };
  },
});
