import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { TRIAL_N_MAX } from "../../../trials.js";
import { requireAdminOrBudgetedJob, requireTrials } from "./_shared.js";

const conceptChangeSchema = z.object({
  concept: z.string().min(1).describe("The Concept, by its exact name."),
  docs: z.string().nullable().describe("New whole text for the Concept, or null to remove it on the branch."),
  description: z.string().optional().describe("Optional one-line description (for a new Concept or updating an existing one)."),
  parent: z.string().optional().describe("Parent Concept name (required when adding a new Concept)."),
});

/**
 * TEST a change to one Concept or a Concept tree (plans/claim-trials.md §5;
 * Contract §2): the base Concept/tree against the changed version, run against
 * every check on it. Supports single-Concept `{ concept, docs }`, multi-Concept
 * `{ root?, changes, from? }`, or re-running an existing test `{ test }`.
 * Nothing on main changes here.
 */
export default defineStep({
  type: "knowledge/test",
  effect: "write",
  description:
    "TEST a change to one Concept or a Concept tree against its base: every check runs its cases `n` times on the changed version, and the base is topped up to as many, so the two are measured alike. " +
    "Pass `concept` + `docs` (single-Concept change), `changes` (multi-Concept edits, additions with `parent`, or removals with `docs: null`, with optional `root` and `from` chaining off an earlier test's changed side), or `test` (an existing test id, `n` more on both). " +
    "Nothing on main changes, and the test is kept with both sides and their verdicts. " +
    "Returns at once with { ok, test, batch }; the verdicts arrive as they are judged (knowledge/checks: `tests`). Only strut's own admin page or a budgeted job outside a trial may call it.",
  input: z.object({
    concept: z.string().optional().describe("Single-Concept form: the Concept by its exact name (with `docs`)."),
    docs: z.string().optional().describe("Single-Concept form: the Concept's whole text with the change made."),
    root: z.string().optional().describe("Multi-Concept form: Concept root whose claims and subtree version are measured (defaults to the first changed Concept's root)."),
    changes: z.array(conceptChangeSchema).min(1).optional().describe("Multi-Concept form: list of Concept edits, additions (with `parent`), or removals (`docs: null`)."),
    from: z.string().optional().describe("Prior test id whose changed side seeds both sides' base (chaining climbs)."),
    test: z.string().optional().describe("An existing test, by id: run it again."),
    n: z.number().int().min(1).max(TRIAL_N_MAX).default(4).describe("Samples of each case, on each side."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    requireAdminOrBudgetedJob(ctx, "knowledge/test");
    if (!cfg.test && !cfg.changes?.length && !(cfg.concept && cfg.docs !== undefined)) {
      throw new Error("knowledge/test: give concept and docs (single-Concept test), changes (multi-Concept test), or test (an existing one)");
    }
    const r = await requireTrials(ctx, "knowledge/test").test({
      ...(cfg.test
        ? { test: cfg.test }
        : cfg.changes?.length
          ? { ...(cfg.root ? { root: cfg.root } : {}), changes: cfg.changes, ...(cfg.from ? { from: cfg.from } : {}) }
          : { concept: cfg.concept!, docs: cfg.docs!, ...(cfg.from ? { from: cfg.from } : {}) }),
      n: cfg.n,
      ...(ctx.actor ? { by: ctx.actor } : {}),
      // The samples spend the asking job's budget (src/jobs.ts `budgetUsd`).
      ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
