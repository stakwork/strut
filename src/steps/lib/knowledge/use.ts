import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { isAdminPage, proposerOf, requireAdminPage, requireTrials } from "./_shared.js";

/**
 * Apply a test's other side onto main (plans/claim-trials.md §5; Contract §2):
 * what a person does when the change did better. For a multi-Concept test,
 * the graph's Concepts change in one transaction (all or none), and a Concept
 * from git becomes a proposal into its checkout (the call refused before any
 * write when one has no writable checkout). Restricted to an admin's Knowledge screen
 * or an accepted admin proposal (`ctx.proposal`); never called directly by a
 * job or inside a trial.
 */
export default defineStep({
  type: "knowledge/use",
  effect: "write",
  approver: "admin",
  description:
    "Apply a test's other wording (or all multi-Concept changes) onto main (knowledge/test made the test). Ordinary Concepts land at once: { ok, landed }. Concepts whose text comes from git become proposals into their writable checkouts ({ ok, proposed }), or the whole call is refused before any write where any git-sourced Concept lacks one. " +
    "Only strut's own admin page or an accepted admin proposal may call it.",
  input: z.object({ test: z.string().describe("The test, by id.") }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/use is refused inside a trial");
    if (!isAdminPage(ctx) && !ctx?.proposal) requireAdminPage(ctx, "knowledge/use");
    const r = await requireTrials(ctx, "knowledge/use").use({ test: cfg.test, ...(ctx.actor ? { by: ctx.actor } : {}), proposer: proposerOf(ctx) });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
