import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { JOB_FILE_PART_BYTES, jobRoot, readJobFilePart } from "../../../jobs.js";
import { pageCall } from "../../../run-step.js";
import { mediaTypeOf } from "../../../runs.js";
import { idProblem } from "../../../session-store.js";
import { onJobsServer } from "./_shared.js";
import { formatBytes } from "../../../ai/attachments.js";

const output = z.object({
  path: z.string(),
  mediaType: z.string(),
  size: z.number(),
  version: z.string(),
  at: z.number(),
  data: z.string(),
});

/** What `job/file` answers. */
export type JobFilePart = z.infer<typeof output>;

/**
 * One PART of a job's file, for an app's page (plans/downloaded-apps.md
 * "Large files"): the twin of `app/upload`. A page reaches strut only through
 * `step_run`, whose answer is capped, so a file larger than one answer comes
 * in parts and the page joins them (the kit's `useJobFileUrl`) — a screen
 * recording of 200 MB plays. Any kind of file, as its bytes: `job/read` is
 * the agent's door, which shows text and pictures and refuses a video. A
 * page's call alone: a part is megabytes of base64, nothing for a model.
 */
export default defineStep({
  type: "job/file",
  description:
    `One PART of a file in a job's directory, for an APP page (the kit's useJobFileUrl joins them): up to ${formatBytes(JOB_FILE_PART_BYTES)} from \`at\`, any kind of file, video included. ` +
    "Returns { path, mediaType, size, version, at, data } — `data` base64, `size` the whole file's, `version` changed when the file was written again. Only from an app's page; an agent reads with job/read.",
  effect: "read",
  input: z.object({
    job: z.string().describe("The job id."),
    path: z.string().min(1).describe("Relative to the job's directory: what job/upload returned, or one of job/get's `files`."),
    at: z.number().int().min(0).default(0).describe("Where the part starts, in bytes: 0, then the size read so far."),
  }),
  output,
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!pageCall(ctx)) throw new Error("job/file is an app page's: it runs only from an app's page (step_run) — read a file with job/read");
    const problem = idProblem(cfg.job);
    if (problem) throw new Error(`job/file: job "${cfg.job}" ${problem}`);
    const there = await onJobsServer(ctx, "job/file", cfg.job, cfg);
    if (there) return there.output as JobFilePart;
    const dataDir = (ctx.services as Partial<StrutCapabilities> | undefined)?.dataDir ?? join(tmpdir(), "strut");
    const part = await readJobFilePart(jobRoot(dataDir, cfg.job), cfg.path, cfg.at);
    if (!part) throw new Error(`No file "${cfg.path}" in job "${cfg.job}"`);
    if (cfg.at > part.size) throw new Error(`job/file: ${cfg.path} is ${part.size} bytes, and this part starts at ${cfg.at}`);
    return { path: cfg.path, mediaType: mediaTypeOf(cfg.path), size: part.size, version: part.version, at: cfg.at, data: part.bytes.toString("base64") };
  },
});
