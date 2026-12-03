import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall, seg } from "./_door.js";

/** `staff/approve-test`: Approve a draft test as a check or practice test. */
export default defineStep({
  type: "staff/approve-test",
  effect: "write",
  description:
    "Approve a draft test (POST /tasks/tests/:id/approve { kind, explain? }): sets its kind (practice or check), optional explain, and status to approved so it can be served. Idempotent; refuses retired tests. Answers { test }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({
    id: z.string().min(1),
    kind: z.enum(["check", "practice"]),
    explain: z.union([z.string(), z.record(z.string(), z.string())]).nullable().optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { id, ...body } = cfg;
    return staffCall(ctx, "staff/approve-test", "POST", `/tasks/tests/${seg(id)}/approve`, body);
  },
});
