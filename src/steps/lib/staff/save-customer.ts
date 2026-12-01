import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall, seg } from "./_door.js";

/** `staff/save-customer`: Create or update a customer. */
export default defineStep({
  type: "staff/save-customer",
  effect: "write",
  description: "Create or update a customer (POST /tasks/customers or PUT /tasks/customers/:id). Only strut's own Stakwork admin app, shown to an admin.",
  input: z.object({
    id: z.string().min(1).optional(),
    name: z.string().min(1),
    status: z.enum(["active", "paused", "archived"]).optional(),
    contactName: z.string().nullable().optional(),
    contactEmail: z.string().nullable().optional(),
    billingAddress: z.string().nullable().optional(),
    selfServe: z.boolean().optional(),
    note: z.string().nullable().optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { id, ...body } = cfg;
    if (id) return staffCall(ctx, "staff/save-customer", "PUT", `/tasks/customers/${seg(id)}`, body);
    return staffCall(ctx, "staff/save-customer", "POST", "/tasks/customers", body);
  },
});
