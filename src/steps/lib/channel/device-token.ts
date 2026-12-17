import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { DEVICE_SOCKET_PATH, DEVICE_TOKEN_MAX_MS, deviceToken } from "../../../auth.js";
import { channelNameProblem } from "../../../channels.js";
import { channelApp } from "./_shared.js";

/**
 * A token for a DEVICE that is not a browser page — a robot, a sensor, a
 * kiosk — to join ONE of the app's channels on its own socket,
 * `GET /channels/device?token=…` (plans/app-channels.md §6). Its messages
 * are stamped `from: { device }`, and the socket closes when the token's
 * end passes. The app's code decides who gets one (a gatekeeper step, a
 * workflow); a page never calls it.
 */
export default defineStep({
  type: "channel/device-token",
  description:
    "Mint a short-lived token for a device that is not a page (a robot, a sensor, a kiosk) to join ONE channel of this app at GET /channels/device?token=… — " +
    "every message it sends stamped `from: { device }`, under a page's limits, and the socket closed when the token ends. Only with ctx.app, never from a page directly. " +
    "To move a device to a new channel, channel/revoke it (or the old channel) and mint it a new token.",
  input: z.object({
    channel: z.string().describe("The channel it joins: a fixed name, or one channel/derive made."),
    device: z.string().min(1).max(128).describe("The device's id: what its messages and its presence are stamped with."),
    ttlSec: z.number().int().min(5).max(DEVICE_TOKEN_MAX_MS / 1000).default(600).describe("How long the token, and the socket it opens, lasts (seconds; default 10 minutes)."),
  }),
  output: z.object({ token: z.string(), path: z.string(), channel: z.string(), device: z.string(), expiresAt: z.number() }),
  effect: "write",
  // The device's: only whoever started the run reads it in the run's log.
  secretOutput: ["token"],
  async run(cfg, ctx: StepContext<unknown>) {
    const app = channelApp("channel/device-token", ctx);
    const problem = channelNameProblem(cfg.channel);
    if (problem) throw new Error(`channel/device-token: ${problem}`);
    const { token, exp } = deviceToken({ app: app.name, version: app.version, channel: cfg.channel, device: cfg.device }, cfg.ttlSec * 1000);
    return { token, path: DEVICE_SOCKET_PATH, channel: cfg.channel, device: cfg.device, expiresAt: exp };
  },
});
