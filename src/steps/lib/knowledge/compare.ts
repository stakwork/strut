import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { requireIncludeSealed, requireKnowledge } from "./_shared.js";

export default defineStep({
  type: "knowledge/compare",
  effect: "read",
  description:
    "Main against a Concept BRANCH over the same claims (plans/concept-evals.md item d; Contract §3): did the candidate tree do better on the measure? " +
    "For one Concept (`concept`), a tree (`tree`: its root's exact name, the root and every Concept under it on main; defaults to `scope: \"tree\"`) or every Concept that carries claims: " +
    "{ branch, scope, claims: [{ concept, id, text, changed, main, branch, outcome, p, shareDelta }], totals, cases, suite }. Each side carries `{ version, status, supports, refutes, count: { passed, judged, low }, works }`. " +
    "`outcome` is `better` or `worse` only when one-sided Fisher exact `p < 0.05`. `cases` and `suite` report per-TestCase `mean_pass_rate` and suite-level `main_pass_rate`, `branch_pass_rate`, `delta`, and pooled `p`.",
  input: z.object({
    branch: z.string().describe("The Concept branch, by name (GET /branches lists them)."),
    concept: z.string().optional().describe("One Concept, by its exact name."),
    tree: z.string().optional().describe("A tree, by its root's exact name (defaults to scope: \"tree\")."),
    scope: z.enum(["node", "tree"]).optional().describe("Version scope: \"node\" (single Concept) or \"tree\" (whole subtree; default when `tree` is set)."),
    works: z.number().int().min(1).max(50).optional().describe("The most works listed on each side of a claim (default 10)."),
    includeSealed: z.boolean().optional().describe("Include sealed Claims (admin app screens or budgeted jobs outside a trial only)."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (cfg.includeSealed) requireIncludeSealed(ctx, "knowledge/compare");
    if (ctx?.trial) throw new Error("knowledge/compare is refused inside a trial");
    const knowledge = requireKnowledge(ctx, "knowledge/compare");
    if (!knowledge.compare) throw new Error("knowledge/compare: this server's Knowledge door has no compare read");
    return knowledge.compare({
      branch: cfg.branch,
      ...(cfg.concept ? { concept: cfg.concept } : {}),
      ...(cfg.tree ? { tree: cfg.tree } : {}),
      ...(cfg.scope ? { scope: cfg.scope } : {}),
      ...(cfg.works ? { works: cfg.works } : {}),
      ...(cfg.includeSealed ? { includeSealed: true } : {}),
    });
  },
});
