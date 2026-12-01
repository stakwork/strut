import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall, seg } from "./_door.js";

/** `staff/delete-customer-request`: Delete a customer's skill / task type request. */
export default defineStep({
  type: "staff/delete-customer-request",
  effect: "write",
  description: "Delete a customer skill/task type request (DELETE /tasks/customers/:id/requests/:requestId). Only strut's own Stakwork admin app, shown to an admin.",
  input: z.object({
    customerId: z.string().min(1),
    id: z.string().min(1),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/delete-customer-request", "DELETE", `/tasks/customers/${seg(cfg.customerId)}/requests/${seg(cfg.id)}`);
  },
});
