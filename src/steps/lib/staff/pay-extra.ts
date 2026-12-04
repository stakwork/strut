import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall } from "./_door.js";

/** `staff/pay-extra`: extra pay to a worker with no approval. */
export default defineStep({
  type: "staff/pay-extra",
  effect: "write",
  description:
    "Pay a worker extra sats, counted under a task type, at once (POST /tasks/extra-pay): kind is \"bonus\" (the default); why is a note for staff; key makes a retry pay it once. It raises the worker's balance and counts in the type's spend and budget; it is never changed or taken back. Answers { extra }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({
    worker: z.string().min(1),
    type: z.string().min(1),
    sats: z.number().positive(),
    kind: z.string().min(1).optional(),
    why: z.string().optional(),
    key: z.string().min(1).optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/pay-extra", "POST", "/tasks/extra-pay", cfg);
  },
});
