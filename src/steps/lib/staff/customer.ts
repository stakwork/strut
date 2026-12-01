import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall, seg } from "./_door.js";

/** `staff/customer`: One customer's full detail, deposits, requests, and task types. */
export default defineStep({
  type: "staff/customer",
  effect: "read",
  description: "One customer's detail (GET /tasks/customers/:id): profile, balance summary, deposit ledger, skill requests, and owned task types. Only strut's own Stakwork admin app, shown to an admin.",
  input: z.object({ id: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return staffCall(ctx, "staff/customer", "GET", `/tasks/customers/${seg(cfg.id)}`);
  },
});
