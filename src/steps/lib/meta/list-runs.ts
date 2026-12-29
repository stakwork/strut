import { z } from "zod";
import { defineStep } from "../../../core.js";
import { peerField, requireAuthoring, requirePeers } from "./_shared.js";

export default defineStep({
  type: "meta/list-runs",
  description:
    "List a workflow's past runs, newest first, with status and timing. meta/get-run reads one.",
  input: z.object({
    name: z.string().describe("Workflow name"),
    limit: z.number().int().positive().default(20).describe("Max runs"),
    trials: z.boolean().optional().describe("Also trial runs (test samples)"),
    peer: peerField,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.peer) return (await import("../../../peer-reads.js")).listPeerRuns(requirePeers(ctx.services), cfg.peer, cfg.name, cfg.limit);
    return requireAuthoring(ctx.services).listRuns(cfg.name, cfg.limit, undefined, cfg.trials);
  },
});
