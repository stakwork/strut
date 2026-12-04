/** The app's side of the host's location (./protocol): `available` when the
 *  host offers `experimental["strut/location"]`; `read` asks it where the
 *  person is. Where the host reads none (an older host), the page's own
 *  `navigator.geolocation` is tried: Chrome gives it to a frame whose app
 *  declares `geolocation`, WebKit refuses. No React. */
import { geolocationOf, readPosition, type GeolocationLike } from "./device.js";
import { LOCATION_PASS_THROUGH, LOCATION_READ_METHOD, LOCATION_READ_TIMEOUT_MS, locationCapabilityOf, readingOf, type LocationReading } from "./protocol.js";

/** What of the MCP Apps `App` the client uses. */
export interface LocationBridgeApp {
  getHostCapabilities(): unknown;
  request(r: { method: string; params?: Record<string, unknown> }, schema: unknown, options?: { timeout?: number }): Promise<unknown>;
}

export interface LocationClient {
  /** The host reads the location for this page. */
  available(): boolean;
  /** Where the person is now, or why not: the browser asks them the first
   *  time. Never rejects. */
  read(): Promise<LocationReading>;
}

/** `own`: the page's own geolocation, tried where the host reads none
 *  (`globalThis.navigator`'s by default). */
export function createBridgeLocation(app: LocationBridgeApp, own: () => GeolocationLike | undefined = () => geolocationOf(globalThis as never)): LocationClient {
  const available = () => locationCapabilityOf(app.getHostCapabilities());
  return {
    available,
    async read() {
      if (!available()) return readPosition(own());
      try {
        return readingOf(await app.request({ method: LOCATION_READ_METHOD, params: {} }, LOCATION_PASS_THROUGH, { timeout: LOCATION_READ_TIMEOUT_MS }));
      } catch {
        return { ok: false, why: "unavailable" };
      }
    },
  };
}

export const NO_LOCATION: LocationClient = {
  available: () => false,
  read: async () => ({ ok: false, why: "unavailable" }),
};
