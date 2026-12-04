import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/types` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/types",
  effect: "read",
  worker: true,
  description: "The owner's task types, whole. Answers { types }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/types", ctx);
    return { types: await door.types(actor, cfg.owner) };
  },
});
