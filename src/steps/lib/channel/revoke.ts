import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { derivedChannelName } from "../../../auth.js";
import { channelNameProblem } from "../../../channels.js";

/**
 * Revoke an active channel (e.g. a superseded epoch): immediately disconnects
 * every operator and device socket currently in that channel.
 */
export default defineStep({
  type: "channel/revoke",
  description:
    "Immediately disconnect every operator and device socket on a channel (e.g. when rotating a session epoch). " +
    "Pass `channel` or `scope` (same HMAC as channel/derive).",
  input: z.object({
    channel: z.string().min(1).max(128).optional().describe("Channel name to revoke (provide either `channel` or `scope`)."),
    scope: z.string().min(1).max(256).optional().describe("Scope to derive the channel name from (same HMAC as channel/derive)."),
    app: z.string().min(1).max(128).optional().describe("App name owning the channel. Defaults to ctx.app.name; required when run outside an app."),
    reason: z.string().min(1).max(200).optional().describe("Reason sent to disconnected sockets (default: 'channel revoked')."),
  }),
  output: z.object({
    channel: z.string(),
    disconnected: z.number().int(),
  }),
  effect: "write",
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!cfg.channel && !cfg.scope) {
      throw new Error("channel/revoke: provide either `channel` or `scope`");
    }
    const appName = ctx.app ? ctx.app.name : cfg.app;
    if (!appName) {
      throw new Error("channel/revoke: `app` is required when run outside an app (ctx.app)");
    }
    if (ctx.app && cfg.app && cfg.app !== ctx.app.name) {
      throw new Error(`channel/revoke: cannot revoke a channel for app "${cfg.app}" from app "${ctx.app.name}"`);
    }
    const version = ctx.app?.version ?? "v1";
    const channel = cfg.channel ?? derivedChannelName(appName, cfg.scope!);
    const problem = channelNameProblem(channel);
    if (problem) throw new Error(`channel/revoke: ${problem}`);
    const channels = (ctx.services as Partial<StrutCapabilities> | undefined)?.channels;
    if (!channels) throw new Error("channel/revoke needs the strut server's channels (ctx.services.channels)");
    const disconnected = channels.revoke({ name: appName, version }, channel, cfg.reason ?? "channel revoked");
    return { channel, disconnected };
  },
});
