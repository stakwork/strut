import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { advanceState, branchOfDream, dataDirOf } from "./_state.js";

const time = () => z.string().refine((s) => !Number.isNaN(Date.parse(s)), "an ISO 8601 time");

export default defineStep({
  type: "dream/done",
  effect: "write",
  // The dream's own bookkeeping, beside dream/turns and dream/changes.
  sealed: true,
  description:
    "Mark conversation turns as read by the dream: `cursor` and `since` are what dream/turns returned, and `changes` the `mark` dream/changes returned. The next dream starts after them. A mark only moves forward. " +
    "Call it once both are dealt with; a dream that fails before it reads them again.",
  input: z.object({
    tree: z.string().optional().default("Personal").describe("The tree whose dream read them, as dream/turns was given it."),
    cursor: z.record(z.string(), z.number().int().nonnegative()).describe("Conversation id → the last turn read, as dream/turns gave it."),
    since: time().optional().describe("Where the next dream/turns reads from (the conversations written since), as dream/turns gave it. Left out: where it was."),
    changes: z
      .object({
        points: z.record(z.string(), z.object({ at: time(), ref: z.string().optional() })),
        seen: z.record(z.string(), z.object({ at: time(), read: z.object({ stamp: z.number(), words: z.string(), all: z.string() }).optional() })),
        use: time().optional(),
      })
      .optional()
      .describe("How far dream/changes read, its `mark` as it gave it. Left out: where it was."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const state = await advanceState(dataDirOf(ctx, "dream/done"), cfg.tree, cfg.cursor, new Date(), await branchOfDream(ctx), cfg.since, cfg.changes);
    return { conversations: Object.keys(cfg.cursor).length, at: state.at };
  },
});
