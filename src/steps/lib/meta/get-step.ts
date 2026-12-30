import { z } from "zod";
import { defineStep } from "../../../core.js";
import { peerField, requireAuthoring, requirePeers } from "./_shared.js";

export default defineStep({
  type: "meta/get-step",
  description:
    "Read a step type's docs: its description, a YAML example, its config's schema and its output's. `source: true` adds a lib or custom step's TypeScript source, needed only to edit or copy it.",
  input: z.object({
    type: z.string().describe("Step type, e.g. 'github/fetch-pr'"),
    source: z
      .boolean()
      .default(false)
      .describe("Also return the TypeScript source"),
    peer: peerField.describe(
      "Read on this peer instead: its id from strut/list-peers (@acme-web → acme-web). There `input` lists the config's fields, with no output schema.",
    ),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.peer) return (await import("../../../peer-reads.js")).readPeerStep(requirePeers(ctx.services), cfg.peer, cfg.type, { source: cfg.source });
    return requireAuthoring(ctx.services).getStep(cfg.type, { source: cfg.source });
  },
});
