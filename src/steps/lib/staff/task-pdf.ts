import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall, seg, query } from "./_door.js";

/** `staff/task-pdf`: Download completed task answer photos as a PDF (single task)
 *  or a ZIP of one PDF per task (selected tasks or all completed tasks of a type).
 *  Large downloads stream in 3 MB pieces via `token` + `offset` until `next` is absent. */
export default defineStep({
  type: "staff/task-pdf",
  effect: "read",
  description:
    "Download completed task answer photos as a PDF (single `task`) or a ZIP of one PDF per task (`tasks` ids or all completed tasks of `type`), in 3 MB base64 pieces (`token` + `offset` until `next` is absent). Only the box's Workers app, shown to an admin.",
  input: z.object({
    task: z.string().min(1).optional(),
    tasks: z.array(z.string().min(1)).min(1).optional(),
    type: z.string().min(1).optional(),
    token: z.string().min(1).optional(),
    offset: z.number().int().min(0).optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (cfg.token) {
      return staffCall(ctx, "staff/task-pdf", "GET", `/tasks/pdf/chunk/${seg(cfg.token)}${query({ offset: cfg.offset ?? 0 })}`);
    }
    return staffCall(ctx, "staff/task-pdf", "POST", "/tasks/pdf/prepare", {
      ...(cfg.task !== undefined ? { task: cfg.task } : {}),
      ...(cfg.tasks !== undefined ? { tasks: cfg.tasks } : {}),
      ...(cfg.type !== undefined ? { type: cfg.type } : {}),
    });
  },
});
