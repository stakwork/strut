import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/revoke` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/revoke",
  effect: "write",
  worker: true,
  description: "Revoke a worker's (their pseudonym) grant of one of the owner's task types; their live lease of it expires. Answers { worker }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1), worker: z.string().min(1), type: z.string().min(1), why: z.string().optional() }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/revoke", ctx);
    return { worker: await door.revoke(actor, cfg.owner, cfg.worker, cfg.type, cfg.why) };
  },
});
