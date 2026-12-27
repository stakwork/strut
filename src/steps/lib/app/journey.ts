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
    "PLAY an app's journeys — the YAML files in its `journeys/` (a one-line `claim` and the steps a person takes) — each on a THROWAWAY copy of this strut (the apps it opens, their workflows, the journey's seeded task types, test personas, a fake camera and wallet; nothing live is touched), in strut's own app host, as app/look opens an app. " +
    "`journey` runs one (its file's name), else all of them; `version` a published version, `path` an app directory not yet published. " +
    "`spec`: one journey's YAML, played in place of the app's files (a hidden journey, a sealed claim's check). With no `app`, the newest app on this server. " +
    "`mode`: `free` (default) — deterministic, the apps' model calls answered from the last full run's recording, `judge` steps not judged; `full` — the apps' real AI, and `judge` steps ask a model (a few cents a journey). " +
    "Returns { app, results: [{ journey, claim, layer, pass, failed?: { step, verb, expected, seen }, choices?: [fix-app, update-test], notJudged, needsFullRun?, walkthrough, cost }] } — a walkthrough (a frame per step) for each. " +
    "`needsFullRun`: free mode had no recording for a model call: run it once in full mode; it says nothing about the app. " +
    "With one `journey`, it also answers as that journey's claim's check: { supports, content, locator, asserted?, cost }, or { notEvaluated } when the play never reached the app.",
  input: z
    .object({
      app: z.string().optional().describe("The app's name on this server; the newest app here when omitted."),
      journey: z.string().optional().describe("One journey, by its file's name (journeys/<name>.yaml); all of them when omitted. With `spec`, the name it is played as."),
      spec: z.string().optional().describe("One journey's YAML, played in place of the app's journey files."),
      journeys: z.array(z.string()).optional().describe("Only these journeys, by name; the ones the app does not have are left out."),
      version: z.string().optional().describe("A published version; the live one when omitted. Not with `path`."),
      path: z.string().optional().describe("An app directory not yet published, relative to the job's (or run's) directory."),
      job: z.string().optional().describe("With `path`: another job whose directory it is relative to."),
      mode: z.enum(["free", "full"]).default("free"),
      model: z.string().optional().describe("The model `judge` steps ask (full mode); a sensible default when omitted."),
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
