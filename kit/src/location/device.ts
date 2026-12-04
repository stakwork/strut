/** The browser's own geolocation as one reading (./protocol): what a host's
 *  page answers a framed app with, and what the app's page tries itself where
 *  its host reads none. No React, no dependency. */
import { LOCATION_FIX_TIMEOUT_MS, LOCATION_MAX_AGE_MS, type LocationReading } from "./protocol.js";

/** What of `navigator.geolocation` is used. */
export interface GeolocationLike {
  getCurrentPosition(
    ok: (position: { coords: { latitude: number; longitude: number; accuracy?: number } }) => void,
    refused?: (error: { code: number }) => void,
    options?: { enableHighAccuracy?: boolean; maximumAge?: number; timeout?: number },
  ): void;
}

/** `GeolocationPositionError.PERMISSION_DENIED`. */
const PERMISSION_DENIED = 1;

/** One position from `geo`, or why not. `visible`: a page that is not on
 *  screen reads none. Resolves once; never rejects. */
export function readPosition(geo: GeolocationLike | null | undefined, opts: { visible?: () => boolean } = {}): Promise<LocationReading> {
  if (!geo || opts.visible?.() === false) return Promise.resolve({ ok: false, why: "unavailable" });
  return new Promise((resolve) => {
    try {
      geo.getCurrentPosition(
        (p) => {
          const { latitude: lat, longitude: lng, accuracy } = p.coords;
          resolve(Number.isFinite(lat) && Number.isFinite(lng) ? { ok: true, lat, lng, ...(typeof accuracy === "number" && Number.isFinite(accuracy) ? { accuracy } : {}) } : { ok: false, why: "unavailable" });
        },
        (e) => resolve({ ok: false, why: e?.code === PERMISSION_DENIED ? "denied" : "unavailable" }),
        { enableHighAccuracy: true, maximumAge: LOCATION_MAX_AGE_MS, timeout: LOCATION_FIX_TIMEOUT_MS },
      );
    } catch {
      resolve({ ok: false, why: "unavailable" });
    }
  });
}

/** This page's own geolocation, when it has one. */
export function geolocationOf(scope: { navigator?: { geolocation?: unknown } } | undefined): GeolocationLike | undefined {
  const geo = scope?.navigator?.geolocation as GeolocationLike | undefined;
  return geo && typeof geo.getCurrentPosition === "function" ? geo : undefined;
}
