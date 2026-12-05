import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

/**
 * A CUSTOMER's own account (plans/task-owners.md): what their tasks are paid
 * from, over the run's own view of `ctx.services.taskTypes` (runner.ts
 * `bindPrincipal`), so it reads the person the run is for and nobody else.
 */
export default defineStep({
  type: "task/account",
  effect: "read",
  description:
    "The person's own account as a CUSTOMER here (a member whose account an admin opened), which their task types' tasks are paid from: its balance in msat (paidMsat, spentMsat, heldMsat set aside for tasks that are out, freeMsat), their task types, " +
    "and its entries newest first (deposit, adjustment, hold, release, charge, refund), 50 a page; `before` an entry's seq for the next. Answers { owner, entries }. Refused (not_a_customer:) for anyone who is not a customer.",
  input: z.object({
    before: z.number().int().positive().optional().describe("An entry's seq: the entries before it."),
    limit: z.number().int().positive().max(200).optional().describe("How many entries (50 by default)."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const cap = ctx?.services?.taskTypes;
    if (!cap) throw new Error("task/account needs strut's task types door (ctx.services.taskTypes); the standard strut server provides it.");
    return cap.account({ ...(cfg.before ? { before: cfg.before } : {}), ...(cfg.limit ? { limit: cfg.limit } : {}) });
  },
});
