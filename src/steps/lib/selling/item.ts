import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { adminDoor, bodyOrThrow } from "./_door.js";

/** What one workflow reaches when anyone runs it, what its runs here cost,
 *  and what a save will ask of it (`GET /public-view/runnable`, specs/API.md
 *  §17.1). Only strut's own Selling app, shown to an admin. */
export default defineStep({
  type: "selling/item",
  effect: "read",
  description:
    "What a workflow reaches when anyone runs it (can: spends, acts, code), what its runs here cost over 30 days, whether it declares an input, its owner, and whether a wallet and the gateway are set. Only strut's own Selling app, shown to an admin.",
  input: z.object({ workflow: z.string().min(1) }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const path = `/public-view/runnable?workflow=${encodeURIComponent(cfg.workflow)}`;
    return bodyOrThrow(await adminDoor(ctx, "selling/item").call("GET", path, undefined, ctx.actor));
  },
});
