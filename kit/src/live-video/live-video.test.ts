import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LIVE_VIDEO_CAPABILITY,
  LIVE_VIDEO_MOUNT_METHOD,
  LIVE_VIDEO_RECT_METHOD,
  LIVE_VIDEO_STATUS_METHOD,
  LIVE_VIDEO_UNMOUNT_METHOD,
  createBridgeLiveVideo,
  liveVideoCapabilityOf,
  parseLiveVideoMount,
  parseLiveVideoRectParams,
  parseLiveVideoUnmount,
  type LiveVideoStatus,
} from "./index.js";

describe("@strut/kit/live-video protocol & client", () => {
  it("detects host capability and parses mount/rect/unmount params", () => {
    assert.equal(liveVideoCapabilityOf({}), false);
    assert.equal(liveVideoCapabilityOf({ experimental: { [LIVE_VIDEO_CAPABILITY]: { v: 1 } } }), true);

    const okMount = parseLiveVideoMount({
      id: "lv_1",
      url: "ws://127.0.0.1:7880",
      room: "mower-1",
      token: "jwt.payload.sig",
      rect: { left: 10, top: 20, width: 640, height: 360 },
    });
    assert.equal(okMount.ok, true);
    if (okMount.ok) {
      assert.equal(okMount.params.fit, "cover");
      assert.equal(okMount.params.muted, true);
    }

    assert.equal(parseLiveVideoMount({ id: "lv_1", url: "http://bad", room: "r", token: "t", rect: { left: 0, top: 0, width: 10, height: 10 } }).ok, false);
    assert.equal(parseLiveVideoRectParams({ id: "lv_1", rect: { left: 0, top: 0, width: 320, height: 180 }, visible: true }).ok, true);
    assert.equal(parseLiveVideoUnmount({ id: "lv_1" }).ok, true);
  });

  it("relays mount/rect/unmount requests and delivers status notifications", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let notifyHandler: ((params: unknown) => void) | undefined;

    const client = createBridgeLiveVideo({
      getHostCapabilities: () => ({ experimental: { [LIVE_VIDEO_CAPABILITY]: { v: 1 } } }),
      async request(r) {
        calls.push({ method: r.method, params: r.params ?? {} });
        return { ok: true };
      },
      setNotificationHandler(method, _schema, handler) {
        if (method === LIVE_VIDEO_STATUS_METHOD) notifyHandler = handler;
      },
    });

    assert.equal(client.available(), true);
    const seen: LiveVideoStatus[] = [];
    const unsub = client.subscribe("lv_1", (s) => seen.push(s));

    await client.mount({ id: "lv_1", room: "mower-1", token: "tok", rect: { left: 0, top: 0, width: 400, height: 225 } });
    await client.updateRect("lv_1", { left: 4, top: 8, width: 400, height: 225 }, true);
    notifyHandler?.({ params: { id: "lv_1", state: "connected", hasVideo: true, width: 640, height: 360 } });
    await client.unmount("lv_1");
    unsub();

    assert.deepEqual(
      calls.map((c) => c.method),
      [LIVE_VIDEO_MOUNT_METHOD, LIVE_VIDEO_RECT_METHOD, LIVE_VIDEO_UNMOUNT_METHOD],
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.state, "connected");
    assert.equal(seen[0]!.hasVideo, true);
  });
});
