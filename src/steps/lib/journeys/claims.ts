import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { JourneysCapability } from "../../../journeys/runner.js";
import { CLAIMS_OFF } from "../../../claims-schemas.js";

/**
 * A NODE's claims as they stand (plans/workspace-journey-claims.md): the
 * journeys strut played for a node a package keeps (a workspace), one claim
 * each, with its status, the newest play's verdict and its walkthrough.
 * Nothing is played: the package that runs the node plays them
 * (`journeys.web` with `node`). What strut's own app draws for a `claims`
 * deliverable of a node.
 */
export default defineStep({
  type: "journeys/claims",
  effect: "read",
  description:
    "A node's CLAIMS — the journeys played for it, a workspace's — as they stand, nothing played: { node, journeys: [{ journey, claim, status, verdict?, walkthrough?, at?, asserted? }] }, " +
    "`status` on the newest version played (supported, refuted; stale: a later play was of other code; unknown: never played).",
  input: z.object({
    type: z.string().describe("The node's graph type: Workspace."),
    name: z.string().describe("Its name: stadeum."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const journeys = (ctx.services as { journeys?: JourneysCapability }).journeys;
    if (!journeys) throw new Error("journeys/claims needs the journeys capability (ctx.services.journeys)");
    const claims = await journeys.nodeClaims({ type: cfg.type, name: cfg.name });
    if (!claims) throw new Error(CLAIMS_OFF);
    return claims;
  },
});
