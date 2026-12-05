import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { LEASES_WAIT_MAX_MS, TASK_STATUSES } from "../../../tasks/tasks.js";
import { LEASE_STATUSES } from "../../../tasks/task-store.js";

/**
 * Who holds a task THIS run asked, and who held it: the run's read of its
 * own task's leases, so a workflow can act on a hand-over while its `human`
 * step still waits — tell a device who may drive it now, close the room the
 * last worker was in, pay that worker for their time. Never a lease's id
 * (the worker's to answer with).
 *
 * By the task's id, or by the id of the run's top-level `human` step that
 * made it: a branch beside that step (`depends: []`) reads it before the
 * step returns, and gets `task: null` until the task is made. With `since`
 * (a read's `cursor`) and `wait`, it holds while nothing changed, so a
 * `loop` turns once per hand-over, not once a second.
 */
export default defineStep({
  type: "task/leases",
  effect: "read",
  description:
    "Who holds a task THIS run asked now, and who held it before: each worker's lease, oldest first — when they took it, when it ended and how (`submitted`: answered, `skipped`: passed on, `expired`: ran out; `open`: theirs now) and the `reason` a skip gave. " +
    "`task` is the `human` step's `task` output; or `step`, the id of a top-level `human` step of this run, read from a branch beside it (`depends: []`) while it waits (`task: null` until it has made its task). " +
    "`holders` are the workers holding it now. With `since` (the `cursor` of a read before) and `wait` (ms, at most 55 000), it holds while nothing changed: a `loop` over it turns once per hand-over. " +
    "Not as an agent's tool. Answers { task, status?, holders, leases, cursor }.\n\n" +
    `- id: watch
  depends: []
  type: loop
  config:
    maxIterations: 200
    until: "{{ $current.status && $current.status !== 'open' }}"
    body:
      id: leases
      type: task/leases
      config:
        step: rescue
        since: "{{ $current?.cursor }}"
        wait: 50000`,
  input: z
    .object({
      task: z.string().min(1).optional().describe("The task: the human step's `task` output."),
      step: z.string().min(1).optional().describe("Or the id of a top-level human step of this run, while it waits."),
      since: z.string().optional().describe("The `cursor` of a read before: with `wait`, hold while it is the same."),
      wait: z.coerce.number().int().min(0).max(LEASES_WAIT_MAX_MS).optional().describe("How long to hold for a change, in ms."),
    })
    .refine((v) => (v.task === undefined) !== (v.step === undefined), { message: "one of task or step" }),
  output: z.object({
    task: z.string().nullable(),
    status: z.enum(TASK_STATUSES).optional(),
    holders: z.array(z.string()),
    leases: z.array(
      z.object({
        worker: z.string(),
        taken: z.number(),
        expires: z.number(),
        status: z.enum(LEASE_STATUSES),
        closed: z.number().optional(),
        reason: z.string().optional(),
      }),
    ),
    cursor: z.string(),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    if (ctx?.agentTool) throw new Error("task/leases: a run's step, never an agent's tool");
    const tasks = ctx?.services?.tasks;
    if (!tasks?.runLeases) throw new Error("task/leases: this server's task store has no run reads of leases (ctx.services.tasks.runLeases)");
    return tasks.runLeases(
      {
        ...(cfg.task !== undefined ? { task: cfg.task } : {}),
        ...(cfg.step !== undefined ? { step: cfg.step } : {}),
        // An empty `since` (a loop's first turn: `$current` is undefined) reads at once.
        ...(cfg.since ? { since: cfg.since } : {}),
        ...(cfg.wait !== undefined ? { wait: cfg.wait } : {}),
      },
      { ...(ctx!.control ? { control: ctx!.control } : {}) },
    );
  },
});
