/** The app's side of host-side live video publishing (./protocol): `available`
 *  when the host offers `experimental["strut/live-video"]` with `publish: true`;
 *  `mount` asks the host to capture the camera and publish to a room over a
 *  spot, `move` tells it where the spot went, `unmount` stops the camera and
 *  leaves the room, and `watch` hears each spot's status. No React. */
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
  type LiveVideoSpotStatus,
} from "./protocol.js";

/** What of the MCP Apps `App` the client uses. */
export interface LiveVideoBridgeApp {
  getHostCapabilities(): unknown;
  request(r: { method: string; params?: Record<string, unknown> }, schema: unknown, options?: { timeout?: number }): Promise<unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setNotificationHandler(method: string, schemas: any, handler: (params: any) => void): void;
}

export interface LiveVideoClient {
  /** Whether the host offers camera publishing for this page. */
  available(): boolean;
  /** The declared room server hosts the host will connect to. */
  hosts(): string[];
  /** Publish the local camera to a room in a spot (the same id again updates it). */
  mount(params: LiveVideoMountParams): Promise<void>;
  /** The spot moved, resized, or showed or hid. */
  move(id: string, rect: LiveVideoRect, visible?: boolean): Promise<void>;
  /** The spot is gone: the host stops the camera and leaves the room. */
  unmount(id: string): Promise<void>;
  /** Hear a spot's status; returns the unsubscribe. */
  watch(id: string, listener: (status: LiveVideoSpotStatus) => void): () => void;
}

const REQUEST_TIMEOUT_MS = 15_000;
export const NO_LIVE_VIDEO_PUBLISH_ERROR =
  "this page's host does not allow publishing live video (declare camera and live-video in app.yaml's permissions: and the room server in csp.resourceDomains)";

/** A client over the page's bridge. Construct it BEFORE `app.connect()`, so
 *  no status is missed; the capability is read once the host has answered. */
export function createBridgeLiveVideo(app: LiveVideoBridgeApp): LiveVideoClient {
  const listeners = new Map<string, Set<(status: LiveVideoSpotStatus) => void>>();
  const cap = () => liveVideoCapabilityOf(app.getHostCapabilities());
  const available = () => cap() !== null;
  const hosts = () => cap()?.hosts ?? [];
  const ask = async (method: string, params: Record<string, unknown>) => {
    const c = cap();
    if (!c) throw new Error(NO_LIVE_VIDEO_PUBLISH_ERROR);
    if (method === LIVE_VIDEO_MOUNT_METHOD && !liveVideoUrlOf(params["url"], c.hosts)) {
      throw new Error(liveVideoUrlError(method));
    }
    await app.request({ method, params }, LIVE_VIDEO_PASS_THROUGH, { timeout: REQUEST_TIMEOUT_MS });
  };

  app.setNotificationHandler(LIVE_VIDEO_STATUS_METHOD, { params: LIVE_VIDEO_PASS_THROUGH }, (params: unknown) => {
    const status = parseLiveVideoStatus(params);
    if (!status) return;
    for (const l of [...(listeners.get(status.id) ?? [])]) l(status);
  });

  return {
    available,
    hosts,
    mount: (params) => ask(LIVE_VIDEO_MOUNT_METHOD, { ...params }),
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
  hosts: () => [],
  mount: async () => {
    throw new Error(NO_LIVE_VIDEO_PUBLISH_ERROR);
  },
  move: async () => {
    throw new Error(NO_LIVE_VIDEO_PUBLISH_ERROR);
  },
  unmount: async () => {
    throw new Error(NO_LIVE_VIDEO_PUBLISH_ERROR);
  },
  watch: () => () => {},
};
