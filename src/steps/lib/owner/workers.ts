import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/workers` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/workers",
  effect: "read",
  worker: true,
  description: "The server's active workers as this owner's door shows them: a pseudonym each, their level, and the owner's types they hold. Never a name, an actor or an address. Answers { workers }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/workers", ctx);
    return { workers: await door.workers(actor, cfg.owner) };
  },
});
