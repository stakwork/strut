import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { remoteOf } from "./_shared.js";

/**
 * What another strut server SELLS (plans/paid-runs.md §10 "Another strut"):
 * its public door's `runnable` list — every workflow and tool anyone may
 * run there, with its price — and the credit this strut holds there. No
 * peer record: any strut server's URL. A read; nothing is spent.
 */
export default defineStep({
  type: "remote/list",
  effect: "read",
  description:
    "List what another strut server sells to run, at what price, and the credit this server holds there. Any strut server's URL works, no peer record needed. " +
    "A run costs base + markup × its cost there, in dollars, and needs `reserve` of credit to start; a free item needs none. Run one with remote/run-workflow or remote/call.",
  input: z.object({
    url: z.string().describe("the seller's base URL, https"),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    return remoteOf(ctx, "remote/list").list(cfg.url);
  },
});
