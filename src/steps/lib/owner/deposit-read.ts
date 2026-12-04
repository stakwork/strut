import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/deposit-read` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/deposit-read",
  effect: "read",
  worker: true,
  description: "Read an owner's deposit invoice now: pending with its invoice, settled with what was credited, or expired. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1), paymentHash: z.string().regex(/^[0-9a-fA-F]{64}$/) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/deposit-read", ctx);
    return await door.depositRead(actor, cfg.owner, cfg.paymentHash);
  },
});
