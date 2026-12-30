import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

/**
 * The store's CONCEPT TREE (plans/marketplace.md §7, the store front): the
 * Concept pages the listed packages carry, folded across every package by
 * the index (`GET /index/concepts[/:name]`), read through
 * `ctx.services.packages.concepts` / `.concept` (src/packages/indexes.ts).
 * One step for the two reads: the tree (or a search of it), or one page.
 */
export default defineStep({
  type: "package/concepts",
  effect: "read",
  description:
    "Browse the Concept tree of the package store: the Concepts packages carry, across every followed index. " +
    "With no `name`, search entries by `query`; with `name`, read that Concept's docs, children and parents. Use it to find which package teaches a subject. " +
    "Installing is a person's decision, never yours: propose it with package/install if you have that tool, else give the person its name (publisher/name) to install.",
  input: z.object({
    query: z.string().optional().describe("words to match in a name or description; empty for the whole tree"),
    name: z.string().optional().describe("a Concept's exact name"),
    index: z.string().optional().describe("only this followed index (its id)"),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const cap = ctx.services?.packages;
    if (!cap?.concepts || !cap.concept) throw new Error("package/concepts needs strut's package indexes (ctx.services.packages); the standard strut server provides them.");
    const opts = cfg.index ? { index: cfg.index } : {};
    if (cfg.name) {
      const page = await cap.concept(cfg.name, opts);
      return page ?? { error: `concept_not_found: no listed package carries a Concept named "${cfg.name}"` };
    }
    return cap.concepts(cfg.query ?? "", opts);
  },
});
