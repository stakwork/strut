import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { PeersCapability } from "../../../peers.js";

/**
 * The peers this strut may call (plans/federation.md §3), as an agent reads
 * them before `strut/run-workflow`: each one's id, and what the host said it
 * holds — a label, a description, its repositories — so "the sphinx-apps
 * server" or "the mixer's code" leads to the right id instead of a guess.
 * Never a token or a base URL: neither helps the model choose.
 */
const selfShape = z.object({
  id: z.string().optional(),
  label: z.string().optional(),
  description: z.string().optional(),
  repos: z.array(z.string()).optional(),
});

export default defineStep({
  type: "strut/list-peers",
  description:
    "List the other strut servers strut/run-workflow can run a workflow on. `self` is this server; a peer's `id` is what strut/run-workflow's `peer` takes (a person types @<id>), and its `repos` say what code it holds.",
  input: z.object({}),
  output: z.object({
    self: selfShape.optional(),
    peers: z.array(
      z.object({
        id: z.string(),
        label: z.string().optional(),
        description: z.string().optional(),
        repos: z.array(z.string()).optional(),
      }),
    ),
  }),
  async run(_cfg, ctx: StepContext<StrutCapabilities & { peers?: PeersCapability }>) {
    const peers = ctx.services?.peers;
    if (!peers) {
      throw new Error(
        "strut/list-peers needs the peers capability (ctx.services.peers) — the standard strut server provides it; a bare runWorkflow bag does not",
      );
    }
    const self = await peers.self();
    return {
      ...(self && Object.keys(self).length ? { self } : {}),
      peers: (await peers.list()).map(({ id, label, description, repos }) => ({
        id,
        ...(label ? { label } : {}),
        ...(description ? { description } : {}),
        ...(repos?.length ? { repos } : {}),
      })),
    };
  },
});
