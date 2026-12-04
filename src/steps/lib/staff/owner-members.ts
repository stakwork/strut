import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { seg, staffCall } from "./_door.js";

/** `staff/owner-members` (plans/task-owners.md): who acts for an owner. */
export default defineStep({
  type: "staff/owner-members",
  effect: "read",
  description:
    "Who acts for an owner (GET /tasks/owners/:owner/members): each member's actor, role (admin: also changes who acts for it; member), and who added them when. A member's runs make tasks of the owner's types, and the owner's door (owner/*) answers them for that owner alone. Answers { members }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ owner: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/owner-members", "GET", `/tasks/owners/${seg(cfg.owner)}/members`);
  },
});
