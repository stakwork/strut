import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

const EXAMPLE = `- id: share
  type: node/attach-claim
  config:
    node: "EnvTask/{{ input.slug }}"
    claim: "{{ input.claim }}"`;

/**
 * Share an existing Claim with a package-owned graph node (`kind: "node"`,
 * Contract §5). Fenced to graph types declared in the calling package's
 * `graph/*.yaml`.
 */
export default defineStep({
  type: "node/attach-claim",
  effect: "write",
  description:
    `Attach an EXISTING Claim to a package-owned graph node ("<Type>/<name>", e.g. "EnvTask/sample-1"): how one claim is shared by several nodes, never by copying it. Its checks come along, and each node keeps its own status. ` +
    `Idempotent: a claim already on the node is a no-op (attached: false). ` +
    `Fenced per package: a package may only attach Claims to graph types declared in its own graph/*.yaml. ` +
    `Output: { ok: true, id, attached }.\n\n${EXAMPLE}`,
  input: z.object({
    node: z.string().min(1).describe('The node subject as "<Type>/<name>" of a package-owned graph type, e.g. "EnvTask/sample-1".'),
    claim: z.string().min(1).describe("The claim's id, as node/claims or node/add-claim gave it."),
  }),
  output: z.object({
    ok: z.literal(true),
    id: z.string(),
    attached: z.boolean(),
  }),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (ctx?.trial) throw new Error("node/attach-claim is refused inside a trial");
    const cap = ctx?.services?.nodeClaims;
    if (!cap) throw new Error("node_claims_unavailable: node/attach-claim needs the claims layer (a graph-backed strut server with claims on)");
    const r = await cap.attach({ node: cfg.node, claim: cfg.claim }, ctx);
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
