// ── Live video the host draws over a page (@strut/kit/live-video) ──────────
// The page reserves spots (`<LiveVideo />`); app-host.ts keeps them here as
// the page mounts, moves and unmounts them, and components/LiveVideoLayer.tsx
// joins each spot's room and draws its video over the frame. Pure: tested by
// ./live-video.test.ts in the root run, which installs no web/node_modules —
// so nothing here imports livekit-client, which LiveVideoLayer loads only
// when a page mounts a spot.
import { LIVE_VIDEO_MAX, type LiveVideoRectParams, type LiveVideoSpot, type LiveVideoState } from "../../kit/src/live-video/protocol";

/** A page's spots, by id. */
export type LiveVideoSpots = Readonly<Record<string, LiveVideoSpot>>;

/** The spots with this one added, or its room replaced (the same id again);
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
 *  server or its token — never when it moved. */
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
 *  no live video offered, so the page's `available` is false. */
export function webrtcOf(win: unknown): boolean {
  return typeof (win as { RTCPeerConnection?: unknown } | undefined)?.RTCPeerConnection === "function";
}
