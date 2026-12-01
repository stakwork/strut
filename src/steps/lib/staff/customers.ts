import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall, query } from "./_door.js";

/** `staff/customers`: List customers with funding, task type, and request summaries. */
export default defineStep({
  type: "staff/customers",
  effect: "read",
  description: "List customers (GET /tasks/customers), newest first, with balance, task types, and open skill request counts. Only strut's own Stakwork admin app, shown to an admin.",
  input: z.object({ status: z.enum(["active", "paused", "archived"]).optional() }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/customers", "GET", `/tasks/customers${query({ status: cfg.status })}`);
  },
});
