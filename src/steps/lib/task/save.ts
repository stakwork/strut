import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { MARK_DOS } from "../../../tasks/task-store.js";
import { workerCall } from "./_shared.js";
import { attachmentInputSchema } from "../../../ai/attachments.js";

/** One file of a kept task, as its worker reads it: on a fix, the mark its
 *  rejection put on it, until it is done. */
const FILE = z.object({ name: z.string(), mediaType: z.string(), size: z.number(), path: z.string(), mark: z.object({ do: z.enum(MARK_DOS), why: z.string().optional() }).optional() });

/**
 * A worker saves to a KEPT task as they go (docs/tasks.md "Kept tasks"): a
 * task type saved `keep` is work done over hours or days — a document
 * scanned a page at a time — so its task has no timer, and what the worker
 * has done so far is kept on the server, one save at a time, until they hand
 * it in (`task/submit`). A save sent again does nothing: a file the task
 * already holds, by its name and bytes, is not added twice.
 */
export default defineStep({
  type: "task/save",
  effect: "write",
  worker: true,
  description:
    "A WORKER's page saves to the KEPT task it holds (a task type saved keep; the kit's useKept().save): what is done so far stays on the server, so the worker can leave and come back on any device. " +
    "`add` puts files on it — `[{ name, mediaType?, data, at? }]`, base64 or a data URL, at most 10 a call, 5 MB an image, 15 MB together — each at `at` (0 is first) or at the end; `remove` takes files off by their `path`; `answer` replaces the answer saved so far (any JSON object: the type's answer schema is held to when it is handed in). " +
    "One call may do all three, removals first: a page retaken is `{ remove: [old path], add: [{ …, at: its place }] }`. Sent again, a save does nothing more: a file the task already holds (the same name and the same bytes) is not added twice, so give each photo a name of its own. " +
    "On the fix of a task that was sent back (task/next { from }), a file the rejection marked carries mark { do: replace | remove | add, why? }: replacing or removing the file ends its mark, and `done` takes the mark off files by `path` (send it with the page added after one marked add). " +
    "Answers the task as it now stands: { ok: true, answer?, files: [{ name, mediaType, size, path, mark? }] } in order; read a file with task/file { lease, path }. With nothing to change it only reads. " +
    "Hand it in with task/submit { lease } (the saved answer and files are the answer); let it go with task/skip { lease }, which deletes it. Only an app page's own call, as its viewer.",
  input: z.object({
    lease: z.string().min(1).describe("The kept task's lease (task/next's, or a task/history { kept } item's)."),
    answer: z.record(z.string(), z.unknown()).optional().describe("What is filled in so far: replaces the saved answer. Left out, it stays."),
    add: z
      .array(attachmentInputSchema.extend({ at: z.number().int().min(0).optional() }))
      .optional()
      .describe("Files to put on the task: `[{ name, mediaType?, data, at? }]`, `data` base64 or a data URL, or `upload` for one sent in parts (app/upload); `at` is where in the list (0 first), the end when left out."),
    remove: z.array(z.string().min(1)).optional().describe("Files to take off, by `path`."),
    done: z.array(z.string().min(1)).optional().describe("Files whose mark is done, by `path`: the mark comes off (a page added after one marked add)."),
  }),
  output: z.object({ ok: z.literal(true), answer: z.unknown().optional(), files: z.array(FILE) }),
  async run(cfg, ctx?: StepContext) {
    const { tasks, actor, app } = workerCall("task/save", ctx);
    if (!tasks.save) throw new Error("task/save: this server's task store keeps no task open (not_here)");
    return tasks.save(actor, {
      lease: cfg.lease,
      ...(cfg.answer !== undefined ? { answer: cfg.answer } : {}),
      ...(cfg.add?.length ? { add: cfg.add } : {}),
      ...(cfg.remove?.length ? { remove: cfg.remove } : {}),
      ...(cfg.done?.length ? { done: cfg.done } : {}),
      app,
    });
  },
});
