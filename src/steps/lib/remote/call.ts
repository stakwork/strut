import { z } from "zod";
import { coerceJsonArg, defineStep, TRIAL_HELD, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { remoteOf, withCharge } from "./_shared.js";

/**
 * Call a TOOL another strut server sells (plans/paid-runs.md §6, §10):
 * `POST <seller>/public/steps/:type/run { config }`, the credit held there
 * presented. One call, answered when it returns. The seller's door takes
 * no key, so it is never sent again: a call that failed THERE (and was
 * charged) is `failed_charged:`, one whose answer was lost `may_have_run:`
 * — neither says "try again". What the seller charged is this step's cost
 * (`withCharge`). Refused in a stranger's run or a peer's (decision 16).
 */
export default defineStep({
  type: "remote/call",
  effect: "write",
  description:
    "Call a tool (a step) another strut server sells, with its config, and get its output. Find its tools and their input with remote/list first. " +
    "It spends credit this server already holds there and never pays; with too little it fails, and an admin buys more with remote/buy-credit.",
  input: z.object({
    url: z.string().describe("the seller's base URL, https, as given to remote/list"),
    type: z.string().min(1).describe("step type, as remote/list names it"),
    config: z.preprocess(coerceJsonArg, z.record(z.string(), z.unknown())).optional().describe("the step's config, per its `input` in remote/list"),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    // A trial buys nothing from another strut (src/trials.ts).
    if (ctx.trial) throw new Error(`${TRIAL_HELD} — the call to ${cfg.url} was not made`);
    const out = await remoteOf(ctx, "remote/call").call(cfg.url, cfg.type, cfg.config ?? {}, { ...(ctx.control ? { control: ctx.control } : {}) });
    return withCharge(out, out.credit?.charged_usd);
  },
});
