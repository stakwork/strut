// strut/views' WalkthroughPlayer: its pure moves (which frame shows, what
// Play does, the step bar, a key's step, the filmstrip's scroll) and the
// gallery's recording as the fixture client serves it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { artifactRel, parseWalkthrough } from "@strut/kit/folds";
import {
  STEP_MS, centerScroll, elementChip, frameIndex, isTall, scrollBehavior, keyStep, pickFrame, playBeat, playFrom, recordingHost, seconds, servedPath, statusText, stepLine, stepSegments, stripScroll,
} from "./views/src/lib/walkthrough-player.js";
import { createFixtureClient } from "./views/src/fixtures/client.js";
import { imageSize } from "./views/src/lib/png.js";

describe("strut/views — WalkthroughPlayer: which frame shows", () => {
  it("follows the newest frame until one is picked, and stays within the frames", () => {
    assert.equal(frameIndex(null, 4), 3);
    assert.equal(frameIndex(null, 6), 5, "a frame more: the newest still");
    assert.equal(frameIndex(1, 6), 1, "picked: it stays");
    assert.equal(frameIndex(9, 3), 2);
    assert.equal(frameIndex(-2, 3), 0);
    assert.equal(frameIndex(null, 0), 0);
    assert.equal(frameIndex(null, 4, false), 0, "a finished recording opens on frame 1");
    assert.equal(frameIndex(2, 4, false), 2);
  });

  it("picking the newest frame of a recording still being made follows again; anything else holds", () => {
    assert.equal(pickFrame(3, 4, true), null);
    assert.equal(pickFrame(2, 4, true), 2);
    assert.equal(pickFrame(3, 4, false), 3, "a finished recording: no newer frame to follow");
  });
});

describe("strut/views — WalkthroughPlayer: play", () => {
  it("plays from where the reader is, and from frame 1 at the end", () => {
    assert.equal(STEP_MS, 800);
    assert.equal(playFrom(1, 5), 1);
    assert.equal(playFrom(4, 5), 0);
    assert.equal(playFrom(0, 1), 0);
  });

  it("each beat shows the next frame and stops on the last", () => {
    assert.deepEqual(playBeat(0, 4), { at: 1, playing: true });
    assert.deepEqual(playBeat(2, 4), { at: 3, playing: false });
    assert.deepEqual(playBeat(3, 4), { at: 3, playing: false });
    let i = playFrom(3, 4);
    const shown = [i];
    for (let playing = true; playing; ) ({ at: i, playing } = playBeat(i, 4)), shown.push(i);
    assert.deepEqual(shown, [0, 1, 2, 3]);
  });
});

describe("strut/views — WalkthroughPlayer: controls", () => {
  it("← and → step one frame, held at the ends; other keys are not the player's", () => {
    assert.equal(keyStep("ArrowRight", 1, 4), 2);
    assert.equal(keyStep("ArrowLeft", 1, 4), 0);
    assert.equal(keyStep("ArrowLeft", 0, 4), 0);
    assert.equal(keyStep("ArrowRight", 3, 4), 3);
    for (const k of ["ArrowUp", " ", "Enter", "a"]) assert.equal(keyStep(k, 1, 4), null, k);
  });

  it("the step bar: a segment between each frame and the next, the blues alternating, the ones ahead faded", () => {
    assert.deepEqual(stepSegments(4, 1), [
      { dark: true, ahead: false },
      { dark: false, ahead: true },
      { dark: true, ahead: true },
    ]);
    assert.ok(stepSegments(4, 3).every((s) => !s.ahead), "at the last frame nothing is ahead");
    assert.deepEqual(stepSegments(1, 0), []);
    assert.deepEqual(stepSegments(0, 0), []);
  });

  it("the filmstrip scrolls only as far as the frame shown needs", () => {
    assert.equal(stripScroll(100, 96, 0, 400), 0, "in view");
    assert.equal(stripScroll(500, 96, 0, 400), 196, "past the right edge: brought in at the right");
    assert.equal(stripScroll(50, 96, 200, 400), 50, "left of the view: brought in at the left");
    assert.equal(stripScroll(0, 600, 100, 400), 0, "wider than the strip: its start");
  });

  it("says a manifest's status in words, an unknown one as written", () => {
    assert.equal(statusText("recording"), "Recording…");
    assert.equal(statusText("stopped"), "Stopped");
    assert.equal(statusText("paused"), "paused");
  });
});

