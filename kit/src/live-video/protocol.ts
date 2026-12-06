// ── Host-side live video camera publishing ─────────────────────────────────
// An app's frame is a sandboxed document with an opaque origin, so browsers
// and native hosts (Peel) deny `getUserMedia` inside it. Subscribe-only
// `<LiveVideo />` runs directly in the page (../live-video-hooks.ts), but
// publishing the device's camera (`<LiveVideo publish />`) must run in the
// HOST frame: the page reserves a spot and hands the host the room server URL,
// token, rect, fit and facing, and the host captures the local camera via
// `getUserMedia`, publishes the video track to the LiveKit room, and draws
// the local camera preview over the frame, lined up with the spot.
// The stream never enters the frame: the page learns only each spot's status
// (connecting, a video showing, its size, an error). Video only: no audio is
// captured or published. Offered only to a page whose app declares BOTH
// `camera` and `live-video` in `permissions:` and lists the room server's
// origin under `csp.resourceDomains` (../declared-hosts).

import { declaredUrl } from "../declared-hosts.js";

/** What a host puts in `ui/initialize`'s `hostCapabilities.experimental`
 *  when it publishes live camera video for the page: `{ v: 1, publish: true, hosts }`,
 *  `hosts` the app's declared `csp.resourceDomains`. */
export const LIVE_VIDEO_CAPABILITY = "strut/live-video";
/** Page → host: publish the local camera to a room in a spot. `LiveVideoMountParams` →
 *  `{ ok: true }`. The same `id` again updates that spot's room, fit or facing. */
export const LIVE_VIDEO_MOUNT_METHOD = "strut/live-video/mount";
/** Page → host: the spot moved, resized, showed or hid. `LiveVideoRectParams`. */
export const LIVE_VIDEO_RECT_METHOD = "strut/live-video/rect";
/** Page → host: the spot is gone; the host stops the camera track and leaves the room. `{ id }`. */
export const LIVE_VIDEO_UNMOUNT_METHOD = "strut/live-video/unmount";
/** Host → page (a notification): a spot's `LiveVideoSpotStatus` changed. */
export const LIVE_VIDEO_STATUS_METHOD = "strut/live-video/status";

/** The most publishing spots a host runs for one page at once: a mount past it is refused. */
export const LIVE_VIDEO_MAX = 4;
/** The longest spot id, server URL and token a host takes. */
export const LIVE_VIDEO_ID_MAX = 64;
export const LIVE_VIDEO_URL_MAX = 2048;
export const LIVE_VIDEO_TOKEN_MAX = 8192;

/** The bridge's own schema stand-in (Standard Schema v1): params pass through, checked by each side. */
export const LIVE_VIDEO_PASS_THROUGH = {
  "~standard": { version: 1 as const, vendor: "strut", validate: (value: unknown) => ({ value }) },
};

/** Where the spot is, in CSS pixels of the page's own viewport (its
 *  `getBoundingClientRect()`): the frame's top-left is 0, 0. */
export interface LiveVideoRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** How the video fills the spot: cropped to fill it, or whole inside it. */
export type LiveVideoFit = "cover" | "contain";

/** Which camera to publish: rear (`"environment"`, default) or front (`"user"`). */
export type LiveVideoFacing = "environment" | "user";

export type LiveVideoState = "connecting" | "connected" | "reconnecting" | "disconnected" | "error";

export interface LiveVideoMountParams {
  /** The spot's id, unique in the page: 1 to `LIVE_VIDEO_ID_MAX` of a-z, A-Z, 0-9, `_`, `-`. */
  id: string;
  /** The room's server, `wss://…`, under a host the app declares in `csp.resourceDomains`. */
  url: string;
  /** A token for that room, minted by the app's workflow with publish permission. */
  token: string;
  rect: LiveVideoRect;
  /** `cover` (the default) or `contain`. */
  fit?: LiveVideoFit;
  /** Whether the spot is showing (false: kept connected, drawn nowhere). True by default. */
  visible?: boolean;
  /** Which camera to capture: `"environment"` (rear, default) or `"user"` (front). */
  facing?: LiveVideoFacing;
}

export interface LiveVideoRectParams {
  id: string;
  rect: LiveVideoRect;
  visible?: boolean;
}

export interface LiveVideoUnmountParams {
  id: string;
}

/** What the page learns of a spot over the bridge: never the stream. */
export interface LiveVideoSpotStatus {
  id: string;
  state: LiveVideoState;
  /** A video is drawn in the spot now. */
  hasVideo: boolean;
  /** The video's own size, once it has one. */
  width?: number;
  height?: number;
  /** Why it is `error` (camera permission denied, refused token, unreachable server). */
  error?: string;
}

/** A mount as the host acts on it: the defaults filled in. */
export type LiveVideoSpot = Required<LiveVideoMountParams>;

/** The servers the host publishes live camera video to for this page, or null
 *  when the host does not offer publishing for it. */
export function liveVideoCapabilityOf(hostCapabilities: unknown): { hosts: string[] } | null {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[LIVE_VIDEO_CAPABILITY];
  if (typeof c !== "object" || c === null) return null;
  const cap = c as { v?: unknown; publish?: unknown; hosts?: unknown };
  if (cap.v !== 1 || cap.publish !== true) return null;
  return { hosts: Array.isArray(cap.hosts) ? cap.hosts.filter((h): h is string => typeof h === "string") : [] };
}

