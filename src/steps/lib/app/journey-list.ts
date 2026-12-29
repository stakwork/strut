import { z } from "zod";
import { defineStep } from "../../../core.js";
import type { JourneysCapability } from "../../../journeys/runner.js";

/**
 * Which apps on this server have JOURNEYS (plans/app-journeys.md), and
 * their names: what `app/verify` plays. Read off each app's
 * active version's `journeys/`.
 */
export default defineStep({
  type: "app/journey-list",
  effect: "read",
  description:
    "The apps on this server that have journeys, each with its journeys' names. `apps` and `journeys` narrow the list.",
  input: z.object({
    apps: z.array(z.string()).optional().describe("Only these apps."),
    journeys: z.array(z.string()).optional().describe("Only these journeys."),
  }),
  output: z.object({ apps: z.array(z.object({ app: z.string(), journeys: z.array(z.string()) })) }),
  async run(cfg, ctx) {
    const journeys = (ctx.services as { journeys?: JourneysCapability }).journeys;
    if (!journeys) throw new Error("app/journey-list needs the journeys capability (ctx.services.journeys)");
    return { apps: await journeys.list({ ...(cfg.apps?.length ? { apps: cfg.apps } : {}), ...(cfg.journeys?.length ? { journeys: cfg.journeys } : {}) }) };
  },
});
