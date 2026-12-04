import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { IMAGE_IN_FLIGHT, IMAGE_WAITING_MAX, createImageLoader } from "./host-images";
import { IMAGE_MAX_BYTES } from "../../kit/src/image/protocol";

const OSM = "https://tile.openstreetmap.org";
const TILE = `${OSM}/12/936/1688.png`;

/** A server's answer as `fetch` gives it. */
function answer(body: Uint8Array | string, init: { status?: number; type?: string | null; url?: string; length?: string } = {}): Response {
  const headers = new Headers();
  if (init.type !== null) headers.set("content-type", init.type ?? "image/png");
  if (init.length) headers.set("content-length", init.length);
  const res = new Response(body, { status: init.status ?? 200, headers });
  Object.defineProperty(res, "url", { value: init.url ?? "" });
  return res;
}

/** What an app's picture is loaded with, and from where (kit/src/image/protocol.ts). */
describe("a picture this page loads for an app", () => {
  it("fetches a URL under a declared host with this page's Referer and no cookie, and hands the bytes over", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const load = createImageLoader([OSM], { fetch: async (url, init) => (calls.push({ url, init }), answer(new Uint8Array([1, 2, 3, 255]), { type: "image/PNG; charset=binary", url })) });
    assert.deepEqual(await load(TILE), { ok: true, mediaType: "image/png", data: Buffer.from([1, 2, 3, 255]).toString("base64") });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, TILE);
    const { signal, ...init } = calls[0]!.init;
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(init, { method: "GET", mode: "cors", credentials: "omit", redirect: "follow", referrerPolicy: "strict-origin" }, "a plain read: this page's origin as the Referer, never its path, never a cookie");
  });

  it("refuses a URL outside the app's declared hosts before anything is fetched", async () => {
    let fetched = 0;
    const load = createImageLoader([OSM], { fetch: async () => (fetched++, answer("x")) });
    for (const url of ["https://evil.example/a.png", "http://tile.openstreetmap.org/1.png", "https://a.tile.openstreetmap.org/1.png", "/tasks", "https://strut.example/secrets", ""]) {
      assert.deepEqual(await load(url), { ok: false, why: "refused" }, url);
    }
    assert.deepEqual(await createImageLoader([], { fetch: async () => (fetched++, answer("x")) })(TILE), { ok: false, why: "refused" }, "an app that declares none");
    assert.equal(fetched, 0);
  });

  it("refuses what is not a picture, what is too big, and a redirect that left the declared hosts", async () => {
    const one = (res: () => Response) => createImageLoader([OSM], { fetch: async () => res() })(TILE);
    assert.deepEqual(await one(() => answer("<html>", { type: "text/html" })), { ok: false, why: "refused" });
    assert.deepEqual(await one(() => answer("{}", { type: null })), { ok: false, why: "refused" }, "no type named");
    assert.deepEqual(await one(() => answer("x", { length: String(IMAGE_MAX_BYTES + 1) })), { ok: false, why: "refused" }, "by its declared length");
    assert.deepEqual(await one(() => answer(new Uint8Array(IMAGE_MAX_BYTES + 1))), { ok: false, why: "refused" }, "by its real length");
    assert.deepEqual(await one(() => answer("x", { url: "https://elsewhere.example/1.png" })), { ok: false, why: "refused" });
    assert.equal((await one(() => answer("x", { url: `${OSM}/moved/1.png` }))).ok, true, "a redirect within the declared host is followed");
  });

  it("fails, never throws, when the server gives no picture", async () => {
    const one = (f: () => Promise<Response>) => createImageLoader([OSM], { fetch: f })(TILE);
    assert.deepEqual(await one(async () => answer("no", { status: 403 })), { ok: false, why: "failed" }, "a refusal with a picture in it is still a refusal");
    assert.deepEqual(await one(async () => answer("", { status: 200 })), { ok: false, why: "failed" }, "nothing in it");
    assert.deepEqual(await one(async () => { throw new TypeError("Failed to fetch"); }), { ok: false, why: "failed" }, "unreachable, or a server no other site may read");
    const slow = createImageLoader([OSM], {
      timeoutMs: 20,
      fetch: (_url, init) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
    });
    assert.deepEqual(await slow(TILE), { ok: false, why: "failed" }, "a server that never answers is given up on");
  });

  it("loads a few at a time, the rest in turn, and fails a page that asks for far too many", async () => {
    let now = 0;
    let most = 0;
    const waiting: Array<() => void> = [];
    const load = createImageLoader([OSM], {
      fetch: (url) => {
        most = Math.max(most, ++now);
        return new Promise((resolve) => waiting.push(() => (now--, resolve(answer("x", { url })))));
      },
    });
    const total = IMAGE_IN_FLIGHT + IMAGE_WAITING_MAX;
    const all = Array.from({ length: total }, (_, i) => load(`${OSM}/${i}.png`));
    const over = await load(`${OSM}/over.png`);
    assert.deepEqual(over, { ok: false, why: "failed" }, "past the line, it fails at once");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(waiting.length, IMAGE_IN_FLIGHT, "only the first few are out");
    // Let each finish; the next in line goes out as one comes back.
    for (let done = 0; done < total; done++) {
      while (!waiting.length) await new Promise((r) => setTimeout(r, 0));
      waiting.shift()!();
    }
    const got = await Promise.all(all);
    assert.equal(got.every((g) => g.ok), true);
    assert.equal(most, IMAGE_IN_FLIGHT);
    assert.equal((await Promise.race([load(`${OSM}/after.png`), new Promise<{ ok: string }>((r) => setTimeout(() => r({ ok: "stuck" }), 50))])).ok === "stuck", true, "a slot is free again: the next one goes out");
    assert.equal(waiting.length, 1);
  });
});
