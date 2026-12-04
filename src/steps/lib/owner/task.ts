import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/task` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/task",
  effect: "read",
  worker: true,
  description: "One of the owner's tasks, with its leases, workers as pseudonyms. Answers { task }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1), id: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/task", ctx);
    return { task: await door.task(actor, cfg.owner, cfg.id) };
  },
});
