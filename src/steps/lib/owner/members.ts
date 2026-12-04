import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/members` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/members",
  effect: "read",
  worker: true,
  description: "Who acts for the owner, each with its role (admin or member). Answers { members }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/members", ctx);
    return { members: await door.members(actor, cfg.owner) };
  },
});