type Parsed<T> = { ok: true; params: T } | { ok: false; error: string };

const ID = /^[A-Za-z0-9_-]+$/;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function objectOf(params: unknown, method: string, fields: readonly string[]): Record<string, unknown> | string {
  if (!params || typeof params !== "object" || Array.isArray(params)) return `${method}: params are an object`;
  const p = params as Record<string, unknown>;
  const unknown = Object.keys(p).find((k) => !fields.includes(k));
  if (unknown) return `${method}: unknown field "${unknown}"`;
  if (typeof p["id"] !== "string" || !ID.test(p["id"]) || p["id"].length > LIVE_VIDEO_ID_MAX) {
    return `${method}: id is 1 to ${LIVE_VIDEO_ID_MAX} of a-z, A-Z, 0-9, _ and -`;
  }
  return p;
}

/** A spot's rect, or null when it is not one. */
export function parseLiveVideoRect(v: unknown): LiveVideoRect | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const { left, top, width, height } = r;
  if (!isNum(left) || !isNum(top) || !isNum(width) || !isNum(height) || width < 0 || height < 0) return null;
  return { left, top, width, height };
}

/** A room's server URL as the host joins it: `wss:`, no credentials, under
 *  one of the app's declared `hosts`; null otherwise. */
export function liveVideoUrlOf(v: unknown, hosts: readonly string[]): string | null {
  return declaredUrl(v, hosts, "wss:", LIVE_VIDEO_URL_MAX) ? (v as string) : null;
}

/** Why a mount's url is refused, in the words a page's author acts on. */
export function liveVideoUrlError(method: string): string {
  return `${method}: url is the room's server, a wss:// URL with no credentials, under a host the app declares (its https:// origin in app.yaml's csp.resourceDomains)`;
}

export function parseLiveVideoMount(params: unknown, hosts: readonly string[]): Parsed<LiveVideoSpot> {
  const M = LIVE_VIDEO_MOUNT_METHOD;
  const p = objectOf(params, M, ["id", "url", "token", "rect", "fit", "visible", "facing"]);
  if (typeof p === "string") return { ok: false, error: p };
  const url = liveVideoUrlOf(p["url"], hosts);
  if (!url) return { ok: false, error: liveVideoUrlError(M) };
  if (typeof p["token"] !== "string" || !p["token"] || p["token"].length > LIVE_VIDEO_TOKEN_MAX) {
    return { ok: false, error: `${M}: token is the room's token, 1 to ${LIVE_VIDEO_TOKEN_MAX} characters` };
  }
  const rect = parseLiveVideoRect(p["rect"]);
  if (!rect) return { ok: false, error: `${M}: rect is { left, top, width, height } in CSS pixels` };
  const fit = p["fit"] ?? "cover";
  if (fit !== "cover" && fit !== "contain") return { ok: false, error: `${M}: fit is "cover" or "contain"` };
  if (p["visible"] !== undefined && typeof p["visible"] !== "boolean") return { ok: false, error: `${M}: visible is true or false` };
  const facing = p["facing"] ?? "environment";
  if (facing !== "environment" && facing !== "user") return { ok: false, error: `${M}: facing is "environment" or "user"` };
  return {
    ok: true,
    params: {
      id: p["id"] as string,
      url,
      token: p["token"],
      rect,
      fit,
      visible: (p["visible"] as boolean | undefined) ?? true,
      facing,
    },
  };
}

export function parseLiveVideoRectParams(params: unknown): Parsed<LiveVideoRectParams> {
  const M = LIVE_VIDEO_RECT_METHOD;
  const p = objectOf(params, M, ["id", "rect", "visible"]);
  if (typeof p === "string") return { ok: false, error: p };
  const rect = parseLiveVideoRect(p["rect"]);
  if (!rect) return { ok: false, error: `${M}: rect is { left, top, width, height } in CSS pixels` };
  if (p["visible"] !== undefined && typeof p["visible"] !== "boolean") return { ok: false, error: `${M}: visible is true or false` };
  return { ok: true, params: { id: p["id"] as string, rect, ...(typeof p["visible"] === "boolean" ? { visible: p["visible"] } : {}) } };
}

export function parseLiveVideoUnmount(params: unknown): Parsed<LiveVideoUnmountParams> {
  const p = objectOf(params, LIVE_VIDEO_UNMOUNT_METHOD, ["id"]);
  if (typeof p === "string") return { ok: false, error: p };
  return { ok: true, params: { id: p["id"] as string } };
}

/** A status as the page takes it from the host, or null when it is not one. */
export function parseLiveVideoStatus(v: unknown): LiveVideoSpotStatus | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const s = v as Record<string, unknown>;
  const states: readonly string[] = ["connecting", "connected", "reconnecting", "disconnected", "error"];
  if (typeof s["id"] !== "string" || typeof s["state"] !== "string" || !states.includes(s["state"])) return null;
  return {
    id: s["id"],
    state: s["state"] as LiveVideoState,
    hasVideo: s["hasVideo"] === true,
    ...(isNum(s["width"]) && isNum(s["height"]) ? { width: s["width"], height: s["height"] } : {}),
    ...(typeof s["error"] === "string" ? { error: s["error"] } : {}),
  };
}
