import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { checkSpecSchema } from "../../../claims-schemas.js";
import { PAGE_CALL } from "../../../graph/scope.js";

const EXAMPLE = `- id: add_qa
  type: node/add-claim
  config:
    node: "EnvTask/{{ input.slug }}"
    text: "Workspace files are dated on or before cut_date"
    checks:
      - type: exec
        config:
          cmd: "true"`;

/**
 * Author a Claim on a package-owned graph node (`kind: "node"`, Contract §5).
 * Fenced to graph types declared in the calling package's `graph/*.yaml`.
 */
export default defineStep({
  type: "node/add-claim",
  effect: "write",
  description:
    `Attach a Claim with executable Check(s) to a package-owned graph node ("<Type>/<name>", e.g. "EnvTask/sample-1"). ` +
    `Dynamically registers Claim —ABOUT→ <Type> and Evidence —ABOUT→ <Type> edge schemas on first write. ` +
    `Fenced per package: a package may only author Claims on graph types declared in its own graph/*.yaml. ` +
    `Pass sealed: true to store the Claim, Check(s), and Evidence in the reserved sealed namespace (refused for AI publishers). ` +
    `Output: { ok: true, id, checks }.\n\n${EXAMPLE}`,
  input: z.object({
    node: z.string().min(1).describe('The node subject as "<Type>/<name>" of a package-owned graph type, e.g. "EnvTask/sample-1".'),
    text: z.string().min(1).describe("ONE plain sentence about how the node should validate or behave."),
    checks: z.array(checkSpecSchema).min(1).describe("At least one check instrument ({ type, config } or { description })."),
    sealed: z.boolean().optional().describe("Store the claim, its checks, and its evidence in the sealed namespace. Refused for AI publishers."),
  }),
  output: z.object({
    ok: z.literal(true),
    id: z.string(),
    checks: z.array(z.string()),
  }),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (ctx?.trial) throw new Error("node/add-claim is refused inside a trial");
    const cap = ctx?.services?.nodeClaims;
    if (!cap) throw new Error("node_claims_unavailable: node/add-claim needs the claims layer (a graph-backed strut server with claims on)");
    const callerWorkflow = ctx?.frame?.workflow ?? (ctx?.workflow && ctx.workflow !== PAGE_CALL ? ctx.workflow : undefined);
    const r = await cap.addClaim({
      node: cfg.node,
      text: cfg.text,
      checks: cfg.checks,
      ...(cfg.sealed ? { sealed: true } : {}),
      ...(ctx?.package ? { package: ctx.package } : {}),
      ...(callerWorkflow ? { callerWorkflow } : {}),
      ...(ctx?.agentTool ? { agentTool: true } : {}),
      ...(ctx?.actor ? { actor: ctx.actor } : {}),
      ...(ctx?.app ? { app: ctx.app.name } : {}),
    });
    if (!("ok" in r)) throw new Error(r.error);
    return r;
  },
});
