import { z } from "zod";
import { defineStep } from "../../../core.js";
import { peerField, requireAuthoring, requirePeers } from "./_shared.js";

export default defineStep({
  type: "meta/get-workflow",
  description:
    "Read a workflow's YAML and its versions. Read it before changing it.",
  input: z.object({
    name: z.string().describe("Workflow name"),
    version: z.string().optional().describe("Version label; default the active one"),
    peer: peerField,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.peer) return (await import("../../../peers.js")).readPeerWorkflow(requirePeers(ctx.services), cfg.peer, cfg.name, cfg.version);
    return requireAuthoring(ctx.services).getWorkflow(cfg.name, cfg.version);
  },
});
