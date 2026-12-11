import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CAMERA_ACTIONS_MAX, CAMERA_CAPABILITY, CAMERA_CAPTURE_METHOD, CAMERA_DEFAULT_SIDE, CAMERA_SCAN_DEFAULT_FORMATS, NO_CAMERA, cameraTitle, bytesOfBase64, createBridgeCamera, parseCaptureParams, scannedCode } from "./index.js";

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
    assert.deepEqual(parseCaptureParams(undefined), { ok: true, params: { facing: "environment", maxSide: CAMERA_DEFAULT_SIDE, review: true, pile: true, haptics: true } });
    assert.deepEqual(parseCaptureParams({ facing: "user", maxSide: 800, title: "Smile" }), { ok: true, params: { facing: "user", maxSide: 800, review: true, pile: true, haptics: true, title: "Smile" } });
    // One tap a photo: the shutter hands it over, no Retake / Use photo.
    assert.deepEqual(parseCaptureParams({ title: "Page 12", review: false }), { ok: true, params: { facing: "environment", maxSide: CAMERA_DEFAULT_SIDE, review: false, pile: true, haptics: true, title: "Page 12" } });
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
});

describe("bytesOfBase64", () => {
  const raw = Uint8Array.from([0, 1, 2, 250, 251, 255, 72, 105]);
  const b64 = Buffer.from(raw).toString("base64");
  it("decodes with the engine's decoder where it has one, and with atob where it has not", () => {
    const ctor = Uint8Array as unknown as { fromBase64?: unknown };
    const had = Object.getOwnPropertyDescriptor(ctor, "fromBase64");
    try {
      let used = 0;
      ctor.fromBase64 = (s: string) => (used++, Uint8Array.from(Buffer.from(s, "base64")));
      assert.deepEqual([...bytesOfBase64(b64)], [...raw]);
      assert.equal(used, 1);
      ctor.fromBase64 = undefined;
      assert.deepEqual([...bytesOfBase64(b64)], [...raw]);
    } finally {
      if (had) Object.defineProperty(ctor, "fromBase64", had);
      else delete ctor.fromBase64;
    }
  });
});
