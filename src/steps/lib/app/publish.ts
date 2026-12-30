import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { publishedFrom } from "../../../workspace.js";
import { requireApps, resolveAppPath } from "./_shared.js";

export default defineStep({
  type: "app/publish",
  description:
    "Publish an app directory as `name`: it builds first (a failing build publishes nothing and returns its errors), then becomes the next version, active; an unchanged tree re-activates its version. " +
    "When a person holds the app at a release, the new version is a draft (`live: false`): a person makes it live, never this step. " +
    "`grants.steps` may not name llm, agent or exec (put them in a workflow and grant that) or a sealed step, and `grants.workflows` no sealed workflow.",
  input: z.object({
    name: z.string().describe("The app's name, e.g. `hvac-invoices` or `acme/hvac/invoices`. It never changes: another name makes a second app; to rename, change `title` in app.yaml."),
    path: z.string().describe("The app directory, relative to the job's directory."),
    job: z.string().optional().describe("Another job whose directory `path` is in."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const dir = await resolveAppPath(ctx, cfg.path, cfg.job);
    return requireApps(ctx.services).publish(dir, cfg.name, {
      surface: "ai",
      source: "agent",
      ...publishedFrom(ctx),
      // The run's payer pays for the version's summary.
      ...(ctx.principal ? { principal: ctx.principal } : {}),
    });
  },
});
