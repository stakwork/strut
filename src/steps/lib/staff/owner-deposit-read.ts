import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { seg, staffCall } from "./_door.js";

/** `staff/owner-deposit-read` (plans/task-owners.md): an owner's deposit, read now. */
export default defineStep({
  type: "staff/owner-deposit-read",
  effect: "read",
  description:
    "Read an owner's deposit invoice now (GET /tasks/owners/:owner/deposits/:paymentHash): `pending` with its invoice, `settled` with what was credited (deposit), or `expired`. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ owner: z.string().min(1), paymentHash: z.string().regex(/^[0-9a-fA-F]{64}$/) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/owner-deposit-read", "GET", `/tasks/owners/${seg(cfg.owner)}/deposits/${cfg.paymentHash}`);
  },
});
