// ── The host's location ────────────────────────────────────────────────────
// An app's frame cannot count on asking where the person is. WebKit (every
// browser on an iPhone, Safari on a Mac) refuses `navigator.geolocation` to a
// sandboxed frame's opaque origin before any setting is read ("Origin does
// not have permission to use Geolocation service"), whatever the frame's
// `allow` says; only Chrome hands the frame its top page's permission. So the
// HOST reads it, as it draws the camera: the page asks, and the host's own
// page (strut's UI, the main frame) asks the browser, whose prompt names the
// host's site, and answers with the position. Only for an app that declares
// `geolocation` in `permissions:`.

/** What a host puts in `ui/initialize`'s `hostCapabilities.experimental`
 *  when it reads the location for this page: `{ v: 1 }`. */
export const LOCATION_CAPABILITY = "strut/location";
/** Page → host: where is the person now? `{}` → `LocationReading`. */
export const LOCATION_READ_METHOD = "strut/location/read";
/** How long a page waits for the host's answer: the person may be reading
 *  the browser's prompt. */
export const LOCATION_READ_TIMEOUT_MS = 60_000;
/** How long the browser is given to find a position, and how old a kept one
 *  may be. */
export const LOCATION_FIX_TIMEOUT_MS = 20_000;
export const LOCATION_MAX_AGE_MS = 30_000;

/** Why there is no position: the person (or their browser, or this page's
 *  frame) said no, or the device found none in time. */
export type LocationRefusal = "denied" | "unavailable";

/** Where the person is, in degrees, with how close the fix is in metres; or
 *  why not. Never a rejection: a page that asks always gets one of these. */
export type LocationReading = { ok: true; lat: number; lng: number; accuracy?: number } | { ok: false; why: LocationRefusal };

/** Whether the host reads the location for this page. */
export function locationCapabilityOf(hostCapabilities: unknown): boolean {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[LOCATION_CAPABILITY];
  return typeof c === "object" && c !== null && (c as { v?: unknown }).v === 1;
}

const degrees = (v: unknown, max: number): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= max;

/** A host's answer, checked: anything that is not a reading is `unavailable`. */
export function readingOf(raw: unknown): LocationReading {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r["ok"] === true && degrees(r["lat"], 90) && degrees(r["lng"], 180)) {
    const accuracy = r["accuracy"];
    return { ok: true, lat: r["lat"], lng: r["lng"], ...(typeof accuracy === "number" && Number.isFinite(accuracy) && accuracy >= 0 ? { accuracy } : {}) };
  }
  return { ok: false, why: r["ok"] === false && r["why"] === "denied" ? "denied" : "unavailable" };
}

/** The bridge's own schema stand-in: params pass through, checked by each side. */
export const LOCATION_PASS_THROUGH = {
  "~standard": { version: 1 as const, vendor: "strut", validate: (value: unknown) => ({ value }) },
};
