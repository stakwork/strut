import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CAMERA_ACTIONS_MAX, CAMERA_CAPABILITY, CAMERA_CAPTURE_METHOD, CAMERA_DEFAULT_SIDE, CAMERA_SCAN_DEFAULT_FORMATS, NO_CAMERA, cameraTitle, createBridgeCamera, parseCaptureParams, scannedCode } from "./index.js";

describe("the host's camera contract", () => {
  it("is available only when the host offers it; capture asks the host and answers a File, null when cancelled", async () => {
    const asked: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let answer: unknown = { name: "doc.jpg", mediaType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff]).toString("base64"), width: 3, height: 1 };
    const mk = (cap: unknown) =>
      createBridgeCamera({
        getHostCapabilities: () => (cap === undefined ? {} : { experimental: { [CAMERA_CAPABILITY]: cap } }),
        request: async (r) => (asked.push(r), answer),
      });
    const on = mk({ v: 1 });
    assert.equal(on.available(), true);
    const file = await on.capture({ title: "Fit the page" });
    assert.deepEqual(asked, [{ method: CAMERA_CAPTURE_METHOD, params: { title: "Fit the page" } }]);
    assert.equal(file?.name, "doc.jpg");
    assert.equal(file?.type, "image/jpeg");
    assert.deepEqual([...new Uint8Array(await file!.arrayBuffer())], [0xff, 0xd8, 0xff]);
    answer = { cancelled: true };
    assert.equal(await on.capture(), null);
    assert.equal(mk(undefined).available(), false);
    await assert.rejects(mk(undefined).capture(), /draws no camera/);
    assert.equal(NO_CAMERA.available(), false);
  });

  it("checks a page's params: facing, maxSide, title, review and nothing else", () => {
    assert.deepEqual(parseCaptureParams(undefined), { ok: true, params: { facing: "environment", maxSide: CAMERA_DEFAULT_SIDE, review: true, pile: true, haptics: true, frame: "full" } });
    assert.deepEqual(parseCaptureParams({ facing: "user", maxSide: 800, title: "Smile" }), { ok: true, params: { facing: "user", maxSide: 800, review: true, pile: true, haptics: true, frame: "full", title: "Smile" } });
    // One tap a photo: the shutter hands it over, no Retake / Use photo.
    assert.deepEqual(parseCaptureParams({ title: "Page 12", review: false }), { ok: true, params: { facing: "environment", maxSide: CAMERA_DEFAULT_SIDE, review: false, pile: true, haptics: true, frame: "full", title: "Page 12" } });
    assert.match((parseCaptureParams({ review: "no" }) as { error: string }).error, /review is true or false/);
    assert.match((parseCaptureParams({ zoom: 2 }) as { error: string }).error, /unknown field "zoom"/);
    assert.match((parseCaptureParams({ facing: "back" }) as { error: string }).error, /facing/);
    assert.match((parseCaptureParams({ maxSide: 10_000 }) as { error: string }).error, /maxSide/);
    // A task's whole ask is often longer than the camera's line: cut, never refused.
    const long = parseCaptureParams({ title: `Visit Bean There at 412 Main St.\nTake 3 photos: ${"the counter and seating area, ".repeat(6)}` }) as { ok: true; params: { title: string } };
    assert.equal(long.ok, true);
    assert.equal(long.params.title.length, 120);
    assert.ok(long.params.title.startsWith("Visit Bean There at 412 Main St. Take 3 photos:") && long.params.title.endsWith("…"), long.params.title);
    assert.equal(cameraTitle("Fit the page"), "Fit the page");
    assert.match((parseCaptureParams({ title: 7 }) as { error: string }).error, /title is text/);
  });

  it("checks a page's actions: at most two { id, label }, label cut to one line, ids safe and unique", () => {
    const ok = parseCaptureParams({ actions: [{ id: "finish", label: "  Finish\nbook " }] }) as { ok: true; params: { actions: Array<{ id: string; label: string }> } };
    assert.deepEqual(ok.params.actions, [{ id: "finish", label: "Finish book" }]);
    assert.equal((parseCaptureParams({ actions: [] }) as { ok: true; params: object }).params.hasOwnProperty("actions"), false);
    assert.equal((parseCaptureParams({ actions: [{ id: "a", label: "x".repeat(60) }] }) as { ok: true; params: { actions: Array<{ label: string }> } }).params.actions[0]!.label.length, 24);
    const bad = (a: unknown) => (parseCaptureParams({ actions: a }) as { error?: string }).error;
    assert.match(bad(Array.from({ length: CAMERA_ACTIONS_MAX + 1 }, (_, n) => ({ id: `a${n}`, label: "x" })))!, /at most 2/);
    assert.match(bad("finish")!, /at most 2/);
    assert.match(bad([{ id: "Finish!", label: "x" }])!, /each action/);
    assert.match(bad([{ id: "a" }])!, /each action/);
    assert.match(bad([{ id: "a", label: "  " }])!, /not empty/);
    assert.match(bad([{ id: "a", label: "x" }, { id: "a", label: "y" }])!, /twice/);
  });

  it("captureOrAction tells an action from a cancel, and sends actions only to a host that draws them", async () => {
    const asked: Array<{ params?: Record<string, unknown> }> = [];
    let answer: unknown = { action: "finish" };
    const mk = (cap: unknown) => createBridgeCamera({ getHostCapabilities: () => ({ experimental: { [CAMERA_CAPABILITY]: cap } }), request: async (r) => (asked.push(r), answer) });
    const actions = [{ id: "finish", label: "Finish book" }];
    const withActions = mk({ v: 1, actions: true });
    assert.deepEqual(await withActions.captureOrAction({ title: "p.3", actions }), { action: "finish" });
    assert.deepEqual(asked[0]!.params, { title: "p.3", actions });
    // capture() keeps its File | null shape: an action's tap is no photo.
    assert.equal(await withActions.capture({ actions }), null);
    answer = { cancelled: true };
    assert.equal(await withActions.captureOrAction({ actions }), null);
    answer = { name: "p.jpg", mediaType: "image/jpeg", data: Buffer.from([1, 2]).toString("base64"), width: 1, height: 1 };
    const got = (await withActions.captureOrAction()) as { photo: File };
    assert.equal(got.photo.name, "p.jpg");
    // An older host (no `actions` in its capability) never sees the field.
    asked.length = 0;
    await mk({ v: 1 }).captureOrAction({ title: "t", actions });
    assert.deepEqual(asked[0]!.params, { title: "t" });
  });

  it("checks a page's scan: off by default, true for the default formats, or the formats named", () => {
    assert.equal("scan" in (parseCaptureParams({}) as { params: object }).params, false);
    assert.equal("scan" in (parseCaptureParams({ scan: false }) as { params: object }).params, false);
    assert.deepEqual((parseCaptureParams({ scan: true }) as { params: { scan: unknown } }).params.scan, { formats: CAMERA_SCAN_DEFAULT_FORMATS });
    assert.deepEqual((parseCaptureParams({ scan: {} }) as { params: { scan: unknown } }).params.scan, { formats: CAMERA_SCAN_DEFAULT_FORMATS });
    assert.deepEqual((parseCaptureParams({ scan: { formats: ["ean_13", "ean_13"] } }) as { params: { scan: unknown } }).params.scan, { formats: ["ean_13"] });
    const bad = (scan: unknown) => (parseCaptureParams({ scan }) as { error?: string }).error;
    assert.match(bad("yes")!, /scan is true, false or \{ formats\? \}/);
    assert.match(bad({ formats: [] })!, /scan is/);
    assert.match(bad({ formats: ["aztec_ish"] })!, /scan is/);
    assert.match(bad({ formats: ["qr_code"], area: 1 })!, /scan is/);
  });

  it("checks a page's pile and haptics: on unless false", () => {
    const off = parseCaptureParams({ review: false, pile: false, haptics: false }) as { ok: true; params: { pile: boolean; haptics: boolean } };
    assert.equal(off.params.pile, false);
    assert.equal(off.params.haptics, false);
    const on = parseCaptureParams({ pile: true }) as { ok: true; params: { pile: boolean; haptics: boolean } };
    assert.equal(on.params.pile, true);
    assert.equal(on.params.haptics, true);
    assert.match((parseCaptureParams({ pile: "no" }) as { error: string }).error, /pile is true or false/);
    assert.match((parseCaptureParams({ haptics: 0 }) as { error: string }).error, /haptics is true or false/);
  });

  it("sends pile and haptics only to a host that takes them", async () => {
    const asked: Array<{ params?: Record<string, unknown> }> = [];
    const mk = (cap: unknown) => createBridgeCamera({ getHostCapabilities: () => ({ experimental: { [CAMERA_CAPABILITY]: cap } }), request: async (r) => (asked.push(r), { cancelled: true }) });
    await mk({ v: 1, actions: true, scan: true, feedback: true }).captureOrAction({ title: "Page 3", review: false, pile: false, haptics: false });
    assert.deepEqual(asked[0]!.params, { title: "Page 3", review: false, pile: false, haptics: false });
    // An older host draws no pile and plays no shutter buzz, and would refuse the fields.
    asked.length = 0;
    await mk({ v: 1, actions: true, scan: true }).captureOrAction({ title: "Page 3", review: false, pile: false, haptics: false });
    assert.deepEqual(asked[0]!.params, { title: "Page 3", review: false });
  });

  it("hands over only a code of a format asked for", () => {
    assert.deepEqual(scannedCode("ean_13", "9780262033848", ["ean_13"]), { code: { format: "ean_13", value: "9780262033848" } });
    assert.equal(scannedCode("qr_code", "https://x", ["ean_13"]), null);
    assert.equal(scannedCode("ean_13", "", ["ean_13"]), null);
    assert.equal(scannedCode("ean_13", "x".repeat(5000), ["ean_13"]), null);
  });

  it("sends scan only to a host that reads codes, and answers the code it read", async () => {
    const asked: Array<{ params?: Record<string, unknown> }> = [];
    const answer = { code: { format: "ean_13", value: "9780262033848" } };
    const mk = (cap: unknown) => createBridgeCamera({ getHostCapabilities: () => ({ experimental: { [CAMERA_CAPABILITY]: cap } }), request: async (r) => (asked.push(r), answer) });
    const scanning = mk({ v: 1, actions: true, scan: true });
    assert.equal(scanning.scanAvailable(), true);
    assert.deepEqual(await scanning.captureOrAction({ title: "Back cover", scan: { formats: ["ean_13"] } }), answer);
    assert.deepEqual(asked[0]!.params, { title: "Back cover", scan: { formats: ["ean_13"] } });
    // capture() keeps its File | null shape: a code is no photo.
    assert.equal(await scanning.capture({ scan: true }), null);
    // An older host never sees the field: its camera takes a photo, as before.
    asked.length = 0;
    const older = mk({ v: 1, actions: true });
    assert.equal(older.scanAvailable(), false);
    await older.captureOrAction({ title: "t", scan: true });
    assert.deepEqual(asked[0]!.params, { title: "t" });
    assert.equal(NO_CAMERA.scanAvailable(), false);
  });

  it("checks autoShutter: defaults to [2, 3, 4] starting Off, validates bounds, and drops when review !== false", () => {
    assert.equal("autoShutter" in (parseCaptureParams({ review: false }) as { params: object }).params, false);
    assert.equal("autoShutter" in (parseCaptureParams({ review: false, autoShutter: false }) as { params: object }).params, false);
    assert.deepEqual((parseCaptureParams({ review: false, autoShutter: true }) as { params: { autoShutter: unknown } }).params.autoShutter, { paces: [2, 3, 4], defaultSec: 0 });
    assert.deepEqual((parseCaptureParams({ review: false, autoShutter: {} }) as { params: { autoShutter: unknown } }).params.autoShutter, { paces: [2, 3, 4], defaultSec: 0 });
    assert.deepEqual((parseCaptureParams({ review: false, autoShutter: { paces: [2, 3, 3, 5], defaultSec: 3 } }) as { params: { autoShutter: unknown } }).params.autoShutter, { paces: [2, 3, 5], defaultSec: 3 });
    // Ignored when review is true (default or explicit).
    assert.equal("autoShutter" in (parseCaptureParams({ autoShutter: true }) as { params: object }).params, false);
    assert.equal("autoShutter" in (parseCaptureParams({ review: true, autoShutter: { paces: [2, 4] } }) as { params: object }).params, false);
    const bad = (autoShutter: unknown) => (parseCaptureParams({ review: false, autoShutter }) as { error?: string }).error;
    assert.match(bad("3s")!, /autoShutter is/);
    assert.match(bad({ paces: [] })!, /autoShutter is/);
    assert.match(bad({ paces: [1, 2, 3, 4, 5] })!, /autoShutter is/);
    assert.match(bad({ paces: [0, 2] })!, /autoShutter is/);
    assert.match(bad({ paces: [2, 16] })!, /autoShutter is/);
    assert.match(bad({ paces: [2.5] })!, /autoShutter is/);
    assert.match(bad({ paces: [2, 3], defaultSec: 4 })!, /autoShutter is/);
    assert.match(bad({ paces: [2, 3], unknown: 1 })!, /autoShutter is/);
  });

  it("sends autoShutter only to a host that advertises autoShutter: true", async () => {
    const asked: Array<{ params?: Record<string, unknown> }> = [];
    const mk = (cap: unknown) => createBridgeCamera({ getHostCapabilities: () => ({ experimental: { [CAMERA_CAPABILITY]: cap } }), request: async (r) => (asked.push(r), { cancelled: true }) });
    await mk({ v: 1, actions: true, scan: true, feedback: true, autoShutter: true }).captureOrAction({ title: "Page 1", review: false, autoShutter: true });
    assert.deepEqual(asked[0]!.params, { title: "Page 1", review: false, autoShutter: true });
    asked.length = 0;
    await mk({ v: 1, actions: true, scan: true, feedback: true, autoShutter: true }).captureOrAction({ title: "Page 1", review: false, autoShutter: { paces: [2, 4] } });
    assert.deepEqual(asked[0]!.params, { title: "Page 1", review: false, autoShutter: { paces: [2, 4] } });
    // Older host without autoShutter capability never sees the field.
    asked.length = 0;
    await mk({ v: 1, actions: true, scan: true, feedback: true }).captureOrAction({ title: "Page 1", review: false, autoShutter: true });
    assert.deepEqual(asked[0]!.params, { title: "Page 1", review: false });
  });

  it("checks pileReview: boolean, active only when review === false and pile !== false", () => {
    assert.equal("pileReview" in (parseCaptureParams({ review: false }) as { params: object }).params, false);
    assert.equal("pileReview" in (parseCaptureParams({ review: false, pileReview: false }) as { params: object }).params, false);
    assert.equal((parseCaptureParams({ review: false, pileReview: true }) as { params: { pileReview?: boolean } }).params.pileReview, true);
    // Dropped when review is true (default or explicit) or pile is false.
    assert.equal("pileReview" in (parseCaptureParams({ pileReview: true }) as { params: object }).params, false);
    assert.equal("pileReview" in (parseCaptureParams({ review: true, pileReview: true }) as { params: object }).params, false);
    assert.equal("pileReview" in (parseCaptureParams({ review: false, pile: false, pileReview: true }) as { params: object }).params, false);
    assert.match((parseCaptureParams({ review: false, pileReview: "yes" }) as { error: string }).error, /pileReview is true or false/);
  });

  it("sends pileReview only to a host advertising pileReview: true and resolves { undoLast: true }", async () => {
    const asked: Array<{ params?: Record<string, unknown> }> = [];
    let answer: unknown = { undoLast: true };
    const mk = (cap: unknown) => createBridgeCamera({ getHostCapabilities: () => ({ experimental: { [CAMERA_CAPABILITY]: cap } }), request: async (r) => (asked.push(r), answer) });
    const supported = mk({ v: 1, actions: true, scan: true, feedback: true, autoShutter: true, pileReview: true });
    assert.deepEqual(await supported.captureOrAction({ title: "Page 2", review: false, pileReview: true }), { undoLast: true });
    assert.deepEqual(asked[0]!.params, { title: "Page 2", review: false, pileReview: true });
    // capture() keeps its File | null shape: undoLast is no photo.
    assert.equal(await supported.capture({ review: false, pileReview: true }), null);
    // Older host without pileReview capability never sees the field.
    asked.length = 0;
    answer = { cancelled: true };
    await mk({ v: 1, actions: true, scan: true, feedback: true, autoShutter: true }).captureOrAction({ title: "Page 2", review: false, pileReview: true });
    assert.deepEqual(asked[0]!.params, { title: "Page 2", review: false });
  });

  it("checks frame: defaults to full, accepts full or portrait, and rejects other values", () => {
    assert.equal((parseCaptureParams({}) as { ok: true; params: { frame: string } }).params.frame, "full");
    assert.equal((parseCaptureParams({ frame: "full" }) as { ok: true; params: { frame: string } }).params.frame, "full");
    assert.equal((parseCaptureParams({ frame: "portrait" }) as { ok: true; params: { frame: string } }).params.frame, "portrait");
    assert.match((parseCaptureParams({ frame: "square" }) as { error: string }).error, /frame is "full" or "portrait"/);
    assert.match((parseCaptureParams({ frame: 43 }) as { error: string }).error, /frame is "full" or "portrait"/);
  });

  it("sends frame only to a host that advertises frame: true", async () => {
    const asked: Array<{ params?: Record<string, unknown> }> = [];
    const mk = (cap: unknown) => createBridgeCamera({ getHostCapabilities: () => ({ experimental: { [CAMERA_CAPABILITY]: cap } }), request: async (r) => (asked.push(r), { cancelled: true }) });
    await mk({ v: 1, frame: true }).captureOrAction({ title: "Spread", frame: "full" });
    assert.deepEqual(asked[0]!.params, { title: "Spread", frame: "full" });
    // Older host without frame capability never sees the field.
    asked.length = 0;
    await mk({ v: 1, actions: true, scan: true, feedback: true, autoShutter: true }).captureOrAction({ title: "Spread", frame: "full" });
    assert.deepEqual(asked[0]!.params, { title: "Spread" });
  });
});
