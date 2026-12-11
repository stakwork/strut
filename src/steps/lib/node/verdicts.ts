import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";

/**
 * The verdicts on one instance (`node/judge`, `node/vouch`), by claim: each
 * check's newest, and a refutation wins. Read from the instance.
 */
export default defineStep({
  type: "node/verdicts",
  effect: "read",
  description:
    `What one instance was found to be: the verdicts whose source is \`source\` ("<Type>/<name>", a package-owned graph node), by claim. ` +
    `Output: { verdicts: [{ claim, text, status: "supported" | "refuted", assertedOnly, verdicts: [{ evidence, check?, supports, content?, mode?, by?, observedAt? }] }] }: each check's newest verdict on it, a refutation among them wins, and a check retired since still measured it then. ` +
    `An instance nothing judged answers an empty list. Fenced per package.`,
  input: z.object({
    source: z.string().min(1).describe('The instance, as "<Type>/<name>".'),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const cap = ctx?.services?.nodeClaims;
    if (!cap) throw new Error("node_claims_unavailable: node/verdicts needs the claims layer (a graph-backed strut server with claims on)");
    return { verdicts: await cap.verdicts({ source: cfg.source }, ctx) };
  },
});
