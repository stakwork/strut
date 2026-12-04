import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { query, seg, staffCall } from "./_door.js";

/** `staff/owner` (plans/task-owners.md): one owner's account and its entries. */
export default defineStep({
  type: "staff/owner",
  effect: "read",
  description:
    "One owner's account (GET /tasks/owners/:owner): its balance, the task types it owns, and its entries newest first — deposit, adjustment, hold (a task's pay set aside), release, charge (an answer's pay; shortMsat what the account could not cover), refund (a charge given back with a take-back) — 50 a page, `before` an entry's seq for the next. Answers { owner, entries }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ owner: z.string().min(1), before: z.number().int().positive().optional(), limit: z.number().int().positive().optional() }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/owner", "GET", `/tasks/owners/${seg(cfg.owner)}${query({ before: cfg.before, limit: cfg.limit })}`);
  },
});
