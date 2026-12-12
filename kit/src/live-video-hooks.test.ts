import { teardownDom, useActEnvironment } from "./test-dom.js";
import { after, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  LIVE_VIDEO_STREAM_ENCODING, LIVE_VIDEO_URL_ERROR, NO_STREAM_VIDEO_TRACK_ERROR, LiveVideo, _setLiveKitLoader,
  connectHostsOf, isBenignTeardownError, liveVideoAvailable, liveVideoUrlAllowed, stateOfConnection, streamPublishOptions, useLiveVideo,
  type LiveVideoStatus, type UseLiveVideo,
} from "./live-video-hooks.js";
import { NO_LIVE_VIDEO_PUBLISH_ERROR, type LiveVideoClient } from "./live-video/client.js";
import type { LiveVideoMountParams, LiveVideoSpotStatus } from "./live-video/protocol.js";
import { StrutProvider } from "./provider.js";
import type { StrutClient } from "./client.js";

after(teardownDom);
useActEnvironment();

/** The CSP every app's build writes, and a live-video app's (src/apps/build.ts `cspFor`). */
const CLOSED = "default-src 'none'; script-src 'unsafe-inline'; connect-src data: blob:; base-uri 'none'";
const LIVE = "default-src 'none'; script-src 'unsafe-inline'; connect-src data: blob: https://rooms.example wss://rooms.example; base-uri 'none'";

function policies(...contents: string[]) {
  for (const m of document.querySelectorAll("meta[http-equiv]")) m.remove();
  for (const content of contents) {
    const m = document.createElement("meta");
    m.setAttribute("http-equiv", "Content-Security-Policy");
    m.setAttribute("content", content);
    document.head.appendChild(m);
  }
}

const g = globalThis as { RTCPeerConnection?: unknown };
const withWebRTC = () => void (g.RTCPeerConnection = function RTCPeerConnection() {});
afterEach(() => {
  _setLiveKitLoader(null);
  delete g.RTCPeerConnection;
  policies();
});

describe("live video in the page", () => {
  it("reads the hosts the document may connect to from every policy it carries", () => {
    assert.equal(connectHostsOf(undefined), null);
    policies();
    assert.equal(connectHostsOf(document), null, "no policy: nothing stops a connection");
    policies(LIVE);
    assert.deepEqual(connectHostsOf(document), ["https://rooms.example"]);
    policies(CLOSED, LIVE);
    assert.deepEqual(connectHostsOf(document), [], "a stranger's page, under a host's stricter policy first: none");
    policies("default-src 'none'");
    assert.deepEqual(connectHostsOf(document), [], "no connect-src: default-src 'none' holds");
  });

  it("is available where the browser has WebRTC and the document may connect to a host; joins only a wss: URL under one", () => {
    policies(LIVE);
    assert.equal(liveVideoAvailable(), false, "no WebRTC");
    withWebRTC();
    assert.equal(liveVideoAvailable(), true);
    assert.equal(liveVideoUrlAllowed("wss://rooms.example"), true);
    assert.equal(liveVideoUrlAllowed("wss://rooms.example/rtc"), true);
    assert.equal(liveVideoUrlAllowed("wss://elsewhere.example"), false);
    assert.equal(liveVideoUrlAllowed("https://rooms.example"), false, "a room's server is wss:");
    assert.equal(liveVideoUrlAllowed("wss://me:pw@rooms.example"), false, "no credentials in the URL");
    policies(CLOSED);
    assert.equal(liveVideoAvailable(), false, "an app that does not declare live-video connects nowhere");
  });

  it("refuses a room on an undeclared host without joining, and shows its placeholder", async () => {
    policies(LIVE);
    withWebRTC();
    const statuses: LiveVideoStatus[] = [];
    let seen: UseLiveVideo | undefined;
    const Probe = () => (
      (seen = useLiveVideo()),
      createElement(
        LiveVideo,
        { url: "wss://elsewhere.example", token: "t", placeholder: createElement("i", { id: "wait" }), onStatus: (s) => statuses.push(s) },
        createElement("b", { id: "over" }, "Mower 3"),
      )
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    assert.equal(seen?.available, true);
    assert.deepEqual(statuses, [{ state: "error", hasVideo: false, error: LIVE_VIDEO_URL_ERROR }]);
    assert.equal(host.querySelector("[data-live-video]")?.getAttribute("data-live-video"), "error");
    assert.ok(host.querySelector("#wait"), "the placeholder shows while no video does");
    assert.ok(host.querySelector("#over"), "what the page draws over its video");
    assert.equal((host.querySelector("video") as HTMLVideoElement).muted, true, "video only");
    await act(async () => root.unmount());
  });

  it("says why where the browser has no WebRTC", async () => {
    policies(LIVE);
    const statuses: LiveVideoStatus[] = [];
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(LiveVideo, { url: "wss://rooms.example", token: "t", onStatus: (s) => statuses.push(s) })));
    assert.deepEqual(statuses, [{ state: "error", hasVideo: false, error: "this browser has no WebRTC" }]);
    await act(async () => root.unmount());
  });

  it("names LiveKit's connection states as the page hears them", () => {
    assert.equal(stateOfConnection("connected"), "connected");
    assert.equal(stateOfConnection("connecting"), "connecting");
    assert.equal(stateOfConnection("reconnecting"), "reconnecting");
    assert.equal(stateOfConnection("signalReconnecting"), "reconnecting");
    assert.equal(stateOfConnection("disconnected"), "disconnected");
  });
});

