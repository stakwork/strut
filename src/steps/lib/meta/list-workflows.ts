import { z } from "zod";
import { defineStep } from "../../../core.js";
import { peerField, requireAuthoring, requirePeers } from "./_shared.js";

export default defineStep({
  type: "meta/list-workflows",
  description:
    "List published workflows with description, category, active version and `origin`, which says where a change goes: `followed from <address>`, a code change in that repository; `opened here`, committed with package/commit; `strut's own`, put back at the next boot. Pass `query` when the list is cut.",
  input: z.object({
    query: z
      .string()
      .optional()
      .describe("Keywords; every word must match the name, category or description"),
    limit: z.number().int().positive().optional().describe("Max workflows (default 100)"),
    peer: peerField,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.peer) return (await import("../../../peers.js")).listPeerWorkflows(requirePeers(ctx.services), cfg.peer, cfg.query, cfg.limit);
    return requireAuthoring(ctx.services).listWorkflows(cfg.query, cfg.limit);
  },
});