describe("strut/views — WalkthroughPlayer: the gallery's recording", () => {
  it("a run-relative manifest is served under the run; a served one stays", () => {
    assert.equal(servedPath("walkthrough/walkthrough.json", "1790"), "/artifacts/1790/walkthrough/walkthrough.json");
    assert.equal(servedPath("/jobs/j/files/w/walkthrough.json", "1790"), "/jobs/j/files/w/walkthrough.json");
  });

  it("each frame resolves to a file the fixture client serves through run/files", async () => {
    const client = createFixtureClient({ latencyMs: 0 });
    const args = { workflow: "research", runId: "1790000000100" };
    const manifest = await client.run<{ text: string }>("run/files", { ...args, path: "walkthrough/walkthrough.json" });
    const w = parseWalkthrough(manifest.text, servedPath("walkthrough/walkthrough.json", args.runId));
    assert.ok(w);
    assert.equal(w.frames.length, 3);
    for (const f of w.frames) {
      const file = await client.run<{ base64?: string } | null>("run/files", { ...args, path: artifactRel(f.path) });
      assert.ok(file?.base64, f.path);
    }
  });

  it("a phone's recording reads as tall from its frames; the others as wide", async () => {
    const client = createFixtureClient({ latencyMs: 0 });
    const args = { workflow: "research", runId: "1790000000100" };
    const shape = async (dir: string) => {
      const manifest = await client.run<{ text: string }>("run/files", { ...args, path: `${dir}/walkthrough.json` });
      const w = parseWalkthrough(manifest.text, servedPath(`${dir}/walkthrough.json`, args.runId));
      const file = await client.run<{ base64: string }>("run/files", { ...args, path: artifactRel(w!.frames[0]!.path) });
      return isTall(imageSize(file.base64));
    };
    assert.equal(await shape("walkthrough-phone"), true);
    assert.equal(await shape("walkthrough-journey"), false);
  });
});

describe("strut/views — WalkthroughPlayer: a phone's frame", () => {
  it("the list of steps keeps the one shown in its middle, held at either end — 50 steps of 24px in a 300px list", () => {
    const total = 50 * 24;
    assert.equal(centerScroll(0, 24, 300, total), 0, "the first: at the top");
    assert.equal(centerScroll(5 * 24, 24, 300, total), 0, "near the top: held");
    assert.equal(centerScroll(25 * 24, 24, 300, total), 25 * 24 + 12 - 150, "the 26th: in the middle");
    assert.equal(centerScroll(49 * 24, 24, 300, total), total - 300, "the last: held at the bottom");
    assert.equal(centerScroll(3 * 24, 24, 300, 10 * 24), 0, "a list that fits never scrolls");
  });

  it("a step to the next or the one before glides; a jump goes straight there", () => {
    assert.equal(scrollBehavior(4, 5), "smooth");
    assert.equal(scrollBehavior(5, 4), "smooth");
    assert.equal(scrollBehavior(0, 49), "auto", "the slider dragged to the end");
    assert.equal(scrollBehavior(null, 12), "auto", "the first draw");
    assert.equal(scrollBehavior(3, 3), "auto");
  });

  it("is tall when clearly taller than wide; square, wide or unknown is not", () => {
    assert.equal(isTall({ width: 390, height: 844 }), true, "phone");
    assert.equal(isTall({ width: 320, height: 568 }), true, "small phone");
    assert.equal(isTall({ width: 1280, height: 800 }), false, "desktop");
    assert.equal(isTall({ width: 600, height: 640 }), false, "nearly square");
    assert.equal(isTall(undefined), false);
  });
});

