import { z } from "zod";
import { defineStep, isFirstParty, type StepContext } from "../../../core.js";
import type { JobsCapability } from "../../../jobs.js";
import { appScoped } from "../../../session-store.js";
import { attachmentsField, handedOn, launchOnce, launchOutput, requireJobLaunch } from "./_shared.js";

/**
 * The next message of an existing JOB (the orchestrator's `continue_job`):
 * launches the job's workflow DETACHED under that job — its directory, its
 * thread — and returns at once, like `job/start`. WHICH workflow is the
 * record's, not the caller's: the launcher follows the job's newest turn
 * (`turnOf`, jobs.ts — a builder job stays a builder job, and one on a peer
 * carries that turn's `input.peer` along), so the caller names only the
 * job. The job's `kind` comes along the same way, unless the caller names
 * another (a plan the person approved, now a Code Change), and so does the
 * coding agent its turns run on over ACP (`CARRIED_INPUTS`, jobs.ts), which
 * a caller never names: the model would be choosing a command line strut
 * runs. A builder job takes no kind, so code met after a build began is a
 * new job. Refused
 * (`job_busy:`) while a run of the job is in flight, and for a job not on
 * file.
 */
export default defineStep({
  type: "job/continue",
  description:
    "Send an existing JOB its next message — the answer to its question, a change, \"go on\" — and return at once: { job, runId, callback, workflow }. " +
    "It continues in the job's own directory and thread, remembering its earlier turns, with the same hands it had (a builder job goes on building, where it builds); this call does not wait for it, and its result reaches the person when it ends. " +
    "Refused while the job is still working (job_busy: its result is on the way). The `job` id is the one job/start returned, or one job/list finds.",
  input: z.object({
    job: z.string().min(1).describe("The job id, from job/start or job/list."),
    prompt: z.string().min(1).describe("The message for the job. It does not see this conversation: include what it needs."),
    session: z.string().optional().describe("Another of the job's threads to continue (job/get lists them). Defaults to the job's own."),
    kind: z
      .string()
      .optional()
      .describe("Only when the work has become another kind (a plan the person approved, now a code change): its name in the list of the kinds of work a job does here. Left out, the job keeps the kind it has. Refused on a job that builds a workflow or an app: code in a repository is a new job (job/start)."),
    attachments: attachmentsField,
  }),
  output: launchOutput,
  async run(cfg, ctx: StepContext) {
    const launch = requireJobLaunch(ctx.services);
    // A turn an APP launched continues only the app's jobs (plans/apps.md
    // §12); a first-party app's, its person's own (plans/jamie-app.md §3).
    const job = ctx.app && !isFirstParty(ctx.app) ? appScoped(ctx.app.name, cfg.job) : cfg.job;
    const index = (ctx.services as { jobs?: JobsCapability } | undefined)?.jobs;
    if (index?.get && !(await index.get(job, { threads: false }))) throw new Error(`No job "${job}"`);
    const attachments = await handedOn(ctx, cfg.attachments);
    return launchOnce(
      ctx,
      launch,
      {
        job,
        input: { prompt: cfg.prompt, ...(cfg.session ? { session: cfg.session } : {}), ...(cfg.kind ? { kind: cfg.kind } : {}) },
        ...(attachments ? { attachments } : {}),
      },
      job,
    );
  },
});
