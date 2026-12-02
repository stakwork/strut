import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { GROUP_MAX, NON_STAFF_GROUP_STATUSES } from "../../../tasks/tasks.js";

/**
 * A workflow transitions an existing task group `(type, group)` between
 * `open` and `submitted` (never to or from `done`, which is staff-only).
 * Records `by: "workflow:<workflowName>"` from the run's control lineage.
 * Never an agent's tool.
 */
export default defineStep({
  type: "task/group-status",
  effect: "write",
  description:
    "Transition an existing task group (`type`, `group`) between `open` and `submitted`, with an optional `why`. " +
    "Never moves a group to or from `done` (`group_done` — staff-only). Records `by: \"workflow:<name>\"` and triggers the task type's `onGroupSubmit` hook when transitioning into `submitted`. " +
    "Workflow step only — never an agent's tool. Answers { type, group, status, statusAt, statusBy, why? }.\n\n" +
    `- id: submit_group
  type: task/group-status
  config:
    type: "{{ input.type }}"
    group: "{{ input.group }}"
    status: submitted`,
  input: z.object({
    type: z.string().min(1).describe("The task type."),
    group: z.string().min(1).max(GROUP_MAX).describe("The group name."),
    status: z.enum(NON_STAFF_GROUP_STATUSES).describe("New status: `open` or `submitted`."),
    why: z.string().optional().describe("Optional note explaining why."),
  }),
  output: z.object({
    type: z.string(),
    group: z.string(),
    status: z.enum(NON_STAFF_GROUP_STATUSES),
    statusAt: z.number(),
    statusBy: z.string(),
    why: z.string().optional(),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    if (ctx?.agentTool) throw new Error("task/group-status: a run's step, never an agent's tool");
    const tasks = ctx?.services?.tasks;
    if (!tasks?.groupStatus) throw new Error("task/group-status: this server's task store does not support group status updates (ctx.services.tasks.groupStatus)");
    return tasks.groupStatus(
      {
        type: cfg.type,
        group: cfg.group,
        status: cfg.status,
        ...(cfg.why !== undefined ? { why: cfg.why } : {}),
      },
      { ...(ctx!.control ? { control: ctx!.control } : {}) },
    );
  },
});
