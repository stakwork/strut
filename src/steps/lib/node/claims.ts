import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

const EXAMPLE = `- id: checks
  type: node/claims
  config:
    node: "EnvTask/{{ input.slug }}"`;

/**
 * Read the Claims on a package-owned graph node (`kind: "node"`, Contract §5).
 * Fenced to graph types declared in the calling package's `graph/*.yaml`.
 */
export default defineStep({
  type: "node/claims",
  effect: "read",
  description:
    `The active Claims on a package-owned graph node ("<Type>/<name>", e.g. "EnvTask/sample-1"), nothing verified: { node, claims: [{ id, text, speaker?, status, count, latest?, checks }] }. ` +
    `status is computed from evidence on the newest version verified: supported | refuted | stale (the evidence is about an older version) | unknown (never verified); latest is the newest evidence's word, and checks are each claim's instruments. ` +
    `Fenced per package: a package may only read Claims on graph types declared in its own graph/*.yaml.\n\n${EXAMPLE}`,
  input: z.object({
    node: z.string().min(1).describe('The node subject as "<Type>/<name>" of a package-owned graph type, e.g. "EnvTask/sample-1".'),
  }),
  output: z.object({ node: z.string(), claims: z.array(z.any()) }),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const cap = ctx?.services?.nodeClaims;
    if (!cap) throw new Error("node_claims_unavailable: node/claims needs the claims layer (a graph-backed strut server with claims on)");
    // Who asks is this step's context, as the runner made it: only a sealed caller reads sealed claims.
    const r = await cap.list({ node: cfg.node }, ctx);
    if (!("ok" in r)) throw new Error(r.error);
    return { node: r.node, claims: r.claims };
  },
});
