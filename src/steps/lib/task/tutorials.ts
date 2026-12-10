import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { workerCall } from "./_shared.js";

/**
 * Enabled skills linked to a task type, ordered by `(sort_order, skill)` and
 * merged with the signed-in worker's own completion progress.
 */
export default defineStep({
  type: "task/tutorials",
  effect: "read",
  worker: true,
  description:
    "A WORKER's page reads the enabled skills and tutorial cards linked to a task type, ordered by (sort_order, skill) and merged with the signed-in worker's progress: " +
    "{ type, skills: [{ slug, title, description?, tutorialVersion, requiredVersion, cards, completed, completedAt?, stale? }], pendingCount }. " +
    "Only an app page's own call, as its viewer.",
  input: z.object({
    type: z.string().min(1).describe("The task type name."),
  }),
  output: z.any(),
  async run(cfg, ctx?: StepContext) {
    const call = workerCall("task/tutorials", ctx);
    if (!call.tasks.tutorials) throw new Error("task/tutorials: this server's task store does not support skills");
    return call.tasks.tutorials(call.actor, { type: cfg.type, app: call.app });
  },
});
