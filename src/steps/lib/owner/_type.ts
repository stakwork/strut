import { z } from "zod";
import type { OwnerTypeInput } from "../../../tasks/tasks.js";

const localText = z.union([z.string(), z.record(z.string(), z.string())]);

/** What `owner/save-type` takes: the owner, the type's name, and the fields
 *  an owner's door saves (`OwnerTypeInput`) — none an admin's alone, which
 *  it refuses by name (`.strict()`) rather than drop. */
export const ownerTypeInput = z.object({
  owner: z.string().min(1),
  name: z.string().min(1),
  title: localText.nullable().optional(),
  intro: localText.nullable().optional(),
  app: z.string().min(1),
  answer: z.any(),
  leaseSeconds: z.number().optional(),
  withinHours: z.number().optional(),
  enabled: z.boolean().optional(),
  open: z.boolean().optional(),
  retake: z.boolean().optional(),
  pick: z.boolean().optional(),
  paySats: z.number().optional(),
  payUnit: localText.nullable().optional(),
  holdHours: z.number().optional(),
  payOn: z.enum(["answer", "ok"]).nullable().optional(),
  limits: z.object({ budgetSats: z.number().optional(), perWorkerDay: z.number().optional() }).nullable().optional(),
  tests: z.record(z.string(), z.any()).nullable().optional(),
  copies: z.record(z.string(), z.any()).nullable().optional(),
  attachments: z.record(z.string(), z.any()).nullable().optional(),
  publicRuns: z.boolean().optional(),
}).strict();

/** Every field an owner's door saves is one this step takes: a field added
 *  to `OwnerTypeInput` and not here fails to compile. */
type FieldsMissed = Exclude<keyof OwnerTypeInput, keyof z.infer<typeof ownerTypeInput>>;
const everyTypeField: [FieldsMissed] extends [never] ? true : FieldsMissed = true;
void everyTypeField;
