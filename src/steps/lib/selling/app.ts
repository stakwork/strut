import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { adminDoor, bodyOrThrow } from "./_door.js";

/** What making one app public brings into view (`GET /public-view/needs`,
 *  specs/API.md §17.1): each workflow, read, step and Concept tree with what
 *  it shows anyone, as the Public view tab and `app/make-public`'s card list
 *  them. Only strut's own Selling app, shown to an admin. */
export default defineStep({
  type: "selling/app",
  effect: "read",
  description:
    "What making an app public brings into the public view: { app, workflows, reads, steps, concepts }, each line { name, checked, note } (`checked`: added with the app; `note`: what it shows anyone). Only strut's own Selling app, shown to an admin.",
  input: z.object({ app: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const path = `/public-view/needs?app=${encodeURIComponent(cfg.app)}`;
    return bodyOrThrow(await adminDoor(ctx, "selling/app").call("GET", path, undefined, ctx.actor));
  },
});
