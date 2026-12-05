import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

/**
 * A run pays a worker who held its task more than the task's pay: a start
 * fee, the time they spent, a bonus. The run works the amounts out (a
 * package's formula); strut pays them as ADJUSTMENTS (src/payments/ledger.ts),
 * at once, never held or taken back.
 *
 * Only a step of the run that asked, on a task it asked, to a worker who held
 * it — answered, passed on or let run out: the store reads the calling run
 * off its control, never this input. Each `kind` is paid once per worker and
 * task, so a replayed step pays nothing twice; in all, at most the type's
 * `limits.adjustSats` per worker and task, and nothing on a type without it.
 * Never an agent's tool: a run decides what it pays.
 */
export default defineStep({
  type: "task/adjust",
  effect: "write",
  description:
    "Pay a worker who held a task THIS run asked (answered, passed on or let run out) more than the task's pay: a start fee, their time, a bonus. " +
    "`task` is the `human` step's `task` output, `worker` the worker, `sats` the amount, `kind` what it is for (a short lowercase word: \"start\", \"time\"; \"bonus\" by default), `why` a note for staff. " +
    "Paid at once and never taken back. Each kind once per worker and task: the same again answers the first. In all at most the task type's `limits.adjustSats` per worker and task (`limit_reached` past it); a type without it pays no adjustments. " +
    "Charged where the task's pay is (the type owner's account, else this server's wallet); not in a run a visitor paid for. Not as an agent's tool. Answers { adjustment }.\n\n" +
    `- id: pay-time
  type: task/adjust
  config:
    task: "{{ rescue.task }}"
    worker: "{{ rescue.by }}"
    sats: "{{ minutes.total * 20 }}"
    kind: time`,
  input: z.object({
    task: z.string().min(1).describe("The task: the human step's `task` output."),
    worker: z.string().min(1).describe("The worker who held it (the human step's `by`, or another who held it)."),
    sats: z.coerce.number().positive().describe("The amount in sats (to the msat)."),
    kind: z.string().min(1).optional().describe('What it is for: a short lowercase word ("start", "time"); "bonus" by default. Paid once per worker and task.'),
    why: z.string().optional().describe("A note for staff."),
  }),
  output: z.object({
    adjustment: z.object({
      key: z.string(),
      worker: z.string(),
      kind: z.string(),
      type: z.string(),
      msat: z.number(),
      at: z.number(),
      why: z.string().optional(),
      by: z.string().optional(),
      ref: z.string().optional(),
      owner: z.string().optional(),
    }),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    if (ctx?.agentTool) throw new Error("task/adjust: a run's step, never an agent's tool — a run decides what it pays");
    const tasks = ctx?.services?.tasks;
    if (!tasks?.runAdjust) throw new Error("task/adjust: this server's task store pays no adjustments (ctx.services.tasks.runAdjust)");
    return tasks.runAdjust(
      { task: cfg.task, worker: cfg.worker, sats: cfg.sats, ...(cfg.kind ? { kind: cfg.kind } : {}), ...(cfg.why?.trim() ? { why: cfg.why } : {}) },
      { ...(ctx!.control ? { control: ctx!.control } : {}) },
    );
  },
});
