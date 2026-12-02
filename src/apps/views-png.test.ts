// strut/views' PNG reader: the browser a screenshot's PNG names as its
// `Source` (src/browser/shot.ts `withSource`), which ZoomImage shows.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { withSource } from "../browser/shot.js";
import { pngSource, pngText } from "./views/src/lib/png.js";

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
