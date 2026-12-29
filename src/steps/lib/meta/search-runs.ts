import { z } from "zod";
import { defineStep } from "../../../core.js";
import { peerField, requireAuthoring, requirePeers } from "./_shared.js";

export default defineStep({
  type: "meta/search-runs",
  description:
    "Regex-search the events of a workflow's recent runs, to see which runs hit something and how often; meta/get-run reads one. Tool outputs are cut at about 1500 chars in the log, so a match deep in long output can be missed.",
  input: z.object({
    name: z.string().describe("Workflow name"),
    pattern: z
      .string()
      .describe("JavaScript regex, matched against each event's JSON line"),
    runIds: z
      .array(z.string())
      .optional()
      .describe("Runs to search; default the newest runLimit"),
    runLimit: z
      .number()
      .int()
      .positive()
      .default(20)
      .describe("Recent runs to scan"),
    maxMatches: z
      .number()
      .int()
      .positive()
      .default(50)
      .describe("Stop after this many; narrow the pattern rather than raising it"),
    ignoreCase: z.boolean().default(true).describe("Case-insensitive"),
    trials: z.boolean().optional().describe("Also trial runs (test samples)"),
    peer: peerField,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const opts = { runIds: cfg.runIds, runLimit: cfg.runLimit, maxMatches: cfg.maxMatches, ignoreCase: cfg.ignoreCase, ...(cfg.trials ? { trials: true } : {}) };
    if (cfg.peer) return (await import("../../../peer-reads.js")).searchPeerRuns(requirePeers(ctx.services), cfg.peer, cfg.name, cfg.pattern, opts);
    return requireAuthoring(ctx.services).searchRuns(cfg.name, cfg.pattern, opts);
  },
});
