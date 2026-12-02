import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { adminDoor, bodyOrThrow } from "./_door.js";

/** Put a public package up for sale at a price in whole sats, or take it
 *  off sale (`PUT /packages/prices`, src/payments/sales-routes.ts). Only
 *  strut's own Selling app, shown to an admin. */
export default defineStep({
  type: "selling/set-price",
  effect: "write",
  description:
    "Set what one of this server's public packages sells for, in whole sats, or null to take it off sale. Answers the prices as selling/prices does. Only strut's own Selling app, shown to an admin.",
  input: z.object({
    package: z.string().min(1).describe("publisher/name, one of this server's public packages"),
    sats: z.number().int().positive().nullable().describe("The price in whole sats; null: not for sale"),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    return bodyOrThrow(await adminDoor(ctx, "selling/set-price").call("PUT", "/packages/prices", { package: cfg.package, sats: cfg.sats }, ctx.actor));
  },
});
