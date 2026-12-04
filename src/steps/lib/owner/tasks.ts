import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";

/** `owner/tasks` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/tasks",
  effect: "read",
  worker: true,
  description: "The owner's tasks newest first, each with its leases: answers, their earnings and verdicts. Workers are pseudonyms on this owner's door. `type`, `status`, `group` and `review` (none, ok, rejected) narrow it; `before` a task's seq for the next page. Answers { tasks }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: z.object({ owner: z.string().min(1), type: z.string().optional(), status: z.enum(["open", "settled", "expired", "cancelled", "disputed"]).optional(), group: z.string().optional(), review: z.enum(["none", "ok", "rejected"]).optional(), before: z.number().int().positive().optional(), limit: z.number().int().positive().max(1000).optional() }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/tasks", ctx);
    const { owner, ...q } = cfg;
    return { tasks: await door.tasks(actor, owner, q) };
  },
});
