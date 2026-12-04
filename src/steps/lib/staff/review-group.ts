import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall } from "./_door.js";

/** `staff/review-group` (plans/human-steps.md §9.6): one verdict on a group's unreviewed answers, with an adjustment on an ok. */
export default defineStep({
  type: "staff/review-group",
  effect: "write",
  description:
    "Mark every answer in a group (task/reply's group; of one type when given) that has no verdict yet ok, or rejected with why (POST /tasks/groups/review): one review each, as staff/review gives it; a verdict already given stays. " +
    "With ok, adjustment pays each worker whose answers it marks an adjustment (kind \"bonus\") at once: { percent } (1–1000) of the pay of the answers this call marks, or { sats } once per worker; adjustmentWhy is a note for staff; key makes a retry pay it once. A group of several task types needs type for an adjustment. Adjustments count in the type's spend and budget. " +
    "At most 1000 tasks a call: more says there may be others. Answers { reviewed, more, adjustments?: [{ worker, msat }] }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({
    group: z.string().min(1),
    type: z.string().optional(),
    verdict: z.enum(["ok", "rejected"]),
    why: z.string().optional(),
    adjustment: z.union([z.object({ percent: z.number().int().min(1).max(1000) }), z.object({ sats: z.number().positive() })]).optional(),
    adjustmentWhy: z.string().optional(),
    key: z.string().min(1).optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/review-group", "POST", "/tasks/groups/review", cfg);
  },
});
