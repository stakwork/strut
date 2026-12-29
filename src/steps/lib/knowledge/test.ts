import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { JobsCapability } from "../../../jobs.js";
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
 *
 * In a job's turn it asks strut to FOLLOW UP (src/follow-ups.ts): strut
 * reads knowledge/test-result until the test is settled, then sends the job
 * one turn with that result, whose end reaches the job's conversation. So
 * the agent ends its turn instead of waiting, as for any long task.
 */

/** How long strut follows a test before it sends the job a turn saying it
 *  never settled: its runs go a few at a time (`STRUT_TRIAL_CONCURRENCY`, 4 by default), and each may be a whole job's turn. */
const FOLLOW_MINUTES = 720;
export default defineStep({
  type: "knowledge/test",
  effect: "write",
  description:
    "TEST a change to one Concept or a Concept tree against its base: the checks' cases run `n` times on the changed version, and the base is topped up to as many, so the two are measured alike. " +
    "The cases are each check's newest that read a changed page (a case that read none of them cannot be changed by it; one that has never run, written by hand, always runs), or the ones you name in `cases`, by id, for this test alone (knowledge/checks lists each check's cases with the pages each read): name the ones the change is about to make a test smaller, never take cases off a check. " +
    "Pass `concept` + `docs` (single-Concept change), `changes` (multi-Concept edits, additions with `parent`, or removals with `docs: null`, with optional `root` and `from` chaining off an earlier test's changed side), `conversation` (a chat's page changes: its page cards, waiting or accepted, the pages without them against the pages with them), or `test` (an existing test id, `n` more on both). " +
    "Nothing on main changes, and the test is kept with both sides and their verdicts. " +
    "Returns at once with { ok, test, batch, cases: [{ id, request }] (what runs), skipped? (cases that read no changed page) }; the verdicts arrive as they are judged (knowledge/test-result { concept: batch.concept, test }). " +
    "In a job's turn, strut sends the job a turn with that result once every run is judged (`followUp: true`): end your turn rather than wait. " +
    "Only strut's own admin page, or a run whose job has a budget, may call it.",
  input: z.object({
    concept: z.string().optional().describe("Single-Concept form: the Concept by its exact name (with `docs`)."),
    docs: z.string().optional().describe("Single-Concept form: the Concept's whole text with the change made."),
    root: z.string().optional().describe("Multi-Concept form: Concept root whose claims and subtree version are measured (defaults to the first changed Concept's root)."),
    changes: z.array(conceptChangeSchema).min(1).optional().describe("Multi-Concept form: list of Concept edits, additions (with `parent`), or removals (`docs: null`)."),
    from: z.string().optional().describe("Prior test id whose changed side seeds both sides' base (chaining climbs)."),
    test: z.string().optional().describe("An existing test, by id: run it again."),
    conversation: z.string().optional().describe("A chat's page changes, by the chat's id: its page cards, waiting or accepted, tested together — the pages without them against the pages with them."),
    cases: z.array(z.string().min(1)).min(1).max(100).optional().describe("The cases to run, by id (knowledge/checks lists each check's): this test's alone, kept for running it again. Absent: each check's newest that read a changed page."),
    n: z.number().int().min(1).default(4).describe("Samples of each case, on each side (at most 20; up to 100 on a job with budget left)."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireAdminOrBudget(ctx, "knowledge/test");
    if (!cfg.test && !cfg.conversation && !cfg.changes?.length && !(cfg.concept && cfg.docs !== undefined)) {
      throw new Error("knowledge/test: give concept and docs (single-Concept test), changes (multi-Concept test), conversation (a chat's page changes), or test (an existing one)");
    }
    const r = await requireTrials(ctx, "knowledge/test").test({
      ...(cfg.test
        ? { test: cfg.test }
        : cfg.conversation
          ? { conversation: cfg.conversation, ...(cfg.root ? { root: cfg.root } : {}) }
          : cfg.changes?.length
          ? { ...(cfg.root ? { root: cfg.root } : {}), changes: cfg.changes, ...(cfg.from ? { from: cfg.from } : {}) }
          : { concept: cfg.concept!, docs: cfg.docs!, ...(cfg.from ? { from: cfg.from } : {}) }),
      ...(cfg.cases?.length ? { cases: cfg.cases } : {}),
      n: cfg.n,
      ...(ctx.actor ? { by: ctx.actor } : {}),
      // The samples spend the asking job's budget (src/jobs.ts `budgetUsd`).
      ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    const followUp = (ctx.services as { jobs?: JobsCapability } | undefined)?.jobs?.followUp;
    if (!ctx.job || !followUp) return r;
    // The test runs either way: a follow-up strut refuses is said, not thrown.
    try {
      await followUp({
        job: ctx.job,
        runId: ctx.runId,
        id: `knowledge-test-${r.test}`,
        look: { type: "knowledge/test-result", input: { concept: r.batch.concept, test: r.test } },
        everySeconds: 60,
        limitMinutes: FOLLOW_MINUTES,
      });
      return { ...r, followUp: true };
    } catch (err) {
      return { ...r, followUp: false, note: `strut will not send this job the result (${err instanceof Error ? err.message : String(err)}): read it with knowledge/test-result` };
    }
  },
});
