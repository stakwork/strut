import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall } from "./_door.js";
import { PAY_SATS_MAX } from "../../../tasks/tasks.js";

/** `staff/bonus`: a bonus to one worker, with no approval. */
export default defineStep({
  type: "staff/bonus",
  effect: "write",
  description:
    "Give a worker a bonus of sats with no approval (POST /tasks/bonus): counted under a task type (its budget, its numbers; over the budget it is still given) and held for the type's holdHours like pay, then withdrawable. " +
    "why is a note for admins alone (the worker sees the amount, never the note); group the group it was for, when it was; key makes a retry give it once. Answers { bonus: { id, worker, type, group?, msat, at, releases, why, by? } }. " +
    "Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({
    worker: z.string().min(1),
    type: z.string().min(1),
    sats: z.number().positive().max(PAY_SATS_MAX),
    why: z.string().optional(),
    group: z.string().min(1).optional(),
    key: z.string().min(1).optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/bonus", "POST", "/tasks/bonus", cfg);
  },
});
