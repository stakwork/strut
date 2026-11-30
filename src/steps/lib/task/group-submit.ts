import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { GROUP_MAX, NON_STAFF_GROUP_STATUSES } from "../../../tasks/tasks.js";
import { workerCall } from "./_shared.js";

/**
 * A worker submits (or reopens) one of their own task groups — a book, a
 * batch — once their pages/items are ready for review (`submitted`) or need
 * more work (`open`). Never to or from `done`, which is staff-only.
 */
export default defineStep({
  type: "task/group-submit",
  effect: "write",
  worker: true,
  description:
    "A WORKER's page marks one of their own task groups (`type`, `group` where they have at least one submitted answer) `submitted` (default) or `open` again, with an optional `why`. " +
    "Never moves a group to or from `done` (`group_done` — staff-only). Answers the worker's TaskGroup view (without `workers` or `statusBy`). Only an app page's own call, as its viewer.",
  input: z.object({
    type: z.string().min(1).describe("The task type."),
    group: z.string().min(1).max(GROUP_MAX).describe("The group name (as task/history { groups: true } lists it)."),
    status: z.enum(NON_STAFF_GROUP_STATUSES).optional().describe("New status: `submitted` (default) or `open`."),
    why: z.string().optional().describe("Optional note explaining why."),
  }),
  output: z.any(),
  async run(cfg, ctx?: StepContext) {
    const { tasks, actor, app } = workerCall("task/group-submit", ctx);
    if (!tasks.groupSubmit) throw new Error("task/group-submit: this server's task store does not support group submission");
    return tasks.groupSubmit(actor, {
      type: cfg.type,
      group: cfg.group,
      ...(cfg.status !== undefined ? { status: cfg.status } : {}),
      ...(cfg.why !== undefined ? { why: cfg.why } : {}),
      app,
    });
  },
});
