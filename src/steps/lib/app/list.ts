import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireApps } from "./_shared.js";

export default defineStep({
  type: "app/list",
  description:
    "Every app on this server, with its versions, grants, owner and `usageWeek` (who used it in the last seven days). " +
    "`origin` says where it comes from, and so where a change to it goes; absent, it was made here. " +
    "Another app can import one by name, so this also lists the installed kits.",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx) {
    const apps = requireApps(ctx.services);
    return {
      apps: await Promise.all(
        (await apps.list()).map(async (a) => {
          const origin = await apps.origin?.(a.name);
          return origin ? { ...a, origin } : a;
        }),
      ),
    };
  },
});