describe("live video camera publishing via host bridge", () => {
  const dummyClient: StrutClient = {
    async stepRun() {
      return {};
    },
  };

  function makeLiveVideoClient(hosts: string[]) {
    const mounts: LiveVideoMountParams[] = [];
    const unmounts: string[] = [];
    const listeners = new Map<string, Set<(s: LiveVideoSpotStatus) => void>>();
    const liveVideo: LiveVideoClient = {
      available: () => true,
      hosts: () => hosts,
      async mount(params) {
        mounts.push(params);
      },
      async move() {},
      async unmount(id) {
        unmounts.push(id);
      },
      watch(id, fn) {
        const set = listeners.get(id) ?? new Set();
        listeners.set(id, set);
        set.add(fn);
        return () => set.delete(fn);
      },
    };
    const emit = (s: LiveVideoSpotStatus) => {
      for (const fn of listeners.get(s.id) ?? []) fn(s);
    };
    return { liveVideo, mounts, unmounts, emit };
  }

  it("reports error and keeps placeholder when host does not allow publishing", async () => {
    const statuses: LiveVideoStatus[] = [];
    let seen: UseLiveVideo | undefined;
    const Probe = () => {
      seen = useLiveVideo();
      return createElement(LiveVideo, {
        url: "wss://rooms.example",
        token: "tok",
        publish: true,
        placeholder: createElement("span", { id: "ph" }, "Camera off"),
        onStatus: (s) => statuses.push(s),
      });
    };
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(StrutProvider, { client: dummyClient }, createElement(Probe))));
    assert.equal(seen?.canPublish, false);
    assert.deepEqual(statuses, [{ state: "error", hasVideo: false, error: NO_LIVE_VIDEO_PUBLISH_ERROR }]);
    assert.ok(host.querySelector("#ph"));
    assert.equal(host.querySelector("video"), null, "publish mode draws preview in host overlay, not inside iframe");
    await act(async () => root.unmount());
  });

  it("refuses undeclared host in publish mode without calling mount", async () => {
    const { liveVideo, mounts } = makeLiveVideoClient(["https://rooms.example"]);
    const statuses: LiveVideoStatus[] = [];
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () =>
      root.render(
        createElement(
          StrutProvider,
          { client: dummyClient, liveVideo },
          createElement(LiveVideo, { url: "wss://evil.example", token: "tok", publish: true, onStatus: (s) => statuses.push(s) }),
        ),
      ),
    );
    assert.equal(mounts.length, 0);
    assert.deepEqual(statuses, [{ state: "error", hasVideo: false, error: LIVE_VIDEO_URL_ERROR }]);
    await act(async () => root.unmount());
  });

  it("mounts with default environment facing, switches facing in place, relays status, and unmounts cleanly", async () => {
    const { liveVideo, mounts, unmounts, emit } = makeLiveVideoClient(["https://rooms.example"]);
    const statuses: LiveVideoStatus[] = [];
    let seen: UseLiveVideo | undefined;
    const Probe = ({ facing }: { facing?: "environment" | "user" }) => {
      seen = useLiveVideo();
      return createElement(LiveVideo, {
        url: "wss://rooms.example",
        token: "tok",
        publish: true,
        ...(facing ? { facing } : {}),
        placeholder: createElement("span", { id: "ph" }, "Starting…"),
        onStatus: (s) => statuses.push(s),
      });
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(StrutProvider, { client: dummyClient, liveVideo }, createElement(Probe))));

    assert.equal(seen?.canPublish, true);
    assert.equal(mounts.length, 1);
    assert.equal(mounts[0]!.facing, "environment");
    assert.equal(mounts[0]!.fit, "cover");
    assert.equal(statuses[0]?.state, "connecting");
    assert.ok(host.querySelector("#ph"), "placeholder shows before video arrives");

    const spotId = mounts[0]!.id;
    await act(async () => emit({ id: spotId, state: "connected", hasVideo: true, width: 1280, height: 720 }));
    assert.equal(statuses.at(-1)?.state, "connected");
    assert.equal(statuses.at(-1)?.hasVideo, true);
    assert.equal(statuses.at(-1)?.width, 1280);
    assert.equal(host.querySelector("#ph"), null, "placeholder hides once video is active");

    // Switching facing updates the spot in place without unmounting.
    await act(async () => root.render(createElement(StrutProvider, { client: dummyClient, liveVideo }, createElement(Probe, { facing: "user" }))));
    assert.equal(unmounts.length, 0);
    assert.equal(mounts.length, 2);
    assert.equal(mounts[1]!.id, spotId);
    assert.equal(mounts[1]!.facing, "user");

    await act(async () => root.unmount());
    assert.deepEqual(unmounts, [spotId]);
    host.remove();
  });
});

