import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  canOpenPilePreview,
  cardCrop,
  deletePilePreview,
  flyFrom,
  handover,
  initialPilePreview,
  keepPilePreview,
  onPileShotAdded,
  openPilePreview,
  staysOpen,
  type PileCard,
} from "./camera-pile";

/** A page that takes what the sheet hands it, and asks again when told to. */
function page() {
  const got: string[] = [];
  const failures: string[] = [];
  const counts: number[] = [];
  const waits = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  /** Each item is handed over once its `ready` is called, as a JPEG once it is made. */
  const h = handover<string>(
    (item) =>
      new Promise<void>((resolve, reject) => waits.set(item, { resolve: () => (got.push(item), resolve()), reject })),
    (err) => failures.push(err instanceof Error ? err.message : String(err)),
    (n) => counts.push(n),
  );
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const ready = async (item: string) => {
    await tick();
    waits.get(item)!.resolve();
    await tick();
  };
  const fail = async (item: string) => {
    await tick();
    waits.get(item)!.reject(new Error(`no ${item}`));
    await tick();
  };
  return { h, got, failures, counts, ready, fail, tick, started: (item: string) => waits.has(item) };
}

describe("one tap a photo: the shutter never waits for the page", () => {
  it("shots taken before the page asks again go to its next asks, one each, oldest first", async () => {
    const p = page();
    p.h.add("page 1");
    p.h.add("page 2");
    p.h.add("page 3");
    assert.equal(p.h.waiting, 3, "all three on their way, the shutter free");
    await p.ready("page 1");
    assert.deepEqual(p.got, ["page 1"]);
    // Page 2 is made, but the page has not asked again: it waits.
    await p.tick();
    assert.equal(p.started("page 2"), false, "nothing more goes to an answered ask");
    p.h.asked();
    await p.ready("page 2");
    p.h.asked();
    await p.ready("page 3");
    assert.deepEqual(p.got, ["page 1", "page 2", "page 3"]);
    assert.equal(p.h.waiting, 0);
    assert.equal(p.counts.at(-1), 0);
  });

  it("an ask that comes before the next shot takes it at once", async () => {
    const p = page();
    p.h.asked();
    assert.equal(p.h.idle, true);
    p.h.add("page 1");
    assert.equal(p.h.idle, false);
    await p.ready("page 1");
    assert.deepEqual(p.got, ["page 1"]);
  });

  it("an action tapped after the shots goes after them, at its own ask", async () => {
    const p = page();
    p.h.add("page 9");
    p.h.add("done");
    await p.ready("page 9");
    await p.tick();
    assert.equal(p.started("done"), false);
    p.h.asked();
    await p.ready("done");
    assert.deepEqual(p.got, ["page 9", "done"]);
  });

  it("a shot that could not be made is dropped, and the next goes to the same ask", async () => {
    const p = page();
    p.h.add("page 4");
    p.h.add("page 5");
    await p.fail("page 4");
    assert.deepEqual(p.failures, ["no page 4"]);
    await p.ready("page 5");
    assert.deepEqual(p.got, ["page 5"]);
  });

  it("a code read answers only an open ask with nothing waiting for it", async () => {
    const p = page();
    p.h.add("page 1");
    assert.equal(p.h.claim(), false, "a shot got there first");
    await p.ready("page 1");
    assert.equal(p.h.claim(), false, "answered: the page has not asked again");
    p.h.asked();
    assert.equal(p.h.claim(), true);
    assert.equal(p.h.idle, false);
    // A shot taken after the code waits for the page's next ask.
    p.h.add("page 2");
    await p.tick();
    assert.equal(p.started("page 2"), false);
  });
});

describe("the shots taken, in sight", () => {
  it("the sheet stays up only after a photo handed over at once or an undoLast signal", () => {
    const photo = { name: "photo.jpg", mediaType: "image/jpeg", data: "AAAA", width: 4, height: 3 };
    assert.equal(staysOpen({ review: false }, photo), true, "one tap a photo: the next is asked for at once");
    assert.equal(staysOpen({ review: false }, { undoLast: true }), true, "undoLast keeps the sheet open for the next ask");
    assert.equal(staysOpen({ review: true }, photo), false, "a reviewed photo closes it, as before");
    assert.equal(staysOpen({ review: true }, { undoLast: true }), false, "undoLast only keeps review: false open");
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

describe("tappable pile preview and delete-last state transitions", () => {
  const card = (id: number): PileCard => ({ id, src: `data:image/jpeg;base64,shot${id}`, fly: null });

  it("cannot open when disabled, empty, or before a shot is added", () => {
    const s0 = initialPilePreview();
    assert.equal(canOpenPilePreview(true, [], s0), false);
    assert.equal(canOpenPilePreview(false, [card(1)], onPileShotAdded(s0)), false);
    assert.equal(canOpenPilePreview(true, [card(1)], s0), false);
  });

  it("opens the single most recent shot and Keep returns without losing undo eligibility", () => {
    const pile = [card(1), card(2)];
    const ready = onPileShotAdded(initialPilePreview());
    assert.equal(canOpenPilePreview(true, pile, ready), true);

    const opened = openPilePreview(pile, ready);
    assert.equal(opened.previewing?.id, 2);
    assert.equal(canOpenPilePreview(true, pile, opened), false, "already previewing");

    const kept = keepPilePreview(opened);
    assert.equal(kept.previewing, null);
    assert.equal(kept.canUndoLast, true, "keeping still allows opening and deleting before the next shot");
    assert.equal(canOpenPilePreview(true, pile, kept), true);
  });

  it("Delete pops the last card and disallows deleting earlier shots until another shot is taken", () => {
    const pile = [card(1), card(2)];
    const opened = openPilePreview(pile, onPileShotAdded(initialPilePreview()));

    const del = deletePilePreview(pile, opened);
    assert.equal(del.deleted, true);
    assert.deepEqual(del.pile.map((c) => c.id), [1]);
    assert.equal(del.state.previewing, null);
    assert.equal(del.state.canUndoLast, false);

    // Earlier card remains on the pile visually, but cannot be previewed/deleted.
    assert.equal(canOpenPilePreview(true, del.pile, del.state), false);
    assert.equal(openPilePreview(del.pile, del.state).previewing, null);
    assert.equal(deletePilePreview(del.pile, del.state).deleted, false);

    // Taking a new shot re-enables preview/delete for that new most recent shot.
    const nextPile = [...del.pile, card(3)];
    const nextState = onPileShotAdded(del.state);
    assert.equal(canOpenPilePreview(true, nextPile, nextState), true);
    assert.equal(openPilePreview(nextPile, nextState).previewing?.id, 3);
  });
});
