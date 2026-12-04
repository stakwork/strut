/** `@strut/kit/location`: the host's location (the `strut/location/read`
 *  method and the capability a host offers), the app's client, and the
 *  browser's geolocation as one reading, which a host's page answers with.
 *  No React, no dependency, so a host's page imports it alone. */
export * from "./protocol.js";
export * from "./client.js";
export * from "./device.js";
