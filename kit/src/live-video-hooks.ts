/** `useLiveVideo` and `<LiveVideo />`: a LiveKit room's live video, joined
 *  by the page itself with livekit-client and drawn in its own `<video>`.
 *  An app's document may connect to nothing (`connect-src data: blob:`) —
 *  except, when its app.yaml lists `live-video` in `permissions:`, the hosts
 *  it declares under `csp.resourceDomains` (src/apps/build.ts `cspFor`). So
 *  the room's server is one of those, and the URL and token come from the
 *  app's own workflow. livekit-client is loaded on the first `<LiveVideo />`
 *  that joins a room: an app that draws none does not carry it. */
import { createElement, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { declaredUrl } from "./declared-hosts.js";

/** How the video fills its box: cropped to fill it, or whole inside it. */
export type LiveVideoFit = "cover" | "contain";

export type LiveVideoState = "connecting" | "connected" | "reconnecting" | "disconnected" | "error";

/** Where the room is: connecting, a video showing and its size, an error. */
export interface LiveVideoStatus {
  state: LiveVideoState;
  /** A video is showing now. */
  hasVideo: boolean;
  /** The video's own size, once it has one. */
  width?: number;
  height?: number;
  /** Why it is `error` (a refused token, an unreachable server, an undeclared host). */
  error?: string;
}

/** The longest room server URL a `<LiveVideo />` takes. */
export const LIVE_VIDEO_URL_MAX = 2048;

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
}

export function useLiveVideo(): UseLiveVideo {
  return { available: liveVideoAvailable() };
}

export interface LiveVideoProps {
  /** The room's server, `wss://…`, as the app's workflow handed it over with
   *  the token: under a host app.yaml declares in `csp.resourceDomains`. */
  url: string;
  /** A token for the room, minted by the app's workflow: subscribe-only and short-lived. */
  token: string;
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

/** LiveKit's `ConnectionState` (its string values) as the page hears it. */
export function stateOfConnection(state: string): LiveVideoState {
  if (state === "connected") return "connected";
  if (state === "connecting") return "connecting";
  if (state === "reconnecting" || state === "signalReconnecting") return "reconnecting";
  return "disconnected";
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * A room's live video in a box the page lays out. Joins the room while it is
 * mounted, and again when `url` or `token` changes; shows the first video
 * track anyone publishes. Video only: the room's audio is not played. Where
 * the page cannot join (`useLiveVideo().available` false) the box shows its
 * placeholder and reports an error.
 */
export function LiveVideo({ url, token, fit = "cover", className, style, placeholder, onStatus, children }: LiveVideoProps) {
  const video = useRef<HTMLVideoElement>(null);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const [status, setStatus] = useState<LiveVideoStatus | null>(null);

  useEffect(() => {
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
      const { Room, RoomEvent, Track } = await import("livekit-client");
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
        void room.disconnect();
      };
      await room.connect(url, token, { autoSubscribe: true });
      // A track already published was subscribed before the listener could hear it.
      for (const p of room.remoteParticipants.values()) {
        for (const pub of p.videoTrackPublications.values()) if (pub.track) show(pub.track);
      }
      send(now());
    })().catch((e: unknown) => send({ state: "error", hasVideo: false, error: message(e) }));
    return () => {
      gone = true;
      leave();
    };
  }, [url, token]);

  const hasVideo = !!status?.hasVideo;
  return createElement(
    "div",
    { className, "data-live-video": status?.state ?? "idle", style: { position: "relative", overflow: "hidden", ...style } },
    createElement("video", {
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
