import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { JourneysCapability } from "../../../journeys/runner.js";

/**
 * RUN THE TESTS (plans/journey-claims.md): each app's journeys are its
 * CLAIMS — recorded from its live version's `journeys/`, then played, each
 * on a throwaway copy of this strut, as its claim's check. What the
 * `journeys` workflow runs. A failure never blocks anything: it is a claim
 * refuted on that version, with where the journey stopped and its
 * walkthrough.
 */
export default defineStep({
  type: "app/verify",
  description:
    "Run the tests: play the journeys of this server's apps, each on a throwaway copy of this server, and record each play as evidence on its app's live version. " +
    "`mode`: `full` (default) uses real AI and judges `judge` steps (a few cents a journey); `free` replays recorded answers and skips `judge`. " +
    "Each journey's `status` is supported, refuted, stale (last played on an older version) or unknown (never played).",
  input: z.object({
    apps: z.array(z.string()).optional().describe("Only these apps; every app with journeys when omitted."),
    journeys: z.array(z.string()).optional().describe("Only these journeys, by name."),
    mode: z.enum(["free", "full"]).default("full"),
    model: z.string().optional().describe("The model `judge` steps use in full mode."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const journeys = (ctx.services as { journeys?: JourneysCapability }).journeys;
    if (!journeys) throw new Error("app/verify needs the journeys capability (ctx.services.journeys), which createStrut builds when it serves its UI");
    return journeys.verify(
      { mode: cfg.mode, ...(cfg.apps?.length ? { apps: cfg.apps } : {}), ...(cfg.journeys?.length ? { journeys: cfg.journeys } : {}), ...(cfg.model ? { model: cfg.model } : {}) },
      ctx,
    );
  },
});
