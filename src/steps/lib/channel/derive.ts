import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { derivedChannelName } from "../../../auth.js";
import { resolveChannelApp } from "./_shared.js";

/**
 * A channel name only the app's own code can work out (plans/app-channels.md
 * §6) — what a GATEKEEPER step hands to the players it lets in, after its
 * own rules (a roster, the host's say-so). The same app and scope always give
 * the same name, and nothing is stored, so a page with graph reads finds it
 * nowhere; put an epoch in the scope (`game-7:2`) and move it to shut out
 * someone who had the old name. Refused from a page: a page that could call
 * it could derive any room. A package's own step or workflow may pass `app`
 * to derive for another app in the same package or a worker app declaring
 * `worker: <package>`.
 */
export default defineStep({
  type: "channel/derive",
  description:
    "A channel name only this app's code can work out: HMAC under a key per app, of `scope` — the same app and scope always give the same name, 128 bits, nothing stored. Default: ctx.app (never from a page directly); " +
    "a package step or workflow may pass `app` to derive for another app in the same package or a worker app declaring `worker: <package>`. " +
    "A gatekeeper step the app grants calls it once its own rules let a player in, and returns the name. Put an epoch in the scope (`game-7:2`) and move it to shut out someone who had the old name.",
  input: z.object({
    app: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Target app name. Omit to derive for ctx.app. From a package step or workflow, may name another app in the same package or an app declaring `worker: <package>`.",
      ),
    scope: z.string().min(1).max(256).describe("What the room is for, as the app's code names it: a game id, plus an epoch to rotate it."),
  }),
  output: z.object({ channel: z.string() }),
  effect: "read",
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const app = await resolveChannelApp("channel/derive", ctx, cfg.app);
    return { channel: derivedChannelName(app.name, cfg.scope) };
  },
});
