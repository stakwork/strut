import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { shotSinkOf } from "../browser/_shared.js";
import { writeJourneysReport } from "../../../journeys/report.js";
import type { JourneysRun } from "../../../journeys/result.js";

/**
 * The REPORT of journeys played by app/journey or journeys/play (plans/app-journeys.md):
 * `journeys-report/index.html` and `report.json` in the job's directory
 * (or the run's artifacts) — src/journeys/report.ts.
 */
export default defineStep({
  type: "app/journey-report",
  description:
    "Write the REPORT of journeys app/journey (or journeys/play, or a package's web run) played: `journeys-report/index.html` (what ran — each app, or a web run with its repositories' commits —, a line per journey with passed, failed or flaky and its cost, its walkthrough's frames, and for each failure the step, what was expected and seen, and the two choices: fix the app, update the test) and `report.json`, in the job's directory (else the run's artifacts). " +
    "`runs` is their outputs ({ app, target?, commits?, results }), one per run. Returns { mode, ran, passed, failed, flaky, cost, report, url, results } — each result with its `app` and `frames`; a flaky journey (failed, then passed played again) is never counted as passed.",
  input: z.object({
    runs: z
      .array(z.object({ app: z.string(), target: z.enum(["app", "web"]).optional(), commits: z.record(z.string(), z.string()).optional(), results: z.array(z.any()) }))
      .describe("app/journey's (or journeys/play's) outputs, one per run."),
    mode: z.enum(["free", "full"]).default("full"),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    return writeJourneysReport(shotSinkOf(ctx), cfg.runs as JourneysRun[], cfg.mode);
  },
});
