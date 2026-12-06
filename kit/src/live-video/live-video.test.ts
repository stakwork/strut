import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LIVE_VIDEO_CAPABILITY,
  LIVE_VIDEO_MOUNT_METHOD,
  LIVE_VIDEO_RECT_METHOD,
  LIVE_VIDEO_STATUS_METHOD,
  LIVE_VIDEO_UNMOUNT_METHOD,
  NO_LIVE_VIDEO,
  NO_LIVE_VIDEO_PUBLISH_ERROR,
  createBridgeLiveVideo,
  liveVideoCapabilityOf,
  liveVideoUrlOf,
  parseLiveVideoMount,
  parseLiveVideoRectParams,
  parseLiveVideoStatus,
  parseLiveVideoUnmount,
  type LiveVideoBridgeApp,
  type LiveVideoSpotStatus,
} from "./index.js";

const HOSTS = ["https://rooms.example", "https://*.livekit.cloud"];
const RECT = { left: 10, top: 20, width: 320, height: 180 };

describe("live-video protocol", () => {
  it("reads the publishing capability only when v=1 and publish=true", () => {
    assert.equal(liveVideoCapabilityOf(undefined), null);
    assert.equal(liveVideoCapabilityOf({ experimental: { [LIVE_VIDEO_CAPABILITY]: { v: 1, hosts: HOSTS } } }), null);
    assert.equal(liveVideoCapabilityOf({ experimental: { [LIVE_VIDEO_CAPABILITY]: { v: 2, publish: true, hosts: HOSTS } } }), null);
    assert.deepEqual(
      liveVideoCapabilityOf({ experimental: { [LIVE_VIDEO_CAPABILITY]: { v: 1, publish: true, hosts: [...HOSTS, 123] } } }),
      { hosts: HOSTS },
    );
  });

  it("validates wss:// URLs against declared hosts only", () => {
    assert.equal(liveVideoUrlOf("wss://rooms.example", HOSTS), "wss://rooms.example");
    assert.equal(liveVideoUrlOf("wss://app.livekit.cloud/rtc", HOSTS), "wss://app.livekit.cloud/rtc");
    assert.equal(liveVideoUrlOf("wss://evil.example", HOSTS), null);
    assert.equal(liveVideoUrlOf("https://rooms.example", HOSTS), null);
    assert.equal(liveVideoUrlOf("ws://rooms.example", HOSTS), null);
    assert.equal(liveVideoUrlOf("wss://user:pw@rooms.example", HOSTS), null);
  });

  it("parses mount params with facing and fit defaults, and rejects bad values", () => {
    const ok = parseLiveVideoMount({ id: "cam1", url: "wss://rooms.example", token: "tok", rect: RECT }, HOSTS);
    assert.deepEqual(ok, {
      ok: true,
      params: { id: "cam1", url: "wss://rooms.example", token: "tok", rect: RECT, fit: "cover", visible: true, facing: "environment" },
    });

    const user = parseLiveVideoMount(
      { id: "cam1", url: "wss://rooms.example", token: "tok", rect: RECT, fit: "contain", visible: false, facing: "user" },
      HOSTS,
    );
    assert.deepEqual(user, {
      ok: true,
      params: { id: "cam1", url: "wss://rooms.example", token: "tok", rect: RECT, fit: "contain", visible: false, facing: "user" },
    });

    assert.equal(parseLiveVideoMount({ id: "cam1", url: "wss://rooms.example", token: "tok", rect: RECT, facing: "left" }, HOSTS).ok, false);
    assert.equal(parseLiveVideoMount({ id: "cam1", url: "wss://other.example", token: "tok", rect: RECT }, HOSTS).ok, false);
    assert.equal(parseLiveVideoMount({ id: "bad id", url: "wss://rooms.example", token: "tok", rect: RECT }, HOSTS).ok, false);
    assert.equal(parseLiveVideoMount({ id: "cam1", url: "wss://rooms.example", token: "", rect: RECT }, HOSTS).ok, false);
    assert.equal(parseLiveVideoMount({ id: "cam1", url: "wss://rooms.example", token: "tok", rect: RECT, extra: 1 }, HOSTS).ok, false);
  });

  it("parses rect, unmount, and status payloads", () => {
    assert.deepEqual(parseLiveVideoRectParams({ id: "cam1", rect: RECT, visible: true }), {
      ok: true,
      params: { id: "cam1", rect: RECT, visible: true },
    });
    assert.equal(parseLiveVideoRectParams({ id: "cam1", rect: { left: 0, top: 0, width: -1, height: 10 } }).ok, false);
    assert.deepEqual(parseLiveVideoUnmount({ id: "cam1" }), { ok: true, params: { id: "cam1" } });
    assert.deepEqual(parseLiveVideoStatus({ id: "cam1", state: "connected", hasVideo: true, width: 1280, height: 720 }), {
      id: "cam1",
      state: "connected",
      hasVideo: true,
      width: 1280,
      height: 720,
    });
    assert.deepEqual(parseLiveVideoStatus({ id: "cam1", state: "error", hasVideo: false, error: "Permission denied" }), {
      id: "cam1",
      state: "error",
      hasVideo: false,
      error: "Permission denied",
    });
    assert.equal(parseLiveVideoStatus({ id: "cam1", state: "bogus" }), null);
  });
});

