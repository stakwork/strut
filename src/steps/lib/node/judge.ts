import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

const EXAMPLE = `- id: check
  type: node/judge
  config:
    node: "TaskKind/{{ input.kind }}"
    source: "TaskAnswer/{{ input.answer }}"
    input:
      photo: "{{ input.photo }}"`;

/**
 * Judge ONE INSTANCE against what must hold of a package-owned graph node:
 * one rule, many instances. The claims are about `node` (a kind of thing
 * the package makes); `source` is one it made, another node of the
 * package's. Each verdict is Evidence ABOUT the node whose source is the
 * instance, so an instance's verdicts are read from the instance
 * (`node/verdicts`), however often the rule has been judged.
 */
export default defineStep({
  type: "node/judge",
  effect: "write",
  description:
    `Judge one instance against the claims on a package-owned graph node: \`node\` ("<Type>/<name>") carries the claims, \`source\` ("<Type>/<name>", a node of the same package's) is the one thing judged. ` +
    `Runs each executable check of the caller's claims on the node now, with { ...input, node, version, source } as its input, and records each verdict as Evidence ABOUT the node whose source is the instance. ` +
    `Where node/verify measures the node itself at a version, this measures one of many things made under it: judged again, an instance is measured again, and its newest verdict decides. ` +
    `A check runs as the person it was written for (node/set-claims from a person's call), never as whoever made the instance. An external check runs nothing and is listed, for node/vouch. ` +
    `Output: { node, source, version, verdicts: [{ claim, text, check, name, supports, content, mode, evidence } | { …, external: true } | { …, skipped, reason }], evidence, costUsd }. ` +
    `Fenced per package, node and source alike.\n\n${EXAMPLE}`,
  input: z.object({
    node: z.string().min(1).describe('The node that carries the claims, as "<Type>/<name>".'),
    source: z.string().min(1).describe('The instance judged, as "<Type>/<name>": a node of the same package\'s.'),
    input: z.record(z.string(), z.any()).default({}).describe("Input fields passed to each check step as {{ input.* }} (alongside node, version, source)."),
    claims: z.array(z.string()).optional().describe("Optional claim ids to judge by (default: every claim the caller has on the node)."),
    version: z.string().min(1).optional().describe("What the node was when the instance was made, when the package keeps a version of it."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (ctx?.trial) throw new Error("node/judge is refused inside a trial");
    const cap = ctx?.services?.nodeClaims;
    if (!cap) throw new Error("node_claims_unavailable: node/judge needs the claims layer (a graph-backed strut server with claims on)");
    return cap.judge({ node: cfg.node, source: cfg.source, input: cfg.input, ...(cfg.claims ? { claims: cfg.claims } : {}), ...(cfg.version ? { version: cfg.version } : {}) }, ctx);
  },
});
