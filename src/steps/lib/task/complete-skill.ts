import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { workerCall } from "./_shared.js";

/**
 * Records that the signed-in worker completed a skill's tutorial at a given
 * `tutorialVersion` (`via`: "viewed" | "practice", default "viewed").
 */
export default defineStep({
  type: "task/complete-skill",
  effect: "write",
  worker: true,
  description:
    "A WORKER's page records completion of a skill's tutorial for the signed-in worker: upserts worker_skill_progress for (actor, skill) and returns { ok: true, skill, tutorialVersion, completedAt }. " +
    "Only an app page's own call, as its viewer.",
  input: z.object({
    skill: z.string().min(1).describe("The skill slug."),
    tutorialVersion: z.number().int().nonnegative().describe("The tutorial version the worker completed."),
    via: z.enum(["viewed", "practice"]).optional().describe('How the skill was completed: "viewed" (default) or "practice".'),
  }),
  output: z.object({
    ok: z.literal(true),
    skill: z.string(),
    tutorialVersion: z.number(),
    completedAt: z.number(),
  }),
  async run(cfg, ctx?: StepContext) {
    const call = workerCall("task/complete-skill", ctx);
    if (!call.tasks.completeSkill) throw new Error("task/complete-skill: this server's task store does not support skills");
    return call.tasks.completeSkill(call.actor, {
      skill: cfg.skill,
      tutorialVersion: cfg.tutorialVersion,
      ...(cfg.via !== undefined ? { via: cfg.via } : {}),
      app: call.app,
    });
  },
});
