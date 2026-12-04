import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { PublicViewCapability } from "../../../public-view.js";
import { adminDoor, bodyOrThrow } from "./_door.js";

/** The apps on this server, by name and title (`GET /apps`), to pick one to
 *  make public; each one in the public view with the link a visitor opens
 *  (`ctx.services.publicView.share`, the one place a share link is made).
 *  Only strut's own Selling app, shown to an admin. */
export default defineStep({
  type: "selling/apps",
  effect: "read",
  description:
    "Every app on this server: { apps: [{ name, title, description?, admin?, link? }] }. `link` is the page anyone opens, on an app in the public view; `admin` marks an admin's app. Only strut's own Selling app, shown to an admin.",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx: StepContext) {
    const body = bodyOrThrow(await adminDoor(ctx, "selling/apps").call("GET", "/apps", undefined, ctx.actor));
    const list = (Array.isArray(body["apps"]) ? body["apps"] : []) as Array<Record<string, unknown>>;
    // A host's own public view door may have no share read: no links.
    const door = (ctx?.services as { publicView?: Partial<PublicViewCapability> } | undefined)?.publicView;
    const linkOf = async (name: string): Promise<string | undefined> => (typeof door?.share === "function" ? (await door.share(name).catch(() => null))?.link : undefined);
    return {
      apps: await Promise.all(
        list
          .filter((a) => typeof a["name"] === "string")
          .map(async (a) => {
            const name = a["name"] as string;
            const link = await linkOf(name);
            return {
              name,
              title: typeof a["title"] === "string" && a["title"] ? a["title"] : name,
              ...(typeof a["description"] === "string" && a["description"] ? { description: a["description"] } : {}),
              ...(a["admin"] === true ? { admin: true as const } : {}),
              ...(link ? { link } : {}),
            };
          }),
      ),
    };
  },
});
