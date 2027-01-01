import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { TrialView } from "../../../trials.js";
import { noteEvalJob, requireTrials, sealedCaller } from "./_shared.js";

/** Text on one line, cut to fit a brief. */
const line = (s: string): string => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > 160 ? `${one.slice(0, 159)}…` : one;
};

/** A trial in brief: what a job decides its next step by, and never longer
 *  than the turn that carries it (`ANSWER_MAX`, src/follow-ups.ts), however
 *  many cases it ran. Made of the view its reader may see, so a hidden task
 *  is in the counts alone. */
function briefOf(v: TrialView) {
  const sum = (of: (a: TrialView["arms"][number]) => number) => v.arms.reduce((n, a) => n + of(a), 0);
  const whys = new Map<string, number>();
  for (const { why } of v.left) if (why) whys.set(line(why), (whys.get(line(why)) ?? 0) + 1);
  return {
    trial: v.id,
    status: v.status,
    ...(v.stopped ? { stopped: v.stopped } : {}),
    ...(v.claim ? { claim: v.claim } : {}),
    ...(v.package ? { package: v.package } : {}),
    n: v.n,
    cases: v.cases.length,
    ...(v.budget ? { budget: v.budget } : {}),
    arms: v.arms,
    failed: {
      count: sum((a) => a.judged - a.passed),
      first: v.failed.slice(0, 5).map((f) => ({ arm: f.arm, case: f.case, workflow: f.workflow, run: f.run, why: line(f.error ?? f.said.map((s) => s.content).join("; ")) })),
    },
    noVerdict: {
      count: sum((a) => a.samples - a.judged - a.left),
      why: [...whys].sort(([, a], [, b]) => b - a).slice(0, 3).map(([why, samples]) => ({ why, samples })),
    },
    more: "knowledge/trials { trial } lists every case and sample; knowledge/sample { workflow, run } opens one",
  };
}

/**
 * The kept TRIALS (src/trials.ts `TrialRecord`): one by its id — each arm's
 * verdicts, time and cost, each arm against the first, each case by arm,
 * the samples that failed and those left out — or, with none, the newest and
 * the task sets installed here. A sealed claim's sentence, and all but the
 * counts of a hidden task, only for who may read them. `settled` once
 * nothing more of it will come: what a job that started one waits for.
 */
export default defineStep({
  type: "knowledge/trials",
  effect: "read",
  description:
    "A trial's result by id: per arm, samples passed of judged (every check held; a crash fails), lost to the provider or sandbox (left out), time and cost, and against the first arm (Fisher p; better or worse only at p < 0.05); each case by arm (`sealed`: a hidden task, its counts alone); `failed`: each sample that failed, its run's error and what the checks said (knowledge/sample opens it); `left`: each with no verdict, and why; `settled` once it ended, `status` done, or stopped before all ran (`stopped`: by whom). " +
    "No id: the newest trials, and the task sets here.",
  input: z.object({
    trial: z.string().optional().describe("The trial's id; absent: the list."),
    brief: z.boolean().optional().describe("Its arms, first failures and counts alone."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (ctx?.trial) throw new Error("knowledge/trials is refused inside a trial");
    // A job that reads verdicts works on evals, as knowledge/checks says.
    await noteEvalJob(ctx);
    const trials = requireTrials(ctx, "knowledge/trials");
    if (cfg.trial) {
      const view = await trials.record(cfg.trial, sealedCaller(ctx) ? { includeSealed: true } : {});
      // Settled either way: there is nothing to wait for.
      if (!view) return { settled: true, error: `no trial "${cfg.trial}" here` };
      return { settled: view.status !== "running", ...(cfg.brief ? briefOf(view) : view) };
    }
    const branches = (ctx.services as { branches?: { list(): Promise<Array<{ name: string }>> } } | undefined)?.branches;
    return {
      trials: await trials.records(),
      sets: await trials.taskSets(),
      ...(branches ? { branches: (await branches.list().catch(() => [])).map((b) => b.name).filter((n) => !n.startsWith("test-")) } : {}),
    };
  },
});
