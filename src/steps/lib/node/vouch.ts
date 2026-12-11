import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

/**
 * Someone's word on one instance (a person's review of an answer): Evidence
 * ABOUT the node whose source is the instance, always `asserted`. Who
 * vouches is who called, never an input.
 */
export default defineStep({
  type: "node/vouch",
  effect: "write",
  description:
    `Record the caller's own verdict on one instance, against a claim on a package-owned graph node: { node, source, claim, check?, supports, content }. ` +
    `\`claim\` is the claim's id (node/set-claims answers them); \`check\` the external check it answers, when it answers one. Always asserted, by whoever called: a person on a page, else the package. ` +
    `Said again, it is the newest word, which decides. Output: { evidence }. Fenced per package, node and source alike.`,
  input: z.object({
    node: z.string().min(1).describe('The node that carries the claim, as "<Type>/<name>".'),
    source: z.string().min(1).describe('The instance, as "<Type>/<name>".'),
    claim: z.string().min(1).describe("The claim's id."),
    check: z.string().min(1).optional().describe("The check this answers: an external check of the claim."),
    supports: z.boolean().describe("true: the instance is as the claim says; false: it is not."),
    content: z.string().min(1).describe("What was found, in a sentence."),
    version: z.string().min(1).optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (ctx?.trial) throw new Error("node/vouch is refused inside a trial");
    const cap = ctx?.services?.nodeClaims;
    if (!cap) throw new Error("node_claims_unavailable: node/vouch needs the claims layer (a graph-backed strut server with claims on)");
    const r = await cap.vouch({ node: cfg.node, source: cfg.source, claim: cfg.claim, ...(cfg.check ? { check: cfg.check } : {}), supports: cfg.supports, content: cfg.content, ...(cfg.version ? { version: cfg.version } : {}) }, ctx);
    if (!("ok" in r)) throw new Error(r.error);
    return { evidence: r.evidence };
  },
});
