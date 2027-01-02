import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { DEVICE_SOCKET_PATH, DEVICE_TOKEN_MAX_MS, deviceToken } from "../../../auth.js";
import { channelNameProblem } from "../../../channels.js";
import type { AppsServices } from "../app/_shared.js";
import { resolveChannelApp } from "./_shared.js";

/**
 * A token for a DEVICE that is not a browser page — a robot, a sensor, a
 * kiosk — to join ONE of the app's channels on its own socket,
 * `GET /channels/device?token=…` (plans/app-channels.md §6). Its messages
 * are stamped `from: { device }`, and the socket closes when the token's
 * end passes. The app's code decides who gets one (a gatekeeper step, a
 * workflow); a page never calls it. A package's own step or workflow may pass
 * `app` to let a device into another app in the same package or a worker app
 * declaring `worker: <package>`, as it may send to one.
 */
export default defineStep({
  type: "channel/device-token",
  description:
    "Mint a short-lived token for a device that is not a page (a robot, a sensor, a kiosk) to join ONE channel of this app at GET /channels/device?token=… — " +
    "every message it sends stamped `from: { device }`, under a page's limits, and the socket closed when the token ends. Default: ctx.app (never from a page directly); " +
    "a package step or workflow may pass `app` to mint one for another app in the same package or a worker app declaring `worker: <package>`. " +
    "To move a device to a new channel, channel/revoke it (or the old channel) and mint it a new token.",
  input: z.object({
    app: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Target app name. Omit to mint for ctx.app. From a package step or workflow, may name another app in the same package or an app declaring `worker: <package>`.",
      ),
    channel: z.string().describe("The channel it joins: a fixed name, or one channel/derive made."),
    device: z.string().min(1).max(128).describe("The device's id: what its messages and its presence are stamped with."),
    ttlSec: z.number().int().min(5).max(DEVICE_TOKEN_MAX_MS / 1000).default(600).describe("How long the token, and the socket it opens, lasts (seconds; default 10 minutes)."),
  }),
  output: z.object({ token: z.string(), path: z.string(), channel: z.string(), device: z.string(), expiresAt: z.number() }),
  effect: "write",
  // The device's: only whoever started the run reads it in the run's log.
  secretOutput: ["token"],
  async run(cfg, ctx: StepContext<StrutCapabilities & AppsServices>) {
    const app = await resolveChannelApp("channel/device-token", ctx, cfg.app);
    const problem = channelNameProblem(cfg.channel);
    if (problem) throw new Error(`channel/device-token: ${problem}`);
    // The socket checks the version its token names: another app's is its live one.
    const version = app.version || (await ctx.services?.apps?.manifestOf(app.name))?.version;
    if (!version) throw new Error(`channel/device-token: no app "${app.name}" on this server`);
    const { token, exp } = deviceToken({ app: app.name, version, channel: cfg.channel, device: cfg.device }, cfg.ttlSec * 1000);
    return { token, path: DEVICE_SOCKET_PATH, channel: cfg.channel, device: cfg.device, expiresAt: exp };
  },
});
