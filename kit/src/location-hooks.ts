/** `useLocation` (./location): where the person is, read by the HOST — an
 *  app's frame cannot count on asking (WebKit refuses a sandboxed frame). */
import { useStrutLocation } from "./provider.js";
import type { LocationReading } from "./location/protocol.js";

export interface UseLocation {
  /** The host reads the location for this page: the app declares
   *  `geolocation` in `permissions:`. Without it `read` tries the page's own
   *  `navigator.geolocation`, which only some browsers give a frame. */
  available: boolean;
  /** Where the person is now (`{ ok: true, lat, lng, accuracy? }`, degrees
   *  and metres), or why not (`{ ok: false, why: "denied" | "unavailable" }`).
   *  The browser asks the person the first time; never throws. */
  read(): Promise<LocationReading>;
}

export function useLocation(): UseLocation {
  const location = useStrutLocation();
  return { available: location.available(), read: location.read };
}
