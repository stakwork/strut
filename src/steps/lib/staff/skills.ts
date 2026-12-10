import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { query, staffCall } from "./_door.js";

/** `staff/skills`: List skills with owner, linked task types, and completion counts. */
export default defineStep({
  type: "staff/skills",
  effect: "read",
  description: "List skills (GET /tasks/skills), each with its owner, linked task types, and worker completion count. Optional `owner` narrows to one customer's skills. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({ owner: z.string().min(1).optional() }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/skills", "GET", `/tasks/skills${query({ owner: cfg.owner })}`);
  },
});
