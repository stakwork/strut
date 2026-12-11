import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

/**
 * A CUSTOMER adds sats to their own account (plans/task-owners.md):
 * `staff/owner-deposit` bound to the person the run is for, over the run's
 * own view of `ctx.services.taskTypes` (runner.ts `bindPrincipal`), so it
 * credits their account and nobody else's.
 */
export default defineStep({
  type: "task/deposit",
  effect: "write",
  description:
    "A Lightning invoice into this server's wallet that credits the person's own account as a CUSTOMER (a member whose account an admin opened) once it is paid: sats from 1 to 10,000,000. " +
    "Answers { paymentHash, invoice, sats, expires }; read it with task/deposit-read. The server reads every unpaid one each minute, so one paid after the page closed is still credited. Refused (not_a_customer:) for anyone who is not a customer.",
  input: z.object({ sats: z.number().int().positive().describe("How many sats to add.") }),
  output: z.object({ paymentHash: z.string(), invoice: z.string(), sats: z.number(), expires: z.string() }),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const cap = ctx?.services?.taskTypes;
    if (!cap) throw new Error("task/deposit needs strut's task types door (ctx.services.taskTypes); the standard strut server provides it.");
    return cap.deposit({ sats: cfg.sats });
  },
});
