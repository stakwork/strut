import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { MARK_DOS } from "../../../tasks/task-store.js";
import { staffCall, seg } from "./_door.js";

/** `staff/review` (plans/human-steps.md §9.6): a person's verdict on one answer. */
export default defineStep({
  type: "staff/review",
  effect: "write",
  description:
    "Mark one answer to a task ok or rejected, with why (PUT /tasks/:id/review); a rejection says why. worker only when the task has several answers. A rejection may mark the answer's files: marks [{ path, do: replace | remove | add, why? }], one a file by its path — retake it, take it off, or add a page after it; the worker reads them, and the fix of a kept task starts with them on its pages. A mark: the run is not touched. A rejection counts against the worker's standing as a failed test does. Changeable until the answer's hold ends, then refused (final). Answers { task, worker, lease, review, earning? }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({
    task: z.string().min(1),
    worker: z.string().optional(),
    verdict: z.enum(["ok", "rejected"]),
    why: z.string().optional(),
    marks: z.array(z.object({ path: z.string().min(1), do: z.enum(MARK_DOS), why: z.string().optional() })).optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { task, ...body } = cfg;
    return staffCall(ctx, "staff/review", "PUT", `/tasks/${seg(task)}/review`, body);
  },
});
