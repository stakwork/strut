import { z } from "zod";
import { defineStep } from "../../../core.js";
import { RECENT, newerDay, recentOutput } from "../context/recent.js";
import { requireAuthoring } from "./_shared.js";

/**
 * The `Recent Workflows` page of Recent Work (plans/recent-work.md §5): the
 * workflows this run's person owns, then the rest, newest run first.
 * Strut's own (the seeds: the orchestrator, the job, the builder) are left
 * out: a person does not mean them.
 */
export default defineStep({
  type: "meta/recent-workflows",
  description:
    "The workflows you most likely mean: { items: [{ name, what (whose: yours or on this server; where it comes from when not made here — package <name>; package <name>, followed from <address>; repo <address>, opened here; its description), at (its newest run) }], total }, yours first, then the rest, newest run first (by the day, then by name). meta/get-workflow for one.",
  effect: "read",
  input: z.object({}),
  output: recentOutput,
  async run(_cfg, ctx) {
    // Which ones: the newest runs (`recentWorkflows`, which reads them all
    // whatever it is asked for). Their order: yours first, then by the day
    // each last ran and by name (`newerDay`), so a schedule running every few
    // minutes moves nothing up.
    const all = await requireAuthoring(ctx.services).recentWorkflows(ctx.actor, Infinity);
    const rows = all.slice(0, RECENT.pageItems).map((w) => ({
      mine: w.mine,
      item: {
        name: w.name,
        // Whose it is, where it comes from when not made here (where a
        // change to it goes), then what it is.
        what: [w.mine ? "yours" : "on this server", w.origin, w.description].filter(Boolean).join(", "),
        ...(w.lastRunAt ? { at: new Date(w.lastRunAt).toISOString() } : {}),
        node: { type: "StrutWorkflow", id: w.name },
      },
    }));
    rows.sort((x, y) => Number(y.mine) - Number(x.mine) || newerDay(x.item.at, y.item.at) || x.item.name.localeCompare(y.item.name));
    return { total: all.length, items: rows.map((r) => r.item) };
  },
});
