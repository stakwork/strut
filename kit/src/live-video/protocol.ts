// ── Host-managed Live Video (LiveKit / WebRTC) ────────────────────────────
// Sandboxed app iframes keep a strict CSP (`connect-src data: blob:`), so they
// cannot open WebRTC/WebSocket connections to LiveKit directly. Instead, the
// page renders `<LiveVideo />`, which reports its viewport rectangle and room
// token to the Strut host over the MCP Apps bridge. The host connects to
// LiveKit with that short-lived subscribe-only token and renders the video
// track over the designated viewport without loosening iframe CSP.

export const LIVE_VIDEO_CAPABILITY = "strut/live-video";
export const LIVE_VIDEO_MOUNT_METHOD = "strut/live-video/mount";
export const LIVE_VIDEO_RECT_METHOD = "strut/live-video/rect";
export const LIVE_VIDEO_UNMOUNT_METHOD = "strut/live-video/unmount";
export const LIVE_VIDEO_STATUS_METHOD = "strut/live-video/status";

/** Default LiveKit server URL when none is provided in mount params. */
export const DEFAULT_LIVE_VIDEO_URL = "wss://livekit.sphinx.chat";

/** The bridge's own schema stand-in (Standard Schema v1): params pass through, checked by each side. */
export const LIVE_VIDEO_PASS_THROUGH = {
  "~standard": { version: 1 as const, vendor: "strut", validate: (value: unknown) => ({ value }) },
};

export interface LiveVideoRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type LiveVideoFit = "contain" | "cover";

export type LiveVideoState = "idle" | "connecting" | "connected" | "reconnecting" | "disconnected" | "error";

export interface LiveVideoMountParams {
  id: string;
  url?: string;
  room: string;
  token: string;
  rect: LiveVideoRect;
  fit?: LiveVideoFit;
  muted?: boolean;
  visible?: boolean;
}

export interface LiveVideoRectParams {
  id: string;
  rect: LiveVideoRect;
  visible?: boolean;
}

export interface LiveVideoUnmountParams {
  id: string;
}

export interface LiveVideoStatus {
  id: string;
  state: LiveVideoState;
  hasVideo: boolean;
  participantCount?: number;
  width?: number;
  height?: number;
  error?: string;
}

export function liveVideoCapabilityOf(hostCapabilities: unknown): boolean {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[LIVE_VIDEO_CAPABILITY];
  return typeof c === "object" && c !== null && (c as { v?: unknown }).v === 1;
}

const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function parseLiveVideoRect(v: unknown): LiveVideoRect | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if (!isFiniteNum(r["left"]) || !isFiniteNum(r["top"]) || !isFiniteNum(r["width"]) || !isFiniteNum(r["height"])) return null;
  if (r["width"] < 0 || r["height"] < 0) return null;
  return { left: r["left"], top: r["top"], width: r["width"], height: r["height"] };
}

export function parseLiveVideoMount(params: unknown): { ok: true; params: LiveVideoMountParams } | { ok: false; error: string } {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { ok: false, error: "live-video/mount: params must be an object" };
  }
  const p = params as Record<string, unknown>;
  if (typeof p["id"] !== "string" || !p["id"] || p["id"].length > 64) {
    return { ok: false, error: "live-video/mount: id is a non-empty string (max 64 chars)" };
  }
  if (typeof p["room"] !== "string" || !p["room"] || p["room"].length > 128) {
    return { ok: false, error: "live-video/mount: room is a non-empty string" };
  }
  if (typeof p["token"] !== "string" || !p["token"] || p["token"].length > 4096) {
    return { ok: false, error: "live-video/mount: token is a non-empty string" };
  }
  if (p["url"] !== undefined) {
    if (typeof p["url"] !== "string" || !/^wss?:\/\//i.test(p["url"])) {
      return { ok: false, error: "live-video/mount: url must be a ws:// or wss:// URL" };
    }
  }
  const rect = parseLiveVideoRect(p["rect"]);
  if (!rect) return { ok: false, error: "live-video/mount: rect must be { left, top, width, height }" };
  const fit = p["fit"];
  if (fit !== undefined && fit !== "contain" && fit !== "cover") {
    return { ok: false, error: 'live-video/mount: fit must be "contain" or "cover"' };
  }
  if (p["muted"] !== undefined && typeof p["muted"] !== "boolean") {
    return { ok: false, error: "live-video/mount: muted must be boolean" };
  }
  if (p["visible"] !== undefined && typeof p["visible"] !== "boolean") {
    return { ok: false, error: "live-video/mount: visible must be boolean" };
  }
  return {
    ok: true,
    params: {
      id: p["id"],
      ...(typeof p["url"] === "string" ? { url: p["url"] } : {}),
      room: p["room"],
      token: p["token"],
      rect,
      fit: (fit as LiveVideoFit | undefined) ?? "cover",
      muted: (p["muted"] as boolean | undefined) ?? true,
      visible: (p["visible"] as boolean | undefined) ?? true,
    },
  };
}

export function parseLiveVideoRectParams(params: unknown): { ok: true; params: LiveVideoRectParams } | { ok: false; error: string } {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { ok: false, error: "live-video/rect: params must be an object" };
  }
  const p = params as Record<string, unknown>;
  if (typeof p["id"] !== "string" || !p["id"] || p["id"].length > 64) {
    return { ok: false, error: "live-video/rect: id is a non-empty string" };
  }
  const rect = parseLiveVideoRect(p["rect"]);
  if (!rect) return { ok: false, error: "live-video/rect: rect must be { left, top, width, height }" };
  if (p["visible"] !== undefined && typeof p["visible"] !== "boolean") {
    return { ok: false, error: "live-video/rect: visible must be boolean" };
  }
  return {
    ok: true,
    params: {
      id: p["id"],
      rect,
      ...(typeof p["visible"] === "boolean" ? { visible: p["visible"] } : {}),
    },
  };
}

export function parseLiveVideoUnmount(params: unknown): { ok: true; params: LiveVideoUnmountParams } | { ok: false; error: string } {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { ok: false, error: "live-video/unmount: params must be an object" };
  }
  const p = params as Record<string, unknown>;
  if (typeof p["id"] !== "string" || !p["id"] || p["id"].length > 64) {
    return { ok: false, error: "live-video/unmount: id is a non-empty string" };
  }
  return { ok: true, params: { id: p["id"] } };
}
