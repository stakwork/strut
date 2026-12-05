import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { TaskTypeInput } from "../../../tasks/tasks.js";
import { staffCall, seg } from "./_door.js";

const input = z.object({
  name: z.string().min(1),
  title: z.union([z.string(), z.record(z.string(), z.string())]).nullable().optional(),
  intro: z.union([z.string(), z.record(z.string(), z.string())]).nullable().optional(),
  app: z.string().min(1),
  answer: z.any(),
  leaseSeconds: z.number().optional(),
  withinHours: z.number().optional(),
  enabled: z.boolean().optional(),
  open: z.boolean().optional(),
  starter: z.boolean().optional(),
  retake: z.boolean().optional(),
  pick: z.boolean().optional(),
  paySats: z.number().optional(),
  paySchedule: z
    .object({
      startSats: z.number().optional(),
      minInspectSec: z.number().optional(),
      perMinuteSats: z.number().optional(),
      maxMinutes: z.number().optional(),
      bonusSats: z.number().optional(),
    })
    .nullable()
    .optional(),
  payUnit: z.union([z.string(), z.record(z.string(), z.string())]).nullable().optional(),
  holdHours: z.number().optional(),
  payOn: z.enum(["answer", "ok"]).nullable().optional(),
  limits: z.object({ budgetSats: z.number().optional(), perWorkerDay: z.number().optional(), adjustSats: z.number().optional() }).nullable().optional(),
  tests: z.record(z.string(), z.any()).nullable().optional(),
  copies: z.record(z.string(), z.any()).nullable().optional(),
  attachments: z.record(z.string(), z.any()).nullable().optional(),
  standing: z.record(z.string(), z.any()).nullable().optional(),
  round: z.record(z.string(), z.any()).nullable().optional(),
  onGroupSubmit: z.record(z.string(), z.any()).nullable().optional(),
  check: z.record(z.string(), z.any()).nullable().optional(),
  owner: z.string().min(1).nullable().optional(),
  keep: z.boolean().optional(),
  payPer: z.enum(["file", "answer"]).nullable().optional(),
});

/** Every field a type takes (`TaskTypeInput`) is one this step takes too: a
 *  field added there and not here fails to compile (task/set-type has the same). */
type FieldsMissed = Exclude<keyof TaskTypeInput, keyof z.infer<typeof input>>;
const everyTypeField: [FieldsMissed] extends [never] ? true : FieldsMissed = true;
void everyTypeField;

/** `staff/save-type` (plans/human-steps.md §9.3): Save a task type whole. */
export default defineStep({
  type: "staff/save-type",
  effect: "write",
  description: "Save a task type whole (PUT /tasks/types/:name): what is left out is the default (open to any signed-in worker, unpaid, no hold, no limits, no tests, no copies, no files with an answer, not standing, no round, no check; whether a paid open type qualifies newcomers on tests is the admin's). owner names who owns it and pays for its tasks from its account (left out: kept; null: the house). Answers { type }. Only the box's Workers app (an installed package's admin app), shown to an admin: the type's changedBy is that admin.",
  input,
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { name, ...type } = cfg;
    return staffCall(ctx, "staff/save-type", "PUT", `/tasks/types/${seg(name)}`, type);
  },
});
