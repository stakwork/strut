import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/file` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/file",
  effect: "read",
  worker: true,
  description: "One of the owner's task's files: its own, an answer\"s, or one its run's reply lists, as run/files answers one. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1), task: z.string().min(1), path: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/file", ctx);
    return await door.file(actor, cfg.owner, cfg.task, cfg.path);
  },
});