describe("ZoomImage's steps", async () => {
  const {
    zoomStep,
    modalZoomStep,
    wheelZoomFactor,
    fitScale,
    centerPan,
    clampPan,
    zoomAroundPoint,
    defaultModalRect,
    clampModalRect,
    resizeModalRect,
    moveModalRect,
    galleryStep,
    MODAL_MIN_ZOOM,
    MODAL_MAX_ZOOM,
    MIN_MODAL_W,
    MIN_MODAL_H,
    MODAL_MARGIN,
  } = await import("./views/src/lib/zoom.js");

  it("from fit, in is 100% and out is 50%; then a step at a time, held at 25% and 400%", () => {
    assert.equal(zoomStep(null, 1), 1);
    assert.equal(zoomStep(null, -1), 0.5);
    assert.equal(zoomStep(1, 1), 1.5);
    assert.equal(zoomStep(1, -1), 0.75);
    assert.equal(zoomStep(4, 1), 4);
    assert.equal(zoomStep(0.25, -1), 0.25);
  });

  it("modal zoom steps move to next/prev preset and clamp to [10%, 800%]", () => {
    assert.equal(modalZoomStep(1, 1), 1.5);
    assert.equal(modalZoomStep(1.2, 1), 1.5);
    assert.equal(modalZoomStep(1.2, -1), 1);
    assert.equal(modalZoomStep(MODAL_MAX_ZOOM, 1), MODAL_MAX_ZOOM);
    assert.equal(modalZoomStep(MODAL_MIN_ZOOM, -1), MODAL_MIN_ZOOM);
  });

  it("wheelZoomFactor zooms in on negative deltaY and out on positive, with pinch stronger than plain wheel", () => {
    const pinchIn = wheelZoomFactor(-20, true);
    const wheelIn = wheelZoomFactor(-20, false);
    const wheelOut = wheelZoomFactor(20, false);
    assert.ok(pinchIn > wheelIn && wheelIn > 1);
    assert.ok(wheelOut < 1 && wheelOut > 0);
    assert.equal(wheelZoomFactor(0, false), 1);
    // Line-mode wheel delta scales by 16px per line.
    assert.ok(wheelZoomFactor(-3, false, 1) > wheelZoomFactor(-3, false, 0));
  });

  it("fitScale, centerPan, clampPan and zoomAroundPoint keep the cursor anchor steady", () => {
    const vp = { w: 1000, h: 600 };
    const img = { w: 2000, h: 1000 };
    const fit = fitScale(vp, img, 0);
    assert.equal(fit, 0.5);
    const centered = centerPan(vp, img, fit);
    assert.deepEqual(centered, { x: 0, y: 50 });

    // Zooming to 2x around (500, 300) keeps image pixel (1000, 500) under (500, 300).
    const zoomed = zoomAroundPoint({
      pan: centered,
      scale: fit,
      nextScale: 2,
      point: { x: 500, y: 300 },
      viewport: vp,
      image: img,
    });
    assert.equal(zoomed.scale, 2);
    assert.deepEqual(zoomed.pan, { x: -1500, y: -700 });

    // Panning past edges clamps cleanly to [vp - scaled, 0].
    assert.deepEqual(clampPan({ x: 200, y: 100 }, vp, img, 2), { x: 0, y: 0 });
    assert.deepEqual(clampPan({ x: -5000, y: -5000 }, vp, img, 2), { x: -3000, y: -1400 });
  });

  it("defaultModalRect fills most of the viewport centered, and resize/move stay bounded", () => {
    const win = { w: 1280, h: 800 };
    const rect = defaultModalRect(win);
    assert.ok(rect.w >= win.w * 0.85 && rect.w <= win.w - MODAL_MARGIN * 2);
    assert.ok(rect.h >= win.h * 0.85 && rect.h <= win.h - MODAL_MARGIN * 2);
    assert.equal(rect.x, Math.round((win.w - rect.w) / 2));
    assert.equal(rect.y, Math.round((win.h - rect.h) / 2));

    // Resizing southeast shrinks width/height while keeping top-left anchored.
    const shrunk = resizeModalRect(rect, "se", -200, -150, win);
    assert.equal(shrunk.x, rect.x);
    assert.equal(shrunk.y, rect.y);
    assert.equal(shrunk.w, rect.w - 200);
    assert.equal(shrunk.h, rect.h - 150);

    // Resizing northwest keeps bottom-right anchored and respects minimum size.
    const tiny = resizeModalRect(rect, "nw", 2000, 2000, win);
    assert.equal(tiny.w, MIN_MODAL_W);
    assert.equal(tiny.h, MIN_MODAL_H);
    assert.equal(tiny.x + tiny.w, rect.x + rect.w);
    assert.equal(tiny.y + tiny.h, rect.y + rect.h);

    // Moving clamps within viewport margins.
    const moved = moveModalRect(shrunk, -5000, 5000, win);
    assert.equal(moved.x, MODAL_MARGIN);
    assert.equal(moved.y, win.h - MODAL_MARGIN - shrunk.h);

    // Clamping after a window shrink keeps modal inside.
    const clamped = clampModalRect(rect, { w: 600, h: 400 });
    assert.ok(clamped.w <= 600 - MODAL_MARGIN * 2);
    assert.ok(clamped.h <= 400 - MODAL_MARGIN * 2);
  });

  it("galleryStep advances within [0, count - 1] and returns null for single images or at boundaries", () => {
    assert.equal(galleryStep(0, 1, 1), null);
    assert.equal(galleryStep(0, 1, -1), null);
    assert.equal(galleryStep(0, 0, 1), null);
    assert.equal(galleryStep(0, 5, -1), null, "at start");
    assert.equal(galleryStep(0, 5, 1), 1);
    assert.equal(galleryStep(2, 5, -1), 1);
    assert.equal(galleryStep(2, 5, 1), 3);
    assert.equal(galleryStep(4, 5, -1), 3);
    assert.equal(galleryStep(4, 5, 1), null, "at end");
  });
});

