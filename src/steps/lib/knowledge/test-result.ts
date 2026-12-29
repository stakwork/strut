import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { Sample } from "../../../trials.js";
import { noteEvalJob, requireTrials, sealedCaller } from "./_shared.js";

/** How often a check held on one side of a test: its verdicts, and what
 *  those runs cost; with `detail`, each run's verdict and the judge's line. */
const tally = (samples: Sample[] = [], detail = false) => ({
  held: samples.filter((s) => s.supports).length,
  of: samples.length,
  costUsd: Math.round(samples.reduce((n, s) => n + (s.cost ?? 0), 0) * 100) / 100,
  ...(detail ? { runs: samples.map((s) => ({ run: s.run, held: s.supports, ...(s.content ? { reason: s.content } : {}), ...(s.cost !== undefined ? { costUsd: s.cost } : {}) })) } : {}),
});

export default defineStep({
  type: "knowledge/test-result",
  effect: "read",
  description:
    "One TEST's result (knowledge/test), by the Concept it is on and its id: { settled, test, concept, inUse? (the wording tried is the page now), running?, checks: [{ claim, text, before: { held, of, costUsd }, after: { held, of, costUsd } }], errors?, problem? }. " +
    "For each check on the page, how often it held without the change (`before`) and with it (`after`), out of how many judged runs, and what those runs cost. `settled` once none of the test's runs is still going. " +
    "`detail: true` adds each side's `runs` ([{ run, held, reason?, costUsd? }], the judge's line) and `wording: { before, after }`, the page's two texts. " +
    "{ settled: true, error } when there is no such Concept or test.",
  input: z.object({
    concept: z.string().describe("The Concept the test is on, by its exact name (knowledge/test answers it as `batch.concept`)."),
    test: z.string().describe("The test's id (knowledge/test answers it as `test`)."),
    detail: z.boolean().optional().describe("Each run's verdict and the judge's line, and the two wordings: what a card draws."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/test-result is refused inside a trial");
    // A job that reads a test's verdicts works on evals, as knowledge/checks says.
    await noteEvalJob(ctx);
    const view = await requireTrials(ctx, "knowledge/test-result").checks(cfg.concept, sealedCaller(ctx) ? { includeSealed: true } : {});
    // Settled either way: there is nothing to wait for.
    if (!view) return { settled: true, error: `no Concept named "${cfg.concept}": names are exact` };
    const test = view.tests.find((t) => t.id === cfg.test);
    if (!test) return { settled: true, error: `no test "${cfg.test}" on "${cfg.concept}"` };
    const running = view.running.filter((b) => b.test === cfg.test);
    const errors = running.flatMap((b) => b.errors);
    const detail = cfg.detail === true;
    // The wording tried is `change` until the test is used, then `page`.
    const [before, after] = test.tried === "page" ? [test.change, test.page] : [test.page, test.change];
    return {
      settled: running.length === 0,
      test: test.id,
      concept: view.concept,
      // The wording tried is the page now (a test of changes already made, or one used): nothing to take.
      ...(test.tried === "page" && test.live ? { inUse: true } : {}),
      ...(running.length ? { running: { done: running.reduce((n, b) => n + b.done, 0), total: running.reduce((n, b) => n + b.total, 0) } } : {}),
      // A tree's test: every rule under its root that judged it.
      checks: (test.claims ?? view.checks).map((c) => ({ claim: c.id, text: c.text, before: tally(before.samples[c.id], detail), after: tally(after.samples[c.id], detail) })),
      ...(detail ? { wording: { before: before.docs, after: after.docs } } : {}),
      ...(errors.length ? { errors } : {}),
      ...(view.problem ? { problem: view.problem } : {}),
    };
  },
});