describe("createBridgeLiveVideo", () => {
  function fakeApp(caps: unknown) {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let notify: ((params: unknown) => void) | undefined;
    const app: LiveVideoBridgeApp = {
      getHostCapabilities: () => caps,
      async request(r) {
        calls.push(r);
        return { ok: true };
      },
      setNotificationHandler(method, _schema, handler) {
        if (method === LIVE_VIDEO_STATUS_METHOD) notify = handler;
      },
    };
    return { app, calls, emit: (p: unknown) => notify?.(p) };
  }

  it("sends mount, move, and unmount over the bridge and dispatches status updates", async () => {
    const { app, calls, emit } = fakeApp({ experimental: { [LIVE_VIDEO_CAPABILITY]: { v: 1, publish: true, hosts: HOSTS } } });
    const client = createBridgeLiveVideo(app);
    assert.equal(client.available(), true);
    assert.deepEqual(client.hosts(), HOSTS);

    const seen: LiveVideoSpotStatus[] = [];
    const off = client.watch("cam1", (s) => seen.push(s));

    await client.mount({ id: "cam1", url: "wss://rooms.example", token: "tok", rect: RECT, facing: "user" });
    await client.move("cam1", { ...RECT, left: 40 }, true);
    await client.unmount("cam1");

    assert.deepEqual(
      calls.map((c) => c.method),
      [LIVE_VIDEO_MOUNT_METHOD, LIVE_VIDEO_RECT_METHOD, LIVE_VIDEO_UNMOUNT_METHOD],
    );
    assert.equal(calls[0]!.params?.["facing"], "user");

    emit({ id: "cam1", state: "connected", hasVideo: true, width: 1280, height: 720 });
    emit({ id: "other", state: "connected", hasVideo: true });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.width, 1280);

    off();
    emit({ id: "cam1", state: "disconnected", hasVideo: false });
    assert.equal(seen.length, 1);
  });

  it("refuses mount when host offers no publishing or URL is undeclared", async () => {
    const { app } = fakeApp({});
    const client = createBridgeLiveVideo(app);
    assert.equal(client.available(), false);
    await assert.rejects(() => client.mount({ id: "cam1", url: "wss://rooms.example", token: "tok", rect: RECT }), new RegExp(NO_LIVE_VIDEO_PUBLISH_ERROR.slice(0, 30)));
    await assert.rejects(() => NO_LIVE_VIDEO.mount({ id: "cam1", url: "wss://rooms.example", token: "tok", rect: RECT }));

    const { app: appWithCap } = fakeApp({ experimental: { [LIVE_VIDEO_CAPABILITY]: { v: 1, publish: true, hosts: HOSTS } } });
    const clientWithCap = createBridgeLiveVideo(appWithCap);
    await assert.rejects(() => clientWithCap.mount({ id: "cam1", url: "wss://unlisted.example", token: "tok", rect: RECT }), /csp\.resourceDomains/);
  });
});
