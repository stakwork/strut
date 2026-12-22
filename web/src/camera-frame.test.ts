import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PORTRAIT_ASPECT, captureCrop, photoSize, streamKey, streamSize, visibleCrop } from "./camera-frame";

describe("camera viewfinder and capture framing", () => {
  it("requests a 4:3 full stream by default and a 3:4 portrait stream when requested, clamped to 640–1920", () => {
    assert.deepEqual(streamSize(1600), { width: { ideal: 1600 }, height: { ideal: 1200 } });
    assert.deepEqual(streamSize(1600, "full"), { width: { ideal: 1600 }, height: { ideal: 1200 } });
    assert.deepEqual(streamSize(3200, "full"), { width: { ideal: 1920 }, height: { ideal: 1440 } });
    assert.deepEqual(streamSize(400, "full"), { width: { ideal: 640 }, height: { ideal: 480 } });

    assert.deepEqual(streamSize(1600, "portrait"), { width: { ideal: 1200 }, height: { ideal: 1600 } });
    assert.deepEqual(streamSize(3200, "portrait"), { width: { ideal: 1440 }, height: { ideal: 1920 } });
    assert.deepEqual(streamSize(400, "portrait"), { width: { ideal: 480 }, height: { ideal: 640 } });
  });

  it("produces distinct stream keys when facing, size, or framing mode changes", () => {
    assert.equal(streamKey("environment", 1600), "environment:1600x1200");
    assert.equal(streamKey("environment", 1600, "full"), "environment:1600x1200");
    assert.equal(streamKey("environment", 1600, "portrait"), "environment:1200x1600");
    assert.notEqual(streamKey("environment", 1600, "full"), streamKey("environment", 1600, "portrait"));
    assert.notEqual(streamKey("environment", 1600, "full"), streamKey("user", 1600, "full"));
  });

  it("scales output dimensions to fit within maxSide without upscaling", () => {
    assert.deepEqual(photoSize(1200, 1600, 1600), { width: 1200, height: 1600 });
    assert.deepEqual(photoSize(1440, 1920, 1600), { width: 1200, height: 1600 });
    assert.deepEqual(photoSize(600, 800, 1600), { width: 600, height: 800 });
  });

  it("leaves a matching 3:4 stream uncropped inside a 3:4 viewfinder box", () => {
    const crop = visibleCrop({ width: 1200, height: 1600 }, { width: 390, height: 520 });
    assert.deepEqual(crop, { sx: 0, sy: 0, sw: 1200, sh: 1600 });
  });

  it("crops hidden side margins when a wider stream (1:1 or 16:9) is shown in a 3:4 portrait box", () => {
    // Previously a 1:1 1600×1600 stream saved hidden margins; in a 3:4 box only the center 1200×1600 is visible.
    const square = visibleCrop({ width: 1600, height: 1600 }, { width: 390, height: 520 });
    assert.deepEqual(square, { sx: 200, sy: 0, sw: 1200, sh: 1600 });

    // A 16:9 1920×1080 desktop webcam in a 3:4 box shows the center 810×1080 slice.
    const wide = visibleCrop({ width: 1920, height: 1080 }, { width: 465, height: 620 });
    assert.deepEqual(wide, { sx: 555, sy: 0, sw: 810, sh: 1080 });
  });

  it("crops top/bottom when a taller stream (9:16) is shown in a 3:4 portrait box", () => {
    const tall = visibleCrop({ width: 1080, height: 1920 }, { width: 390, height: 520 });
    assert.deepEqual(tall, { sx: 0, sy: 240, sw: 1080, sh: 1440 });
    assert.ok(Math.abs(tall.sw / tall.sh - PORTRAIT_ASPECT) < 1e-9);
  });

  it("captures the exact visible slice in portrait mode and the full uncropped frame in full mode", () => {
    // Portrait mode with a 1:1 1600×1600 sensor in a 3:4 box: saves 1200×1600 (3:4), zero hidden margins.
    const portrait = captureCrop({ width: 1600, height: 1600 }, { width: 390, height: 520 }, "portrait", 1600);
    assert.deepEqual(portrait, { sx: 200, sy: 0, sw: 1200, sh: 1600, width: 1200, height: 1600 });

    // Portrait mode falls back to 3:4 when box has no layout dimensions yet.
    const fallback = captureCrop({ width: 1600, height: 1200 }, { width: 0, height: 0 }, "portrait", 1600);
    assert.deepEqual(fallback, { sx: 350, sy: 0, sw: 900, sh: 1200, width: 900, height: 1200 });

    // Full mode (2-page spreads): preserves the full native frame uncropped, matching `object-fit: contain`.
    const full = captureCrop({ width: 1920, height: 1440 }, { width: 390, height: 664 }, "full", 1600);
    assert.deepEqual(full, { sx: 0, sy: 0, sw: 1920, sh: 1440, width: 1600, height: 1200 });
  });
});