describe("strut/views — WalkthroughPlayer: the header's address", () => {
  it("is the host alone, never a sign-in link's token", () => {
    assert.equal(recordingHost("https://p1-3000.pods.stakwork.ai/_pods/open/p1.3000.179.tok/"), "p1-3000.pods.stakwork.ai");
    assert.equal(recordingHost("http://localhost:3000/settings?x=1"), "localhost:3000");
    assert.equal(recordingHost(undefined), "");
    assert.equal(recordingHost("not a url"), "");
  });
});

describe("strut/views — WalkthroughPlayer: a journey's step, drawn", () => {
  const q = (text: string) => ({ kind: "quote", text });
  const v = (text: string) => ({ kind: "value", text });
  const w = (text: string) => ({ kind: "word", text });

  it("the Dissertation Scanner's journey, step by step: actions quiet, checks a tick, a selector by its test id", () => {
    assert.deepEqual(stepLine({ open: "dissertation-scanner" }), { icon: "open", check: false, lead: "Open", chips: [v("dissertation-scanner")] });
    assert.deepEqual(stepLine({ tap: { selector: "[data-testid=start]" } }), { icon: "tap", check: false, lead: "Tap", chips: [{ kind: "element", text: "start" }] });
    assert.deepEqual(stepLine({ tap: "Done" }), { icon: "tap", check: false, lead: "Tap", chips: [q("Done")] });
    assert.deepEqual(stepLine({ shoot: 3 }), { icon: "camera", check: false, lead: "Take", chips: [v("3 photos")] });
    assert.deepEqual(stepLine({ shoot: 1 })!.chips, [v("1 photo")]);
    assert.deepEqual(stepLine({ expect: { text: ["All pages saved"], selector: ["[data-testid=page] >> nth=2"] } }), {
      icon: "check", check: true, lead: "Sees", chips: [q("All pages saved"), { kind: "element", text: "page", nth: "3rd" }],
    });
    assert.deepEqual(stepLine({ wait: { text: "Tidal Patterns", ms: 60000 } }, { waitedMs: 19878 }), {
      icon: "wait", check: false, lead: "Wait for", chips: [q("Tidal Patterns")], note: "20 s · up to 60 s",
    });
    assert.deepEqual(stepLine({ expect: { text: ["Tidal Patterns in Small Estuaries", "Under review"], selector: ["[data-testid=row-sent]"] } })!.chips, [
      q("Tidal Patterns in Small Estuaries"), q("Under review"), { kind: "element", text: "row-sent" },
    ]);
  });

  it("where the recording stopped, a check says what it expected", () => {
    assert.equal(stepLine({ expect: { text: ["All pages saved", "3 pages"] } }, { failed: true })!.lead, "Expected to see");
    assert.equal(stepLine({ expect: { no_text: ["Error"] } }, { failed: true })!.lead, "Expected not to see");
    assert.equal(stepLine({ expect: { debug: { "pages.length": 3 } } }, { failed: true })!.lead, "Expected the app to say");
    assert.equal(stepLine({ tap: "Snap" }, { failed: true })!.lead, "Tap", "an action keeps its words; the cross and the reason say the rest");
  });

  it("every other verb, app and web", () => {
    assert.deepEqual(stepLine({ fill: { label: "Product", value: "oat milk" } })!.chips, [q("oat milk"), w("into"), q("Product")]);
    assert.deepEqual(stepLine({ fill: { selector: "[data-testid=q]", value: "" } }), { icon: "type", check: false, lead: "Clear", chips: [{ kind: "element", text: "q" }] });
    assert.deepEqual(stepLine({ press: "Enter" })!.chips, [v("Enter")]);
    assert.deepEqual(stepLine({ press: { key: "Tab", selector: "#name" } })!.chips, [v("Tab"), w("in"), { kind: "element", text: "#name" }]);
    assert.deepEqual(stepLine({ wait: 2500 }), { icon: "wait", check: false, lead: "Wait", chips: [v("2.5 s")] });
    assert.deepEqual(stepLine({ wait: "Saved" }), { icon: "wait", check: false, lead: "Wait for", chips: [q("Saved")] });
    assert.deepEqual(stepLine({ scroll: "down" })!.chips, [v("down")]);
    assert.equal(stepLine({ scroll: { selector: "[data-testid=list]" } })!.lead, "Scroll to");
    assert.deepEqual(stepLine({ back: null }), { icon: "back", check: false, lead: "Back", chips: [] });
    assert.deepEqual(stepLine({ back: "host" })!.chips, [w("to the app before")]);
    assert.deepEqual(stepLine({ as: "reviewer" }), { icon: "person", check: false, lead: "Switch to", chips: [v("reviewer")] });
    assert.deepEqual(stepLine({ reload: null }), { icon: "reload", check: false, lead: "Reload", chips: [] });
    assert.deepEqual(stepLine({ network: "offline" })!.chips, [v("offline")]);
    assert.deepEqual(stepLine({ upload: { label: "Photo", file: "label.jpg" } })!.chips, [v("label.jpg"), w("into"), q("Photo")]);
    assert.deepEqual(stepLine({ open: { link: "app", path: "/members" } })!.chips, [v("app"), v("/members")]);
    assert.deepEqual(stepLine({ tap: { text: "Send", near: "Total" } })!.chips, [q("Send"), w("near"), q("Total")]);
    assert.deepEqual(stepLine({ expect: { no_text: ["Error"] } }), { icon: "check", check: true, lead: "Does not see", chips: [q("Error")] });
    assert.deepEqual(stepLine({ expect: { debug: { "pages.length": 3 } } }), { icon: "check", check: true, lead: "App says", chips: [v("pages.length = 3")] });
    assert.deepEqual(stepLine({ expect: { app: "journey-camera", text: ["Ready"] } })!.chips, [q("Ready"), w("in"), v("journey-camera")]);
    assert.deepEqual(stepLine({ check: { step: "task/report", expect: { "types.label-photo.spentSats": 50 } } }), {
      icon: "check", check: true, lead: "Checks", chips: [v("task/report"), v("types.label-photo.spentSats = 50")],
    });
    assert.deepEqual(stepLine({ judge: "The launcher is shown again" }), { icon: "check", check: true, lead: "Judge", chips: [q("The launcher is shown again")] });
  });

  it("no step, a recorder's own step or more than one verb: no line, the caption shows", () => {
    assert.equal(stepLine(undefined), null);
    assert.equal(stepLine({ do: "click" }), null);
    assert.equal(stepLine({ tap: "A", expect: {} }), null);
  });

  it("a selector by its test id and position; anything else as written", () => {
    assert.deepEqual(elementChip("[data-testid=row-sent]"), { kind: "element", text: "row-sent" });
    assert.deepEqual(elementChip('[data-testid="page"] >> nth=0'), { kind: "element", text: "page", nth: "1st" });
    assert.deepEqual(elementChip("li.page >> nth=-1"), { kind: "element", text: "li.page", nth: "last" });
    assert.deepEqual(elementChip("button.primary"), { kind: "element", text: "button.primary" });
    assert.equal(elementChip("[data-testid=p] >> nth=10").nth, "11th");
    assert.equal(elementChip("[data-testid=p] >> nth=21").nth, "22nd");
  });

  it("a duration in ms, seconds, then whole seconds", () => {
    assert.equal(seconds(800), "800 ms");
    assert.equal(seconds(2000), "2 s");
    assert.equal(seconds(2540), "2.5 s");
    assert.equal(seconds(19878), "20 s");
  });
});
