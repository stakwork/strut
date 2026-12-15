import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { deviceDoor } from "./_shared.js";

/** `device/list` (src/devices.ts): the devices paired with this app. */
export default defineStep({
  type: "device/list",
  effect: "read",
  description: "The devices (robots) paired with this app, the newest first: { device, name?, at }. An admin's own page call alone.",
  input: z.object({}),
  output: z.object({ devices: z.array(z.object({ device: z.string(), name: z.string().optional(), at: z.number() })) }),
  async run(_cfg, ctx?: StepContext) {
    const { devices, app } = await deviceDoor("device/list", ctx);
    return { devices: await devices.list(app.name) };
  },
});
