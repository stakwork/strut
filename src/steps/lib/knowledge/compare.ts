import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { noteEvalJob, requireKnowledge, sealedCaller } from "./_shared.js";

export default defineStep({
  type: "knowledge/compare",
  effect: "read",
  description:
    "Main (or `against`, another branch) against a BRANCH over the same claims (plans/concept-evals.md item d; Contract §3): did the candidate — its pages, its params — do better on the measure? " +
    "For one Concept (`concept`), a tree (`tree`: its root's exact name, the root and every Concept under it on main), a `workflow`'s or a `step`'s claims, or every Concept that carries claims. `main` in the answer is the side read against: " +
    "{ branch, scope, claims: [{ concept, id, text, changed, main, branch, outcome, p, shareDelta }], totals, cases, suite }. Each side carries `{ version, status, supports, refutes, count: { passed, judged, low }, works }`. " +
    "`outcome` is `better` or `worse` only when two-sided Fisher exact `p < 0.05`. `cases` and `suite` report per-TestCase `mean_pass_rate` and suite-level `main_pass_rate`, `branch_pass_rate`, `delta`, and `p` over runs.",
  input: z.object({
    branch: z.string().describe("The Concept branch, by name (GET /branches lists them)."),
    against: z.string().optional().describe("Another branch to read it against; main when absent."),
    concept: z.string().optional().describe("One Concept, by its exact name."),
    workflow: z.string().optional().describe("A workflow's claims (what a run of it does), by its name."),
    step: z.string().optional().describe("A step's claims, by its type."),
    tree: z.string().optional().describe("A tree, by its root's exact name."),
    scope: z.enum(["node", "tree"]).optional().describe("Version scope: \"node\" (each Concept's own; the default) or \"tree\" (the whole subtree's, which trials record: an eval's measure)."),
    works: z.number().int().min(1).max(50).optional().describe("The most works listed on each side of a claim (default 10)."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/compare is refused inside a trial");
    await noteEvalJob(ctx);
    const knowledge = requireKnowledge(ctx, "knowledge/compare");
    if (!knowledge.compare) throw new Error("knowledge/compare: this server's Knowledge door has no compare read");
    return knowledge.compare({
      branch: cfg.branch,
      ...(cfg.against ? { against: cfg.against } : {}),
      ...(cfg.concept ? { concept: cfg.concept } : {}),
      ...(cfg.workflow ? { workflow: cfg.workflow } : {}),
      ...(cfg.step ? { step: cfg.step } : {}),
      ...(cfg.tree ? { tree: cfg.tree } : {}),
      ...(cfg.scope ? { scope: cfg.scope } : {}),
      ...(cfg.works ? { works: cfg.works } : {}),
      ...(sealedCaller(ctx) ? { includeSealed: true } : {}),
    });
  },
});
