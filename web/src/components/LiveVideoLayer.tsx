// The live video strut draws over an app's frame (@strut/kit/live-video,
// docs/web.md "Live video"): one <video> per spot the page reserved, placed
// where the page says the spot is, under nothing the page can reach — the
// frame never gets the stream, only each spot's status. livekit-client is
// loaded here, on the first spot a page mounts: never in the main bundle.
import { useEffect, useRef } from "preact/hooks";
import type { LiveVideoSpot, LiveVideoStatus } from "@strut/kit/live-video";
import { roomKey, spotDrawn, stateOfConnection, type LiveVideoSpots } from "../live-video";

type Report = (status: LiveVideoStatus) => void;

/** One spot: joins its room while it is mounted, and again when its server
 *  or token changes; a move only moves the box. */
function Spot({ spot, onStatus }: { spot: LiveVideoSpot; onStatus: Report }) {
  const video = useRef<HTMLVideoElement>(null);
  const report = useRef(onStatus);
  report.current = onStatus;
  const key = roomKey(spot);

  useEffect(() => {
    const el = video.current;
    if (!el) return;
    let gone = false;
    let leave = () => {};
    const send = (s: Omit<LiveVideoStatus, "id">) => {
      if (!gone) report.current({ id: spot.id, ...s });
    };
    send({ state: "connecting", hasVideo: false });
    void (async () => {
      const { Room, RoomEvent, Track } = await import("livekit-client");
      if (gone) return;
      const room = new Room({ adaptiveStream: true, dynacast: true });
      type Remote = import("livekit-client").RemoteTrack;
      let shown: Remote | null = null;
      const status = (): Omit<LiveVideoStatus, "id"> => ({
        state: stateOfConnection(room.state),
        hasVideo: !!shown,
        ...(shown && el.videoWidth ? { width: el.videoWidth, height: el.videoHeight } : {}),
      });
      const show = (track: Remote) => {
        if (track.kind !== Track.Kind.Video || track === shown) return;
        shown?.detach(el);
        shown = track;
        track.attach(el);
        send(status());
      };
      const drop = (track: Remote) => {
        if (track !== shown) return;
        track.detach(el);
        shown = null;
        send(status());
      };
      const sized = () => send(status());
      el.addEventListener("resize", sized);
      room
        .on(RoomEvent.TrackSubscribed, show)
        .on(RoomEvent.TrackUnsubscribed, drop)
        .on(RoomEvent.ConnectionStateChanged, () => send(status()));
      leave = () => {
        el.removeEventListener("resize", sized);
        shown?.detach(el);
        void room.disconnect();
      };
      try {
        await room.connect(spot.url, spot.token, { autoSubscribe: true });
        // A track already published was subscribed before the listener could hear it.
        for (const p of room.remoteParticipants.values()) {
          for (const pub of p.videoTrackPublications.values()) if (pub.track) show(pub.track);
        }
        send(status());
      } catch (e) {
        send({ state: "error", hasVideo: false, error: e instanceof Error ? e.message : String(e) });
      }
    })().catch((e: unknown) => send({ state: "error", hasVideo: false, error: e instanceof Error ? e.message : String(e) }));
    return () => {
      gone = true;
      leave();
    };
  }, [spot.id, key]);

  const { rect } = spot;
  return (
    <div
      class="app-live-video"
      data-live-video={spot.id}
      style={{ left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`, display: spotDrawn(spot) ? "block" : "none" }}
    >
      <video ref={video} autoPlay playsInline muted style={{ objectFit: spot.fit }} />
    </div>
  );
}

/** Every spot of one page, over its frame. Clicks go through to the page. */
export function LiveVideoLayer({ spots, onStatus }: { spots: LiveVideoSpots; onStatus: Report }) {
  const list = Object.values(spots);
  if (!list.length) return null;
  return (
    <div class="app-live-video-layer">
      {list.map((spot) => (
        <Spot key={spot.id} spot={spot} onStatus={onStatus} />
      ))}
    </div>
  );
}
