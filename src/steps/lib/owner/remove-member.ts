import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/remove-member` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/remove-member",
  effect: "write",
  worker: true,
  description: "Remove someone (their actor) from the owner. The owner's admins alone, never themself. Answers { removed }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1), actor: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/remove-member", ctx);
    return await door.removeMember(actor, cfg.owner, cfg.actor);
  },
});
