import { z } from "zod";
import { defineStep, isFirstParty, type StepContext } from "../../../core.js";
import { appScoped } from "../../../session-store.js";
import { requireJobCancel } from "./_shared.js";

/**
 * Stop a running (or waiting) JOB (`job/cancel`): the job's live top-level
 * run, else its newest turn where it is parked, cancelled as `run/cancel`
 * cancels a run (`controlLiveRun`), and the trials and tests it started
 * (`trials.stop`), which go on while no run of it is in flight; it gets no
 * turn about those. Cooperative by default; `force: true` also abandons a
 * step body that never returns. Refused for the caller's own job and for a
 * run another person launched.
 */
export default defineStep({
  type: "job/cancel",
  effect: "write",
  description:
    "Stop a JOB that is currently running (or waiting). " +
    "Cancellation is cooperative: the job stops at its next step boundary (aborting an in-flight model call or shell command) and finalizes as cancelled, along with any child runs it launched and any trial or test it started. " +
    "Set force: true if a job stays cancelling because a step is stuck and never returns. " +
    "Refused for your own job, for a job someone else started, or when nothing of the job is running.",
  input: z.object({
    job: z.string().min(1).describe("The job id, from job/start, job/continue or job/list."),
    force: z
      .boolean()
      .optional()
      .describe("Also abandon any step still executing — for a job stuck cancelling because a step never returns. The step's code is not killed. Default false."),
  }),
  output: z.object({
    ok: z.literal(true),
    job: z.string(),
    workflow: z.string(),
    runId: z.string(),
    state: z.string(),
    held: z.literal(true).optional().describe("In a TRIAL only: nothing was cancelled."),
  }),
  async run(cfg, ctx: StepContext) {
    const cancel = requireJobCancel(ctx.services);
    // A turn an APP launched cancels only the app's jobs (plans/apps.md §12);
    // a first-party app's, its person's own (plans/jamie-app.md §3).
    const job = ctx.app && !isFirstParty(ctx.app) ? appScoped(ctx.app.name, cfg.job) : cfg.job;
    if (ctx.job && ctx.job === job) {
      throw new Error(`Cannot cancel your own job "${job}" — end your turn instead`);
    }
    if (ctx.trial) {
      return { ok: true as const, job, workflow: "job", runId: "", state: "cancelled", held: true as const };
    }
    const r = await cancel({ job, ...(cfg.force ? { force: true } : {}), ...(ctx.actor ? { actor: ctx.actor } : {}) });
    if (!r.ok) throw new Error(r.error);
    return r;
  },
});
