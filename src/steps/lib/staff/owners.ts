import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall } from "./_door.js";

/** `staff/owners` (plans/task-owners.md): every owner's account. */
export default defineStep({
  type: "staff/owners",
  effect: "read",
  description:
    "The owners of task types and their accounts (GET /tasks/owners): each owner's id, its balance in msat (paidMsat, spentMsat, heldMsat set aside for open tasks, freeMsat), when it was opened and by whom, and the task types it owns (types). Answers { owners }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/owners", "GET", "/tasks/owners");
  },
});
