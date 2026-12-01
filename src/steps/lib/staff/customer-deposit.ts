import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall, seg } from "./_door.js";

/** `staff/customer-deposit`: Record a deposit, adjustment, or refund for a customer. */
export default defineStep({
  type: "staff/customer-deposit",
  effect: "write",
  description: "Record a customer deposit, adjustment, or refund (POST /tasks/customers/:id/deposits). Only strut's own Stakwork admin app, shown to an admin.",
  input: z.object({
    customerId: z.string().min(1),
    amountSats: z.number().optional(),
    amountMsat: z.number().optional(),
    kind: z.enum(["deposit", "adjustment", "refund"]).optional(),
    reference: z.string().optional(),
    note: z.string().optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { customerId, ...body } = cfg;
    return staffCall(ctx, "staff/customer-deposit", "POST", `/tasks/customers/${seg(customerId)}/deposits`, body);
  },
});
