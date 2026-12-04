import { createHmac } from "node:crypto";
import { bootEnv } from "./env.js";

/** Default central LiveKit server (matches stakwork/stadeum, stakwork/meet, stakwork/sphinx-voice). */
export const DEFAULT_LIVEKIT_URL = "wss://livekit.sphinx.chat";

export interface LiveKitConfig {
  url: string;
  apiKey?: string;
  apiSecret?: string;
}

/** Read LiveKit settings from env (or a secret-merged record), defaulting URL to `wss://livekit.sphinx.chat`. */
export function livekitConfig(env: Record<string, string | undefined> = bootEnv()): LiveKitConfig {
  const url = env["LIVEKIT_URL"]?.trim() || DEFAULT_LIVEKIT_URL;
  const apiKey = env["LIVEKIT_API_KEY"]?.trim() || undefined;
  const apiSecret = env["LIVEKIT_API_SECRET"]?.trim() || undefined;
  return {
    url,
    ...(apiKey ? { apiKey } : {}),
    ...(apiSecret ? { apiSecret } : {}),
  };
}

export interface LiveKitTokenOptions {
  apiKey: string;
  apiSecret: string;
  room: string;
  identity: string;
  name?: string;
  /** Subscribe-only by default (true). */
  canSubscribe?: boolean;
  /** Publish off by default (false). */
  canPublish?: boolean;
  canPublishData?: boolean;
  /** Token lifetime in seconds (default 600s = 10 min). */
  ttlSec?: number;
  /** Override current time in epoch seconds (for tests). */
  nowSec?: number;
}

const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

/**
 * Mint a LiveKit AccessToken JWT (HS256) with zero external dependencies.
 * Matches LiveKit's JWT spec (`iss`, `sub`, `nbf`, `exp`, `video` grant).
 */
export function mintLiveKitToken(opts: LiveKitTokenOptions): { token: string; expiresAt: number } {
  if (!opts.apiKey) throw new Error("livekit: apiKey is required");
  if (!opts.apiSecret) throw new Error("livekit: apiSecret is required");
  if (!opts.room) throw new Error("livekit: room is required");
  if (!opts.identity) throw new Error("livekit: identity is required");

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSec = Math.max(5, Math.min(86400, Math.floor(opts.ttlSec ?? 600)));
  const expSec = nowSec + ttlSec;

  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: opts.apiKey,
    sub: opts.identity,
    nbf: nowSec,
    exp: expSec,
    ...(opts.name ? { name: opts.name } : {}),
    video: {
      roomJoin: true,
      room: opts.room,
      canSubscribe: opts.canSubscribe ?? true,
      canPublish: opts.canPublish ?? false,
      canPublishData: opts.canPublishData ?? false,
    },
  };
  const body = `${b64u(header)}.${b64u(payload)}`;
  const sig = createHmac("sha256", opts.apiSecret).update(body).digest("base64url");
  return { token: `${body}.${sig}`, expiresAt: expSec * 1000 };
}
