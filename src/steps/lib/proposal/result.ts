import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { PROPOSAL_OUTPUT_MAX, proposalOutputText, proposalsOf } from "../../../proposals.js";

/** The rest of an applied proposal's output, for the agent that proposed it
 *  (plans/proposals.md §5): its `[proposal-result]` entry carries the first
 *  PROPOSAL_OUTPUT_MAX characters and names this read, with `from`, for what
 *  did not fit. A read (`effect: read`), so a conversation's turn runs it
 *  through meta/run-step too. Only the proposer's: the run's job, or its
 *  person; on a strut with no people (no actor or principal on the card or
 *  the run), anyone's. */
export default defineStep({
  type: "proposal/result",
  effect: "read",
  description:
    "The output of an applied proposal you made, as text, a page at a time: { id, status, text, from, total, next? }. " +
    `Its [proposal-result] line already carries the first ${PROPOSAL_OUTPUT_MAX} characters; \`from\` reads on from there, and \`next\` is where the following page starts when there is more.`,
  input: z.object({
    id: z.string().min(1).describe("The proposal id, from its [proposal-result] line."),
    from: z.number().int().min(0).default(0).describe("The character to start at."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const cap = proposalsOf(ctx.services);
    if (!cap) throw new Error("proposal/* steps need strut's proposals (ctx.services.proposals); the standard strut server provides them.");
    const p = await cap.get(cfg.id);
    const same = (a: string | undefined, b: string | undefined) => !!a && a === b;
    const mine =
      !!p &&
      (same(p.by.job, ctx.job) ||
        same(p.by.actor, ctx.actor) ||
        same(p.by.principal, ctx.principal) ||
        !(p.by.actor || p.by.principal || ctx.actor || ctx.principal));
    if (!p || !mine) throw new Error(`No proposal "${cfg.id}" of yours`);
    if (p.status !== "applied") return { id: p.id, status: p.status, text: "", from: 0, total: 0 };
    const all = p.result?.output === undefined ? "" : proposalOutputText(p.result.output);
    const text = all.slice(cfg.from, cfg.from + PROPOSAL_OUTPUT_MAX);
    const next = cfg.from + text.length;
    return { id: p.id, status: p.status, text, from: cfg.from, total: all.length, ...(next < all.length ? { next } : {}) };
  },
});
