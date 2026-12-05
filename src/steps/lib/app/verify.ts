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
    "RUN THE TESTS: play the JOURNEYS of the apps on this server (or `apps`; `journeys` by name) as their apps' claims — each journey file is a claim about its app, checked by playing it on a throwaway copy of this strut — and record each play as evidence about the app's live version. " +
    "`mode`: `full` (default) — the apps' real AI, `judge` steps ask a model (a few cents a journey); `free` — deterministic, recorded answers, `judge` not judged. " +
    "Returns { mode, recorded, passed, failed, notPlayed, cost, apps: [{ app, version, journeys: [{ journey, claim, status, verdict?, walkthrough?, at?, asserted?, played?, notPlayed? }] }] }: " +
    "`status` is the claim's on the live version (supported, refuted; stale: its newest play was of an older version; unknown: never played), `verdict` where it stopped, `walkthrough` a frame per step, `notPlayed` why a journey said nothing about its app. " +
    "Where this server keeps no claims (`recorded: false`) the plays are answered the same way and nothing is kept.",
  input: z.object({
    apps: z.array(z.string()).optional().describe("Only these apps, by name; every app with journeys when omitted."),
    journeys: z.array(z.string()).optional().describe("Only these journeys, by name."),
    mode: z.enum(["free", "full"]).default("full"),
    model: z.string().optional().describe("The model `judge` steps ask (full mode); a sensible default when omitted."),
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
