import { z } from "zod";
import { defineStep } from "../../../core.js";
import { peerField, requireAuthoring, requirePeers } from "./_shared.js";

export default defineStep({
  type: "meta/get-run",
  description:
    "Read one run as a tree: its summary, the deepest errors first, and its top-level steps with what ran below them rolled up. Use it to debug a run; `path` zooms into one node.",
  input: z.object({
    name: z.string().describe("Workflow name"),
    runId: z.string().describe("Run id"),
    path: z
      .string()
      .optional()
      .describe("Event path of the node to zoom into, e.g. `wf/items#3` or `wf/agent/042-bash`"),
    fullEvents: z
      .boolean()
      .default(false)
      .describe("Add input/output previews to every listed node, not only the focus"),
    peer: peerField,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const opts = { path: cfg.path, fullEvents: cfg.fullEvents };
    if (cfg.peer) return (await import("../../../peer-reads.js")).readPeerRun(requirePeers(ctx.services), cfg.peer, cfg.name, cfg.runId, opts);
    return requireAuthoring(ctx.services).getRun(cfg.name, cfg.runId, opts);
  },
});
