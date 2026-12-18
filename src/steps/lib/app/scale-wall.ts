import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { ScaleCapability } from "../../../scale/scale.js";
import { SCALE_OFF, WALL_WAIT_MAX_MS } from "../../../scale/live.js";

/**
 * A scale run's WALL as it stands (plans/scale-tests.md item 6), what the
 * `strut/scale` page reads: each tile's journey, numbers and newest frame,
 * the run's seconds and its walls. A page connects nowhere, so its tiles'
 * frames come this way: the page says the frame it has of each (`seen`),
 * and the answer waits (`wait`) until one is newer. A page that has a tile
 * focused says so (`viewer`, `focus`), and that tile's phone streams at full
 * size while it does.
 */
export default defineStep({
  type: "app/scale-wall",
  effect: "read",
  description:
    "A scale run's wall as it stands: { run, found, live, started, ended?, ramp, hold, goal?, tiles: [{ app, journey, state, people, p95, errors, seq, frame? }], pulse: [seconds after `since`], walls, held?, stopped? }. " +
    "`seen`: the frame number (`seq`) the page has of each tile — only newer frames come back, each a data:image/jpeg URL. `wait`: ms to wait for a newer frame or second. `viewer` (the page's own id) and `focus` (a tile's index, or none): that tile's frames come at full phone size.",
  input: z.object({
    run: z.string().min(1).describe("The scale run's id."),
    seen: z.array(z.number().int().min(0)).optional(),
    since: z.number().optional().describe("Only the seconds after this one."),
    wait: z.number().int().min(0).max(WALL_WAIT_MAX_MS).optional(),
    viewer: z.string().min(1).max(64).optional().describe("The reading page's own id: what it has focused counts until it stops reading."),
    focus: z.number().int().min(0).optional().describe("The tile the page has focused."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const scale = (ctx.services as { scale?: ScaleCapability }).scale;
    if (!scale) throw new Error(SCALE_OFF);
    return scale.wall({ run: cfg.run, ...(cfg.seen ? { seen: cfg.seen } : {}), ...(cfg.since !== undefined ? { since: cfg.since } : {}), ...(cfg.wait !== undefined ? { wait: cfg.wait } : {}), ...(cfg.viewer ? { viewer: cfg.viewer } : {}), ...(cfg.focus !== undefined ? { focus: cfg.focus } : {}) });
  },
});
