// Host-side live video camera publishing (@strut/kit/live-video): one <video>
// preview per publishing spot the page reserved, placed where the page says
// the spot is, while capturing the device camera via `getUserMedia` in the
// host frame and publishing the video track to LiveKit. `livekit-client` is
// loaded here, on the first publishing spot a page mounts: never in the main
// bundle.
import { useEffect, useRef, useState } from "preact/hooks";
import type { LiveVideoSpot, LiveVideoSpotStatus } from "@strut/kit/live-video";
import type { LocalVideoTrack, Room } from "livekit-client";
import { sharedCamera } from "../camera-stream";
import { cameraConstraints, publishTrackOptions, roomKey, spotDrawn, stateOfConnection, type LiveVideoSpots } from "../live-video";

type Report = (status: LiveVideoSpotStatus) => void;
type LiveKitModule = typeof import("livekit-client");

const errMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One publishing spot: connects to the LiveKit room (reconnecting only when
 *  `url` or `token` changes) and captures/publishes the local camera (switching
 *  tracks in place when `facing` changes without reconnecting the room). */
function Spot({ spot, onStatus }: { spot: LiveVideoSpot; onStatus: Report }) {
  const video = useRef<HTMLVideoElement>(null);
  const report = useRef(onStatus);
  report.current = onStatus;
  const [hasVideo, setHasVideo] = useState(false);

  const roomRef = useRef<Room | null>(null);
  const roomConnectedRef = useRef(false);
  const trackRef = useRef<LocalVideoTrack | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const publishedRef = useRef<LocalVideoTrack | null>(null);
  const errorRef = useRef<string | null>(null);
  const lkRef = useRef<LiveKitModule | null>(null);

  const emitStatus = () => {
    const err = errorRef.current;
    if (err) {
      setHasVideo(false);
      report.current({ id: spot.id, state: "error", hasVideo: false, error: err });
      return;
    }
    const el = video.current;
    const live = !!trackRef.current && !!streamRef.current;
    setHasVideo(live);
    const room = roomRef.current;
    report.current({
      id: spot.id,
      state: room ? stateOfConnection(room.state) : "connecting",
      hasVideo: live,
      ...(live && el?.videoWidth ? { width: el.videoWidth, height: el.videoHeight } : {}),
    });
  };

  const publishActive = async (room: Room, track: LocalVideoTrack, lk: LiveKitModule) => {
    if (publishedRef.current === track) return;
    if (publishedRef.current) {
      const prev = publishedRef.current;
      publishedRef.current = null;
      await room.localParticipant.unpublishTrack(prev, false).catch(() => {});
    }
    await room.localParticipant.publishTrack(track, {
      ...publishTrackOptions(),
      source: lk.Track.Source.Camera,
    });
    publishedRef.current = track;
  };

  // Report dimensions once the camera preview has a video frame.
  useEffect(() => {
    const el = video.current;
    if (!el) return;
    const sized = () => emitStatus();
    el.addEventListener("resize", sized);
    el.addEventListener("loadedmetadata", sized);
    return () => {
      el.removeEventListener("resize", sized);
      el.removeEventListener("loadedmetadata", sized);
    };
  }, [spot.id]);

  // LiveKit room connection lifecycle: reconnect only when url or token changes.
  const key = roomKey(spot);
  useEffect(() => {
    let gone = false;
    let room: Room | null = null;
    errorRef.current = null;
    roomConnectedRef.current = false;
    emitStatus();

    void (async () => {
      const lk = lkRef.current ?? (await import("livekit-client"));
      if (gone) return;
      lkRef.current = lk;
      room = new lk.Room({ adaptiveStream: false, dynacast: false });
      roomRef.current = room;
      room.on(lk.RoomEvent.ConnectionStateChanged, () => {
        if (gone || !room) return;
        roomConnectedRef.current = room.state === lk.ConnectionState.Connected;
        emitStatus();
      });
      await room.connect(spot.url, spot.token, { autoSubscribe: false });
      if (gone) {
        void room.disconnect();
        return;
      }
      roomConnectedRef.current = true;
      if (trackRef.current && publishedRef.current !== trackRef.current) {
        await publishActive(room, trackRef.current, lk);
        if (gone) return;
      }
      emitStatus();
    })().catch((e: unknown) => {
      if (gone) return;
      errorRef.current = errMessage(e);
      emitStatus();
    });

    return () => {
      gone = true;
      roomConnectedRef.current = false;
      if (room && roomRef.current === room) roomRef.current = null;
      publishedRef.current = null;
      if (room) void room.disconnect();
    };
  }, [spot.id, key]);

  // Camera capture lifecycle: switch tracks cleanly when `facing` changes without reconnecting.
  useEffect(() => {
    let gone = false;
    let stream: MediaStream | null = null;
    let localTrack: LocalVideoTrack | null = null;
    const el = video.current;

    void (async () => {
      const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
      if (!media?.getUserMedia) {
        throw new Error("camera is not available in this browser");
      }
      // Release any idle CameraSheet hold so iOS Safari does not conflict.
      sharedCamera()?.stop();
      const [acquired, lk] = await Promise.all([
        media.getUserMedia(cameraConstraints(spot.facing)),
        lkRef.current ? Promise.resolve(lkRef.current) : import("livekit-client"),
      ]);
      if (gone) {
        acquired.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = acquired;
      lkRef.current = lk;
      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack) {
        stream.getTracks().forEach((t) => t.stop());
        stream = null;
        throw new Error("camera returned no video track");
      }
      localTrack = new lk.LocalVideoTrack(videoTrack, undefined, false);
      streamRef.current = stream;
      trackRef.current = localTrack;
      errorRef.current = null;

      if (el) {
        el.srcObject = stream;
        void el.play().catch(() => {});
      }

      const room = roomRef.current;
      if (room && roomConnectedRef.current) {
        await publishActive(room, localTrack, lk);
        if (gone) return;
      }
      emitStatus();
    })().catch((e: unknown) => {
      if (gone) return;
      errorRef.current = errMessage(e);
      emitStatus();
    });

    return () => {
      gone = true;
      const room = roomRef.current;
      if (localTrack && room && roomConnectedRef.current && publishedRef.current === localTrack) {
        publishedRef.current = null;
        void room.localParticipant.unpublishTrack(localTrack, false).catch(() => {});
      }
      if (localTrack && trackRef.current === localTrack) trackRef.current = null;
      if (stream && streamRef.current === stream) streamRef.current = null;
      localTrack?.stop();
      stream?.getTracks().forEach((t) => t.stop());
      if (el && stream && el.srcObject === stream) el.srcObject = null;
    };
  }, [spot.id, spot.facing]);

  const { rect } = spot;
  return (
    <div
      class="app-live-video"
      data-live-video={spot.id}
      style={{
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        display: spotDrawn(spot) ? "block" : "none",
      }}
    >
      <video
        ref={video}
        autoPlay
        playsInline
        muted
        style={{ objectFit: spot.fit, display: hasVideo ? "block" : "none" }}
      />
    </div>
  );
}

/** Every publishing spot of one page, over its frame. Clicks go through to the page. */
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
