import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

export default defineStep({
  type: "meta/run-workflow",
  description:
    "Run a published workflow and wait for its result: { runId, status, output?, error? }. It is a run of its own; read it with meta/get-run. Started from a job's run, it is on the same job and shares its directory.",
  input: z.object({
    name: z.string().describe("Workflow name"),
    input: z
      .any()
      .optional()
      .describe("Input as a JSON object, not a string; {} if none"),
    params: z
      .record(z.string(), z.any())
      .optional()
      .describe("Overrides for the workflow's params, merged over its defaults"),
    version: z.string().optional().describe("Version label; default the active one"),
    branch: z
      .string()
      .optional()
      .describe("Concept branch to run it on. Only from a run on main: a run on a branch keeps its children on it."),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    // parentRunId links the child run's controller under this run's — so
    // cancelling/pausing this run reaches the children it launched
    // (RUN_CONTROL_SPEC §2.2 tree linkage).
    // A bare name from a workflow in a package is the package's own first
    // (src/package-lookup.ts).
    const name = ctx.resolveWorkflow ? await ctx.resolveWorkflow(cfg.name) : cfg.name;
    if (ctx.branch && cfg.branch && cfg.branch !== ctx.branch) {
      throw new Error(`branch_fixed: this run is on Concept branch "${ctx.branch}", and so is every run it starts — it cannot start one on "${cfg.branch}"`);
    }
    return requireAuthoring(ctx.services).runWorkflow(name, cfg.input, cfg.params, cfg.version, {
      parentRunId: ctx.runId,
      // Billed like the run that launched it (the principal rule, §2).
      ...(ctx.actor ? { actor: ctx.actor } : {}),
      ...(ctx.principal ? { principal: ctx.principal } : {}),
      // Under the same job (plans/jobs.md §4): the child's `{{ $job }}` and
      // `job/dir` are this run's, and it shares the directory this run holds.
      ...(ctx.job ? { job: ctx.job } : {}),
      // Spending the same job's budget (src/jobs.ts `budgetUsd`).
      ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
      // Its agents reach the same caller (`ctx.mcp`), as this run's do.
      ...(ctx.mcp?.length ? { mcp: ctx.mcp } : {}),
      // On this run's Concept branch, or (from main) the one named; a run on
      // a branch naming another is refused (src/branches.ts).
      ...((cfg.branch ?? ctx.branch) ? { branch: (cfg.branch ?? ctx.branch)! } : {}),
    });
  },
});
