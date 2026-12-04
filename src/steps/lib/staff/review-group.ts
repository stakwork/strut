import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall } from "./_door.js";
import { approvalFields } from "./_bonus.js";

/** `staff/review-group` (plans/human-steps.md §9.6): one verdict on a group's unreviewed answers, with a bonus on an ok. */
export default defineStep({
  type: "staff/review-group",
  effect: "write",
  description:
    "Mark every answer in a group (task/reply's group; of one type when given) that has no verdict yet ok, or rejected with why (POST /tasks/groups/review): one review each, as staff/review gives it; a verdict already given stays. " +
    "With ok, an optional bonus: { percent } (1–1000) of the pay of each worker's answers in the group that are ok once this is done, or { sats } once per worker however many answers; bonusWhy is a note for admins alone (the worker never sees it). " +
    "A bonus is held as pay is (the type's holdHours) and counts against the type's budget; over the budget it is still given. preview: true writes nothing and answers what it would do. key makes a retry give each bonus once. " +
    "At most 1000 tasks a call: more says there may be others. Answers { reviewed, more, bonuses?: [{ worker, msat, id }], preview?: { answers, workers: [{ worker, answers, payMsat, bonusMsat }], totalPayMsat, totalBonusMsat, budgetLeftMsat? } }. " +
    "Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ group: z.string().min(1), type: z.string().optional(), ...approvalFields }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/review-group", "POST", "/tasks/groups/review", cfg);
  },
});
