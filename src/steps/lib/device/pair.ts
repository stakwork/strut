import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { DEVICE_HOST } from "../../../auth.js";
import type { AppsServices } from "../app/_shared.js";
import { deviceDoor } from "./_shared.js";

/** `device/pair` (src/devices.ts): pairs the device showing `code` on its
 *  screen with this app, as `name`. The device's poll then gets its token,
 *  which calls the steps this app's `hosts.device` lists, as the device. */
export default defineStep({
  type: "device/pair",
  effect: "write",
  description:
    "Pair the device (a robot) showing `code` on its screen with this app, named `name`. It can then call the steps this app's hosts.device lists, as itself, until device/remove. " +
    "An admin's own page call alone.",
  input: z.object({
    code: z.string().min(1).max(40).describe("The code the device shows, such as KQ7M-2PXD (any case; dashes and spaces ignored)."),
    name: z.string().trim().min(1).max(80).describe("What the app calls it, such as Rover 1."),
  }),
  output: z.object({ device: z.string(), name: z.string().optional(), at: z.number() }),
  async run(cfg, ctx?: StepContext) {
    const { devices, app } = await deviceDoor("device/pair", ctx);
    const live = await (ctx?.services as AppsServices | undefined)?.apps?.manifestOf(app.name).catch(() => null);
    if (!live?.manifest.hosts?.[DEVICE_HOST]) {
      throw new Error(`device/pair: ${app.name} lets no device call it — a person adds hosts: { ${DEVICE_HOST}: { steps: [...] } } to its app.yaml first`);
    }
    return devices.pair(app.name, cfg.code, cfg.name);
  },
});
