import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { seg, staffCall } from "./_door.js";

/** `staff/owner-deposit` (plans/task-owners.md): an invoice that credits an owner. */
export default defineStep({
  type: "staff/owner-deposit",
  effect: "write",
  description:
    "An invoice into this server's wallet that credits an owner's account once it is paid (POST /tasks/owners/:owner/deposits): sats from 1 to 10,000,000. Answers { state: \"pending\", invoice, paymentHash, msat, owner, expires }; read it with staff/owner-deposit-read. The server reads every pending one each minute, so one paid after the page closed is still credited. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ owner: z.string().min(1), sats: z.number().int().positive() }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/owner-deposit", "POST", `/tasks/owners/${seg(cfg.owner)}/deposits`, { sats: cfg.sats });
  },
});
