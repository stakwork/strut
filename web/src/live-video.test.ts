import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LIVE_VIDEO_PUBLISH_ENCODING,
  cameraConstraints,
  liveVideoPublishAllowed,
  mountSpot,
  moveSpot,
  publishTrackOptions,
  roomKey,
  spotDrawn,
  stateOfConnection,
  unmountSpot,
  webrtcOf,
} from "./live-video";
import type { LiveVideoSpot } from "../../kit/src/live-video/protocol";

const spot = (over: Partial<LiveVideoSpot> = {}): LiveVideoSpot => ({
  id: "cam1",
  url: "wss://rooms.example",
  token: "tok",
  rect: { left: 0, top: 0, width: 320, height: 240 },
  fit: "cover",
  visible: true,
  facing: "environment",
  ...over,
});

describe("web live-video host helpers", () => {
  it("gates camera publishing on both camera and live-video permissions, declared hosts, local app, and WebRTC", () => {
    const base = {
      hasHandler: true,
      remote: false,
      permissions: ["camera", "live-video"],
      declaredHosts: ["https://rooms.example"],
      hasWebRTC: true,
    };
    assert.equal(liveVideoPublishAllowed(base), true);
    assert.equal(liveVideoPublishAllowed({ ...base, permissions: ["live-video"] }), false, "requires camera permission");
    assert.equal(liveVideoPublishAllowed({ ...base, permissions: ["camera"] }), false, "requires live-video permission");
    assert.equal(liveVideoPublishAllowed({ ...base, declaredHosts: [] }), false, "requires declared hosts");
    assert.equal(liveVideoPublishAllowed({ ...base, remote: true }), false, "refused for stranger app");
    assert.equal(liveVideoPublishAllowed({ ...base, hasHandler: false }), false, "requires host handler");
    assert.equal(liveVideoPublishAllowed({ ...base, hasWebRTC: false }), false, "requires WebRTC");
  });

  it("builds iOS/mobile-friendly camera constraints and publish options with simulcast disabled", () => {
    const env = cameraConstraints("environment");
    assert.equal(env.audio, false);
    assert.deepEqual((env.video as MediaTrackConstraints).facingMode, { ideal: "environment" });
    const user = cameraConstraints("user");
    assert.deepEqual((user.video as MediaTrackConstraints).facingMode, { ideal: "user" });

    const opts = publishTrackOptions();
    assert.equal(opts.simulcast, false);
    assert.deepEqual(opts.videoEncoding, LIVE_VIDEO_PUBLISH_ENCODING);
  });

  it("mounts, updates in place, moves, and unmounts spots with a max cap", () => {
    let spots = mountSpot({}, spot());
    assert.equal(spots["cam1"]?.facing, "environment");

    // Updating the same id (e.g. switching facing) updates in place and does not count against cap.
    spots = mountSpot(spots, spot({ facing: "user" }), 1);
    assert.equal(spots["cam1"]?.facing, "user");

    assert.throws(() => mountSpot(spots, spot({ id: "cam2" }), 1), /at most 1/);

    spots = moveSpot(spots, { id: "cam1", rect: { left: 12, top: 34, width: 200, height: 150 }, visible: false });
    assert.equal(spots["cam1"]?.rect.left, 12);
    assert.equal(spots["cam1"]?.visible, false);
    assert.equal(spotDrawn(spots["cam1"]!), false);

    spots = unmountSpot(spots, "cam1");
    assert.deepEqual(spots, {});
  });

  it("keys room connections only by url and token, not facing or rect", () => {
    assert.equal(roomKey(spot({ facing: "environment" })), roomKey(spot({ facing: "user" })));
    assert.notEqual(roomKey(spot({ token: "a" })), roomKey(spot({ token: "b" })));
    assert.notEqual(roomKey(spot({ url: "wss://a.example" })), roomKey(spot({ url: "wss://b.example" })));
  });

  it("maps LiveKit connection states and detects WebRTC", () => {
    assert.equal(stateOfConnection("connected"), "connected");
    assert.equal(stateOfConnection("connecting"), "connecting");
    assert.equal(stateOfConnection("reconnecting"), "reconnecting");
    assert.equal(stateOfConnection("signalReconnecting"), "reconnecting");
    assert.equal(stateOfConnection("disconnected"), "disconnected");
    assert.equal(webrtcOf({}), false);
    assert.equal(webrtcOf({ RTCPeerConnection() {} }), true);
  });
});
