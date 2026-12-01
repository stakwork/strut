import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { adminDoor, bodyOrThrow } from "./_door.js";

/** Replace the public view's record (`PUT /public-view`, specs/API.md §17.1):
 *  the whole record, as the route checks it — a refusal names every item it
 *  refuses, and nothing is written. Only strut's own Selling app, shown to
 *  an admin. */
export default defineStep({
  type: "selling/save",
  effect: "write",
  description:
    "Save the public view's record whole (PUT /public-view): what anyone may see and run here, prices and limits, and who may sign in. Answers { surface, missing, held? }; a refusal names each item. Only strut's own Selling app, shown to an admin.",
  input: z.object({ surface: z.record(z.string(), z.unknown()).describe("The whole record, as selling/view gave it, changed.") }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return bodyOrThrow(await adminDoor(ctx, "selling/save").call("PUT", "/public-view", cfg.surface, ctx.actor));
  },
});
