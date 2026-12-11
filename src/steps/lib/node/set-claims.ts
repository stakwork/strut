import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { claimSpecSchema } from "../../../claims-schemas.js";

const EXAMPLE = `- id: rules
  type: node/set-claims
  config:
    node: "TaskKind/{{ input.kind }}"
    claims:
      - text: "The photo shows the whole page, in focus"
        checks:
          - type: acme/desk/judge-photo
            config: { photo: "{{ input.photo }}" }
      - text: "A person agrees it is the right page"
        checks:
          - description: "Someone looks at it: no step here can tell"`;

/**
 * What must hold of a package-owned graph node, EXACTLY (`kind: "node"`):
 * the caller's whole word on the node. Where `node/add-claim` adds one
 * claim, this is the list: a claim the caller spoke that the list drops is
 * retired, and a check the list changes is edited in place.
 */
export default defineStep({
  type: "node/set-claims",
  effect: "write",
  description:
    `Say everything that must hold of a package-owned graph node ("<Type>/<name>"), as one list: [{ text, checks }], each check { type, config } or { description }. ` +
    `EXACT for what the caller said before: a claim the list no longer carries is retired, a changed check is edited in place, and what anyone else said of the node is left as it is. ` +
    `Each check fires when asked (policy manual: node/judge, node/verify). Use it for a node that names a KIND of thing the package makes, whose instances node/judge then judges one by one. ` +
    `Fenced per package, as node/add-claim is. A check written for a person (an admin's page call) runs as that person when it is judged. ` +
    `Output: { claims: [{ id, text, checks: [{ id, name, external, type? }] }] }.\n\n${EXAMPLE}`,
  input: z.object({
    node: z.string().min(1).describe('The node as "<Type>/<name>" of a package-owned graph type.'),
    claims: z.array(claimSpecSchema).describe("The whole list: each { text, checks }. An empty list retires every claim the caller said of the node."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (ctx?.trial) throw new Error("node/set-claims is refused inside a trial");
    const cap = ctx?.services?.nodeClaims;
    if (!cap) throw new Error("node_claims_unavailable: node/set-claims needs the claims layer (a graph-backed strut server with claims on)");
    const r = await cap.setClaims({ node: cfg.node, claims: cfg.claims }, ctx);
    if (!("ok" in r)) throw new Error(r.error);
    return { claims: r.claims };
  },
});
