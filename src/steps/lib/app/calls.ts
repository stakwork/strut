import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { APP_CALL_LOG } from "../../../apps/monitor.js";
import { requireApps } from "./_shared.js";

/**
 * What a person's OPEN app did (plans/app-calls.md): the calls its page made
 * through `step_run`, in whatever host it is open, off the monitor's log —
 * the run's own person's alone, so a person's runs read their own pages and
 * nobody else's.
 */
export default defineStep({
  type: "app/calls",
  description:
    "What the person's open app did: the calls its page made, oldest first, each with its step type, status, `ms` in the step, `doorMs` in strut before it, and any error; the page's own errors show as app/report-error calls. Kept in memory for an hour. " +
    "Time outside strut (the host, the page's load and render) shows only as gaps between calls. " +
    "Use it when a person says an app is slow or failing.",
  input: z.object({
    name: z.string().describe("The app's name."),
    since: z.string().optional().describe("An ISO time: only calls that started at or after it."),
    limit: z.number().int().positive().max(APP_CALL_LOG.perViewer).optional().describe(`How many of the newest calls (default ${APP_CALL_LOG.limit}).`),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (cfg.since && Number.isNaN(Date.parse(cfg.since))) throw new Error(`app/calls: since "${cfg.since}" is not a time — an ISO time, such as 2026-11-21T10:02:00Z`);
    const log = await requireApps(ctx.services).calls(cfg.name, ctx.actor, {
      ...(cfg.since ? { since: cfg.since } : {}),
      ...(cfg.limit ? { limit: cfg.limit } : {}),
    });
    if (!log) throw new Error(`App "${cfg.name}" not found`);
    return log;
  },
});
