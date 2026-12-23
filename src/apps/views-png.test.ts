// strut/views' PNG reader: the browser a screenshot's PNG names as its
// `Source` (src/browser/shot.ts `withSource`), which ZoomImage shows.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { withSource } from "../browser/shot.js";
import { imageSize, pngSource, pngText } from "./views/src/lib/png.js";

async function frame(): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  return sharp({ create: { width: 40, height: 20, channels: 3, background: "#336699" } }).png().toBuffer();
}

describe("strut/views — the browser a screenshot names", () => {
  it("reads the Source strut writes, from the base64 run/files hands over", async () => {
    const png = withSource(await frame(), "unblockable-browser · Chromium 156");
    assert.equal(pngSource(png.toString("base64")), "unblockable-browser · Chromium 156");
    assert.equal(pngText(new Uint8Array(png), "Source"), "unblockable-browser · Chromium 156");
    assert.equal(pngText(new Uint8Array(png), "Comment"), undefined, "another keyword");
  });

  it("reads a tEXt Source too (Latin-1), as another program may write it", async () => {
    const png = await frame();
    const typed = Buffer.from("tEXtSource\0Caf\xe9 camera", "latin1");
    const chunk = Buffer.alloc(typed.length + 8);
    chunk.writeUInt32BE(typed.length - 4, 0);
    typed.copy(chunk, 4);
    chunk.writeUInt32BE(crc32(typed), typed.length + 4);
    const tagged = Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
    assert.equal(pngSource(tagged.toString("base64")), "Caf\u00e9 camera");
  });

  it("says nothing for a PNG with no Source, bytes that are not a PNG, or base64 that is not", async () => {
    assert.equal(pngSource((await frame()).toString("base64")), undefined);
    assert.equal(pngSource(Buffer.from("GIF89a, not a png").toString("base64")), undefined);
    assert.equal(pngSource("%%% not base64"), undefined);
    const cut = withSource(await frame(), "Playwright · Chromium 156").subarray(0, 40);
    assert.equal(pngSource(cut.toString("base64")), undefined, "a chunk cut short");
  });
});

describe("strut/views — an image's size", () => {
  it("reads a PNG's from its header, and an SVG's from its width and height or viewBox", async () => {
    const { default: sharp } = await import("sharp");
    const phone = await sharp({ create: { width: 390, height: 844, channels: 3, background: "#000" } }).png().toBuffer();
    assert.deepEqual(imageSize(phone.toString("base64")), { width: 390, height: 844 });
    assert.deepEqual(imageSize(withSource(phone, "Playwright · Chromium 156").toString("base64")), { width: 390, height: 844 }, "with a Source chunk");
    const svg = (attrs: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" ${attrs}><rect/></svg>`).toString("base64");
    assert.deepEqual(imageSize(svg('width="640" height="360"')), { width: 640, height: 360 });
    assert.deepEqual(imageSize(svg('viewBox="0 0 390 844"')), { width: 390, height: 844 });
    assert.equal(imageSize(svg('width="100%"')), undefined);
    assert.equal(imageSize(Buffer.from("GIF89a").toString("base64")), undefined);
    assert.equal(imageSize("%%% not base64"), undefined);
  });
});
