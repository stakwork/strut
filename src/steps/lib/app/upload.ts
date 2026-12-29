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
    "One part of a file an app's page sends in parts (the kit's fileData does this): `data` is written at `at` into the upload `upload` names, a new one when left out. " +
    "Returns { upload, size }; the page then sends { name, mediaType?, upload } where it would send `data`. " +
    `At most ${formatBytes(MAX_ATTACHMENT_BYTES)} a file; removed after ${UPLOAD_KEEP_MS / 60_000} minutes unless a call names it. Only from an app's page.`,
  redact: ["data"],
  input: z.object({
    upload: z.string().optional().describe("The upload's id from the first part's answer; omit for the first."),
    at: z.number().int().min(0).describe("Byte offset: the size sent so far, 0 for the first."),
    data: z.string().describe("The part's bytes, base64."),
  }),
  output: z.object({ upload: z.string(), size: z.number() }),
  async run(cfg, ctx: StepContext) {
    if (!ctx.app) throw new Error("app/upload is an app page's: it runs only from an app's page (step_run)");
    return appendUploadPart(cfg.upload, cfg.at, Buffer.from(cfg.data, "base64"));
  },
});
