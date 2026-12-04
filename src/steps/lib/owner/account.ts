import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/account` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/account",
  effect: "read",
  worker: true,
  description: "One owner's account and its entries newest first (deposit, adjustment, hold, release, charge, refund), 50 a page; `before` an entry's seq for the next. Answers { owner, entries }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1), before: z.number().int().positive().optional(), limit: z.number().int().positive().optional() }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/account", ctx);
    return await door.account(actor, cfg.owner, { ...(cfg.before ? { before: cfg.before } : {}), ...(cfg.limit ? { limit: cfg.limit } : {}) });
  },
});
