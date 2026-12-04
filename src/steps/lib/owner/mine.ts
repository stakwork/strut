import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/mine` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/mine",
  effect: "read",
  worker: true,
  description: "The owners the signed-in viewer acts for, each with its role (admin or member) and its account: balance in msat (paidMsat, spentMsat, heldMsat set aside for open tasks, freeMsat) and the task types it owns. Answers { owners: [{ owner, role }] }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({}),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/mine", ctx);
    return { owners: await door.mine(actor) };
  },
});
