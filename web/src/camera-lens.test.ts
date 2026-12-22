import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  acquireCameraStream,
  isEnvironmentRequest,
  normalizeRearZoom,
  pickPreferredRearCamera,
  preferredRearZoom,
  scoreRearCameraLabel,
  withDeviceId,
  type CameraDeviceInfo,
  type CameraTrackCapabilities,
  type CameraTrackSettings,
  type CameraVideoTrack,
} from "./camera-lens";
import { createCameraHolder } from "./camera-stream";

function fakeStream(opts: {
  deviceId?: string;
  label?: string;
  capabilities?: CameraTrackCapabilities;
  settings?: CameraTrackSettings;
  onApplyConstraints?: (c: MediaTrackConstraints) => Promise<void> | void;
}) {
  const applied: MediaTrackConstraints[] = [];
  const track: CameraVideoTrack & { enabled: boolean; stopped: boolean; readonly readyState: string } = {
    label: opts.label ?? "",
    enabled: true,
    stopped: false,
    get readyState() {
      return this.stopped ? "ended" : "live";
    },
    stop() {
      this.stopped = true;
    },
    getSettings: () => ({ deviceId: opts.deviceId, ...opts.settings }),
    getCapabilities: () => opts.capabilities ?? {},
    applyConstraints: async (c) => {
      applied.push(c);
      if (opts.onApplyConstraints) await opts.onApplyConstraints(c);
    },
  };
  return {
    track,
    applied,
    stream: {
      getTracks: () => [track],
      getVideoTracks: () => [track],
    },
  };
}

const IPHONE_PRO_DEVICES: CameraDeviceInfo[] = [
  { kind: "videoinput", deviceId: "front", label: "Front Camera" },
  { kind: "videoinput", deviceId: "uw", label: "Back Ultra Wide Camera" },
  { kind: "videoinput", deviceId: "tele", label: "Back Telephoto Camera" },
  { kind: "videoinput", deviceId: "dual-wide", label: "Back Dual Wide Camera" },
  { kind: "videoinput", deviceId: "triple", label: "Back Triple Camera" },
  { kind: "videoinput", deviceId: "dual", label: "Back Dual Camera" },
  { kind: "videoinput", deviceId: "main", label: "Back Camera" },
];

const ANDROID_DEVICES: CameraDeviceInfo[] = [
  { kind: "videoinput", deviceId: "a-front", label: "camera2 1, facing front" },
  { kind: "videoinput", deviceId: "a-main", label: "camera2 0, facing back" },
  { kind: "videoinput", deviceId: "a-aux1", label: "camera2 2, facing back" },
  { kind: "videoinput", deviceId: "a-aux2", label: "camera2 3, facing back" },
];

