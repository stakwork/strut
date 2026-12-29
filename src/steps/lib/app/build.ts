import { join } from "node:path";
import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { handToSandbox } from "../../../agent-launcher/runs.js";
import { requireApps, resolveAppPath } from "./_shared.js";

/** Build an app directory in place: what the builder runs before
 *  `app/publish` to read the errors, nothing published. */
export default defineStep({
  type: "app/build",
  description:
    "Build an app directory in place, publishing nothing (app/publish does that). " +
    "Returns { ok: true, hash, bytes, warnings } or { ok: false, errors }, each naming the file and line: fix and build again.",
  input: z.object({
    path: z.string().describe("The app directory, relative to the job's directory."),
    name: z.string().optional().describe("The app's name on this server, if it has one, to catch an import cycle."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const dir = await resolveAppPath(ctx, cfg.path);
    const out = await requireApps(ctx.services).build(dir, { ...(cfg.name ? { name: cfg.name } : {}), expectJourneys: true });
    await handToSandbox(join(dir, "dist")); // container mode: the run's sandbox may build it again
    return out;
  },
});
