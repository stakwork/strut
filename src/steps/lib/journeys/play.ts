import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { shotSinkOf } from "../browser/_shared.js";
import { resolveAppPath } from "../app/_shared.js";
import { journeyModel } from "../../../journeys/model.js";
import { filesOf } from "../../../journeys/files.js";
import { MAIN_LINK } from "../../../journeys/web-driver.js";
import type { JourneysCapability } from "../../../journeys/runner.js";

/**
 * Play WEB journeys against a URL (docs/apps.md "Web journeys"): a folder of
 * journeys kept with something that is not an app here, each played in
 * fresh sessions of the server's browser — src/journeys/web.ts. A plain URL
 * has no shell, so a journey that runs a command (`check.run`, `seed.run`)
 * or reads `{{ env.* }}` fails at step 0 saying so; a package that runs the
 * app hands its own shell to `ctx.services.journeys.web`.
 */
export default defineStep({
  type: "journeys/play",
  description:
    "PLAY web journeys against a URL: a folder of journey YAML files (`<name>.yaml` — a one-line `claim` and the steps a person takes — `personas.yaml`, `fixtures/`) kept with a web app that is not an app on this server, each played in fresh sessions of the server's browser, a walkthrough (a frame per step) each. " +
    "`open: /path` opens a path on `url`. A journey that fails is played once more from the start: passing then, it is `flaky`. " +
    "`mode`: `full` (default) — `judge` steps ask a model (a few cents a journey); `free` — they are not judged. A plain URL has no shell: a journey with `check.run`, `seed.run` or `{{ env.* }}` fails at step 0. " +
    "Returns { app, target: web, results: [{ journey, claim, layer, pass, flaky?, failed?: { step, verb, expected, seen }, choices?: [fix-app, update-test], notJudged, walkthrough, cost }] } — what app/journey-report writes a report of.",
  input: z.object({
    url: z.string().url().describe("The web app's address: `open: /path` opens a path on it."),
    dir: z.string().describe("The journeys folder, relative to the job's (or run's) directory."),
    job: z.string().optional().describe("Another job whose directory `dir` is relative to."),
    journeys: z.array(z.string()).optional().describe("Only these journeys, by name; the ones the folder does not have are left out."),
    mode: z.enum(["free", "full"]).default("full"),
    model: z.string().optional().describe("The model `judge` steps ask (full mode); a sensible default when omitted."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const journeys = (ctx.services as { journeys?: JourneysCapability }).journeys;
    if (!journeys) throw new Error("journeys/play needs the journeys capability (ctx.services.journeys), which createStrut builds");
    const dir = await resolveAppPath(ctx, cfg.dir, cfg.job);
    const runId = ctx.runId || `journeys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return journeys.web({
      what: new URL(cfg.url).host,
      files: await filesOf(dir),
      ...(cfg.journeys?.length ? { journeys: cfg.journeys } : {}),
      links: { [MAIN_LINK]: cfg.url },
      mode: cfg.mode,
      runId,
      sink: shotSinkOf({ ...ctx, runId }),
      ...(cfg.mode === "full" ? { model: journeyModel(ctx, cfg.model) } : {}),
    });
  },
});
