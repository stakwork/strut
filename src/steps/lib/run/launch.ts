import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { requireRuns, runInput, inFrame } from "./_shared.js";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_ATTACHMENTS_TOTAL_BYTES, MAX_IMAGE_BYTES, attachmentInputSchema, formatBytes } from "../../../ai/attachments.js";

export default defineStep({
  type: "run/launch",
  description:
    "Launch a run of a workflow DETACHED — like POST /workflows/:name/run: returns { runId } at once, never waits. Follow it with run/get { wait } or run/events. " +
    "The actor is the caller (billed as if they pressed Run); from an app the run records origin: \"app\" and the app. " +
    "`params` may narrow what the workflow's agents are granted, never widen it. `job` launches under a job (`title` names it). " +
    "`key` dedupes in flight: a run of this workflow launched under the same key and still running is returned as { runId, existing: true } instead of a second launch — a double click, a re-mounted component, a retried request all land on one run. " +
    `\`attachments\` are files for the run, as POST …/run takes them (at most ${MAX_ATTACHMENTS}, ${formatBytes(MAX_ATTACHMENT_BYTES)} each, ${formatBytes(MAX_IMAGE_BYTES)} an image, ${formatBytes(MAX_ATTACHMENTS_TOTAL_BYTES)} together; one over 10 MB sent in parts first, app/upload, and named by its \`upload\`): saved under the run's artifacts as attachments/<name>, put on each agent step's prompt, never in \`input\`. ` +
    "`conversation` (strut's own app only) names the viewer's conversation a job turn belongs to, so strut wakes it when the turn ends.",
  input: z.object({
    workflow: z.string().describe("The workflow name."),
    input: runInput("The run's input, a JSON object matching the workflow's input: block."),
    params: z.record(z.string(), z.any()).optional().describe("Overrides for the workflow's params knobs — a narrower grant at most."),
    job: z.string().optional().describe("Launch under this job (plans/jobs.md)."),
    title: z.string().optional().describe("With `job`: the job's title."),
    key: z.string().optional().describe("Dedupe key: an in-flight run of this workflow under the same key is returned instead of launching another."),
    attachments: z
      .array(attachmentInputSchema)
      .optional()
      .describe("Files for the run: saved under its artifacts as attachments/<name>, on each agent step's prompt."),
    conversation: z
      .string()
      .optional()
      .describe("For a job turn (`job`, `builder`): the conversation it belongs to, which strut wakes when it ends. Strut's own app only, a conversation the viewer may continue (their own, one they took a turn in, a shared one)."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    return requireRuns(ctx.services).launch(await inFrame(cfg, ctx), {
      ...(ctx.actor ? { actor: ctx.actor } : {}),
      ...(ctx.principal ? { principal: ctx.principal } : {}),
      ...(ctx.app ? { app: ctx.app } : {}),
      ...(ctx.mcp?.length ? { mcp: ctx.mcp } : {}),
      // A run on a Concept branch launches on it (src/branches.ts).
      ...(ctx.branch ? { branch: ctx.branch } : {}),
      // A trial's launch is a trial (src/trials.ts).
      ...(ctx.trial ? { trial: ctx.trial } : {}),
    });
  },
});
