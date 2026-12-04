import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall } from "./_door.js";
import { approvalFields } from "./_bonus.js";

/** `staff/review-all`: every unreviewed answer of a task type (of one worker) marked ok at once, with a bonus. */
export default defineStep({
  type: "staff/review-all",
  effect: "write",
  description:
    "Mark every answer of a task type that has no verdict yet ok (POST /tasks/review-all), or only one worker's with worker: one review each, as staff/review gives it; a verdict already given stays. " +
    "An optional bonus: { percent } (1–1000) of the pay of the answers this marks, or { sats } once per worker however many answers; bonusWhy is a note for admins alone (the worker never sees it). " +
    "A bonus is held as pay is and counts against the type's budget; over the budget it is still given. preview: true writes nothing and answers what it would do. key makes a retry give each bonus once. " +
    "At most 1000 tasks a call: more says there may be others. Answers { reviewed, more, bonuses?, preview? } as staff/review-group. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ type: z.string().min(1), worker: z.string().min(1).optional(), ...approvalFields, verdict: z.literal("ok") }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/review-all", "POST", "/tasks/review-all", cfg);
  },
});
