import { z } from "zod";
import { defineStep } from "../../../core.js";
import { peerField, requireAuthoring, requirePeers } from "./_shared.js";

export default defineStep({
  type: "meta/list-steps",
  description:
    "List step types by path, like a filesystem. meta/search-steps finds one by what it does.",
  input: z.object({
    path: z
      .string()
      .default("steps")
      .describe("'steps', 'steps/core', 'steps/lib', 'steps/lib/<namespace>' or 'steps/custom'"),
    peer: peerField,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.peer) return (await import("../../../peer-reads.js")).listPeerSteps(requirePeers(ctx.services), cfg.peer, cfg.path);
    return requireAuthoring(ctx.services).listSteps(cfg.path);
  },
});
