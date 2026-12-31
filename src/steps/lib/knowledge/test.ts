import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { JobsCapability } from "../../../jobs.js";
import { requireAdminOrBudget, requireTrials, sealedCaller } from "./_shared.js";

const conceptChangeSchema = z.object({
  concept: z.string().min(1).describe("The Concept's exact name."),
  docs: z.string().nullable().describe("Its whole new text, or null to remove it."),
  description: z.string().optional().describe("Its one-line description."),
  parent: z.string().optional().describe("Parent Concept's name (required for a new Concept)."),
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
    "Test a change to one Concept or a Concept tree against its base: each check's cases run `n` times on both sides; nothing on main changes. " +
    "Give `concept` + `docs`, `changes`, `conversation` or `test`. By default each check's newest case that read a changed page runs; name `cases` to narrow this test, never to take cases off a check. " +
    "Returns at once; read verdicts with knowledge/test-result. In a job, strut sends the result as a new turn (`followUp: true`): end your turn instead of waiting. " +
    "Needs the admin page or a job with a budget.",
  input: z.object({
    concept: z.string().optional().describe("With `docs`: the Concept's exact name."),
    docs: z.string().optional().describe("With `concept`: its whole new text."),
    root: z.string().optional().describe("With `changes`: the root whose checks are measured (default: the first changed Concept's)."),
    changes: z.array(conceptChangeSchema).min(1).optional().describe("Several Concepts' edits, additions (with `parent`) or removals (`docs: null`)."),
    from: z.string().optional().describe("An earlier test id whose changed side is the base, to chain."),
    test: z.string().optional().describe("An existing test id, to run again."),
    conversation: z.string().optional().describe("A chat id: its page cards, waiting or accepted, against the pages without them."),
    cases: z.array(z.string().min(1)).min(1).max(100).optional().describe("Case ids to run in this test only (from knowledge/checks)."),
    n: z.number().int().min(1).default(4).describe("Samples per case per side (at most 20; 100 in a job with budget left)."),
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
      ...(sealedCaller(ctx) ? {} : { openOnly: true }),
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
