/** `useLiveVideo` and `<LiveVideo />`: a LiveKit room's live video.
 *  - Subscribe-only (`publish` omitted/false and `stream` omitted): joined by
 *    the page itself with `livekit-client` and drawn in its own `<video>`. An
 *    app's document may connect to nothing (`connect-src data: blob:`) —
 *    except, when its `app.yaml` lists `live-video` in `permissions:`, the
 *    hosts it declares under `csp.resourceDomains` (src/apps/build.ts
 *    `cspFor`). `livekit-client` is loaded on the first `<LiveVideo />` that
 *    joins a room: an app that draws none does not carry it.
 *  - Stream publishing (`stream` provided, `publish` omitted/false): joined
 *    directly by the page itself with `livekit-client` (same `live-video`
 *    permission and `csp.resourceDomains` allowlist) to publish an in-page
 *    `MediaStream` (e.g. `canvas.captureStream()`) without invoking host
 *    `getUserMedia`.
 *  - Host camera publishing (`publish: true`): the HOST captures the device's
 *    camera via `getUserMedia`, publishes the video track to the LiveKit room,
 *    and draws the local camera preview over the spot the page reserved
 *    (./live-video). Gated by both `camera` and `live-video` in `permissions:`
 *    and a declared room server in `csp.resourceDomains`. */
