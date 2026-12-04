import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/report` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/report",
  effect: "read",
  worker: true,
  description: "The owner's task types\" numbers: what each has paid in all and on the tasks being worked, against its limits, and per worker (a pseudonym) over the last `days` (7 by default, at most 90) answered, minutes and sats earned. Answers { types }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1), type: z.string().optional(), days: z.number().int().min(1).max(90).optional() }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/report", ctx);
    return { types: await door.report(actor, cfg.owner, { ...(cfg.type ? { type: cfg.type } : {}), ...(cfg.days ? { days: cfg.days } : {}) }) };
  },
});
