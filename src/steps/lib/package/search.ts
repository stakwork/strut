import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

/**
 * Packages someone already built (plans/marketplace.md §7, §8): the indexes
 * this strut follows and what its peers have installed, over
 * `ctx.services.packages` (src/packages/indexes.ts). Reads only — installing
 * is a person's yes: package/install proposes one (a card they approve), or
 * they install by name from the Publish dialog's Packages tab. package/get reads a hit's
 * whole page, package/concepts the Concept tree.
 */
export default defineStep({
  type: "package/search",
  effect: "read",
  description:
    "Search published packages (workflows, steps, apps, Concepts) before writing an integration yourself. Every word of `query` must match a name, description or publisher. " +
    "Each hit says what it holds and can do; `peers` lists what linked servers keep (package/follow takes one). package/get reads a whole page. " +
    "Installing is a person's decision, never yours: propose it with package/install if you have that tool, else give the person its name (publisher/name) to install.",
  input: z.object({
    query: z.string().describe("words to match; empty lists everything"),
    limit: z.number().int().min(1).max(200).default(30),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const cap = ctx.services?.packages;
    if (!cap) throw new Error("package/search needs strut's package indexes (ctx.services.packages); the standard strut server provides them.");
    // The linked struts as the person reaches them (their own link, else the box's).
    const actor = ctx.principal ?? ctx.actor;
    return cap.search(cfg.query, { limit: cfg.limit, ...(actor ? { actor } : {}) });
  },
});
