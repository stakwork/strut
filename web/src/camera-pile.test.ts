import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cardCrop, flyFrom, staysOpen } from "./camera-pile";

describe("the shots taken, in sight", () => {
  it("the sheet stays up only after a photo the shutter handed over at once", () => {
    const photo = { name: "photo.jpg", mediaType: "image/jpeg", data: "AAAA", width: 4, height: 3 };
    assert.equal(staysOpen({ review: false }, photo), true, "one tap a photo: the next is asked for at once");
    assert.equal(staysOpen({ review: true }, photo), false, "a reviewed photo closes it, as before");
    assert.equal(staysOpen({ review: false }, null), false, "Cancel");
    assert.equal(staysOpen({ review: false }, { action: "done" }), false, "the page's own button: Done");
    assert.equal(staysOpen({ review: false }, { code: { format: "ean_13", value: "9780262033848" } }), false, "a code read");
  });

  it("a card shows the middle of the shot, cut to an upright page", () => {
    // A landscape shot (a laptop's camera): its sides go.
    assert.deepEqual(cardCrop(1600, 900), { sx: 463, sy: 0, sw: 675, sh: 900 });
    // A phone's upright shot, taller than a page: its top and bottom go.
    assert.deepEqual(cardCrop(900, 1600), { sx: 0, sy: 200, sw: 900, sh: 1200 });
    // Already a page's shape: all of it.
    assert.deepEqual(cardCrop(1200, 1600), { sx: 0, sy: 0, sw: 1200, sh: 1600 });
  });

  it("a card starts large in the middle of the viewfinder and lands on its place in the pile", () => {
    // A phone, 390 × 844; the pile's place 48 × 64 at the bar's right.
    const view = { left: 0, top: 0, width: 390, height: 844 };
    const slot = { left: 326, top: 752, width: 48, height: 64 };
    const f = flyFrom(view, slot);
    // Landed at no transform, so the start is the middle less the place.
    assert.equal(f.x, 195 - 350);
    assert.equal(f.y, 422 - 784);
    // As wide as 84% of the screen allows: 327.6 wide, so 436.8 high.
    assert.equal(f.s, 6.825);
    assert.ok(48 * f.s <= 390 * 0.84 + 0.01 && 64 * f.s <= 844 * 0.62 + 0.01, "inside the viewfinder, clear of the bars");
  });

  it("on a wide screen the card's height is what limits it", () => {
    const f = flyFrom({ left: 100, top: 0, width: 1280, height: 800 }, { left: 1300, top: 700, width: 48, height: 64 });
    assert.equal(f.s, 7.75, "62% of 800 high, over 64");
    assert.equal(f.x, 740 - 1324);
    assert.equal(f.y, 400 - 732);
  });

  it("a place not laid out yet (no size) flies nowhere rather than to infinity", () => {
    assert.deepEqual(flyFrom({ left: 0, top: 0, width: 390, height: 844 }, { left: 0, top: 0, width: 0, height: 0 }), { x: 0, y: 0, s: 1 });
  });
});
