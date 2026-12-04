import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { handToSandbox } from "../../../agent-launcher/runs.js";
import { requireApps, resolveAppPath } from "./_shared.js";

export default defineStep({
  type: "app/init",
  description:
    "Scaffold a starter app directory to edit (plans/apps.md §8): app.yaml, src/App.tsx (a shadcn sidebar layout with react-router), src/styles.css and an empty db/. " +
    "`template` is a built-in one — `default`, or `game` (a 3D game that works: React Three Fiber, Rapier physics, keys and touch; the `Game` Concept page) — or the name of an installed app (app/list), copied under the new path with no upstream — a copy, not a fork. " +
    "The path is relative to the job's directory (or the run's), and must be new or empty. Then edit the files, app/build, app/publish.",
  input: z.object({
    path: z.string().describe("Where to write the directory, relative to the job's (or run's) directory — `apps/<name>`."),
    template: z.string().optional().describe("A built-in template (`default`, `game`), or an installed app's name. Default: `default`."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const dir = await resolveAppPath(ctx, cfg.path);
    const out = await requireApps(ctx.services).init(dir, cfg.template);
    await handToSandbox(dir); // container mode: the run's sandbox edits it
    return out;
  },
});
