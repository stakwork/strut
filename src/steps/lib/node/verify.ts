import { z } from "zod";
import { defineStep, workflowOf, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { PAGE_CALL } from "../../../graph/scope.js";

const EXAMPLE = `- id: qa
  type: node/verify
  config:
    node: "EnvTask/{{ input.slug }}"
    version: "{{ files.version }}"
    input:
      dir: "{{ input.dir }}"`;

/**
 * Verify a package-owned graph node's Claims (`kind: "node"`, Contract §5).
 * Runs executable Checks on the node's active Claims, records Evidence `ABOUT`
 * the node with `SourceContext.version = version` and `HAS_SOURCE -> StrutRun`
 * of the verifying run, and returns the node's verify result and ledger.
 * Fenced to graph types declared in the calling package's `graph/*.yaml`.
 */
export default defineStep({
  type: "node/verify",
  effect: "write",
  description:
    `Verify the Claims attached to a package-owned graph node ("<Type>/<name>", e.g. "EnvTask/sample-1") at a given version identifier or content hash. ` +
    `Runs each active executable Check with { ...input, node, version, runId }, records Evidence ABOUT the node with SourceContext.version = version ` +
    `and HAS_SOURCE pointing at the verifying StrutRun, and returns the pass result and computed ledger. ` +
    `Fenced per package: a package may only verify Claims on graph types declared in its own graph/*.yaml.\n\n${EXAMPLE}`,
  input: z.object({
    node: z.string().min(1).describe('The node subject as "<Type>/<name>" of a package-owned graph type, e.g. "EnvTask/sample-1".'),
    version: z.string().min(1).describe("Version identifier or content hash of the node being verified (recorded as SourceContext.version)."),
    input: z.record(z.string(), z.any()).default({}).describe("Input fields passed to each check step as {{ input.* }} (alongside node, version, runId)."),
    claims: z.array(z.string()).optional().describe("Optional claim ids to verify (default: every active claim on the node)."),
    explicit: z.boolean().optional().describe("Fire manual checks too (default true)."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (ctx?.trial) throw new Error("node/verify is refused inside a trial");
    const cap = ctx?.services?.nodeClaims;
    if (!cap) throw new Error("node_claims_unavailable: node/verify needs the claims layer (a graph-backed strut server with claims on)");
    const callerWorkflow = ctx?.frame?.workflow ?? (ctx?.workflow && ctx.workflow !== PAGE_CALL ? ctx.workflow : undefined);
    const key = ctx ? workflowOf(ctx) : undefined;
    return cap.verify({
      node: cfg.node,
      version: cfg.version,
      input: cfg.input,
      ...(cfg.claims ? { claims: cfg.claims } : {}),
      ...(cfg.explicit !== undefined ? { explicit: cfg.explicit } : {}),
      ...(key && key !== PAGE_CALL ? { key } : {}),
      ...(ctx?.runId ? { runId: ctx.runId } : {}),
      ...(ctx?.job ? { job: ctx.job } : {}),
      ...(ctx?.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
      ...(ctx?.principal ? { principal: ctx.principal } : {}),
      ...(ctx?.package ? { package: ctx.package } : {}),
      ...(callerWorkflow ? { callerWorkflow } : {}),
      ...(ctx?.app ? { app: ctx.app.name } : {}),
    });
  },
});
