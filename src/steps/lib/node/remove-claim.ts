import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

const EXAMPLE = `- id: drop
  type: node/remove-claim
  config:
    node: "EnvTask/{{ input.slug }}"
    claim: "{{ input.claim }}"`;

/**
 * Take a Claim off a package-owned graph node (`kind: "node"`, Contract §5).
 * Fenced to graph types declared in the calling package's `graph/*.yaml`.
 */
export default defineStep({
  type: "node/remove-claim",
  effect: "write",
  description:
    `Take a Claim off a package-owned graph node ("<Type>/<name>", e.g. "EnvTask/sample-1"). A claim that is about another node too stays on it (retired: false); a claim about nothing else is retired (retired: true). ` +
    `Never deleted: its evidence and history stay. An agent that calls this takes off only the claims it wrote. ` +
    `Fenced per package: a package may only remove Claims from graph types declared in its own graph/*.yaml. ` +
    `Output: { ok: true, id, retired }.\n\n${EXAMPLE}`,
  input: z.object({
    node: z.string().min(1).describe('The node subject as "<Type>/<name>" of a package-owned graph type, e.g. "EnvTask/sample-1".'),
    claim: z.string().min(1).describe("The claim's id, as node/claims or node/add-claim gave it."),
  }),
  output: z.object({
    ok: z.literal(true),
    id: z.string(),
    retired: z.boolean(),
  }),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (ctx?.trial) throw new Error("node/remove-claim is refused inside a trial");
    const cap = ctx?.services?.nodeClaims;
    if (!cap) throw new Error("node_claims_unavailable: node/remove-claim needs the claims layer (a graph-backed strut server with claims on)");
    const r = await cap.remove({ node: cfg.node, claim: cfg.claim }, ctx);
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
