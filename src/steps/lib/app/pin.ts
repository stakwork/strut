import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireApps } from "./_shared.js";

export default defineStep({
  type: "app/pin",
  description:
    "Pin a published app as a tab of its own in hosts that list this server's apps, or unpin it (`pinned: false`). " +
    "Pinning also holds the app at the version it shows: later publishes are drafts until a person makes them live. Only when the person asks.",
  input: z.object({
    name: z.string().describe("The app's name"),
    pinned: z.boolean().default(true).describe("false unpins it"),
  }),
  output: z.object({ name: z.string(), pinned: z.boolean(), live: z.string(), release: z.string().optional() }),
  async run(cfg, ctx) {
    const apps = requireApps(ctx.services);
    const { release } = await apps.pin(cfg.name, cfg.pinned, ctx.actor ? { by: ctx.actor } : {});
    const live = (await apps.releases(cfg.name))?.live ?? "latest";
    return { name: cfg.name, pinned: cfg.pinned, live, ...(release ? { release: release.id } : {}) };
  },
});
