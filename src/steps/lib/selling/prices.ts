import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { adminDoor, bodyOrThrow } from "./_door.js";

/** This server's public packages and what each sells for (`GET
 *  /packages/prices`, src/payments/sales-routes.ts): `{ on, packages:
 *  [{ package, sats? }] }`. Only strut's own Selling app, shown to an admin. */
export default defineStep({
  type: "selling/prices",
  effect: "read",
  description:
    "This server's public packages, each with its price in sats when it is for sale, and whether a wallet is set to be paid into: { on, packages: [{ package, sats? }] }. Only strut's own Selling app, shown to an admin.",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx: StepContext) {
    return bodyOrThrow(await adminDoor(ctx, "selling/prices").call("GET", "/packages/prices", undefined, ctx.actor));
  },
});
