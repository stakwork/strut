import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { requireAdminOrBudget, requireTrials } from "./_shared.js";

/**
 * BUILD A DATASET from a kept trial that recorded its model calls
 * (`knowledge/trial { record: true }`; src/datasets.ts): each loop of the
 * work of every sample whose checks all passed, as one conversation in the
 * OpenAI chat format, every assistant message marked trained or not. What
 * came before a case's person's last message is never trained, whole
 * samples are held out, secrets are masked. The file is the trial's
 * (`GET /trials/:id/dataset`); this answers what it holds.
 */
export default defineStep({
  type: "knowledge/dataset",
  effect: "write",
  description:
    "Build a training dataset from a trial that recorded its calls (knowledge/trial with record): every sample whose checks all passed, one conversation a line, only what followed a person's last message trained, `holdOut` whole samples held out, secrets masked. " +
    "Returns what it holds; GET /trials/:id/dataset downloads it. Admin page, or a job with a budget.",
  input: z.object({
    trial: z.string().describe("The trial's id."),
    arms: z.array(z.string()).optional().describe('Only these arms (a branch or "main"); absent: all.'),
    cases: z.array(z.string()).optional().describe("Only these cases, by id; absent: all."),
    holdOut: z.number().int().min(0).default(0).describe("Whole samples to hold out, marked split: test."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    await requireAdminOrBudget(ctx, "knowledge/dataset");
    const r = await requireTrials(ctx, "knowledge/dataset").dataset(cfg.trial, {
      ...(cfg.arms?.length ? { arms: cfg.arms } : {}),
      ...(cfg.cases?.length ? { cases: cfg.cases } : {}),
      holdOut: cfg.holdOut,
      ...(ctx.actor ? { by: ctx.actor } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    return r.dataset;
  },
});
