import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { shotSinkOf } from "../browser/_shared.js";
import { writeJourneysReport } from "../../../journeys/report.js";
import type { JourneysRun } from "../../../journeys/runner.js";

/**
 * The REPORT of journeys played by app/journey (plans/app-journeys.md):
 * `journeys-report/index.html` and `report.json` in the job's directory
 * (or the run's artifacts) — src/journeys/report.ts.
 */
export default defineStep({
  type: "app/journey-report",
  description:
    "Write the REPORT of journeys app/journey played: `journeys-report/index.html` (a line per journey with pass or fail and its cost, its walkthrough's frames, and for each failure the step, what was expected and seen, and the two choices: fix the app, update the test) and `report.json`, in the job's directory (else the run's artifacts). " +
    "`runs` is app/journey's outputs ({ app, results }), one per app. Returns { mode, passed, failed, healed, cost, report, url, results } — each result with its `app` and `frames`.",
  input: z.object({
    runs: z.array(z.object({ app: z.string(), results: z.array(z.any()) })).describe("app/journey's outputs, one per app."),
    mode: z.enum(["free", "full"]).default("full"),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    return writeJourneysReport(shotSinkOf(ctx), cfg.runs as JourneysRun[], cfg.mode);
  },
});
