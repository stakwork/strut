import { z } from "zod";
import { defineStep, workflowOf } from "../../../core.js";
import { requireAuthoring } from "./_shared.js";
import { subjectSchema } from "../../../claims-schemas.js";

export default defineStep({
  type: "meta/add-evidence",
  description:
    "Record an observation about a claim on one run. From an agent or an AI-written workflow it counts as asserted, not observed; a grader in a seeded harness records observed evidence, and its content carries verdicts, never gold answers. Fills an external check's open slot on the run.",
  input: z.object({
    claim: z.string().describe("Claim id."),
    name: z.string().optional().describe("The run's workflow, or `step:<type>` for a single-step run. Optional with `job`."),
    runId: z.string(),
    job: z.string().optional().describe("For a job claim: the job id; `runId` must be one of its turns."),
    supports: z.boolean().describe("true supports the claim, false refutes it."),
    content: z.string().describe("What was observed, and how."),
    subject: subjectSchema.optional().describe("Only if the run executed several of the claim's subjects."),
    slot: z.string().optional().describe("Open slot's evidence id. Default: found from the run."),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    return requireAuthoring(ctx.services).addEvidence(
      { claim: cfg.claim, name: cfg.name, runId: cfg.runId, job: cfg.job, supports: cfg.supports, content: cfg.content, subject: cfg.subject, slot: cfg.slot },
      // Who is asking: the run's top-level workflow, and whether a model chose to.
      { workflow: workflowOf(ctx), runId: ctx.runId, agentTool: ctx.agentTool === true },
    );
  },
});
