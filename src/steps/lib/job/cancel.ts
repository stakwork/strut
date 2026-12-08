import { z } from "zod";
import { defineStep, isFirstParty, type StepContext } from "../../../core.js";
import { appScoped } from "../../../session-store.js";
import { requireJobCancel } from "./_shared.js";

/**
 * Stop a running (or waiting) JOB (`job/cancel`): finds the job's live
 * top-level run (or parked waiting run) and cancels it through strut's
 * existing run-control machinery (`controlLiveRun`). Cooperative by default
 * (aborts in-flight model calls and kills shell subprocesses); `force: true`
 * also abandons a step body that never returns. Refused for the caller's own
 * job, for a sealed workflow, or for a run billed to someone else.
 */
export default defineStep({
  type: "job/cancel",
  effect: "write",
  description:
    "Stop a JOB that is currently running (or waiting) — when the person asks to cancel it, or when the wrong run was started. " +
    "Cancellation is cooperative: the job stops at its next step boundary (aborting an in-flight model call or shell command) and finalizes as cancelled, along with any child runs it launched. " +
    "Set force: true if a job stays cancelling because a step is stuck and never returns. " +
    "Refused for your own job, for a job billed to someone else, or when the job has no run in flight.",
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
    const r = await cancel({
      job,
      ...(cfg.force ? { force: true } : {}),
      ...(ctx.actor ? { actor: ctx.actor } : {}),
      ...(ctx.principal ? { principal: ctx.principal } : {}),
    });
    if (!r.ok) throw new Error(r.error);
    return r;
  },
});
