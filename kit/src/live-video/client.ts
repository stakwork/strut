/** The app's side of the host's live video (./protocol): `available` when
 *  the host offers `experimental["strut/live-video"]`; `mount` asks it to
 *  draw a room's video over a spot, `move` tells it where the spot went,
 *  `unmount` lets the room go, and `watch` hears each spot's status. No
 *  React. */
import {
  LIVE_VIDEO_MOUNT_METHOD,
  LIVE_VIDEO_PASS_THROUGH,
  LIVE_VIDEO_RECT_METHOD,
  LIVE_VIDEO_STATUS_METHOD,
  LIVE_VIDEO_UNMOUNT_METHOD,
  liveVideoCapabilityOf,
  liveVideoUrlError,
  liveVideoUrlOf,
  parseLiveVideoStatus,
  type LiveVideoMountParams,
  type LiveVideoRect,
  type LiveVideoStatus,
} from "./protocol.js";

/** What of the MCP Apps `App` the client uses. */
export interface LiveVideoBridgeApp {
  getHostCapabilities(): unknown;
  request(r: { method: string; params?: Record<string, unknown> }, schema: unknown, options?: { timeout?: number }): Promise<unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setNotificationHandler(method: string, schemas: any, handler: (params: any) => void): void;
}

export interface LiveVideoClient {
  available(): boolean;
  /** Draw a room's video over a spot (the same id again replaces its room).
   *  Rejects a server the app does not declare, without asking the host. */
  mount(params: LiveVideoMountParams): Promise<void>;
  /** The spot moved, resized, or showed or hid. */
  move(id: string, rect: LiveVideoRect, visible?: boolean): Promise<void>;
  /** The spot is gone: the host leaves its room. */
  unmount(id: string): Promise<void>;
  /** Hear a spot's status; returns the unsubscribe. */
  watch(id: string, listener: (status: LiveVideoStatus) => void): () => void;
}

const REQUEST_TIMEOUT_MS = 15_000;
const NO_LIVE_VIDEO_ERROR = "this page's host draws no live video (declare live-video in app.yaml's permissions:)";

/** A client over the page's bridge. Construct it BEFORE `app.connect()`, so
 *  no status is missed; the capability is read once the host has answered. */
export function createBridgeLiveVideo(app: LiveVideoBridgeApp): LiveVideoClient {
  const listeners = new Map<string, Set<(status: LiveVideoStatus) => void>>();
  const capability = () => liveVideoCapabilityOf(app.getHostCapabilities());
  const available = () => !!capability();
  const ask = async (method: string, params: Record<string, unknown>) => {
    if (!available()) throw new Error(NO_LIVE_VIDEO_ERROR);
    await app.request({ method, params }, LIVE_VIDEO_PASS_THROUGH, { timeout: REQUEST_TIMEOUT_MS });
  };

  app.setNotificationHandler(LIVE_VIDEO_STATUS_METHOD, { params: LIVE_VIDEO_PASS_THROUGH }, (params: unknown) => {
    const status = parseLiveVideoStatus(params);
    if (!status) return;
    for (const l of [...(listeners.get(status.id) ?? [])]) l(status);
  });

  return {
    available,
    mount: async (params) => {
      const hosts = capability()?.hosts;
      if (hosts && !liveVideoUrlOf(params.url, hosts)) throw new Error(liveVideoUrlError(LIVE_VIDEO_MOUNT_METHOD));
      await ask(LIVE_VIDEO_MOUNT_METHOD, { ...params });
    },
    move: (id, rect, visible) => ask(LIVE_VIDEO_RECT_METHOD, { id, rect, ...(visible === undefined ? {} : { visible }) }),
    unmount: (id) => ask(LIVE_VIDEO_UNMOUNT_METHOD, { id }),
    watch(id, listener) {
      const set = listeners.get(id) ?? new Set();
      listeners.set(id, set);
      set.add(listener);
      return () => {
        set.delete(listener);
        if (!set.size && listeners.get(id) === set) listeners.delete(id);
      };
    },
  };
}

export const NO_LIVE_VIDEO: LiveVideoClient = {
  available: () => false,
  mount: async () => {
    throw new Error(NO_LIVE_VIDEO_ERROR);
  },
  move: async () => {
    throw new Error(NO_LIVE_VIDEO_ERROR);
  },
  unmount: async () => {
    throw new Error(NO_LIVE_VIDEO_ERROR);
  },
  watch: () => () => {},
};
