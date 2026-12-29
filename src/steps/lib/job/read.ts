import { basename } from "node:path";
import { z } from "zod";
import { defineStep, withMedia, type StepContext } from "../../../core.js";
import { JOB_READ_MAX_CHARS } from "../../../job-index.js";
import { pageCall } from "../../../run-step.js";
import type { JobFilePart } from "./file.js";
import { onJobsServer, requireJobIndex } from "./_shared.js";

/**
 * One file of a job's directory, for the agent's door (plans/job-index.md
 * §5): text as text, an image SHOWN to the model — `withMedia`, the
 * `browser/screenshot` pattern, so a turn can look at a screenshot an
 * earlier job took. The path never leaves the job's directory
 * (`jobFilePath`); a text over the cap comes back head + tail, the
 * shell's rule.
 */
export default defineStep({
  type: "job/read",
  description:
    `Read one file of a job's directory, as job/get lists it. Text comes back cut to \`maxChars\` (head and tail kept); an image is shown to you; pdf, video and audio are not read (you get a link).`,
  input: z.object({
    job: z.string().describe("job id, from job/list"),
    path: z.string().describe("relative to the job's directory"),
    maxChars: z.number().int().positive().optional().describe(`text cap (default ${JOB_READ_MAX_CHARS})`),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const there = await onJobsServer(ctx, "job/read", cfg.job, cfg);
    if (there) return shown(there.output, cfg, ctx);
    const file = await requireJobIndex(ctx.services).read(cfg.job, cfg.path, { maxChars: cfg.maxChars });
    if (!file) throw new Error(`No file "${cfg.path}" in job "${cfg.job}"`);
    if (!file.image) return file;
    const { image, ...rest } = file;
    return withMedia({ ...rest, mediaType: image.mediaType, bytes: image.data.byteLength }, [
      { mediaType: image.mediaType, data: image.data, filename: basename(cfg.path) },
    ]);
  },
});

/** A picture read on the server the app keeps its data on, shown to the
 *  model as one here is: an answer from there carries no picture, so its
 *  bytes are read by `job/file`. */
async function shown(read: unknown, cfg: { job: string; path: string }, ctx: StepContext): Promise<unknown> {
  const file = read as { kind?: string; mediaType?: string };
  if (file?.kind !== "image" || pageCall(ctx)) return read;
  const parts: Buffer[] = [];
  for (let at = 0, size = 1; at < size; ) {
    const part = (await onJobsServer(ctx, "job/file", cfg.job, { job: cfg.job, path: cfg.path, at }))?.output as JobFilePart | undefined;
    const bytes = Buffer.from(part?.data ?? "", "base64");
    if (!part || !bytes.length) break;
    parts.push(bytes);
    at += bytes.length;
    size = part.size;
  }
  return withMedia(file, [{ mediaType: file.mediaType ?? "", data: Buffer.concat(parts), filename: basename(cfg.path) }]);
}
