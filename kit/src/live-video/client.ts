/** App-side Live Video bridge client (`@strut/kit/live-video`). */
import {
  LIVE_VIDEO_MOUNT_METHOD,
  LIVE_VIDEO_PASS_THROUGH,
  LIVE_VIDEO_RECT_METHOD,
  LIVE_VIDEO_STATUS_METHOD,
  LIVE_VIDEO_UNMOUNT_METHOD,
  liveVideoCapabilityOf,
  type LiveVideoMountParams,
  type LiveVideoRect,
  type LiveVideoStatus,
} from "./protocol.js";

export interface LiveVideoBridgeApp {
  getHostCapabilities(): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  request(request: { method: string; params?: Record<string, unknown> }, resultSchema: any, options?: { timeout?: number }): Promise<unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setNotificationHandler(method: string, schemas: any, handler: (params: any) => void): void;
}

export interface LiveVideoClient {
  available(): boolean;
  mount(params: LiveVideoMountParams): Promise<void>;
  updateRect(id: string, rect: LiveVideoRect, visible?: boolean): Promise<void>;
  unmount(id: string): Promise<void>;
  subscribe(id: string, listener: (status: LiveVideoStatus) => void): () => void;
}

const REQUEST_TIMEOUT_MS = 15_000;

export const NO_LIVE_VIDEO: LiveVideoClient = {
  available: () => false,
  async mount() {},
  async updateRect() {},
  async unmount() {},
  subscribe: () => () => {},
};

export function createBridgeLiveVideo(app: LiveVideoBridgeApp): LiveVideoClient {
  const listeners = new Map<string, Set<(status: LiveVideoStatus) => void>>();
  const available = () => liveVideoCapabilityOf(app.getHostCapabilities());

  app.setNotificationHandler(LIVE_VIDEO_STATUS_METHOD, { params: LIVE_VIDEO_PASS_THROUGH }, (params: unknown) => {
    const p = (params as { params?: unknown } | undefined)?.params ?? params;
    if (!p || typeof p !== "object") return;
    const status = p as LiveVideoStatus;
    if (typeof status.id !== "string") return;
    const set = listeners.get(status.id);
    if (!set) return;
    for (const fn of [...set]) fn(status);
  });

  return {
    available,
    async mount(params) {
      if (!available()) return;
      await app.request({ method: LIVE_VIDEO_MOUNT_METHOD, params: params as unknown as Record<string, unknown> }, LIVE_VIDEO_PASS_THROUGH, { timeout: REQUEST_TIMEOUT_MS });
    },
    async updateRect(id, rect, visible) {
      if (!available()) return;
      await app.request(
        { method: LIVE_VIDEO_RECT_METHOD, params: { id, rect, ...(visible !== undefined ? { visible } : {}) } },
        LIVE_VIDEO_PASS_THROUGH,
        { timeout: REQUEST_TIMEOUT_MS },
      );
    },
    async unmount(id) {
      if (!available()) return;
      await app.request({ method: LIVE_VIDEO_UNMOUNT_METHOD, params: { id } }, LIVE_VIDEO_PASS_THROUGH, { timeout: REQUEST_TIMEOUT_MS });
    },
    subscribe(id, listener) {
      let set = listeners.get(id);
      if (!set) {
        set = new Set();
        listeners.set(id, set);
      }
      set.add(listener);
      return () => {
        const s = listeners.get(id);
        if (!s) return;
        s.delete(listener);
        if (s.size === 0) listeners.delete(id);
      };
    },
  };
}
