import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { seg, staffCall } from "./_door.js";

/** `staff/delete-skill`: Atomically delete a skill, its links, progress, and files. */
export default defineStep({
  type: "staff/delete-skill",
  effect: "write",
  description: "Delete a skill (DELETE /tasks/skills/:slug), atomically removing its task_type_skills links, worker_skill_progress rows, and tutorial image files. Answers { ok: true, slug }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ slug: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/delete-skill", "DELETE", `/tasks/skills/${seg(cfg.slug)}`);
  },
});
