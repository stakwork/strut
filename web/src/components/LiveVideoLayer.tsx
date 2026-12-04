import { useEffect, useRef } from "preact/hooks";
import { ConnectionState, Room, RoomEvent, Track, type RemoteTrack } from "livekit-client";
import {
  DEFAULT_LIVE_VIDEO_URL,
  type LiveVideoMountParams,
  type LiveVideoStatus,
} from "@strut/kit/live-video";

export interface LiveVideoSlot extends LiveVideoMountParams {
  visible: boolean;
}

function LiveVideoViewport({
  slot,
  onStatus,
}: {
  slot: LiveVideoSlot;
  onStatus: (status: LiveVideoStatus) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;

    let cancelled = false;
    let attachedTrack: RemoteTrack | null = null;
    const room = new Room({
      adaptiveStream: true,
      dynacast: true,
    });

    const emit = (patch: Partial<LiveVideoStatus> & { state: LiveVideoStatus["state"] }) => {
      if (cancelled) return;
      onStatusRef.current({
        id: slot.id,
        hasVideo: !!attachedTrack,
        participantCount: room.remoteParticipants.size,
        ...(videoEl.videoWidth > 0 ? { width: videoEl.videoWidth, height: videoEl.videoHeight } : {}),
        ...patch,
      });
    };

    const attach = (track: RemoteTrack) => {
      if (track.kind !== Track.Kind.Video) return;
      if (attachedTrack && attachedTrack !== track) {
        attachedTrack.detach(videoEl);
      }
      attachedTrack = track;
      track.attach(videoEl);
      videoEl.play().catch(() => {});
      emit({ state: "connected", hasVideo: true });
    };

    const detach = (track: RemoteTrack) => {
      if (attachedTrack !== track) return;
      track.detach(videoEl);
      attachedTrack = null;
      emit({ state: room.state === ConnectionState.Connected ? "connected" : "disconnected", hasVideo: false });
    };

    const onLoadedMetadata = () => {
      if (attachedTrack) emit({ state: "connected", hasVideo: true });
    };
    videoEl.addEventListener("loadedmetadata", onLoadedMetadata);
    videoEl.addEventListener("resize", onLoadedMetadata);

    room.on(RoomEvent.TrackSubscribed, (track) => attach(track));
    room.on(RoomEvent.TrackUnsubscribed, (track) => detach(track));
    room.on(RoomEvent.ParticipantConnected, () => {
      emit({ state: room.state === ConnectionState.Connected ? "connected" : "connecting" });
    });
    room.on(RoomEvent.ParticipantDisconnected, () => {
      emit({ state: room.state === ConnectionState.Connected ? "connected" : "connecting" });
    });
    room.on(RoomEvent.ConnectionStateChanged, (state) => {
      const mapped: LiveVideoStatus["state"] =
        state === ConnectionState.Connected
          ? "connected"
          : state === ConnectionState.Reconnecting
            ? "reconnecting"
            : state === ConnectionState.Connecting
              ? "connecting"
              : "disconnected";
      emit({ state: mapped });
    });

    emit({ state: "connecting", hasVideo: false });
    const targetUrl = slot.url || DEFAULT_LIVE_VIDEO_URL;

    void room
      .connect(targetUrl, slot.token, { autoSubscribe: true })
      .then(() => {
        if (cancelled) return;
        // Attach any video track already subscribed before listener ran.
        for (const p of room.remoteParticipants.values()) {
          for (const pub of p.videoTrackPublications.values()) {
            if (pub.track) {
              attach(pub.track);
              break;
            }
          }
        }
        emit({ state: "connected" });
      })
      .catch((err: unknown) => {
        emit({
          state: "error",
          hasVideo: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      cancelled = true;
      videoEl.removeEventListener("loadedmetadata", onLoadedMetadata);
      videoEl.removeEventListener("resize", onLoadedMetadata);
      if (attachedTrack) {
        attachedTrack.detach(videoEl);
        attachedTrack = null;
      }
      void room.disconnect().catch(() => {});
    };
  }, [slot.id, slot.url, slot.room, slot.token]);

  const { rect, fit = "cover", muted = true, visible } = slot;
  return (
    <div
      data-host-live-video={slot.id}
      data-host-live-video-room={slot.room}
      style={{
        position: "absolute",
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        display: visible && rect.width > 0 && rect.height > 0 ? "block" : "none",
        overflow: "hidden",
        pointerEvents: "none",
      }}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={muted}
        style={{
          width: "100%",
          height: "100%",
          objectFit: fit,
          display: "block",
          backgroundColor: "transparent",
        }}
      />
    </div>
  );
}

/**
 * Host-side overlay layer that renders LiveKit video tracks directly over
 * `<LiveVideo />` viewports declared by the sandboxed app iframe.
 */
export function LiveVideoLayer({
  slots,
  onStatus,
}: {
  slots: Record<string, LiveVideoSlot>;
  onStatus: (status: LiveVideoStatus) => void;
}) {
  const entries = Object.values(slots);
  if (entries.length === 0) return null;
  return (
    <div
      class="app-live-video-layer"
      style={{
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        overflow: "hidden",
        zIndex: 5,
      }}
    >
      {entries.map((slot) => (
        <LiveVideoViewport key={slot.id} slot={slot} onStatus={onStatus} />
      ))}
    </div>
  );
}
