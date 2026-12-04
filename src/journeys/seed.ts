import { readFile } from "node:fs/promises";
import type { WorkspaceStore } from "../workspace.js";

/**
 * The `journeys` workflow strut ships beside `app/journey`
 * (src/workflows/journeys.yaml): "run the tests", what Jamie runs when a
 * person asks (the `Journey Tests` Concept page). Seeded at boot by content
 * hash like the browser workflows (src/browser/seed.ts).
 */
export const JOURNEYS_DESCRIPTION =
  "Run the tests: play the journeys kept with this server's apps (journeys/*.yaml), each on a throwaway copy of strut — nothing live touched — and write a report. Input { apps?, journeys?, mode? } (mode full by default: the apps' real AI, a few cents a journey; free: deterministic); output { passed, failed, healed, cost, report, url, results } — report is journeys-report/index.html, a line per journey with its frames and, for each failure, the step, what was expected and seen, and the two choices (fix the app, update the test).";

export async function seedJourneyWorkflows(workspace: WorkspaceStore): Promise<{ name: string; version: string; changed: boolean } | undefined> {
  try {
    const text = await readFile(new URL("../workflows/journeys.yaml", import.meta.url), "utf-8");
    return { name: "journeys", ...(await workspace.publishWorkflowByContent("journeys", text, JOURNEYS_DESCRIPTION, "apps", undefined, { source: "seed" })) };
  } catch (err) {
    console.warn('[journeys] could not seed workflow "journeys":', err instanceof Error ? err.message : err);
    return undefined;
  }
}
