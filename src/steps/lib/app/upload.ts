import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { MAX_ATTACHMENT_BYTES, UPLOAD_KEEP_MS, appendUploadPart, formatBytes } from "../../../ai/attachments.js";

/**
 * One PART of a file an app's page sends (src/ai/attachments.ts): a page
 * reaches strut only through `step_run`, so a file too large for one call
 * comes in parts, and the call that uses it names it by its `upload` id
 * wherever it would carry `{ data }`. The kit's `fileData` does this for a
 * file over 10 MB. Always granted to an app, never kept as a run; the bytes
 * are never kept in a call's log (`redact`).
 */
export default defineStep({
  type: "app/upload",
  description:
    "One PART of a file an APP page sends (the kit's fileData or the host's upload queue sends a file in parts this way): `data` (base64) is written at `at`, the size sent so far, " +
    "into the upload `upload` names — a new one when left out, `at` 0. Retries of already-written or overlapping bytes are idempotent when the bytes match; a missing or expired upload throws `upload_expired:`. " +
    "Returns { upload, size }. The page then names the file as { name, mediaType?, upload } " +
    `where it would send { name, mediaType?, data }: run/launch's attachments, job/upload, a worker step that takes files. At most ${formatBytes(MAX_ATTACHMENT_BYTES)} a file; ` +
    `the call that names it takes it, and one no call names within ${UPLOAD_KEEP_MS / 60_000} minutes is removed. Only from an app's page.`,
  redact: ["data"],
  input: z.object({
    upload: z.string().optional().describe("The upload this part goes on, as the first part's answer named it; left out for the first."),
    at: z.number().int().min(0).describe("Where this part goes: the size sent so far (0 for the first)."),
    data: z.string().describe("The part's bytes, base64."),
  }),
  output: z.object({ upload: z.string(), size: z.number() }),
  async run(cfg, ctx: StepContext) {
    if (!ctx.app) throw new Error("app/upload is an app page's: it runs only from an app's page (step_run)");
    return appendUploadPart(cfg.upload, cfg.at, Buffer.from(cfg.data, "base64"));
  },
});
