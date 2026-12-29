import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { noteEvalJob, requireTrials, sealedCaller } from "./_shared.js";

export default defineStep({
  type: "knowledge/checks",
  effect: "read",
  description:
    "One Concept's CHECKS and TESTS (plans/claim-trials.md), by its exact name: { concept, ref_id, version, treeVersion?, byTree?, docs, fromGit?, checks, tests, running }. " +
    "`checks`: each claim on the page with the cases that test it and its verdicts on the page's wording now — [{ id, text, speaker?, cases: [{ id, workflow, input, cut?, pages? }] (`pages`: the pages the case read, its past job's and its runs'; a test of a change runs it only when it read a changed page), samples: [{ run, workflow?, supports, content?, at?, case?, trial? }] }]; `byTree` when the page has pages under it, whose verdicts are then on them as they are now too (an edit to one starts a fresh count). " +
    "`tests`: each change tried against the page, newest first — { id, at, page: { version, docs, samples }, change: { version, docs, samples }, live }: two wordings, each with every claim's verdicts on it (`samples`, by claim id); `live` when one of the two is the page now. " +
    "`running`: the samples started and not yet judged — [{ id, test?, claim?, total, done, errors }]; `problem`: what the last run left with no verdict, in a line. `docs` is the page's whole text; `fromGit` says the page's text comes from git and whether a change to it can be written here. " +
    "A string when there is no Concept of that name.",
  input: z.object({
    concept: z.string().describe('The Concept\'s exact name, e.g. "Orchestrator".'),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/checks is refused inside a trial");
    await noteEvalJob(ctx);
    return (await requireTrials(ctx, "knowledge/checks").checks(cfg.concept, sealedCaller(ctx) ? { includeSealed: true } : {})) ?? `no Concept named "${cfg.concept}": names are exact`;
  },
});
