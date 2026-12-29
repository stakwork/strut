import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { shotSinkOf } from "../browser/_shared.js";
import { resolveAppPath } from "./_shared.js";
import { journeyModel } from "../../../journeys/model.js";
import type { JourneysCapability } from "../../../journeys/runner.js";
import { journeyCheckResult } from "../../../journeys/claims.js";

/**
 * Play an app's JOURNEYS (plans/app-journeys.md): the YAML files in its
 * `journeys/`, each on a throwaway copy of this strut in strut's own app
 * host, in the server's browser — src/journeys/. A failure is a result,
 * never an error: the step that failed, what was expected and seen, and the
 * two choices (fix the app, update the test). With one `journey` it also
 * answers as that journey's CLAIM's check (plans/journey-claims.md): what
 * the verify pass reads when someone runs the tests. With `spec` it plays a
 * journey the app does not hold (specs/EVAL_SPEC.md §6), and with no `app`
 * the newest app here: in a fresh strut, the one a case's work made.
 */
export default defineStep({
  type: "app/journey",
  description:
    "Play an app's journeys (the YAML files in its `journeys/`), each on a throwaway copy of this server, so nothing live is touched; app/verify plays live versions and records the results. " +
    "`mode`: `free` (default) replays recorded model answers and skips `judge` steps; `full` uses real AI and judges (a few cents a journey). " +
    "`needsFullRun` says nothing about the app: free mode had no recording, so run once in full mode.",
  input: z
    .object({
      app: z.string().optional().describe("The app's name; the newest app here when omitted."),
      journey: z.string().optional().describe("One journey, by file name (journeys/<name>.yaml); all when omitted. With `spec`, the name it plays as."),
      spec: z.string().optional().describe("One journey's YAML, played instead of the app's files."),
      journeys: z.array(z.string()).optional().describe("Only these journeys, by name."),
      version: z.string().optional().describe("A published version; the live one when omitted. Not with `path`."),
      path: z.string().optional().describe("An unpublished app directory, relative to the job's directory."),
      job: z.string().optional().describe("With `path`: another job whose directory it is in."),
      mode: z.enum(["free", "full"]).default("free"),
      model: z.string().optional().describe("The model `judge` steps use in full mode."),
    })
    .refine((q) => !(q.path && q.version), { message: "app/journey takes `path` (a directory, unpublished) or `version`, not both" })
    .refine((q) => !(q.spec && q.journeys?.length), { message: "app/journey plays one `spec` journey: name it with `journey`, not `journeys`" }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const journeys = (ctx.services as { journeys?: JourneysCapability }).journeys;
    if (!journeys) throw new Error("app/journey needs the journeys capability (ctx.services.journeys), which createStrut builds when it serves its UI");
    const path = cfg.path ? await resolveAppPath(ctx, cfg.path, cfg.job) : undefined;
    const runId = ctx.runId || `journey-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const principal = ctx.principal ?? ctx.actor;
    const played = await journeys.run(
      { ...(cfg.app ? { app: cfg.app } : {}), mode: cfg.mode, ...(cfg.journey ? { journey: cfg.journey } : {}), ...(cfg.spec ? { spec: cfg.spec } : {}), ...(cfg.journeys?.length ? { journeys: cfg.journeys } : {}), ...(cfg.version ? { version: cfg.version } : {}), ...(path ? { path } : {}) },
      {
        runId,
        sink: shotSinkOf({ ...ctx, runId }),
        ...(cfg.mode === "full" ? { model: journeyModel(ctx, cfg.model) } : {}),
        ...(principal ? { principal } : {}),
      },
    );
    const one = (cfg.journey || cfg.spec) && played.results.length === 1 ? played.results[0]! : undefined;
    return one ? { ...played, ...journeyCheckResult(one) } : played;
  },
});
