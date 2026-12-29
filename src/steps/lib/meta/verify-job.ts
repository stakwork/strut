import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";

/**
 * Door one of plans/job-claims.md §5: the work agent verifies the JOB —
 * the work, not the shape of its answer — mid-turn, before it reports.
 * The version is THIS run (`ctx.runId`, a turn still in flight) when the
 * job is the run's own; another job's is verified at its newest turn.
 * Sealed by namespace like every `meta/*` step, grantable to the job agent.
 */
export default defineStep({
  type: "meta/verify-job",
  description:
    "Run every check on the job's claims now, with this turn as the version, and wait; returns each claim's status and evidence. Job checks are manual by default, so this is what runs them. " +
    "Call it when you believe the work is ready, fix anything refuted or unknown (or its check), verify again, and only then answer.",
  input: z.object({
    job: z.string().optional().describe("Default: this run's job."),
    claims: z.array(z.string()).optional().describe("Claim ids. Default: all."),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const job = cfg.job ?? ctx.job;
    if (!job) throw new Error("meta/verify-job: this run was not launched under a job — pass `job`");
    return requireAuthoring(ctx.services).verifyJob(job, { ...(cfg.claims ? { claims: cfg.claims } : {}), ...(job === ctx.job ? { runId: ctx.runId } : {}) });
  },
});
