import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { adminDoor } from "./_door.js";

/** The workflows on this server, by name and description (`GET /workflows`),
 *  to pick one to make public. Only strut's own Selling app, shown to an admin. */
export default defineStep({
  type: "selling/workflows",
  effect: "read",
  description: "Every workflow on this server: { workflows: [{ name, description? }] }. Only strut's own Selling app, shown to an admin.",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx: StepContext) {
    const a = await adminDoor(ctx, "selling/workflows").call("GET", "/workflows", undefined, ctx.actor);
    if (!a.ok) throw new Error(String(a.body["error"] ?? `HTTP ${a.status}`));
    // The route answers a bare array, which the door reads as an object of its indices.
    const list = Object.values(a.body) as Array<{ name?: unknown; description?: unknown }>;
    return {
      workflows: list
        .filter((w) => typeof w?.name === "string")
        .map((w) => ({ name: w.name as string, ...(typeof w.description === "string" && w.description ? { description: w.description } : {}) })),
    };
  },
});
