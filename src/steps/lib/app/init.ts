import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { handToSandbox } from "../../../agent-launcher/runs.js";
import { requireApps, resolveAppPath } from "./_shared.js";

export default defineStep({
  type: "app/init",
  description:
    "Scaffold a starter app in a new or empty directory: app.yaml, src/App.tsx (a shadcn sidebar layout with react-router), src/styles.css and db/. " +
    "`template`: `default`, `game` (a working 3D game; see the Game page), or an installed app's name to copy, with no upstream. Then edit, app/build, app/publish.",
  input: z.object({
    path: z.string().describe("A new or empty directory, relative to the job's directory: `apps/<name>`."),
    template: z.string().optional().describe("`default`, `game`, or an installed app's name; `default` when omitted."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const dir = await resolveAppPath(ctx, cfg.path);
    const out = await requireApps(ctx.services).init(dir, cfg.template);
    await handToSandbox(dir); // container mode: the run's sandbox edits it
    return out;
  },
});
