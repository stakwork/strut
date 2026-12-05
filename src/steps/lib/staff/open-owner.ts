import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { seg, staffCall } from "./_door.js";

/** `staff/open-owner` (plans/task-owners.md): opens an owner's account. */
export default defineStep({
  type: "staff/open-owner",
  effect: "write",
  description:
    "Open an owner's account (PUT /tasks/owners/:owner), empty: an owner is 1 to 128 lowercase letters, digits, '.', '_' or '-': a customer's is the member's own id (their actor). A task type may then name it as its owner, and its tasks' pay is set aside from and charged to that account. Opening one already open changes nothing. Answers { owner }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ owner: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/open-owner", "PUT", `/tasks/owners/${seg(cfg.owner)}`);
  },
});
