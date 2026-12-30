import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { handToSandbox } from "../../../agent-launcher/runs.js";
import { requireApps, resolveAppPath } from "./_shared.js";

export default defineStep({
  type: "app/checkout",
  description:
    "Copy a published app's version (the active one by default) into a new or empty directory to edit. " +
    "Then app/build, and app/publish { name, path } makes the next version.",
  input: z.object({
    name: z.string().describe("The app's name."),
    version: z.string().optional().describe("A version; the active one when omitted."),
    path: z.string().describe("A new or empty directory, relative to the job's directory."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const dir = await resolveAppPath(ctx, cfg.path);
    const out = await requireApps(ctx.services).checkout(cfg.name, dir, cfg.version);
    await handToSandbox(dir); // container mode: the run's sandbox edits it
    return out;
  },
});
