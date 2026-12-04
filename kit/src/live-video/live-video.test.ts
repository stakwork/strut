import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LIVE_VIDEO_CAPABILITY,
  LIVE_VIDEO_MOUNT_METHOD,
  LIVE_VIDEO_RECT_METHOD,
  LIVE_VIDEO_STATUS_METHOD,
  LIVE_VIDEO_UNMOUNT_METHOD,
  NO_LIVE_VIDEO,
  createBridgeLiveVideo,
  liveVideoCapabilityOf,
  liveVideoUrlOf,
  parseLiveVideoMount,
  parseLiveVideoRectParams,
  parseLiveVideoStatus,
  parseLiveVideoUnmount,
  type LiveVideoStatus,
} from "./index.js";

const rect = { left: 10, top: 20, width: 640, height: 360 };
/** What app.yaml's `csp.resourceDomains` declares: the room servers the host may join. */
const HOSTS = ["https://rooms.example", "https://*.livekit.example"];
const errorOf = (r: { ok: true } | { ok: false; error: string } | { ok: boolean }) => (r as { error?: string }).error ?? "";

describe("the host's live video contract", () => {
  it("is available only when the host offers it", () => {
    assert.equal(liveVideoCapabilityOf({}), null);
    assert.equal(liveVideoCapabilityOf({ experimental: { [LIVE_VIDEO_CAPABILITY]: { v: 2 } } }), null);
    assert.deepEqual(liveVideoCapabilityOf({ experimental: { [LIVE_VIDEO_CAPABILITY]: { v: 1, hosts: [...HOSTS, 7] } } }), { hosts: HOSTS });
    assert.deepEqual(liveVideoCapabilityOf({ experimental: { [LIVE_VIDEO_CAPABILITY]: { v: 1 } } }), { hosts: [] });
    assert.equal(NO_LIVE_VIDEO.available(), false);
  });

  it("a mount names the room's server and token: no default server, defaults for the rest", () => {
    assert.deepEqual(parseLiveVideoMount({ id: "lv_1", url: "wss://rooms.example/", token: "jwt", rect }, HOSTS), {
      ok: true,
      params: { id: "lv_1", url: "wss://rooms.example/", token: "jwt", rect, fit: "cover", visible: true },
    });
    assert.deepEqual(parseLiveVideoMount({ id: "a", url: "wss://eu.livekit.example", token: "t", rect, fit: "contain", visible: false }, HOSTS), {
      ok: true,
      params: { id: "a", url: "wss://eu.livekit.example", token: "t", rect, fit: "contain", visible: false },
    });
    const W = "wss://rooms.example";
    assert.match(errorOf(parseLiveVideoMount({ id: "a", token: "t", rect }, HOSTS)), /url is the room's server/);
    assert.match(errorOf(parseLiveVideoMount({ id: "a", url: "", token: "t", rect }, HOSTS)), /url/);
    assert.match(errorOf(parseLiveVideoMount({ id: "a", url: "wss://elsewhere.example", token: "t", rect }, HOSTS)), /csp\.resourceDomains/);
    assert.match(errorOf(parseLiveVideoMount({ id: "a", url: W, token: "t", rect }, [])), /csp\.resourceDomains/, "no declared server, no room");
    assert.match(errorOf(parseLiveVideoMount({ id: "a", url: W, rect }, HOSTS)), /token/);
    assert.match(errorOf(parseLiveVideoMount({ id: "a", url: W, token: "t" }, HOSTS)), /rect/);
    assert.match(errorOf(parseLiveVideoMount({ id: "a", url: W, token: "t", rect: { ...rect, width: -1 } }, HOSTS)), /rect/);
    assert.match(errorOf(parseLiveVideoMount({ id: "a b", url: W, token: "t", rect }, HOSTS)), /id is 1 to 64/);
    assert.match(errorOf(parseLiveVideoMount({ id: "a", url: W, token: "t", rect, fit: "fill" }, HOSTS)), /fit/);
    assert.match(errorOf(parseLiveVideoMount({ id: "a", url: W, token: "t", rect, room: "r" }, HOSTS)), /unknown field "room"/);
    assert.match(errorOf(parseLiveVideoMount(null, HOSTS)), /params are an object/);
  });

  it("joins only a wss server the app declares, with no credentials in its URL", () => {
    assert.equal(liveVideoUrlOf("wss://rooms.example:443/rtc", HOSTS), "wss://rooms.example:443/rtc");
    assert.equal(liveVideoUrlOf("wss://a.livekit.example", HOSTS), "wss://a.livekit.example", "a subdomain of a *. entry");
    for (const bad of [
      "wss://livekit.example", // the name itself is not a subdomain of *.livekit.example
      "wss://elsewhere.example/?d=secret", // undeclared: the URL would carry the page's words there
      "wss://rooms.example:7880", // another port than the declared origin's
      "ws://rooms.example", // plain ws: is not under an https:// origin
      "https://rooms.example",
      "javascript:alert(1)",
      "wss://user:pw@rooms.example",
      "not a url",
      "",
      7,
      undefined,
    ]) {
      assert.equal(liveVideoUrlOf(bad, HOSTS), null, String(bad));
    }
    assert.equal(liveVideoUrlOf("wss://rooms.example", []), null, "nothing declared, nothing joined");
  });

  it("checks a move, an unmount and a status", () => {
    assert.deepEqual(parseLiveVideoRectParams({ id: "a", rect }), { ok: true, params: { id: "a", rect } });
    assert.deepEqual(parseLiveVideoRectParams({ id: "a", rect, visible: false }), { ok: true, params: { id: "a", rect, visible: false } });
    assert.match(errorOf(parseLiveVideoRectParams({ id: "a", rect, visible: "no" })), /visible/);
    assert.deepEqual(parseLiveVideoUnmount({ id: "a" }), { ok: true, params: { id: "a" } });
    assert.match(errorOf(parseLiveVideoUnmount({ id: "a", rect })), /unknown field "rect"/);
    assert.deepEqual(parseLiveVideoStatus({ id: "a", state: "connected", hasVideo: true, width: 640, height: 360, stream: {} }), { id: "a", state: "connected", hasVideo: true, width: 640, height: 360 });
    assert.deepEqual(parseLiveVideoStatus({ id: "a", state: "error", error: "401" }), { id: "a", state: "error", hasVideo: false, error: "401" });
    assert.equal(parseLiveVideoStatus({ id: "a", state: "playing" }), null);
  });

  it("the client asks the host and hears each spot's status, only its own", async () => {
    const asked: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let notify: ((params: unknown) => void) | undefined;
    let offered = true;
    const client = createBridgeLiveVideo({
      getHostCapabilities: () => (offered ? { experimental: { [LIVE_VIDEO_CAPABILITY]: { v: 1, hosts: HOSTS } } } : {}),
      request: async (r) => (asked.push(r), { ok: true }),
      setNotificationHandler: (method, _schema, handler) => {
        if (method === LIVE_VIDEO_STATUS_METHOD) notify = handler;
      },
    });
    const heard: LiveVideoStatus[] = [];
    const stop = client.watch("a", (s) => heard.push(s));
    await client.mount({ id: "a", url: "wss://rooms.example", token: "t", rect });
    await client.move("a", { ...rect, top: 40 }, true);
    notify?.({ id: "a", state: "connected", hasVideo: true });
    notify?.({ id: "b", state: "connected", hasVideo: true });
    notify?.({ id: "a", state: "nonsense" });
    stop();
    notify?.({ id: "a", state: "disconnected", hasVideo: false });
    await client.unmount("a");
    await assert.rejects(client.mount({ id: "b", url: "wss://elsewhere.example", token: "t", rect }), /csp\.resourceDomains/, "an undeclared server is refused before the host is asked");
    assert.deepEqual(asked.map((r) => r.method), [LIVE_VIDEO_MOUNT_METHOD, LIVE_VIDEO_RECT_METHOD, LIVE_VIDEO_UNMOUNT_METHOD]);
    assert.deepEqual(asked[1]!.params, { id: "a", rect: { ...rect, top: 40 }, visible: true });
    assert.deepEqual(heard, [{ id: "a", state: "connected", hasVideo: true }]);
    offered = false;
    await assert.rejects(client.mount({ id: "a", url: "wss://rooms.example", token: "t", rect }), /draws no live video/);
  });
});
