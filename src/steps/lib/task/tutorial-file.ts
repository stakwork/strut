import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { workerCall } from "./_shared.js";

/**
 * Reads one tutorial image file for an enabled skill, returning
 * `{ mediaType, data }` (base64).
 */
export default defineStep({
  type: "task/tutorial-file",
  effect: "read",
  worker: true,
  description:
    "A WORKER's page reads one tutorial image for an enabled skill: returns { mediaType, data } (base64). " +
    "Only an app page's own call, as its viewer.",
  input: z.object({
    skill: z.string().min(1).describe("The skill slug."),
    path: z.string().min(1).describe("Relative path of the tutorial image under the skill."),
  }),
  output: z.object({
    mediaType: z.string(),
    data: z.string(),
  }),
  async run(cfg, ctx?: StepContext) {
    const call = workerCall("task/tutorial-file", ctx);
    if (!call.tasks.tutorialFile) throw new Error("task/tutorial-file: this server's task store does not support skills");
    return call.tasks.tutorialFile(call.actor, { skill: cfg.skill, path: cfg.path, app: call.app });
  },
});
