import { z } from "zod";
import { defineStep } from "../../../core.js";
import { peerField, requireAuthoring, requirePeers } from "./_shared.js";

export default defineStep({
  type: "meta/get-workflow",
  description:
    "Get a published workflow's full YAML source plus version metadata. Defaults to the active version; pass `version` for a specific one. `source` says which door wrote the version (`seed`: strut puts it back at the next boot; `agent`: the meta surface), `actor` who published it, and `job` and `runId` the job and run that made it, when one did. Read before republishing with meta/publish-workflow.",
  input: z.object({
    name: z.string().describe("Workflow name"),
    version: z.string().optional().describe("Optional specific version. Defaults to the active version."),
    peer: peerField,
  }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.peer) return (await import("../../../peers.js")).readPeerWorkflow(requirePeers(ctx.services), cfg.peer, cfg.name, cfg.version);
    return requireAuthoring(ctx.services).getWorkflow(cfg.name, cfg.version);
  },
});
