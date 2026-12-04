import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  IMAGE_CAPABILITY, IMAGE_LOAD_METHOD, IMAGE_URL_MAX, NO_IMAGES,
  imageAnswerOf, createBridgeImages, hostTileLayer, imageCapabilityOf, imageUrlAllowed, isImageType, parseLoadParams,
  type ImageClient, type LoadedImage, type TileDom,
} from "./index.js";

const OSM = "https://tile.openstreetmap.org";
const TILE = `${OSM}/12/936/1688.png`;
/** "hi" as a 2-byte "picture". */
const DATA = Buffer.from("hi").toString("base64");

describe("the host's pictures contract", () => {
  it("allows an https URL under a declared host, and nothing else", () => {
    assert.equal(imageUrlAllowed(TILE, [OSM]), true);
    assert.equal(imageUrlAllowed(`${OSM}/`, [OSM]), true);
    assert.equal(imageUrlAllowed(TILE, [`${OSM}/`]), true, "a bare slash is the whole host");
    for (const [url, why] of [
      ["http://tile.openstreetmap.org/1/1/1.png", "not https"],
      ["https://evil.example/1/1/1.png", "another host"],
      ["https://tile.openstreetmap.org.evil.example/1.png", "a host that only starts the same"],
      ["https://a.tile.openstreetmap.org/1.png", "a subdomain of a host declared exactly"],
      ["https://user:pw@tile.openstreetmap.org/1.png", "a user and password"],
      ["https://tile.openstreetmap.org:8443/1.png", "another port"],
      ["data:image/png;base64,AAAA", "not a web address"],
      ["blob:https://tile.openstreetmap.org/x", "a blob"],
      ["not a url", "not a URL"],
      ["", "empty"],
      [`${OSM}/${"a".repeat(IMAGE_URL_MAX)}`, "too long"],
    ] as const) {
      assert.equal(imageUrlAllowed(url, [OSM]), false, why);
    }
    assert.equal(imageUrlAllowed(TILE, []), false, "no declared host, no picture");
    assert.equal(imageUrlAllowed(TILE, ["tile.openstreetmap.org", "http://tile.openstreetmap.org", "https://"]), false, "a host is declared as https://…");
  });

  it("reads a declared host as the document's CSP does: any subdomain, a port, a path", () => {
    const any = ["https://*.tile.example.com"];
    assert.equal(imageUrlAllowed("https://a.tile.example.com/1.png", any), true);
    assert.equal(imageUrlAllowed("https://b.c.tile.example.com/1.png", any), true);
    assert.equal(imageUrlAllowed("https://tile.example.com/1.png", any), false, "the name itself is not a subdomain of it");
    assert.equal(imageUrlAllowed("https://eviltile.example.com/1.png", any), false);
    assert.equal(imageUrlAllowed("https://MAPS.Example.com/1.png", ["https://maps.example.com"]), true, "host names ignore case");
    assert.equal(imageUrlAllowed("https://maps.example.com:8443/1.png", ["https://maps.example.com:8443"]), true);
    assert.equal(imageUrlAllowed("https://maps.example.com:8443/1.png", ["https://maps.example.com:*"]), true);
    assert.equal(imageUrlAllowed("https://maps.example.com/1.png", ["https://maps.example.com:443"]), true, "443 is https's own");
    const under = ["https://cdn.example.com/tiles/"];
    assert.equal(imageUrlAllowed("https://cdn.example.com/tiles/1/2/3.png", under), true);
    assert.equal(imageUrlAllowed("https://cdn.example.com/other/1.png", under), false);
    assert.equal(imageUrlAllowed("https://cdn.example.com/logo.png", ["https://cdn.example.com/logo.png"]), true, "a path with no slash at its end is that one file");
    assert.equal(imageUrlAllowed("https://cdn.example.com/logo.png?x=1", ["https://cdn.example.com/logo.png"]), true, "whatever its query");
    assert.equal(imageUrlAllowed("https://cdn.example.com/logo.png.exe", ["https://cdn.example.com/logo.png"]), false);
  });

  it("reads the capability: the hosts the host loads from, or none", () => {
    const cap = (c: unknown) => imageCapabilityOf(c === undefined ? {} : { experimental: { [IMAGE_CAPABILITY]: c } });
    assert.deepEqual(cap({ v: 1, hosts: [OSM] }), { hosts: [OSM] });
    assert.deepEqual(cap({ v: 1, hosts: [OSM, 7, null] }), { hosts: [OSM] }, "only names");
    assert.deepEqual(cap({ v: 1 }), { hosts: [] });
    for (const none of [undefined, null, true, { v: 2, hosts: [OSM] }, "yes"]) assert.equal(cap(none), null, JSON.stringify(none));
    assert.equal(imageCapabilityOf(undefined), null);
  });

  it("checks a page's params and a host's answer", () => {
    assert.deepEqual(parseLoadParams({ url: TILE }), { ok: true, url: TILE });
    for (const bad of [undefined, {}, { url: 7 }, { url: "" }, { url: TILE, headers: {} }, [TILE], { url: "x".repeat(IMAGE_URL_MAX + 1) }]) {
      assert.equal(parseLoadParams(bad).ok, false, JSON.stringify(bad)?.slice(0, 60));
    }
    assert.match((parseLoadParams({ url: TILE, method: "POST" }) as { error: string }).error, /unknown field "method"/);
    assert.deepEqual(imageAnswerOf({ ok: true, mediaType: "image/png", data: DATA }), { ok: true, mediaType: "image/png", data: DATA });
    assert.deepEqual(imageAnswerOf({ ok: false, why: "refused" }), { ok: false, why: "refused" });
    for (const bad of [undefined, null, {}, { ok: true }, { ok: true, mediaType: "text/html", data: DATA }, { ok: true, mediaType: "image/png", data: "" }, { ok: false, why: "nope" }]) {
      assert.deepEqual(imageAnswerOf(bad), { ok: false, why: "failed" }, JSON.stringify(bad));
    }
    assert.equal(isImageType("image/png"), true);
    assert.equal(isImageType("image/svg+xml; charset=utf-8"), true);
    for (const no of ["text/html", "application/json", "image/", "", null, undefined, 7]) assert.equal(isImageType(no), false, String(no));
  });
});

