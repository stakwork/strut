import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { seg, staffCall } from "./_door.js";

/** `staff/set-owner-member` (plans/task-owners.md): someone acts for an owner. */
export default defineStep({
  type: "staff/set-owner-member",
  effect: "write",
  description:
    "Add someone (their actor) to an owner, or change their role (PUT /tasks/owners/:owner/members/:actor): admin (also changes who acts for it) or member. Answers { member }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ owner: z.string().min(1), actor: z.string().min(1), role: z.enum(["admin", "member"]) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/set-owner-member", "PUT", `/tasks/owners/${seg(cfg.owner)}/members/${seg(cfg.actor)}`, { role: cfg.role });
  },
});
