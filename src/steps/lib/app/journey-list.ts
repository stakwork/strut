import { z } from "zod";
import { defineStep } from "../../../core.js";
import type { JourneysCapability } from "../../../journeys/runner.js";

/**
 * Which apps on this server have JOURNEYS (plans/app-journeys.md), and
 * their names: what the `journeys` workflow plays. Read off each app's
 * active version's `journeys/`.
 */
export default defineStep({
  type: "app/journey-list",
  effect: "read",
  description:
    "The apps on this server that have JOURNEYS (YAML files in their `journeys/`, which app/journey plays), each with its journeys' names: { apps: [{ app, journeys }] }. " +
    "`apps` narrows to those apps (one named that has none is listed with none); `journeys` to those names. With neither: every app that has any.",
  input: z.object({
    apps: z.array(z.string()).optional().describe("Only these apps, by name."),
    journeys: z.array(z.string()).optional().describe("Only these journeys, by name."),
  }),
  output: z.object({ apps: z.array(z.object({ app: z.string(), journeys: z.array(z.string()) })) }),
  async run(cfg, ctx) {
    const journeys = (ctx.services as { journeys?: JourneysCapability }).journeys;
    if (!journeys) throw new Error("app/journey-list needs the journeys capability (ctx.services.journeys)");
    return { apps: await journeys.list({ ...(cfg.apps?.length ? { apps: cfg.apps } : {}), ...(cfg.journeys?.length ? { journeys: cfg.journeys } : {}) }) };
  },
});
