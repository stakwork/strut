import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { containPoint, coverPoint, scanTarget } from "./code-reader";

describe("the camera's code reader", () => {
  it("places a code's corner where the cover-fitted viewfinder shows it", () => {
    // A 1600×1200 picture covering a 390×844 phone: scaled to the height, centred, the sides cut.
    const scale = 844 / 1200;
    const p = coverPoint({ x: 800, y: 600 }, { width: 1600, height: 1200 }, { width: 390, height: 844 });
    assert.ok(Math.abs(p.x - 195) < 1e-9 && Math.abs(p.y - 422) < 1e-9, JSON.stringify(p));
    const corner = coverPoint({ x: 0, y: 0 }, { width: 1600, height: 1200 }, { width: 390, height: 844 });
    assert.ok(Math.abs(corner.x - (390 - 1600 * scale) / 2) < 1e-9 && corner.y === 0);
  });

  it("places a code's corner where the contain-fitted viewfinder shows it", () => {
    // A 1600×1200 picture contained in a 390×664 stage: scaled to the width, letterboxed top/bottom.
    const scale = 390 / 1600;
    const center = containPoint({ x: 800, y: 600 }, { width: 1600, height: 1200 }, { width: 390, height: 664 });
    assert.ok(Math.abs(center.x - 195) < 1e-9 && Math.abs(center.y - 332) < 1e-9, JSON.stringify(center));
    const corner = containPoint({ x: 0, y: 0 }, { width: 1600, height: 1200 }, { width: 390, height: 664 });
    assert.ok(Math.abs(corner.x) < 1e-9 && Math.abs(corner.y - (664 - 1200 * scale) / 2) < 1e-9);
  });

  it("asks the person to point at what the page reads", () => {
    assert.equal(scanTarget(["ean_13"]), "barcode");
    assert.equal(scanTarget(["qr_code"]), "qr");
    assert.equal(scanTarget(["qr_code", "ean_13"]), "any");
  });
});
