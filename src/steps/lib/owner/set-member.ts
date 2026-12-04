import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/set-member` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/set-member",
  effect: "write",
  worker: true,
  description: "Add someone (their actor) to the owner, or change their role: admin (also changes who acts for it) or member. The owner's admins alone. Answers { member }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1), actor: z.string().min(1), role: z.enum(["admin", "member"]) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/set-member", ctx);
    return { member: await door.setMember(actor, cfg.owner, cfg.actor, cfg.role) };
  },
});
