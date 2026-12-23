import { z } from "zod";
import { defineStep } from "../../../core.js";
import { peerField, requireAuthoring, requirePeers } from "./_shared.js";

export default defineStep({
  type: "meta/get-step",
  description:
    "Read a step type's docs: description (with a YAML example), input (JSON Schema of its config) and output (JSON Schema of its result; absent when untyped); for a custom step also its `version`, and the `actor`, `job` and `runId` that published it. Pass source: true to also get a lib/custom step's TypeScript source — only needed to edit or mirror it, not to wire it into a workflow.",
  input: z.object({
    type: z.string().describe("Step type, e.g. 'http' or 'github/fetch-pr'"),
    source: z
      .boolean()
      .default(false)
      .describe("also return the step's TypeScript source (lib/custom steps only)"),
    peer: peerField.describe(
      "Read the step on THAT server instead of here: a peer's id, as strut/list-peers gives it (@acme-web → acme-web). There `input` is the config's fields as that server's form lists them (name, type, required, description), with no output schema. Only a read: nothing runs there.",
    ),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.peer) return (await import("../../../peer-reads.js")).readPeerStep(requirePeers(ctx.services), cfg.peer, cfg.type, { source: cfg.source });
    return requireAuthoring(ctx.services).getStep(cfg.type, { source: cfg.source });
  },
});
