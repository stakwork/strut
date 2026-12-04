import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { DEFAULT_LIVEKIT_URL, livekitConfig, mintLiveKitToken } from "../../../livekit.js";

/**
 * Mint a short-lived LiveKit room token (subscribe-only by default) for a
 * viewer (`<LiveVideo />`) or a publisher (vehicle/simulator).
 * Reads `LIVEKIT_URL` (default `wss://livekit.sphinx.chat`), `LIVEKIT_API_KEY`,
 * and `LIVEKIT_API_SECRET` from Strut secrets (falling back to boot env).
 * Refused directly from app pages (`src/apps/tools.ts`).
 */
export default defineStep({
  type: "livekit/token",
  description:
    `Mint a short-lived LiveKit room access token (subscribe-only by default). Reads LIVEKIT_URL (default ${DEFAULT_LIVEKIT_URL}), LIVEKIT_API_KEY, and LIVEKIT_API_SECRET from secrets or environment.`,
  input: z.object({
    room: z.string().min(1).max(128).describe("LiveKit room name."),
    identity: z.string().min(1).max(128).describe("Participant identity in the room."),
    name: z.string().min(1).max(128).optional().describe("Optional display name."),
    canSubscribe: z.boolean().default(true).describe("Allow subscribing to remote tracks (default true)."),
    canPublish: z.boolean().default(false).describe("Allow publishing tracks (default false — subscribe-only for viewers)."),
    canPublishData: z.boolean().default(false).describe("Allow publishing LiveKit data messages (default false)."),
    ttlSec: z.number().int().min(5).max(86400).default(600).describe("Token lifetime in seconds (default 600)."),
  }),
  output: z.object({
    url: z.string(),
    room: z.string(),
    identity: z.string(),
    token: z.string(),
    expiresAt: z.number(),
  }),
  effect: "read",
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const secrets = (ctx.services as Partial<StrutCapabilities> | undefined)?.secrets;
    const envCfg = livekitConfig();
    const url = (await secrets?.get("LIVEKIT_URL"))?.trim() || envCfg.url;
    const apiKey = (await secrets?.get("LIVEKIT_API_KEY"))?.trim() || envCfg.apiKey;
    const apiSecret = (await secrets?.get("LIVEKIT_API_SECRET"))?.trim() || envCfg.apiSecret;
    if (!apiKey || !apiSecret) {
      throw new Error("livekit/token: LIVEKIT_API_KEY and LIVEKIT_API_SECRET must be configured in secrets or environment");
    }
    const { token, expiresAt } = mintLiveKitToken({
      apiKey,
      apiSecret,
      room: cfg.room,
      identity: cfg.identity,
      ...(cfg.name ? { name: cfg.name } : {}),
      canSubscribe: cfg.canSubscribe,
      canPublish: cfg.canPublish,
      canPublishData: cfg.canPublishData,
      ttlSec: cfg.ttlSec,
    });
    return { url, room: cfg.room, identity: cfg.identity, token, expiresAt };
  },
});
