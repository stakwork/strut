import { z } from "zod";
import { defineStep } from "../../../core.js";
import { peerField, requireAuthoring, requirePeers } from "./_shared.js";

export default defineStep({
  type: "meta/list-workflows",
  description:
    "List published workflows — each one's name, description, category, active version, publisher stamp and `origin` (where it comes from when not made here: `package <name>`, changed here; `package <name>, followed from <address>`, a code change in that repository; `repo <address>, opened here`, changed here and committed with package/commit; `strut's own, from <address>`, put back at the next boot) — up to `limit` (default 100); the result carries `total` and a `hint` when the list was cut, so pass `query` then (keywords; every word must hit the name, category or description). Use to discover what exists before authoring — any workflow can be republished, run and its runs read except a SEALED one (a grading harness). meta/get-workflow for a workflow's YAML and versions.",
  input: z.object({
    query: z
      .string()
      .optional()
      .describe("Keywords to filter by — every word must hit the name, category or description. Omit to list everything (up to limit)."),
    limit: z.number().int().positive().optional().describe("Max workflows to return (default 100)."),
    peer: peerField,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.peer) return (await import("../../../peers.js")).listPeerWorkflows(requirePeers(ctx.services), cfg.peer, cfg.query, cfg.limit);
    return requireAuthoring(ctx.services).listWorkflows(cfg.query, cfg.limit);
  },
});
