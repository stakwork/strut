import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/grant` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/grant",
  effect: "write",
  worker: true,
  description: "Grant a worker (their pseudonym) one of the owner's task types. Answers { worker }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1), worker: z.string().min(1), type: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/grant", ctx);
    return { worker: await door.grant(actor, cfg.owner, cfg.worker, cfg.type) };
  },
});
