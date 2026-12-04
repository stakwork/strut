import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { seg, staffCall } from "./_door.js";

/** `staff/remove-owner-member` (plans/task-owners.md): someone no longer acts for an owner. */
export default defineStep({
  type: "staff/remove-owner-member",
  effect: "write",
  description:
    "Remove someone (their actor) from an owner (DELETE /tasks/owners/:owner/members/:actor). Answers { removed }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ owner: z.string().min(1), actor: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/remove-owner-member", "DELETE", `/tasks/owners/${seg(cfg.owner)}/members/${seg(cfg.actor)}`);
  },
});
