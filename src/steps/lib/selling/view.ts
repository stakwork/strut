import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { adminDoor, bodyOrThrow } from "./_door.js";

/** The public view's record as kept (`GET /public-view`, specs/API.md §17.1):
 *  `{ surface, missing }`. Only strut's own Selling app, shown to an admin. */
export default defineStep({
  type: "selling/view",
  effect: "read",
  description:
    "The public view's record (what anyone may see and run here, and for how much) and what it names that this server does not hold: { surface, missing }. Only strut's own Selling app, shown to an admin.",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx: StepContext) {
    return bodyOrThrow(await adminDoor(ctx, "selling/view").call("GET", "/public-view", undefined, ctx.actor));
  },
});
