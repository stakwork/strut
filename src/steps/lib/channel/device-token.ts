import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { DEVICE_CHANNEL_SOCKET_PATH, derivedChannelName, deviceChannelToken } from "../../../auth.js";
import { channelNameProblem } from "../../../channels.js";

/**
 * Mint a short-lived signed WebSocket token for an external device (vehicle,
 * robot daemon, simulator) to attach to ONE epoch-scoped channel via
 * `GET /channels/device?token=...`.
 *
 * Refused directly from an app page (`src/apps/tools.ts`): only workflows or
 * server-side gatekeeper steps may mint device tokens.
 */
export default defineStep({
  type: "channel/device-token",
  description:
    "Mint a short-lived WebSocket token for an external device to join ONE epoch-scoped channel at GET /channels/device?token=... . " +
    "Pass `scope` (derived via channel/derive's HMAC) or an explicit `channel`, plus `device` (stamped as `from: { device }`). " +
    "When `epoch` advances and `revokePrior` is true (default), any active device socket on an earlier epoch is disconnected immediately.",
  input: z.object({
    device: z.string().min(1).max(128).describe("Device / vehicle identifier, stamped on every message as `from: { device }`."),
    channel: z.string().min(1).max(128).optional().describe("Explicit or previously derived channel name (provide either `channel` or `scope`)."),
    scope: z.string().min(1).max(256).optional().describe("Scope to derive the channel name from (same HMAC as channel/derive, e.g. `mower:<incidentId>:<epoch>`)."),
    app: z.string().min(1).max(128).optional().describe("App name owning the channel. Defaults to ctx.app.name; required when run outside an app."),
    epoch: z.number().int().min(0).optional().describe("Monotonic session epoch. Advancing it revokes prior-epoch device sockets for this device when revokePrior is true."),
    ttlSec: z.number().int().min(5).max(86400).default(600).describe("Token lifetime in seconds (5 to 86400, default 600)."),
    revokePrior: z.boolean().default(true).describe("When true and `epoch` is set, immediately disconnect active sockets for this device on lower epochs."),
  }),
  output: z.object({
    token: z.string(),
    channel: z.string(),
    device: z.string(),
    app: z.string(),
    epoch: z.number().int().optional(),
    expiresAt: z.number(),
    path: z.string(),
  }),
  effect: "write",
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!cfg.channel && !cfg.scope) {
      throw new Error("channel/device-token: provide either `channel` or `scope`");
    }
    const appName = ctx.app ? ctx.app.name : cfg.app;
    if (!appName) {
      throw new Error("channel/device-token: `app` is required when run outside an app (ctx.app)");
    }
    if (ctx.app && cfg.app && cfg.app !== ctx.app.name) {
      throw new Error(`channel/device-token: cannot mint a device token for app "${cfg.app}" from app "${ctx.app.name}"`);
    }
    const version = ctx.app?.version ?? "v1";
    const channel = cfg.channel ?? derivedChannelName(appName, cfg.scope!);
    const problem = channelNameProblem(channel);
    if (problem) throw new Error(`channel/device-token: ${problem}`);

    const channels = (ctx.services as Partial<StrutCapabilities> | undefined)?.channels;
    if (cfg.revokePrior && cfg.epoch !== undefined && channels) {
      channels.revokeDevice({ name: appName, version }, cfg.device, { belowEpoch: cfg.epoch, reason: "epoch rotated" });
    }

    const { token, exp } = deviceChannelToken(
      {
        app: appName,
        version,
        channel,
        device: cfg.device,
        ...(cfg.epoch !== undefined ? { epoch: cfg.epoch } : {}),
      },
      cfg.ttlSec * 1000,
    );

    return {
      token,
      channel,
      device: cfg.device,
      app: appName,
      ...(cfg.epoch !== undefined ? { epoch: cfg.epoch } : {}),
      expiresAt: exp,
      path: DEVICE_CHANNEL_SOCKET_PATH,
    };
  },
});
