// ── Host-side live video camera publishing (@strut/kit/live-video) ─────────
// The page reserves spots (`<LiveVideo publish />`); app-host.ts keeps them
// here as the page mounts, moves, updates and unmounts them, and
// components/LiveVideoLayer.tsx captures the local camera, publishes it to
// LiveKit and draws the preview over the frame. Pure: tested by
// ./live-video.test.ts in the root run, which installs no web/node_modules —
// so nothing here imports livekit-client, which LiveVideoLayer loads only
// when a page mounts a publishing spot.
import {
  LIVE_VIDEO_MAX,
  type LiveVideoFacing,
  type LiveVideoRectParams,
  type LiveVideoSpot,
  type LiveVideoState,
} from "../../kit/src/live-video/protocol";

/** A page's publishing spots, by id. */
export type LiveVideoSpots = Readonly<Record<string, LiveVideoSpot>>;

/** Mobile-friendly camera capture constraints for LiveKit publishing. */
export const LIVE_VIDEO_CAPTURE = {
  width: 1280,
  height: 720,
  frameRate: 24,
  maxFrameRate: 30,
} as const;

/** Mobile-friendly LiveKit publishing encoding: no simulcast, capped bitrate/fps. */
export const LIVE_VIDEO_PUBLISH_ENCODING = {
  maxBitrate: 1_500_000,
  maxFramerate: 24,
} as const;

/** `getUserMedia` constraints for the requested camera facing. Uses `{ ideal }`
 *  so desktop webcams without a rear camera still open cleanly. */
export function cameraConstraints(facing: LiveVideoFacing): MediaStreamConstraints {
  return {
    video: {
      facingMode: { ideal: facing },
      width: { ideal: LIVE_VIDEO_CAPTURE.width },
      height: { ideal: LIVE_VIDEO_CAPTURE.height },
      frameRate: { ideal: LIVE_VIDEO_CAPTURE.frameRate, max: LIVE_VIDEO_CAPTURE.maxFrameRate },
    },
    audio: false,
  };
}

/** LiveKit `publishTrack` options for mobile camera publishing: single layer,
 *  sensible bitrate and framerate cap. */
export function publishTrackOptions(): { simulcast: false; videoEncoding: { maxBitrate: number; maxFramerate: number } } {
  return {
    simulcast: false,
    videoEncoding: { ...LIVE_VIDEO_PUBLISH_ENCODING },
  };
}

/** Whether the host offers live video camera publishing for an app: requires
 *  both `camera` and `live-video` permissions, at least one declared room
 *  server in `csp.resourceDomains`, a local (non-stranger) app, a host
 *  handler, and browser WebRTC support. */
export function liveVideoPublishAllowed(opts: {
  hasHandler: boolean;
  remote: boolean;
  permissions?: readonly string[];
  declaredHosts: readonly string[];
  hasWebRTC: boolean;
}): boolean {
  const perms = opts.permissions ?? [];
  return (
    opts.hasHandler &&
    !opts.remote &&
    opts.declaredHosts.length > 0 &&
    perms.includes("live-video") &&
    perms.includes("camera") &&
    opts.hasWebRTC
  );
}

/** The spots with this one added, or updated in place (the same id again);
 *  refused past `max`, the page's own mistake. */
export function mountSpot(spots: LiveVideoSpots, spot: LiveVideoSpot, max = LIVE_VIDEO_MAX): LiveVideoSpots {
  if (!(spot.id in spots) && Object.keys(spots).length >= max) {
    throw new Error(`strut/live-video/mount: a page shows at most ${max} live videos at once (unmount one first)`);
  }
  return { ...spots, [spot.id]: spot };
}

/** The spots with one moved (or shown, or hidden); unchanged for an id the page never mounted. */
export function moveSpot(spots: LiveVideoSpots, { id, rect, visible }: LiveVideoRectParams): LiveVideoSpots {
  const cur = spots[id];
  if (!cur) return spots;
  return { ...spots, [id]: { ...cur, rect, ...(visible === undefined ? {} : { visible }) } };
}

/** The spots without this one. */
export function unmountSpot(spots: LiveVideoSpots, id: string): LiveVideoSpots {
  if (!(id in spots)) return spots;
  const { [id]: _gone, ...rest } = spots;
  return rest;
}

/** Whether a spot is drawn now: shown, and with an area. */
export function spotDrawn(spot: LiveVideoSpot): boolean {
  return spot.visible && spot.rect.width > 0 && spot.rect.height > 0;
}

/** A spot's room is joined again only when what it joins changed — its
 *  server or its token — never when it moved or switched camera facing. */
export function roomKey(spot: Pick<LiveVideoSpot, "url" | "token">): string {
  return `${spot.url}\n${spot.token}`;
}

/** LiveKit's `ConnectionState` (its string values) as the page hears it. */
export function stateOfConnection(state: string): LiveVideoState {
  if (state === "connected") return "connected";
  if (state === "connecting") return "connecting";
  if (state === "reconnecting" || state === "signalReconnecting") return "reconnecting";
  return "disconnected";
}

/** Whether this page can join a room at all: no WebRTC (an old web view),
 *  no live video offered, so the page's `canPublish` is false. */
export function webrtcOf(win: unknown): boolean {
  return typeof (win as { RTCPeerConnection?: unknown } | undefined)?.RTCPeerConnection === "function";
}
