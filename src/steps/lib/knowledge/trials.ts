import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { noteEvalJob, requireTrials, sealedCaller } from "./_shared.js";

/**
 * The kept TRIALS (src/trials.ts `TrialRecord`): one by its id — each arm's
 * verdicts, time and cost, each arm against the first, each case by arm,
 * the samples that failed and those left out — or, with none, the newest and
 * the task sets installed here. A sealed claim's sentence, and all but the
 * counts of a hidden task, only for who may read them.
 */
export default defineStep({
  type: "knowledge/trials",
  effect: "read",
  description:
    "A trial's result by id: per arm, samples passed of judged (every check held; a crash fails), lost to the provider or sandbox (left out), time and cost, and against the first arm (Fisher p; better or worse only at p < 0.05); each case by arm (`sealed`: a hidden task, its counts alone); `failed`: each sample that failed, its run's error and what the checks said (knowledge/sample opens it); `left`: each with no verdict, and why; `status` done once all ended. " +
    "No id: the newest trials, and the task sets here.",
  input: z.object({
    trial: z.string().optional().describe("The trial's id; absent: the list."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/trials is refused inside a trial");
    // A job that reads verdicts works on evals, as knowledge/checks says.
    await noteEvalJob(ctx);
    const trials = requireTrials(ctx, "knowledge/trials");
    if (cfg.trial) return (await trials.record(cfg.trial, sealedCaller(ctx) ? { includeSealed: true } : {})) ?? { error: `no trial "${cfg.trial}" here` };
    const branches = (ctx.services as { branches?: { list(): Promise<Array<{ name: string }>> } } | undefined)?.branches;
    return {
      trials: await trials.records(),
      sets: await trials.taskSets(),
      ...(branches ? { branches: (await branches.list().catch(() => [])).map((b) => b.name).filter((n) => !n.startsWith("test-")) } : {}),
    };
  },
});
