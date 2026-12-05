import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { JourneysCapability } from "../../../journeys/runner.js";
import { CLAIMS_OFF } from "../../../claims-schemas.js";

/**
 * An app's CLAIMS as they stand (plans/journey-claims.md): one per journey,
 * with its status on the live version, the newest play's verdict and its
 * walkthrough. Nothing is played: `app/verify` plays them. What strut's own
 * app draws for a `claims` deliverable.
 */
export default defineStep({
  type: "app/claims",
  effect: "read",
  description:
    "An app's CLAIMS — its journeys — as they stand, nothing played: { app, version, journeys: [{ journey, claim, status, verdict?, walkthrough?, at?, asserted? }] }, " +
    "`status` on the live version (supported, refuted; stale: the newest play was of an older version; unknown: never played). app/verify plays them.",
  input: z.object({ name: z.string().describe("The app's name.") }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const journeys = (ctx.services as { journeys?: JourneysCapability }).journeys;
    if (!journeys) throw new Error("app/claims needs the journeys capability (ctx.services.journeys)");
    const claims = await journeys.claims(cfg.name);
    if (!claims) throw new Error(CLAIMS_OFF);
    return claims;
  },
});
