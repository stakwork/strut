import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { channelDoor } from "./_shared.js";

/**
 * Put sockets out of the app's channels NOW (plans/app-channels.md §6):
 * everyone in a `channel` (a room whose name moved on, a session that
 * ended), or every socket of one `device` (a token handed to the wrong
 * device, a device moved to another channel). Each is told `reason`; a
 * page's host may join again with what it has, a device needs a new token.
 */
export default defineStep({
  type: "channel/revoke",
  description:
    "Put sockets out of this app's channels now: everyone in `channel` (its kept messages go too), or every socket of one `device` — one of the two. " +
    "Each is told `reason`. Only with ctx.app, never from a page directly. Answers how many sockets were put out.",
  input: z
    .object({
      channel: z.string().optional().describe("Put everyone in this channel out."),
      device: z.string().min(1).max(128).optional().describe("Close every socket of this device."),
      reason: z.string().min(1).max(200).optional().describe("What each socket is told."),
    })
    .refine((v) => (v.channel === undefined) !== (v.device === undefined), { message: "give `channel` or `device`, one of the two" }),
  output: z.object({ revoked: z.number().int() }),
  effect: "write",
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const { app, channels } = channelDoor("channel/revoke", ctx);
    const revoked = cfg.channel !== undefined ? channels.revoke(app, cfg.channel, cfg.reason) : channels.revokeDevice(app, cfg.device!, cfg.reason);
    return { revoked };
  },
});
