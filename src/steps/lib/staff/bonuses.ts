import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { query, staffCall } from "./_door.js";

/** `staff/bonuses`: the bonuses given, newest first, with their notes. */
export default defineStep({
  type: "staff/bonuses",
  effect: "read",
  description:
    "The bonuses given here, newest first (GET /tasks/bonuses): of one worker, task type or group when given; before (an `at`) for the next page, limit at most 500 (50 by default). " +
    "Answers { bonuses: [{ id, worker, type, group?, msat, at, releases, why, by?, takenBack?, takenBackWhy?, takenBackBy? }] }, why the note for admins. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({
    worker: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
    group: z.string().min(1).optional(),
    before: z.number().int().optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/bonuses", "GET", `/tasks/bonuses${query(cfg)}`);
  },
});
