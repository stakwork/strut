import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { seg, staffCall } from "./_door.js";

/** `staff/owner-credit` (plans/task-owners.md): money in by hand, or a correction. */
export default defineStep({
  type: "staff/owner-credit",
  effect: "write",
  description:
    "Credit an owner's account by hand (POST /tasks/owners/:owner/credit): kind `deposit` for money that came some other way than Lightning (sats above 0), or `adjustment` for a correction (sats + or −, with why; a − never takes more than is free: insufficient_funds). key makes a retry write it once. Nothing moves in the wallet: the books then show what the wallet must be topped up by. Answers { owner, entry, existing }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ owner: z.string().min(1), kind: z.enum(["deposit", "adjustment"]), sats: z.number(), key: z.string().min(1).optional(), why: z.string().optional() }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { owner, ...body } = cfg;
    return staffCall(ctx, "staff/owner-credit", "POST", `/tasks/owners/${seg(owner)}/credit`, body);
  },
});
