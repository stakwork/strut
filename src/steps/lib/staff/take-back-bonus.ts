import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall, seg } from "./_door.js";

/** `staff/take-back-bonus`: a bonus given by mistake, taken back while held. */
export default defineStep({
  type: "staff/take-back-bonus",
  effect: "write",
  description:
    "Take back a bonus while it is held (POST /tasks/bonuses/:id/take-back), with why: it leaves the worker's balance and the type's spend. Refused (released) past its hold, when it is the worker's. " +
    "Answers { id, result, bonus }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ id: z.string().min(1), why: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/take-back-bonus", "POST", `/tasks/bonuses/${seg(cfg.id)}/take-back`, { why: cfg.why });
  },
});