describe("rear camera lens selection and zoom normalization", () => {
  it("recognizes environment facingMode requests and skips user or pinned deviceId requests", () => {
    assert.equal(isEnvironmentRequest({ video: { facingMode: "environment" } }), true);
    assert.equal(isEnvironmentRequest({ video: { facingMode: { ideal: "environment" } } }), true);
    assert.equal(isEnvironmentRequest({ video: { facingMode: { exact: "environment" } } }), true);
    assert.equal(isEnvironmentRequest({ video: { facingMode: ["environment"] } }), true);
    assert.equal(isEnvironmentRequest({ video: { facingMode: "user" } }), false);
    assert.equal(isEnvironmentRequest({ video: { facingMode: { ideal: "user" } } }), false);
    assert.equal(isEnvironmentRequest({ video: { facingMode: "environment", deviceId: { exact: "main" } } }), false);
    assert.equal(isEnvironmentRequest({ video: true }), false);
    assert.equal(isEnvironmentRequest({ audio: true }), false);
  });

  it("ranks standard 1x main rear lenses above virtual, telephoto, ultra-wide, macro, and depth lenses", () => {
    assert.equal(scoreRearCameraLabel("Front Camera"), null);
    assert.equal(scoreRearCameraLabel("Front Ultra Wide Camera"), null);
    assert.equal(scoreRearCameraLabel("FaceTime HD Camera"), null);
    assert.equal(scoreRearCameraLabel("Logitech BRIO"), null);
    assert.equal(scoreRearCameraLabel(""), null);

    const main = scoreRearCameraLabel("Back Camera")!;
    const wide = scoreRearCameraLabel("Back Wide Angle Camera")!;
    const android0 = scoreRearCameraLabel("camera2 0, facing back")!;
    const android2 = scoreRearCameraLabel("camera2 2, facing back")!;
    const dual = scoreRearCameraLabel("Back Dual Camera")!;
    const triple = scoreRearCameraLabel("Back Triple Camera")!;
    const dualWide = scoreRearCameraLabel("Back Dual Wide Camera")!;
    const tele = scoreRearCameraLabel("Back Telephoto Camera")!;
    const uw = scoreRearCameraLabel("Back Ultra Wide Camera")!;
    const uwHalf = scoreRearCameraLabel("Rear 0.5x Camera")!;
    const macro = scoreRearCameraLabel("Back Macro Camera")!;
    const lidar = scoreRearCameraLabel("Back LiDAR Depth Camera")!;

    assert.equal(main, wide);
    assert.equal(main, android0);
    assert.ok(main > android2);
    assert.ok(android2 > dual);
    assert.ok(dual > triple);
    assert.equal(triple, dualWide);
    assert.ok(triple > tele);
    assert.ok(tele > uw);
    assert.equal(uw, uwHalf);
    assert.ok(uw > macro);
    assert.ok(macro > lidar);
  });

  it("picks Back Camera over Ultra Wide, Triple, Dual Wide, and Telephoto on multi-lens iPhones", () => {
    assert.equal(pickPreferredRearCamera(IPHONE_PRO_DEVICES, { deviceId: "uw", label: "Back Ultra Wide Camera" })?.deviceId, "main");
    assert.equal(pickPreferredRearCamera(IPHONE_PRO_DEVICES, { deviceId: "triple", label: "Back Triple Camera" })?.deviceId, "main");
    assert.equal(pickPreferredRearCamera(IPHONE_PRO_DEVICES, { deviceId: "dual-wide", label: "Back Dual Wide Camera" })?.deviceId, "main");
    assert.equal(pickPreferredRearCamera(IPHONE_PRO_DEVICES, { deviceId: "tele", label: "Back Telephoto Camera" })?.deviceId, "main");
    assert.equal(pickPreferredRearCamera(IPHONE_PRO_DEVICES, { deviceId: "main", label: "Back Camera" }), null);
  });

  it("keeps Android primary camera2 0 without switching, and upgrades from camera2 2 to camera2 0", () => {
    assert.equal(pickPreferredRearCamera(ANDROID_DEVICES, { deviceId: "a-main", label: "camera2 0, facing back" }), null);
    assert.equal(pickPreferredRearCamera(ANDROID_DEVICES, { deviceId: "a-aux1", label: "camera2 2, facing back" })?.deviceId, "a-main");
  });

  it("does not switch on tied generic rear cameras, single-camera phones, desktop webcams, or unlabeled devices", () => {
    const tiedAndroid: CameraDeviceInfo[] = [
      { kind: "videoinput", deviceId: "c2", label: "camera2 2, facing back" },
      { kind: "videoinput", deviceId: "c3", label: "camera2 3, facing back" },
    ];
    assert.equal(pickPreferredRearCamera(tiedAndroid, { deviceId: "c2", label: "camera2 2, facing back" }), null);

    const singleRear: CameraDeviceInfo[] = [
      { kind: "videoinput", deviceId: "f", label: "Front Camera" },
      { kind: "videoinput", deviceId: "b", label: "Back Camera" },
    ];
    assert.equal(pickPreferredRearCamera(singleRear, { deviceId: "b", label: "Back Camera" }), null);
    assert.equal(pickPreferredRearCamera(singleRear, {}), null);

    const desktop: CameraDeviceInfo[] = [
      { kind: "videoinput", deviceId: "d1", label: "FaceTime HD Camera" },
      { kind: "videoinput", deviceId: "d2", label: "Logitech C920" },
    ];
    assert.equal(pickPreferredRearCamera(desktop, { deviceId: "d2", label: "Logitech C920" }), null);

    const unlabeled: CameraDeviceInfo[] = [
      { kind: "videoinput", deviceId: "u1", label: "" },
      { kind: "videoinput", deviceId: "u2", label: "" },
    ];
    assert.equal(pickPreferredRearCamera(unlabeled, { deviceId: "u1", label: "" }), null);
  });

  it("preserves resolution and frameRate constraints when replacing facingMode with exact deviceId", () => {
    const next = withDeviceId(
      {
        video: { facingMode: "environment", width: { ideal: 1600 }, height: { ideal: 1200 }, frameRate: { ideal: 30, max: 30 } },
        audio: false,
      },
      "main",
    );
    assert.deepEqual(next, {
      video: { deviceId: { exact: "main" }, width: { ideal: 1600 }, height: { ideal: 1200 }, frameRate: { ideal: 30, max: 30 } },
      audio: false,
    });
  });

  it("computes 1x target zoom for optical 0.5x ranges and iOS virtual Triple/Dual Wide raw zoom factors", () => {
    // Optical zoom starting at 0.5x
    assert.equal(preferredRearZoom("Back Triple Camera", { zoom: { min: 0.5, max: 15 } }, { zoom: 0.5 }), 1);
    assert.equal(preferredRearZoom("Back Triple Camera", { zoom: { min: 0.5, max: 15 } }, { zoom: 1 }), null);
    assert.equal(preferredRearZoom("camera2 0, facing back", { zoom: { min: 0.5, max: 8 } }, { zoom: 0.5 }), 1);

    // iOS AVFoundation raw videoZoomFactor (1.0 = 0.5x ultra-wide, 2.0 = 1x wide) on virtual ultra-wide cameras
    assert.equal(preferredRearZoom("Back Triple Camera", { zoom: { min: 1, max: 15 } }, { zoom: 1 }), 2);
    assert.equal(preferredRearZoom("Back Dual Wide Camera", { zoom: { min: 1, max: 10 } }, { zoom: 1 }), 2);
    assert.equal(preferredRearZoom("Back Triple Camera", { zoom: { min: 1, max: 15 } }, { zoom: 2 }), null);

    // Non-ultra-wide cameras starting at 1.0 must NOT be zoomed to 2x
    assert.equal(preferredRearZoom("Back Camera", { zoom: { min: 1, max: 5 } }, { zoom: 1 }), null);
    assert.equal(preferredRearZoom("Back Dual Camera", { zoom: { min: 1, max: 10 } }, { zoom: 1 }), null);
    assert.equal(preferredRearZoom("camera2 0, facing back", { zoom: { min: 1, max: 8 } }, { zoom: 1 }), null);
  });

  it("switches iPhone Ultra Wide initial stream to Back Camera while preserving framing constraints", async () => {
    const asked: MediaStreamConstraints[] = [];
    const uw = fakeStream({ deviceId: "uw", label: "Back Ultra Wide Camera" });
    const main = fakeStream({ deviceId: "main", label: "Back Camera", capabilities: { zoom: { min: 1, max: 5 } }, settings: { zoom: 1 } });

    const stream = await acquireCameraStream(
      {
        video: { facingMode: "environment", width: { ideal: 1200 }, height: { ideal: 1600 }, frameRate: { ideal: 30, max: 30 } },
        audio: false,
      },
      {
        getUserMedia: async (c) => {
          asked.push(c);
          const v = c.video as MediaTrackConstraints;
          if (v.deviceId && typeof v.deviceId === "object" && "exact" in v.deviceId && v.deviceId.exact === "main") {
            return main.stream;
          }
          return uw.stream;
        },
        enumerateDevices: async () => IPHONE_PRO_DEVICES,
      },
    );

    assert.equal(stream, main.stream);
    assert.equal(uw.track.stopped, true, "initial ultra-wide track is stopped before opening main lens");
    assert.equal(main.track.stopped, false);
    assert.equal(asked.length, 2);
    assert.deepEqual(asked[1], {
      video: { deviceId: { exact: "main" }, width: { ideal: 1200 }, height: { ideal: 1600 }, frameRate: { ideal: 30, max: 30 } },
      audio: false,
    });
    assert.equal(main.applied.length, 0, "1x Back Camera needs no zoom override");
  });

  it("normalizes zoom on virtual Back Triple Camera when no discrete Back Camera is exposed", async () => {
    const virtualOnly: CameraDeviceInfo[] = [
      { kind: "videoinput", deviceId: "front", label: "Front Camera" },
      { kind: "videoinput", deviceId: "triple", label: "Back Triple Camera" },
    ];
    const triple = fakeStream({
      deviceId: "triple",
      label: "Back Triple Camera",
      capabilities: { zoom: { min: 0.5, max: 15 } },
      settings: { zoom: 0.5 },
    });

    let calls = 0;
    const stream = await acquireCameraStream(
      { video: { facingMode: "environment", width: { ideal: 1600 }, height: { ideal: 1200 } }, audio: false },
      {
        getUserMedia: async () => {
          calls++;
          return triple.stream;
        },
        enumerateDevices: async () => virtualOnly,
      },
    );

    assert.equal(stream, triple.stream);
    assert.equal(calls, 1, "does not reopen stream when no better discrete lens exists");
    assert.deepEqual(triple.applied, [{ advanced: [{ zoom: 1 }] }]);
  });

  it("falls back to original constraints if switching to the preferred deviceId fails", async () => {
    const uw1 = fakeStream({ deviceId: "uw", label: "Back Ultra Wide Camera" });
    const uw2 = fakeStream({ deviceId: "uw", label: "Back Ultra Wide Camera" });
    let attempt = 0;

    const stream = await acquireCameraStream(
      { video: { facingMode: "environment", width: { ideal: 1600 }, height: { ideal: 1200 } }, audio: false },
      {
        getUserMedia: async (c) => {
          attempt++;
          const v = c.video as MediaTrackConstraints;
          if (v.deviceId) throw new Error("OverconstrainedError");
          return attempt === 1 ? uw1.stream : uw2.stream;
        },
        enumerateDevices: async () => IPHONE_PRO_DEVICES,
      },
    );

    assert.equal(stream, uw2.stream);
    assert.equal(uw1.track.stopped, true);
    assert.equal(uw2.track.stopped, false);
    assert.equal(attempt, 3);
  });

  it("leaves front-camera requests completely untouched", async () => {
    const front = fakeStream({ deviceId: "front", label: "Front Camera", capabilities: { zoom: { min: 0.5, max: 2 } }, settings: { zoom: 0.5 } });
    let enumerated = false;

    const stream = await acquireCameraStream(
      { video: { facingMode: "user", width: { ideal: 1600 }, height: { ideal: 1200 } }, audio: false },
      {
        getUserMedia: async () => front.stream,
        enumerateDevices: async () => {
          enumerated = true;
          return IPHONE_PRO_DEVICES;
        },
      },
    );

    assert.equal(stream, front.stream);
    assert.equal(enumerated, false);
    assert.equal(front.applied.length, 0);
  });

  it("falls back to top-level zoom constraint if advanced zoom throws, and ignores unsupported zoom", async () => {
    let calls = 0;
    const t = fakeStream({
      label: "Back Dual Wide Camera",
      capabilities: { zoom: { min: 1, max: 10 } },
      settings: { zoom: 1 },
      onApplyConstraints: async (c) => {
        calls++;
        if ("advanced" in c) throw new Error("advanced not supported");
      },
    });
    assert.equal(await normalizeRearZoom(t.track), true);
    assert.equal(calls, 2);
    assert.deepEqual(t.applied[1], { zoom: 2 });

    const broken = fakeStream({
      label: "Back Triple Camera",
      capabilities: { zoom: { min: 0.5, max: 10 } },
      settings: { zoom: 0.5 },
      onApplyConstraints: async () => {
        throw new Error("zoom rejected");
      },
    });
    assert.equal(await normalizeRearZoom(broken.track), false);
  });

  it("holds the upgraded 1x main rear stream across pages in createCameraHolder without re-querying", async () => {
    const uw = fakeStream({ deviceId: "uw", label: "Back Ultra Wide Camera" });
    const main = fakeStream({ deviceId: "main", label: "Back Camera" });
    let getUserMediaCalls = 0;

    const holder = createCameraHolder({
      getUserMedia: (c) =>
        acquireCameraStream(c, {
          getUserMedia: async (next) => {
            getUserMediaCalls++;
            const v = next.video as MediaTrackConstraints;
            if (v.deviceId) return main.stream;
            return uw.stream;
          },
          enumerateDevices: async () => IPHONE_PRO_DEVICES,
        }),
    });

    for (let page = 0; page < 3; page++) {
      const hold = holder.hold("environment:1600x1200", {
        video: { facingMode: "environment", width: { ideal: 1600 }, height: { ideal: 1200 } },
        audio: false,
      });
      const s = await hold.stream;
      assert.equal(s, main.stream);
      hold.release();
    }
    assert.equal(getUserMediaCalls, 2, "initial probe + 1x switch once, then reused across all pages");
    holder.stop(true);
  });
});
