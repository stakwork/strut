import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall, seg } from "./_door.js";

/** `staff/delete-customer`: Delete a customer with no owned task types or deposit history. */
export default defineStep({
  type: "staff/delete-customer",
  effect: "write",
  description: "Delete a customer (DELETE /tasks/customers/:id); refused while it owns task types or has deposit history. Only strut's own Stakwork admin app, shown to an admin.",
  input: z.object({ id: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/delete-customer", "DELETE", `/tasks/customers/${seg(cfg.id)}`);
  },
});
