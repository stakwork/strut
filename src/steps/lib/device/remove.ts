import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { deviceDoor } from "./_shared.js";

/** `device/remove` (src/devices.ts): unpairs a device. Its token is refused
 *  from its next call, and its sockets in this app's channels close now. */
export default defineStep({
  type: "device/remove",
  effect: "write",
  description:
    "Remove a device (a robot) paired with this app: its token is refused from its next call and its sockets in this app's channels close now. " +
    "{ removed: false } when it was not this app's. An admin's own page call alone.",
  input: z.object({ device: z.string().min(1).max(64).describe("The device's id, as device/list gives it.") }),
  output: z.object({ removed: z.boolean() }),
  async run(cfg, ctx?: StepContext) {
    const { devices, app } = await deviceDoor("device/remove", ctx);
    return { removed: await devices.remove(app, cfg.device) };
  },
});
