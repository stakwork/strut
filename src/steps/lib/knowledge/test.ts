import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { pageChangesOfPr, parsePrRef } from "../../../concept-ref.js";
import { requireAdminOrBudget, requireTrials } from "./_shared.js";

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
    "Pass `concept` + `docs` (single-Concept change), `changes` (multi-Concept edits, additions with `parent`, or removals with `docs: null`, with optional `root` and `from` chaining off an earlier test's changed side), `pr` (a pull request whose src/concepts/ files are the change), or `test` (an existing test id, `n` more on both). " +
    "`estimate: true` starts nothing and answers what it would cost and take: each past job's case at its original's cost and time, per replay, plus two judge calls a pair, in waves of 4. " +
    "Nothing on main changes, and the test is kept with both sides and their verdicts. " +
    "Returns at once with { ok, test, batch, estimate, started }; the verdicts arrive as they are judged (knowledge/checks: `tests`). Only strut's own admin page, or a run whose job has a budget, may call it.",
  input: z.object({
    concept: z.string().optional().describe("Single-Concept form: the Concept by its exact name (with `docs`)."),
    docs: z.string().optional().describe("Single-Concept form: the Concept's whole text with the change made."),
    root: z.string().optional().describe("Multi-Concept form: Concept root whose claims and subtree version are measured (defaults to the first changed Concept's root)."),
    changes: z.array(conceptChangeSchema).min(1).optional().describe("Multi-Concept form: list of Concept edits, additions (with `parent`), or removals (`docs: null`)."),
    from: z.string().optional().describe("Prior test id whose changed side seeds both sides' base (chaining climbs)."),
    pr: z.string().optional().describe("A pull request, by URL (https://github.com/<owner>/<repo>/pull/<n>) or <owner>/<repo>#<n>: the pages its src/concepts/ files hold at its head are the change."),
    test: z.string().optional().describe("An existing test, by id: run it again."),
    estimate: z.boolean().optional().describe("true: start nothing, answer the estimate alone."),
    n: z.number().int().min(1).default(4).describe("Samples of each case, on each side (at most 20; up to 100 on a job with budget left)."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireAdminOrBudget(ctx, "knowledge/test");
    if (cfg.pr && !cfg.changes?.length) {
      const ref = parsePrRef(cfg.pr);
      if (!ref) throw new Error(`knowledge/test: "${cfg.pr}" is not a pull request on GitHub (https://github.com/<owner>/<repo>/pull/<n>, or <owner>/<repo>#<n>)`);
      const token = await (ctx as StepContext<StrutCapabilities>).services?.secrets?.get("GITHUB_TOKEN").catch(() => undefined);
      const changes = await pageChangesOfPr(ref, token ?? undefined);
      if (!changes.length) throw new Error(`knowledge/test: ${cfg.pr} changes no page (no file under src/concepts/)`);
      cfg = { ...cfg, changes };
    }
    if (!cfg.test && !cfg.changes?.length && !(cfg.concept && cfg.docs !== undefined)) {
      throw new Error("knowledge/test: give concept and docs (single-Concept test), changes (multi-Concept test), pr, or test (an existing one)");
    }
    const r = await requireTrials(ctx, "knowledge/test").test({
      ...(cfg.test
        ? { test: cfg.test }
        : cfg.changes?.length
          ? { ...(cfg.root ? { root: cfg.root } : {}), changes: cfg.changes, ...(cfg.from ? { from: cfg.from } : {}) }
          : { concept: cfg.concept!, docs: cfg.docs!, ...(cfg.from ? { from: cfg.from } : {}) }),
      n: cfg.n,
      ...(cfg.estimate ? { estimate: true } : {}),
      ...(ctx.actor ? { by: ctx.actor } : {}),
      // The samples spend the asking job's budget (src/jobs.ts `budgetUsd`).
      ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
