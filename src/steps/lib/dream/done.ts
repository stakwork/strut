import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { advanceState, branchOfDream, dataDirOf } from "./_state.js";

const time = () => z.string().refine((s) => !Number.isNaN(Date.parse(s)), "an ISO 8601 time");
const point = () => z.object({ at: time(), ref: z.string().optional() });

export default defineStep({
  type: "dream/done",
  effect: "write",
  // The dream's own bookkeeping, beside dream/turns and dream/changes.
  sealed: true,
  description:
    "Mark conversation turns as read by the dream: `cursor`, `since` and `left` are what dream/turns returned, and `changes` the `mark` dream/changes returned. The next dream starts after them. A mark only moves forward. " +
    "Call it once both are dealt with; a dream that fails before it reads them again. `cost` is what this dream's model calls cost: `{ conversations, at, spent }` answers with what this tree's dreams have cost today (UTC), this one counted.",
  input: z.object({
    tree: z.string().optional().default("Personal").describe("The tree whose dream read them, as dream/turns was given it."),
    cursor: z.record(z.string(), z.number().int().nonnegative()).describe("Conversation id → the last turn read, as dream/turns gave it."),
    since: time().optional().describe("Where the next dream/turns reads from (the conversations written since), as dream/turns gave it. Left out: where it was."),
    left: z
      .record(z.string(), z.object({ before: time(), turns: z.array(z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])) }))
      .optional()
      .describe("The turns no dream has read before those marks, as dream/turns gave them: all there are. Left out: what was left before."),
    cost: z.number().nonnegative().optional().describe("What this dream's model calls cost, in dollars."),
    changes: z
      .object({
        points: z.record(z.string(), point()),
        left: z.record(z.string(), z.array(z.object({ from: point(), to: point() }))).optional(),
        seen: z.record(z.string(), z.object({ at: time(), read: z.object({ stamp: z.number(), words: z.string(), all: z.string() }).optional() })),
        use: time().optional(),
      })
      .optional()
      .describe("How far dream/changes read, its `mark` as it gave it. Left out: where it was."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const read = { cursor: cfg.cursor, ...(cfg.since ? { since: cfg.since } : {}), ...(cfg.left ? { left: cfg.left } : {}), ...(cfg.changes ? { changes: cfg.changes } : {}), ...(cfg.cost ? { cost: cfg.cost } : {}) };
    const state = await advanceState(dataDirOf(ctx, "dream/done"), cfg.tree, read, new Date(), await branchOfDream(ctx));
    return { conversations: Object.keys(cfg.cursor).length, at: state.at, spent: state.spent?.cost ?? 0 };
  },
});
