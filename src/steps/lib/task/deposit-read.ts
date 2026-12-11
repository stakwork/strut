import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

/**
 * A CUSTOMER's own deposit, read now (plans/task-owners.md):
 * `staff/owner-deposit-read` bound to the person the run is for. Reading it
 * credits their account once it is paid; another's reads as not found.
 */
export default defineStep({
  type: "task/deposit-read",
  effect: "read",
  description:
    "Read one of the person's own deposit invoices (task/deposit) now: { status, sats } — `pending` (not paid yet), `paid` (credited to their account; sats is what was credited) or `expired`. " +
    "Refused (not_a_customer:) for anyone who is not a customer; another person's deposit is not_found.",
  input: z.object({ paymentHash: z.string().regex(/^[0-9a-fA-F]{64}$/).describe("The deposit's paymentHash, as task/deposit answered it.") }),
  output: z.object({ status: z.enum(["pending", "paid", "expired"]), sats: z.number() }),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const cap = ctx?.services?.taskTypes;
    if (!cap) throw new Error("task/deposit-read needs strut's task types door (ctx.services.taskTypes); the standard strut server provides it.");
    return cap.depositRead({ paymentHash: cfg.paymentHash });
  },
});