describe("the app's pictures client", () => {
  const mk = (cap: unknown, answer: unknown) => {
    const asked: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const client = createBridgeImages({
      getHostCapabilities: () => (cap === undefined ? {} : { experimental: { [IMAGE_CAPABILITY]: cap } }),
      request: async (r) => {
        asked.push(r);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    return { client, asked };
  };

  it("asks the host for a URL under a declared host, and hands back a Blob of its type", async () => {
    const { client, asked } = mk({ v: 1, hosts: [OSM] }, { ok: true, mediaType: "image/png", data: DATA });
    assert.equal(client.available(), true);
    assert.equal(client.covers(TILE), true);
    const got = (await client.load(TILE)) as Extract<LoadedImage, { ok: true }>;
    assert.equal(got.ok, true);
    assert.equal(got.blob.type, "image/png");
    assert.equal(await got.blob.text(), "hi");
    assert.deepEqual(asked, [{ method: IMAGE_LOAD_METHOD, params: { url: TILE } }]);
  });

  it("never asks for a URL the host does not load, and never rejects", async () => {
    const { client, asked } = mk({ v: 1, hosts: [OSM] }, { ok: true, mediaType: "image/png", data: DATA });
    assert.equal(client.covers("https://elsewhere.example/1.png"), false);
    assert.deepEqual(await client.load("https://elsewhere.example/1.png"), { ok: false, why: "refused" });
    assert.equal(asked.length, 0);
    const none = mk(undefined, {});
    assert.equal(none.client.available(), false);
    assert.equal(none.client.covers(TILE), false);
    assert.deepEqual(await none.client.load(TILE), { ok: false, why: "refused" });
    assert.equal(none.asked.length, 0, "a host that loads none is never asked");
    assert.deepEqual(await mk({ v: 1, hosts: [OSM] }, new Error("timed out")).client.load(TILE), { ok: false, why: "failed" });
    assert.deepEqual(await mk({ v: 1, hosts: [OSM] }, { ok: false, why: "refused" }).client.load(TILE), { ok: false, why: "refused" });
    assert.deepEqual(await mk({ v: 1, hosts: [OSM] }, "<html>").client.load(TILE), { ok: false, why: "failed" });
    assert.equal(NO_IMAGES.available(), false);
    assert.equal(NO_IMAGES.covers(TILE), false);
    assert.deepEqual(await NO_IMAGES.load(TILE), { ok: false, why: "refused" });
  });
});

describe("a map's tiles through the host", () => {
  /** An `<img>` as far as a tile layer touches it. */
  class FakeImg {
    alt = "x";
    attrs: Record<string, string> = {};
    handlers: Record<string, Array<(e?: unknown) => void>> = {};
    set src(v: string) {
      this.attrs["src"] = v;
    }
    get src() {
      return this.attrs["src"] ?? "";
    }
    getAttribute(k: string) {
      return this.attrs[k] ?? null;
    }
    addEventListener(type: string, fn: (e?: unknown) => void) {
      (this.handlers[type] ??= []).push(fn);
    }
    fire(type: string, e?: unknown) {
      for (const fn of this.handlers[type] ?? []) fn(e);
    }
  }
  /** Leaflet's TileLayer, as far as the layer uses it. */
  class Base {
    options: { errorTileUrl?: string } = {};
    own: unknown[] = [];
    constructor(readonly template: string) {}
    getTileUrl(c: unknown) {
      const { z, x, y } = c as { z: number; x: number; y: number };
      return this.template.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
    }
    createTile(coords: unknown, _done: (e: unknown, t: HTMLElement) => void): HTMLElement {
      this.own.push(coords);
      return { own: true } as unknown as HTMLElement;
    }
  }
  const dom = () => {
    const made: string[] = [];
    const freed: string[] = [];
    const d: TileDom = {
      createImage: () => new FakeImg() as unknown as HTMLImageElement,
      createObjectURL: () => (made.push(`blob:tile-${made.length + 1}`), made[made.length - 1]!),
      revokeObjectURL: (u) => void freed.push(u),
    };
    return { d, made, freed };
  };
  const images = (answer: LoadedImage, covers = true): ImageClient & { asked: string[] } => {
    const asked: string[] = [];
    return { asked, available: () => true, covers: () => covers, load: async (url) => (asked.push(url), answer) };
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("draws the host's copy, and lets go of its URL once it is drawn", async () => {
    const { d, made, freed } = dom();
    const im = images({ ok: true, blob: new Blob(["hi"], { type: "image/png" }) });
    const layer = new (hostTileLayer(Base, im, d))(`${OSM}/{z}/{x}/{y}.png`);
    const done: unknown[][] = [];
    const tile = layer.createTile({ z: 12, x: 936, y: 1688 }, (e, t) => done.push([e, t])) as unknown as FakeImg;
    assert.equal(tile.alt, "");
    assert.equal(tile.src, "", "nothing is asked for by the page itself");
    await settle();
    assert.deepEqual(im.asked, [TILE]);
    assert.equal(tile.src, "blob:tile-1");
    assert.deepEqual(freed, []);
    tile.fire("load");
    assert.deepEqual(done, [[null, tile]]);
    assert.deepEqual(freed, made, "freed once drawn");
    assert.deepEqual(layer.own, [], "Leaflet's own tile was not made");
  });

  it("falls back to the page's own request where the host gave no picture", async () => {
    const { d, made } = dom();
    const layer = new (hostTileLayer(Base, images({ ok: false, why: "failed" }), d))(`${OSM}/{z}/{x}/{y}.png`);
    const tile = layer.createTile({ z: 1, x: 2, y: 3 }, () => undefined) as unknown as FakeImg;
    await settle();
    assert.equal(tile.src, `${OSM}/1/2/3.png`);
    assert.deepEqual(made, []);
  });

  it("is Leaflet's own tile for a URL the host does not load", () => {
    const { d } = dom();
    const im = images({ ok: false, why: "refused" }, false);
    const layer = new (hostTileLayer(Base, im, d))("https://elsewhere.example/{z}/{x}/{y}.png");
    const tile = layer.createTile({ z: 1, x: 2, y: 3 }, () => undefined);
    assert.deepEqual(tile, { own: true });
    assert.deepEqual(layer.own, [{ z: 1, x: 2, y: 3 }]);
    assert.deepEqual(im.asked, []);
  });

  it("reports a tile that failed, with the layer's spare picture when it names one", async () => {
    const { d, freed } = dom();
    const layer = new (hostTileLayer(Base, images({ ok: true, blob: new Blob(["x"]) }), d))(`${OSM}/{z}/{x}/{y}.png`);
    layer.options.errorTileUrl = "data:image/gif;base64,R0lGOD";
    const done: unknown[][] = [];
    const tile = layer.createTile({ z: 1, x: 2, y: 3 }, (e, t) => done.push([e, t])) as unknown as FakeImg;
    await settle();
    tile.fire("error", "broken");
    assert.deepEqual(done, [["broken", tile]]);
    assert.equal(tile.src, "data:image/gif;base64,R0lGOD");
    assert.deepEqual(freed, ["blob:tile-1"]);
  });
});