describe("live video in-page stream publishing", () => {
  interface FakeTrack {
    id: string;
    kind: "video";
    readyState: "live" | "ended";
    stopped: boolean;
    width: number;
    height: number;
    listeners: Map<string, Set<() => void>>;
    getSettings(): { width: number; height: number };
    stop(): void;
    addEventListener(type: string, fn: () => void): void;
    removeEventListener(type: string, fn: () => void): void;
    end(): void;
  }

  function makeFakeTrack(id: string, width = 640, height = 360): FakeTrack {
    const listeners = new Map<string, Set<() => void>>();
    const track: FakeTrack = {
      id,
      kind: "video",
      readyState: "live",
      stopped: false,
      width,
      height,
      listeners,
      getSettings: () => ({ width: track.width, height: track.height }),
      stop() {
        track.stopped = true;
        track.readyState = "ended";
      },
      addEventListener(type, fn) {
        const set = listeners.get(type) ?? new Set();
        listeners.set(type, set);
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      end() {
        track.readyState = "ended";
        for (const fn of listeners.get("ended") ?? []) fn();
      },
    };
    return track;
  }

  function makeFakeStream(tracks: FakeTrack[]): MediaStream {
    const ms = typeof MediaStream === "function" ? new MediaStream() : ({} as MediaStream);
    ms.getVideoTracks = () => tracks as unknown as MediaStreamTrack[];
    ms.getTracks = () => tracks as unknown as MediaStreamTrack[];
    return ms;
  }

  function makeFakeLiveKit(opts?: {
    onConnect?: (url: string, token: string, connectOpts: unknown) => Promise<void> | void;
    onPublish?: (track: unknown, publishOpts: unknown) => Promise<void> | void;
    onUnpublish?: (track: unknown, stopOnUnpublish?: boolean) => Promise<void> | void;
    onDisconnect?: (stopTracks?: boolean) => Promise<void> | void;
  }) {
    let loadCount = 0;
    const rooms: FakeRoom[] = [];
    const localVideoTrackCalls: Array<{ mediaTrack: unknown; constraints: unknown; userProvidedTrack: unknown }> = [];

    class FakeLocalVideoTrack {
      mediaStreamTrack: unknown;
      userProvidedTrack: unknown;
      constructor(mediaTrack: unknown, constraints?: unknown, userProvidedTrack?: boolean) {
        this.mediaStreamTrack = mediaTrack;
        this.userProvidedTrack = userProvidedTrack;
        localVideoTrackCalls.push({ mediaTrack, constraints, userProvidedTrack });
      }
    }

    class FakeRoom {
      state = "disconnected";
      options: unknown;
      connectCalls: Array<{ url: string; token: string; opts: unknown }> = [];
      publishCalls: Array<{ track: FakeLocalVideoTrack; opts: unknown }> = [];
      unpublishCalls: Array<{ track: FakeLocalVideoTrack; stopOnUnpublish: boolean | undefined }> = [];
      disconnectCalls: Array<{ stopTracks: boolean | undefined }> = [];
      listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      remoteParticipants = new Map();
      localParticipant = {
        publishTrack: async (track: FakeLocalVideoTrack, publishOpts?: unknown) => {
          this.publishCalls.push({ track, opts: publishOpts });
          if (opts?.onPublish) await opts.onPublish(track, publishOpts);
          return {};
        },
        unpublishTrack: async (track: FakeLocalVideoTrack, stopOnUnpublish?: boolean) => {
          this.unpublishCalls.push({ track, stopOnUnpublish });
          if (opts?.onUnpublish) await opts.onUnpublish(track, stopOnUnpublish);
          return undefined;
        },
      };

      constructor(roomOpts?: unknown) {
        this.options = roomOpts;
        rooms.push(this);
      }

      on(event: string, fn: (...args: unknown[]) => void) {
        const set = this.listeners.get(event) ?? new Set();
        this.listeners.set(event, set);
        set.add(fn);
        return this;
      }

      emit(event: string, ...args: unknown[]) {
        for (const fn of this.listeners.get(event) ?? []) fn(...args);
      }

      async connect(url: string, token: string, connectOpts?: unknown) {
        this.state = "connecting";
        this.connectCalls.push({ url, token, opts: connectOpts });
        if (opts?.onConnect) await opts.onConnect(url, token, connectOpts);
        this.state = "connected";
        this.emit("connectionStateChanged", this.state);
      }

      async disconnect(stopTracks?: boolean) {
        this.disconnectCalls.push({ stopTracks });
        this.state = "disconnected";
        if (opts?.onDisconnect) await opts.onDisconnect(stopTracks);
      }
    }

    const mod = {
      Room: FakeRoom,
      LocalVideoTrack: FakeLocalVideoTrack,
      ConnectionState: {
        Disconnected: "disconnected",
        Connecting: "connecting",
        Connected: "connected",
        Reconnecting: "reconnecting",
        SignalReconnecting: "signalReconnecting",
      },
      RoomEvent: {
        ConnectionStateChanged: "connectionStateChanged",
        TrackSubscribed: "trackSubscribed",
        TrackUnsubscribed: "trackUnsubscribed",
      },
      Track: {
        Kind: { Video: "video", Audio: "audio" },
        Source: { Camera: "camera" },
      },
    };

    const loader = async () => {
      loadCount += 1;
      return mod as unknown as typeof import("livekit-client");
    };

    return { loader, rooms, localVideoTrackCalls, getLoadCount: () => loadCount };
  }

  const flush = () => new Promise<void>((r) => setTimeout(r, 0));

  it("uses single-layer mobile-friendly encoding options for in-page streams", () => {
    const a = streamPublishOptions();
    const b = streamPublishOptions();
    assert.deepEqual(a, {
      simulcast: false,
      videoEncoding: { maxBitrate: LIVE_VIDEO_STREAM_ENCODING.maxBitrate, maxFramerate: LIVE_VIDEO_STREAM_ENCODING.maxFramerate },
    });
    assert.equal(a.videoEncoding.maxBitrate, 800_000);
    assert.equal(a.videoEncoding.maxFramerate, 20);
    assert.notEqual(a.videoEncoding, b.videoEncoding, "returns a fresh encoding object");
  });

  it("recognizes benign RTCPeerConnection teardown errors and preserves real errors", () => {
    assert.equal(
      isBenignTeardownError(new Error("Failed to execute 'addIceCandidate' on 'RTCPeerConnection': The RTCPeerConnection's signalingState is 'closed'.")),
      true,
    );
    assert.equal(
      isBenignTeardownError(new Error("Failed to execute 'setRemoteDescription' on 'RTCPeerConnection': The RTCPeerConnection's signalingState is 'closed'.")),
      true,
    );
    assert.equal(isBenignTeardownError(new Error("Client initiated disconnect")), true);
    assert.equal(isBenignTeardownError(new Error("insufficient permissions")), false);
    assert.equal(isBenignTeardownError(new Error("401 Unauthorized")), false);
  });

  it("enforces csp.resourceDomains allowlist without loading livekit-client", async () => {
    policies(LIVE);
    withWebRTC();
    const lk = makeFakeLiveKit();
    _setLiveKitLoader(lk.loader);
    const stream = makeFakeStream([makeFakeTrack("t1")]);
    const statuses: LiveVideoStatus[] = [];
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(LiveVideo, {
          url: "wss://elsewhere.example",
          token: "tok",
          stream,
          placeholder: createElement("i", { id: "ph" }, "Waiting"),
          onStatus: (s) => statuses.push(s),
        }),
      );
      await flush();
    });
    assert.equal(lk.getLoadCount(), 0, "never loads livekit-client for an undeclared host");
    assert.equal(lk.rooms.length, 0);
    assert.deepEqual(statuses, [{ state: "error", hasVideo: false, error: LIVE_VIDEO_URL_ERROR }]);
    assert.ok(host.querySelector("#ph"));
    await act(async () => root.unmount());
  });

  it("waits idle on stream={null}, then publishes stream, swaps tracks in place, and cleans up without stopping caller tracks", async () => {
    policies(LIVE);
    withWebRTC();
    const lk = makeFakeLiveKit();
    _setLiveKitLoader(lk.loader);
    const trackA = makeFakeTrack("canvas-a", 640, 360);
    const trackB = makeFakeTrack("canvas-b", 960, 540);
    const streamA = makeFakeStream([trackA]);
    const streamB = makeFakeStream([trackB]);
    const statuses: LiveVideoStatus[] = [];
    const host = document.createElement("div");
    const root = createRoot(host);

    // 1. Mount with stream={null}: stays idle (does NOT join as subscriber).
    await act(async () => {
      root.render(
        createElement(LiveVideo, {
          url: "wss://rooms.example",
          token: "pub-tok",
          stream: null,
          placeholder: createElement("span", { id: "ph" }, "Preparing simulator…"),
          onStatus: (s) => statuses.push(s),
        }),
      );
      await flush();
    });
    assert.equal(lk.getLoadCount(), 0, "does not connect while stream is null");
    assert.equal(statuses.length, 0);
    assert.ok(host.querySelector("#ph"));

    // 2. Provide streamA: connects with autoSubscribe: false and publishes trackA with simulcast: false.
    await act(async () => {
      root.render(
        createElement(LiveVideo, {
          url: "wss://rooms.example",
          token: "pub-tok",
          stream: streamA,
          placeholder: createElement("span", { id: "ph" }, "Preparing simulator…"),
          onStatus: (s) => statuses.push(s),
        }),
      );
      await flush();
    });
    assert.equal(lk.rooms.length, 1);
    const room = lk.rooms[0]!;
    assert.deepEqual(room.connectCalls, [{ url: "wss://rooms.example", token: "pub-tok", opts: { autoSubscribe: false } }]);
    assert.equal(room.publishCalls.length, 1);
    assert.equal(room.publishCalls[0]!.track.mediaStreamTrack, trackA);
    assert.equal(lk.localVideoTrackCalls[0]!.userProvidedTrack, true, "marks track as caller-owned");
    assert.deepEqual(room.publishCalls[0]!.opts, {
      simulcast: false,
      videoEncoding: { maxBitrate: 800_000, maxFramerate: 20 },
      source: "camera",
    });
    assert.equal(statuses[0]?.state, "connecting");
    assert.deepEqual(statuses.at(-1), { state: "connected", hasVideo: true, width: 640, height: 360 });
    assert.equal(host.querySelector("#ph"), null, "placeholder hides once stream is publishing");

    // 3. Replace with streamB: swaps published track in place without reconnecting the room.
    await act(async () => {
      root.render(
        createElement(LiveVideo, {
          url: "wss://rooms.example",
          token: "pub-tok",
          stream: streamB,
          placeholder: createElement("span", { id: "ph" }, "Preparing simulator…"),
          onStatus: (s) => statuses.push(s),
        }),
      );
      await flush();
    });
    assert.equal(lk.rooms.length, 1, "reuses the existing LiveKit room on track replacement");
    assert.equal(room.disconnectCalls.length, 0);
    assert.equal(room.unpublishCalls.length, 1);
    assert.equal(room.unpublishCalls[0]!.track.mediaStreamTrack, trackA);
    assert.equal(room.unpublishCalls[0]!.stopOnUnpublish, false, "never stops caller's track on replacement");
    assert.equal(trackA.stopped, false);
    assert.equal(room.publishCalls.length, 2);
    assert.equal(room.publishCalls[1]!.track.mediaStreamTrack, trackB);
    assert.deepEqual(statuses.at(-1), { state: "connected", hasVideo: true, width: 960, height: 540 });

    // 4. Relay connection state transitions (reconnecting → connected).
    await act(async () => {
      room.state = "reconnecting";
      room.emit("connectionStateChanged", "reconnecting");
      await flush();
    });
    assert.equal(statuses.at(-1)?.state, "reconnecting");
    await act(async () => {
      room.state = "connected";
      room.emit("connectionStateChanged", "connected");
      await flush();
    });
    assert.equal(statuses.at(-1)?.state, "connected");

    // 5. Unmount: unpublishes and disconnects with stopTracks: false without stopping caller tracks.
    await act(async () => {
      root.unmount();
      await flush();
    });
    assert.equal(room.unpublishCalls.length, 2);
    assert.equal(room.unpublishCalls[1]!.track.mediaStreamTrack, trackB);
    assert.equal(room.unpublishCalls[1]!.stopOnUnpublish, false);
    assert.deepEqual(room.disconnectCalls, [{ stopTracks: false }]);
    assert.equal(trackA.stopped, false);
    assert.equal(trackB.stopped, false);
  });

  it("disconnects cleanly and reports disconnected when stream transitions back to null", async () => {
    policies(LIVE);
    withWebRTC();
    const lk = makeFakeLiveKit();
    _setLiveKitLoader(lk.loader);
    const track = makeFakeTrack("t1", 640, 480);
    const statuses: LiveVideoStatus[] = [];
    const host = document.createElement("div");
    const root = createRoot(host);

    await act(async () => {
      root.render(createElement(LiveVideo, { url: "wss://rooms.example", token: "tok", stream: makeFakeStream([track]), onStatus: (s) => statuses.push(s) }));
      await flush();
    });
    assert.equal(statuses.at(-1)?.hasVideo, true);

    await act(async () => {
      root.render(createElement(LiveVideo, { url: "wss://rooms.example", token: "tok", stream: null, onStatus: (s) => statuses.push(s) }));
      await flush();
    });
    assert.deepEqual(lk.rooms[0]!.disconnectCalls, [{ stopTracks: false }]);
    assert.deepEqual(statuses.at(-1), { state: "disconnected", hasVideo: false });
    assert.equal(track.stopped, false);

    await act(async () => root.unmount());
  });

  it("swallows benign RTCPeerConnection closed-state errors during teardown and surfaces real publish errors", async () => {
    policies(LIVE);
    withWebRTC();
    let rejectPublish!: (e: Error) => void;
    const lkBenign = makeFakeLiveKit({
      onPublish: () => new Promise<void>((_res, rej) => { rejectPublish = rej; }),
      onDisconnect: () => {
        rejectPublish?.(new Error("Failed to execute 'addIceCandidate' on 'RTCPeerConnection': The RTCPeerConnection's signalingState is 'closed'."));
      },
    });
    _setLiveKitLoader(lkBenign.loader);
    const benignStatuses: LiveVideoStatus[] = [];
    const host = document.createElement("div");
    const root = createRoot(host);

    await act(async () => {
      root.render(createElement(LiveVideo, { url: "wss://rooms.example", token: "tok", stream: makeFakeStream([makeFakeTrack("t1")]), onStatus: (s) => benignStatuses.push(s) }));
      await flush();
    });
    await act(async () => {
      root.unmount();
      await flush();
    });
    assert.equal(benignStatuses.some((s) => s.state === "error"), false, "closed-state teardown race never emits error");

    // Real error (e.g. token missing publish grant) still surfaces as state: "error".
    const lkFail = makeFakeLiveKit({
      onPublish: async () => {
        throw new Error("insufficient permissions");
      },
    });
    _setLiveKitLoader(lkFail.loader);
    const failStatuses: LiveVideoStatus[] = [];
    const root2 = createRoot(document.createElement("div"));
    await act(async () => {
      root2.render(createElement(LiveVideo, { url: "wss://rooms.example", token: "tok", stream: makeFakeStream([makeFakeTrack("t2")]), onStatus: (s) => failStatuses.push(s) }));
      await flush();
    });
    assert.deepEqual(failStatuses.at(-1), { state: "error", hasVideo: false, error: "insufficient permissions" });
    await act(async () => root2.unmount());
  });

  it("reports an error when given a non-null stream with no video track", async () => {
    policies(LIVE);
    withWebRTC();
    const lk = makeFakeLiveKit();
    _setLiveKitLoader(lk.loader);
    const statuses: LiveVideoStatus[] = [];
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(LiveVideo, { url: "wss://rooms.example", token: "tok", stream: makeFakeStream([]), onStatus: (s) => statuses.push(s) }));
      await flush();
    });
    assert.equal(lk.getLoadCount(), 0);
    assert.deepEqual(statuses, [{ state: "error", hasVideo: false, error: NO_STREAM_VIDEO_TRACK_ERROR }]);
    await act(async () => root.unmount());
  });

  it("keeps host camera publish mode in charge when publish={true} is also set", async () => {
    policies(LIVE);
    withWebRTC();
    const lk = makeFakeLiveKit();
    _setLiveKitLoader(lk.loader);
    const mounts: LiveVideoMountParams[] = [];
    const liveVideo: LiveVideoClient = {
      available: () => true,
      hosts: () => ["https://rooms.example"],
      async mount(p) {
        mounts.push(p);
      },
      async move() {},
      async unmount() {},
      watch: () => () => {},
    };
    const dummyClient: StrutClient = { async stepRun() { return {}; } };
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(
          StrutProvider,
          { client: dummyClient, liveVideo },
          createElement(LiveVideo, { url: "wss://rooms.example", token: "tok", publish: true, stream: makeFakeStream([makeFakeTrack("t1")]) }),
        ),
      );
      await flush();
    });
    assert.equal(mounts.length, 1, "host camera bridge is mounted");
    assert.equal(lk.getLoadCount(), 0, "in-page stream publisher does not run when publish is true");
    await act(async () => root.unmount());
  });
});
