import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/deposit` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/deposit",
  effect: "write",
  worker: true,
  description: "An invoice into this server's wallet that credits the owner's account once it is paid: sats from 1 to 10,000,000. Answers { state: \"pending\", invoice, paymentHash, msat, owner, expires }; read it with owner/deposit-read. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1), sats: z.number().int().positive() }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/deposit", ctx);
    return await door.deposit(actor, cfg.owner, cfg.sats);
  },
});
