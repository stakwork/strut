import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall, seg } from "./_door.js";

/** `staff/save-customer-request`: Create or update a customer's skill / task type request. */
export default defineStep({
  type: "staff/save-customer-request",
  effect: "write",
  description: "Create or update a customer skill/task type request (POST/PUT /tasks/customers/:id/requests). Only strut's own Stakwork admin app, shown to an admin.",
  input: z.object({
    customerId: z.string().min(1),
    id: z.string().min(1).optional(),
    title: z.string().min(1),
    description: z.string().nullable().optional(),
    status: z.enum(["open", "in_progress", "fulfilled", "closed"]).optional(),
    taskType: z.string().nullable().optional(),
    budgetSats: z.number().nullable().optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { customerId, id, ...body } = cfg;
    if (id) return staffCall(ctx, "staff/save-customer-request", "PUT", `/tasks/customers/${seg(customerId)}/requests/${seg(id)}`, body);
    return staffCall(ctx, "staff/save-customer-request", "POST", `/tasks/customers/${seg(customerId)}/requests`, body);
  },
});
