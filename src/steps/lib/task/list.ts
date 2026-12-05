import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { workerCall } from "./_shared.js";

/**
 * The tasks a worker may pick from (plans/human-steps.md §5.1): every open
 * task they could take, of the types THIS app draws that are saved `pick`,
 * with what each asks. Only such a type's: of any other a worker is handed
 * the next task and sees no other, which is what keeps a test from being
 * told apart and the easy tasks from being chosen. Nothing is taken:
 * `task/next { task }` takes the one they choose.
 */
export default defineStep({
  type: "task/list",
  effect: "read",
  worker: true,
  description:
    "A WORKER's page lists the tasks its viewer may pick from (the kit's useOpenTasks): { tasks: [{ task, type, show, payMsat }], more? } — every open task they could take now, whatever they hold, " +
    "of the task types this app draws that are saved `pick: true` (or of `type` alone), in the order task/next hands them out, at most 100 (more: true when there are others). " +
    "show is what the task asks, as task/next would show it; payMsat what an answer earns were it taken now. task/next { task } takes the one they choose. " +
    "A type not saved pick lists nothing: its workers are handed the next task. Nothing is taken or held by listing. Only an app page's own call, as its viewer.",
  input: z.object({
    type: z.string().min(1).optional().describe("One task type, drawn by this app; every pick type the worker may take here when left out."),
  }),
  output: z.object({
    tasks: z.array(z.object({ task: z.string(), type: z.string(), show: z.unknown(), payMsat: z.number(), payUnit: z.union([z.string(), z.record(z.string(), z.string())]).optional() })),
    more: z.literal(true).optional(),
  }),
  async run(cfg, ctx?: StepContext) {
    const { tasks, actor, app, address } = workerCall("task/list", ctx);
    // A host's own store may list none: nothing to pick, as far as it says.
    if (!tasks.openFor) return { tasks: [] };
    return tasks.openFor(actor, { app, ...(cfg.type === undefined ? {} : { type: cfg.type }), ...(address ? { address } : {}) });
  },
});
