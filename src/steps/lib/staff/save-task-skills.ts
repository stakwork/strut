import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { seg, staffCall } from "./_door.js";

/** `staff/save-task-skills`: Replace the ordered skill list linked to a task type. */
export default defineStep({
  type: "staff/save-task-skills",
  effect: "write",
  description: "Replace the ordered list of skill slugs linked to a task type (PUT /tasks/types/:name/skills, sort_order 0, 1, 2…). Answers { taskType, skills }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({
    type: z.string().min(1),
    skills: z.array(z.string().min(1)),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/save-task-skills", "PUT", `/tasks/types/${seg(cfg.type)}/skills`, { skills: cfg.skills });
  },
});