import { createElement, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { declaredUrl } from "./declared-hosts.js";
import { useStrutLiveVideo } from "./provider.js";
import { NO_LIVE_VIDEO_PUBLISH_ERROR } from "./live-video/client.js";
import {
  LIVE_VIDEO_URL_MAX,
  liveVideoUrlOf,
  type LiveVideoFacing,
  type LiveVideoFit,
  type LiveVideoRect,
  type LiveVideoState,
} from "./live-video/protocol.js";

export { LIVE_VIDEO_URL_MAX, type LiveVideoFacing, type LiveVideoFit, type LiveVideoState };

/** Where the room is: connecting, a video showing and its size, an error. */
export interface LiveVideoStatus {
  state: LiveVideoState;
  /** A video is showing now. */
  hasVideo: boolean;
  /** The video's own size, once it has one. */
  width?: number;
  height?: number;
  /** Why it is `error` (a refused token, an unreachable server, an undeclared host, camera denied). */
  error?: string;
}

const CSP_META = 'meta[http-equiv="Content-Security-Policy" i]';

/** The `https://` hosts every Content-Security-Policy the document carries
 *  lets it connect to — what the build wrote for a `live-video` app, under
 *  any stricter policy a host put first (a stranger's page has none) — or
 *  null when it carries no policy at all (nothing stops a connection). */
export function connectHostsOf(doc: Pick<Document, "querySelectorAll"> | undefined): string[] | null {
  const policies = doc ? [...doc.querySelectorAll(CSP_META)].map((m) => m.getAttribute("content") ?? "") : [];
  if (!policies.length) return null;
  let hosts: string[] | null = null;
  for (const policy of policies) {
    const directive = policy.split(";").map((d) => d.trim().split(/\s+/)).find((d) => d[0]?.toLowerCase() === "connect-src");
    const list = (directive ?? []).slice(1).filter((s) => s.startsWith("https://"));
    hosts = hosts === null ? list : hosts.filter((h) => list.includes(h));
  }
  return hosts ?? [];
}

const webrtc = () => typeof RTCPeerConnection === "function";
const hostsHere = () => connectHostsOf(typeof document === "undefined" ? undefined : document);

/** Why a room's URL is refused, in the words a page's author acts on. */
export const LIVE_VIDEO_URL_ERROR =
  "the room's server is a wss:// URL with no credentials, under a host app.yaml declares in csp.resourceDomains (and live-video in permissions:)";

/** Whether the page can join a room at all: the browser has WebRTC and the
 *  document may connect to a host (its app declares `live-video`). */
export function liveVideoAvailable(): boolean {
  const hosts = hostsHere();
  return webrtc() && (hosts === null || hosts.length > 0);
}

/** Whether the page may join a room on `url`: `wss:`, no credentials, under a host it may connect to. */
export function liveVideoUrlAllowed(url: unknown): boolean {
  const hosts = hostsHere();
  if (hosts === null) return typeof url === "string" && url.startsWith("wss://") && url.length <= LIVE_VIDEO_URL_MAX;
  return declaredUrl(url, hosts, "wss:", LIVE_VIDEO_URL_MAX);
}

export interface UseLiveVideo {
  /** The page can join a live video room (its app declares `live-video`, the browser has WebRTC). */
  available: boolean;
  /** The host can publish the device's camera to a live video room (`camera` and `live-video` in `permissions:`). */
  canPublish: boolean;
}

export function useLiveVideo(): UseLiveVideo {
  return { available: liveVideoAvailable(), canPublish: useStrutLiveVideo().available() };
}

export interface LiveVideoProps {
  /** The room's server, `wss://…`, as the app's workflow handed it over with
   *  the token: under a host app.yaml declares in `csp.resourceDomains`. */
  url: string;
  /** A token for the room, minted by the app's workflow (subscribe-only by default, or with publish grant when `publish` is true or `stream` is given). */
  token: string;
  /** When `true`, the host captures the local camera and publishes it to the
   *  room while drawing the local preview over this box. Default `false` (subscribe-only). */
  publish?: boolean;
  /** An in-page `MediaStream` (e.g. `canvas.captureStream(15)`) to publish
   *  directly from the page via `livekit-client`, without host camera capture.
   *  Ignored when `publish` is `true`. Pass `null` while waiting for the stream. */
  stream?: MediaStream | null;
  /** Which camera to publish: `"environment"` (rear, default when publishing) or `"user"` (front). */
  facing?: LiveVideoFacing;
  /** `cover` (the default) crops the video to fill the box; `contain` shows it whole. */
  fit?: LiveVideoFit;
  className?: string;
  /** The box's own style: give it a size (the video takes the box). */
  style?: CSSProperties;
  /** Shown in the box while no video is (connecting, waiting for one, an error). */
  placeholder?: ReactNode;
  /** Each status: connecting, a video showing, its size, an error. */
  onStatus?: (status: LiveVideoStatus) => void;
  /** Drawn over the video (a label, controls): the box is `position: relative`. */
  children?: ReactNode;
}

/** Mobile-friendly LiveKit encoding for in-page stream publishing (e.g. a
 *  canvas capture): single layer, capped bitrate and framerate. */
export const LIVE_VIDEO_STREAM_ENCODING = {
  maxBitrate: 800_000,
  maxFramerate: 20,
} as const;

/** LiveKit `publishTrack` options for in-page stream publishing: no simulcast,
 *  mobile-friendly bitrate and framerate cap. */
export function streamPublishOptions(): { simulcast: false; videoEncoding: { maxBitrate: number; maxFramerate: number } } {
  return {
    simulcast: false,
    videoEncoding: { ...LIVE_VIDEO_STREAM_ENCODING },
  };
}

/** Error reported when a non-null `stream` contains no video track. */
export const NO_STREAM_VIDEO_TRACK_ERROR = "media stream has no video track";

/** LiveKit's `ConnectionState` (its string values) as the page hears it. */
export function stateOfConnection(state: string): LiveVideoState {
  if (state === "connected") return "connected";
  if (state === "connecting") return "connecting";
  if (state === "reconnecting" || state === "signalReconnecting") return "reconnecting";
  return "disconnected";
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** True when an error is a benign WebRTC teardown race (e.g. `RTCPeerConnection`
 *  signalingState already closed while connect/publish/unpublish/disconnect was
 *  in flight). */
export function isBenignTeardownError(e: unknown): boolean {
  const msg = message(e);
  return (
    (/RTCPeerConnection/i.test(msg) && /closed/i.test(msg)) ||
    /signalingState\s+is\s+['"]?closed['"]?/i.test(msg) ||
    /Client initiated disconnect/i.test(msg)
  );
}

type LiveKitModule = typeof import("livekit-client");
type LiveKitRoom = import("livekit-client").Room;
type LiveKitLocalVideoTrack = import("livekit-client").LocalVideoTrack;

let liveKitLoader: (() => Promise<LiveKitModule>) | null = null;
const loadLiveKit = (): Promise<LiveKitModule> => (liveKitLoader ? liveKitLoader() : import("livekit-client"));

/** Test hook: override the lazy `livekit-client` dynamic import in unit tests. */
export function _setLiveKitLoader(loader: (() => Promise<LiveKitModule>) | null): void {
  liveKitLoader = loader;
}

function trackDims(track: MediaStreamTrack | null, el: HTMLVideoElement | null): { width: number; height: number } | undefined {
  if (el && el.videoWidth > 0 && el.videoHeight > 0) {
    return { width: el.videoWidth, height: el.videoHeight };
  }
  const s = typeof track?.getSettings === "function" ? track.getSettings() : undefined;
  if (typeof s?.width === "number" && s.width > 0 && typeof s?.height === "number" && s.height > 0) {
    return { width: s.width, height: s.height };
  }
  return undefined;
}

const sameRect = (a: LiveVideoRect | null, b: LiveVideoRect) =>
  !!a && Math.abs(a.left - b.left) < 0.5 && Math.abs(a.top - b.top) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;

function rectOf(el: Element): LiveVideoRect {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

const rectShown = (r: LiveVideoRect) => r.width > 0 && r.height > 0;

/**
 * A room's live video in a box the page lays out.
 * - Subscribe mode (`publish` omitted/false and `stream` omitted): joins the
 *   room in the page while mounted, and again when `url` or `token` changes;
 *   shows the first video track anyone publishes. Video only: the room's audio
 *   is not played.
 * - Stream publish mode (`stream` provided and `publish` omitted/false): joins
 *   the room in the page and publishes the stream's first video track without
 *   invoking host `getUserMedia`, replacing the track in place if `stream`
 *   changes.
 * - Host camera publish mode (`publish: true`): asks the host to capture the
 *   device's camera (`facing`, default `"environment"`), publish it to the
 *   room, and draw the local camera preview lined up with this box.
 */
export function LiveVideo({ url, token, publish = false, stream, facing = "environment", fit = "cover", className, style, placeholder, onStatus, children }: LiveVideoProps) {
  const client = useStrutLiveVideo();
  const id = `lv${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const box = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const fitRef = useRef(fit);
  fitRef.current = fit;
  const facingRef = useRef(facing);
  facingRef.current = facing;
  const mountedRef = useRef(false);
  const aliveRef = useRef(true);
  const [status, setStatus] = useState<LiveVideoStatus | null>(null);

  const isHostPublish = !!publish;
  const isStreamPublish = !isHostPublish && stream !== undefined;
  const isSubscribe = !isHostPublish && !isStreamPublish;
  const streamTrack = isStreamPublish && stream ? stream.getVideoTracks()[0] ?? null : null;
  const hasStreamTrack = !!streamTrack;

  const streamRoomRef = useRef<LiveKitRoom | null>(null);
  const streamConnectedRef = useRef(false);
  const streamLkRef = useRef<LiveKitModule | null>(null);
  const streamDesiredTrackRef = useRef<MediaStreamTrack | null>(null);
  const streamPublishedRef = useRef<{ mediaTrack: MediaStreamTrack; localTrack: LiveKitLocalVideoTrack } | null>(null);
  const streamErrorRef = useRef<string | null>(null);
  const streamOpRef = useRef<Promise<void>>(Promise.resolve());
  const hadStreamRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const emitStreamStatus = () => {
    if (!aliveRef.current) return;
    const err = streamErrorRef.current;
    if (err) {
      const s: LiveVideoStatus = { state: "error", hasVideo: false, error: err };
      setStatus(s);
      onStatusRef.current?.(s);
      return;
    }
    const room = streamRoomRef.current;
    const published = streamPublishedRef.current;
    const live = !!published && published.mediaTrack.readyState !== "ended";
    const dims = live ? trackDims(published.mediaTrack, video.current) : undefined;
    const s: LiveVideoStatus = {
      state: room ? stateOfConnection(room.state) : "disconnected",
      hasVideo: live,
      ...(dims ?? {}),
    };
    setStatus(s);
    onStatusRef.current?.(s);
  };

  const syncStreamTrack = (room: LiveKitRoom, lk: LiveKitModule): Promise<void> => {
    streamOpRef.current = streamOpRef.current
      .catch(() => {})
      .then(async () => {
        if (streamRoomRef.current !== room || !streamConnectedRef.current) return;
        const desired = streamDesiredTrackRef.current;
        const current = streamPublishedRef.current;
        if (current && current.mediaTrack === desired) return;
        if (current) {
          streamPublishedRef.current = null;
          try {
            await room.localParticipant.unpublishTrack(current.localTrack, false);
          } catch (e: unknown) {
            if (!isBenignTeardownError(e)) throw e;
          }
        }
        if (!desired || streamDesiredTrackRef.current !== desired) return;
        if (streamRoomRef.current !== room || !streamConnectedRef.current) return;
        const localTrack = new lk.LocalVideoTrack(desired, undefined, true);
        try {
          await room.localParticipant.publishTrack(localTrack, {
            ...streamPublishOptions(),
            source: lk.Track.Source.Camera,
          });
        } catch (e: unknown) {
          if (isBenignTeardownError(e)) return;
          throw e;
        }
        if (streamRoomRef.current !== room || !streamConnectedRef.current) {
          void room.localParticipant.unpublishTrack(localTrack, false).catch(() => {});
          return;
        }
        streamPublishedRef.current = { mediaTrack: desired, localTrack };
        if (streamDesiredTrackRef.current !== desired) {
          void syncStreamTrack(room, lk);
          return;
        }
        streamErrorRef.current = null;
        emitStreamStatus();
      })
      .catch((e: unknown) => {
        if (streamRoomRef.current !== room || isBenignTeardownError(e)) return;
        streamErrorRef.current = message(e);
        emitStreamStatus();
      });
    return streamOpRef.current;
  };

  // Subscribe-only mode: runs directly in the page.
  useEffect(() => {
    if (!isSubscribe) return;
    const el = video.current;
    if (!el || !url || !token) return;
    let gone = false;
    let leave = () => {};
    const send = (s: LiveVideoStatus) => {
      if (gone) return;
      setStatus(s);
      onStatusRef.current?.(s);
    };
    if (!webrtc()) {
      send({ state: "error", hasVideo: false, error: "this browser has no WebRTC" });
      return;
    }
    if (!liveVideoUrlAllowed(url)) {
      send({ state: "error", hasVideo: false, error: LIVE_VIDEO_URL_ERROR });
      return;
    }
    send({ state: "connecting", hasVideo: false });
    void (async () => {
      const { Room, RoomEvent, Track } = await loadLiveKit();
      if (gone) return;
      const room = new Room({ adaptiveStream: true, dynacast: true });
      type Remote = import("livekit-client").RemoteTrack;
      let shown: Remote | null = null;
      const now = (): LiveVideoStatus => ({
        state: stateOfConnection(room.state),
        hasVideo: !!shown,
        ...(shown && el.videoWidth ? { width: el.videoWidth, height: el.videoHeight } : {}),
      });
      const show = (track: Remote) => {
        if (track.kind !== Track.Kind.Video || track === shown) return;
        shown?.detach(el);
        shown = track;
        track.attach(el);
        send(now());
      };
      const drop = (track: Remote) => {
        if (track !== shown) return;
        track.detach(el);
        shown = null;
        send(now());
      };
      const sized = () => send(now());
      el.addEventListener("resize", sized);
      room
        .on(RoomEvent.TrackSubscribed, show)
        .on(RoomEvent.TrackUnsubscribed, drop)
        .on(RoomEvent.ConnectionStateChanged, () => send(now()));
      leave = () => {
        el.removeEventListener("resize", sized);
        shown?.detach(el);
        void room.disconnect().catch(() => {});
      };
      await room.connect(url, token, { autoSubscribe: true });
      if (gone) {
        void room.disconnect().catch(() => {});
        return;
      }
      // A track already published was subscribed before the listener could hear it.
      for (const p of room.remoteParticipants.values()) {
        for (const pub of p.videoTrackPublications.values()) if (pub.track) show(pub.track);
      }
      send(now());
    })().catch((e: unknown) => {
      if (gone || isBenignTeardownError(e)) return;
      send({ state: "error", hasVideo: false, error: message(e) });
    });
    return () => {
      gone = true;
      leave();
    };
  }, [url, token, isSubscribe]);

  // Stream publish mode (room lifecycle): reconnects only when url, token, or
  // presence of a publishable stream changes — replacing `stream` swaps tracks
  // in place without disconnecting the room.
  useEffect(() => {
    if (!isStreamPublish || !hasStreamTrack) return;
    const el = video.current;
    if (!el || !url || !token) return;
    let gone = false;
    let room: LiveKitRoom | null = null;
    streamErrorRef.current = null;
    streamConnectedRef.current = false;
    if (!webrtc()) {
      streamErrorRef.current = "this browser has no WebRTC";
      emitStreamStatus();
      return;
    }
    if (!liveVideoUrlAllowed(url)) {
      streamErrorRef.current = LIVE_VIDEO_URL_ERROR;
      emitStreamStatus();
      return;
    }
    hadStreamRef.current = true;
    const connecting: LiveVideoStatus = { state: "connecting", hasVideo: false };
    setStatus(connecting);
    onStatusRef.current?.(connecting);
    void (async () => {
      const lk = streamLkRef.current ?? (await loadLiveKit());
      if (gone) return;
      streamLkRef.current = lk;
      room = new lk.Room({ adaptiveStream: false, dynacast: false });
      streamRoomRef.current = room;
      room.on(lk.RoomEvent.ConnectionStateChanged, () => {
        if (gone || !room) return;
        const connected = room.state === lk.ConnectionState.Connected;
        streamConnectedRef.current = connected;
        emitStreamStatus();
        if (connected && streamDesiredTrackRef.current && streamPublishedRef.current?.mediaTrack !== streamDesiredTrackRef.current) {
          void syncStreamTrack(room, lk);
        }
      });
      await room.connect(url, token, { autoSubscribe: false });
      if (gone) {
        void room.disconnect(false).catch(() => {});
        return;
      }
      streamConnectedRef.current = true;
      await syncStreamTrack(room, lk);
      if (gone) return;
      if (!streamPublishedRef.current && !streamErrorRef.current) emitStreamStatus();
    })().catch((e: unknown) => {
      if (gone || isBenignTeardownError(e)) return;
      streamErrorRef.current = message(e);
      emitStreamStatus();
    });
    return () => {
      gone = true;
      const wasConnected = streamConnectedRef.current;
      streamConnectedRef.current = false;
      const published = streamPublishedRef.current;
      streamPublishedRef.current = null;
      if (room && streamRoomRef.current === room) streamRoomRef.current = null;
      if (room) {
        if (published && wasConnected) {
          void room.localParticipant.unpublishTrack(published.localTrack, false).catch(() => {});
        }
        void room.disconnect(false).catch(() => {});
      }
    };
  }, [url, token, isStreamPublish, hasStreamTrack]);

  // Stream publish mode (track lifecycle): attaches local preview and swaps
  // published video tracks in place when `stream` changes.
  useEffect(() => {
    if (!isStreamPublish) {
      streamDesiredTrackRef.current = null;
      hadStreamRef.current = false;
      return;
    }
    const el = video.current;
    if (!stream) {
      streamDesiredTrackRef.current = null;
      if (el) el.srcObject = null;
      if (hadStreamRef.current || streamErrorRef.current === NO_STREAM_VIDEO_TRACK_ERROR) {
        hadStreamRef.current = false;
        streamErrorRef.current = null;
        emitStreamStatus();
      }
      return;
    }
    const mediaTrack = streamTrack;
    if (!mediaTrack) {
      streamDesiredTrackRef.current = null;
      if (el) el.srcObject = null;
      streamErrorRef.current = NO_STREAM_VIDEO_TRACK_ERROR;
      emitStreamStatus();
      return;
    }
    streamDesiredTrackRef.current = mediaTrack;
    if (streamErrorRef.current === NO_STREAM_VIDEO_TRACK_ERROR) {
      streamErrorRef.current = null;
    }
    if (el && !streamErrorRef.current) {
      el.srcObject = stream;
      const p = el.play?.();
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
    const onSized = () => {
      if (!streamErrorRef.current) emitStreamStatus();
    };
    const onEnded = () => {
      if (!streamErrorRef.current) emitStreamStatus();
    };
    el?.addEventListener("resize", onSized);
    el?.addEventListener("loadedmetadata", onSized);
    mediaTrack.addEventListener?.("ended", onEnded);

    const room = streamRoomRef.current;
    const lk = streamLkRef.current;
    if (room && streamConnectedRef.current && lk) {
      void syncStreamTrack(room, lk);
    }

    return () => {
      el?.removeEventListener("resize", onSized);
      el?.removeEventListener("loadedmetadata", onSized);
      mediaTrack.removeEventListener?.("ended", onEnded);
      if (el && el.srcObject === stream) el.srcObject = null;
      if (streamDesiredTrackRef.current === mediaTrack) streamDesiredTrackRef.current = null;
    };
  }, [stream, streamTrack, isStreamPublish]);

  // Publish mode: host captures local camera, publishes to LiveKit, and draws preview overlay.
  useEffect(() => {
    if (!isHostPublish) return;
    const el = box.current;
    if (!el || !url || !token) return;
    let gone = false;
    const send = (s: LiveVideoStatus) => {
      if (gone) return;
      setStatus(s);
      onStatusRef.current?.(s);
    };
    if (!client.available()) {
      send({ state: "error", hasVideo: false, error: NO_LIVE_VIDEO_PUBLISH_ERROR });
      return;
    }
    if (!liveVideoUrlOf(url, client.hosts())) {
      send({ state: "error", hasVideo: false, error: LIVE_VIDEO_URL_ERROR });
      return;
    }
    send({ state: "connecting", hasVideo: false });
    const unwatch = client.watch(id, ({ id: _id, ...s }) => send(s));
    let last = rectOf(el);
    let raf = 0;
    const follow = () => {
      raf = requestAnimationFrame(follow);
      const r = rectOf(el);
      if (sameRect(last, r)) return;
      last = r;
      client.move(id, r, rectShown(r)).catch(() => {});
    };
    client
      .mount({ id, url, token, rect: last, fit: fitRef.current, visible: rectShown(last), facing: facingRef.current })
      .then(() => {
        if (gone) return;
        mountedRef.current = true;
        raf = requestAnimationFrame(follow);
      })
      .catch((e: unknown) => send({ state: "error", hasVideo: false, error: message(e) }));
    return () => {
      gone = true;
      mountedRef.current = false;
      cancelAnimationFrame(raf);
      unwatch();
      client.unmount(id).catch(() => {});
    };
  }, [client, id, url, token, isHostPublish]);

  // Update facing or fit in place while publishing without reconnecting the room.
  useEffect(() => {
    if (!isHostPublish || !mountedRef.current) return;
    const el = box.current;
    if (!el || !url || !token) return;
    const r = rectOf(el);
    client
      .mount({ id, url, token, rect: r, fit, visible: rectShown(r), facing })
      .catch((e: unknown) => {
        const s: LiveVideoStatus = { state: "error", hasVideo: false, error: message(e) };
        setStatus(s);
        onStatusRef.current?.(s);
      });
  }, [client, id, url, token, isHostPublish, fit, facing]);

  const hasVideo = !!status?.hasVideo;
  return createElement(
    "div",
    { ref: box, className, "data-live-video": status?.state ?? "idle", style: { position: "relative", overflow: "hidden", ...style } },
    isHostPublish
      ? null
      : createElement("video", {
          ref: video,
          autoPlay: true,
          playsInline: true,
          muted: true,
          style: { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: fit, display: hasVideo ? "block" : "none" },
        }),
    hasVideo ? null : placeholder ?? null,
    children ?? null,
  );
}
