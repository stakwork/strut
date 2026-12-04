import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LOCATION_CAPABILITY, LOCATION_FIX_TIMEOUT_MS, LOCATION_MAX_AGE_MS, LOCATION_READ_METHOD, NO_LOCATION,
  createBridgeLocation, geolocationOf, readPosition, readingOf, type GeolocationLike,
} from "./index.js";

/** A geolocation that answers each ask with the next of `answers`: a fix, or an error's code. */
function fakeGeo(answers: Array<{ lat: number; lng: number; accuracy?: number } | { code: number } | "throws">) {
  const asked: unknown[] = [];
  const geo: GeolocationLike = {
    getCurrentPosition(ok, refused, options) {
      asked.push(options);
      const a = answers.shift();
      if (a === "throws") throw new Error("no");
      if (a && "code" in a) refused?.(a);
      else if (a) ok({ coords: { latitude: a.lat, longitude: a.lng, ...(a.accuracy === undefined ? {} : { accuracy: a.accuracy }) } });
    },
  };
  return { geo, asked };
}

describe("the host's location contract", () => {
  it("asks the host where it offers the capability, and passes its reading on checked", async () => {
    const asked: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let answer: unknown = { ok: true, lat: 52.37403, lng: 4.88969, accuracy: 12 };
    const own = fakeGeo([]);
    const mk = (cap: unknown) =>
      createBridgeLocation(
        {
          getHostCapabilities: () => (cap === undefined ? {} : { experimental: { [LOCATION_CAPABILITY]: cap } }),
          request: async (r) => {
            asked.push(r);
            if (answer instanceof Error) throw answer;
            return answer;
          },
        },
        () => own.geo,
      );
    const on = mk({ v: 1 });
    assert.equal(on.available(), true);
    assert.deepEqual(await on.read(), { ok: true, lat: 52.37403, lng: 4.88969, accuracy: 12 });
    assert.deepEqual(asked, [{ method: LOCATION_READ_METHOD, params: {} }]);
    answer = { ok: false, why: "denied" };
    assert.deepEqual(await on.read(), { ok: false, why: "denied" });
    // A host that fails, times out or answers nonsense is no reason to break the page.
    answer = new Error("timed out");
    assert.deepEqual(await on.read(), { ok: false, why: "unavailable" });
    answer = { ok: true, lat: 123, lng: 4 };
    assert.deepEqual(await on.read(), { ok: false, why: "unavailable" });
    // The page's own geolocation is never tried where the host reads it.
    assert.deepEqual(own.asked, []);
  });

  it("tries the page's own geolocation where the host reads none", async () => {
    const asked: unknown[] = [];
    const own = fakeGeo([{ lat: 1.5, lng: -2.5, accuracy: 30 }, { code: 1 }]);
    const off = createBridgeLocation({ getHostCapabilities: () => ({}), request: async (r) => (asked.push(r), {}) }, () => own.geo);
    assert.equal(off.available(), false);
    assert.deepEqual(await off.read(), { ok: true, lat: 1.5, lng: -2.5, accuracy: 30 });
    // WebKit's refusal of a sandboxed frame arrives as a denial.
    assert.deepEqual(await off.read(), { ok: false, why: "denied" });
    assert.deepEqual(asked, []);
    // A page with no geolocation at all.
    const none = createBridgeLocation({ getHostCapabilities: () => ({ experimental: { [LOCATION_CAPABILITY]: { v: 2 } } }), request: async () => ({}) }, () => undefined);
    assert.equal(none.available(), false);
    assert.deepEqual(await none.read(), { ok: false, why: "unavailable" });
    assert.equal(NO_LOCATION.available(), false);
    assert.deepEqual(await NO_LOCATION.read(), { ok: false, why: "unavailable" });
  });

  it("reads one position from the browser, or says why not, and never rejects", async () => {
    const g = fakeGeo([{ lat: 10, lng: 20 }, { code: 1 }, { code: 2 }, { code: 3 }, "throws"]);
    assert.deepEqual(await readPosition(g.geo), { ok: true, lat: 10, lng: 20 });
    assert.deepEqual(g.asked[0], { enableHighAccuracy: true, maximumAge: LOCATION_MAX_AGE_MS, timeout: LOCATION_FIX_TIMEOUT_MS });
    assert.deepEqual(await readPosition(g.geo), { ok: false, why: "denied" });
    assert.deepEqual(await readPosition(g.geo), { ok: false, why: "unavailable" });
    assert.deepEqual(await readPosition(g.geo), { ok: false, why: "unavailable" });
    assert.deepEqual(await readPosition(g.geo), { ok: false, why: "unavailable" });
    // A page that is not on screen reads none, and the browser is not asked.
    const hidden = fakeGeo([{ lat: 1, lng: 1 }]);
    assert.deepEqual(await readPosition(hidden.geo, { visible: () => false }), { ok: false, why: "unavailable" });
    assert.deepEqual(hidden.asked, []);
    assert.deepEqual(await readPosition(undefined), { ok: false, why: "unavailable" });
  });

  it("takes only a real reading from a host", () => {
    assert.deepEqual(readingOf({ ok: true, lat: -90, lng: 180, accuracy: 0 }), { ok: true, lat: -90, lng: 180, accuracy: 0 });
    assert.deepEqual(readingOf({ ok: true, lat: 5, lng: 6, accuracy: -1, extra: "x" }), { ok: true, lat: 5, lng: 6 });
    for (const bad of [null, undefined, "x", {}, { ok: true }, { ok: true, lat: "5", lng: 6 }, { ok: true, lat: 91, lng: 0 }, { ok: true, lat: 0, lng: 181 }, { ok: true, lat: NaN, lng: 0 }, { ok: false }, { ok: false, why: "other" }]) {
      assert.deepEqual(readingOf(bad), { ok: false, why: "unavailable" }, JSON.stringify(bad));
    }
    assert.deepEqual(readingOf({ ok: false, why: "denied" }), { ok: false, why: "denied" });
  });

  it("finds a page's geolocation only when it can be asked", () => {
    const geo = fakeGeo([]).geo;
    assert.equal(geolocationOf({ navigator: { geolocation: geo } }), geo);
    assert.equal(geolocationOf({ navigator: {} }), undefined);
    assert.equal(geolocationOf({ navigator: { geolocation: {} } }), undefined);
    assert.equal(geolocationOf(undefined), undefined);
  });
});
