import { createElement, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useStrutLiveVideo } from "./provider.js";
import type { LiveVideoFit, LiveVideoRect, LiveVideoStatus } from "./live-video/protocol.js";

export interface LiveVideoProps {
  /** LiveKit room name. */
  room: string;
  /** Short-lived subscribe-only LiveKit JWT minted by the server/workflow. */
  token: string;
  /** Optional LiveKit WebSocket URL (defaults to host/server config or wss://livekit.sphinx.chat). */
  url?: string;
  /** Object-fit inside the designated viewport (default "cover"). */
  fit?: LiveVideoFit;
  /** Mute audio track (default true). */
  muted?: boolean;
  /** Optional className on the viewport container. */
  className?: string;
  /** Optional inline styles on the viewport container. */
  style?: CSSProperties;
  /** Shown inside the viewport while connecting or when no video track is active yet. */
  placeholder?: ReactNode;
  /** Called whenever the host reports a connection/track status change. */
  onStatus?: (status: LiveVideoStatus) => void;
}

const sameRect = (a: LiveVideoRect | null, b: LiveVideoRect) =>
  !!a &&
  Math.abs(a.left - b.left) < 0.5 &&
  Math.abs(a.top - b.top) < 0.5 &&
  Math.abs(a.width - b.width) < 0.5 &&
  Math.abs(a.height - b.height) < 0.5;

function measure(el: HTMLElement): LiveVideoRect {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

/**
 * Host-managed low-latency LiveKit video viewport (`@strut/kit`).
 *
 * The sandboxed app iframe never opens WebRTC/WebSocket connections directly
 * (`connect-src data: blob:` stays strict). Instead, `<LiveVideo />` reports
 * its viewport box and short-lived subscribe-only token to the Strut host,
 * which connects to LiveKit and renders the video track over this box.
 */
export function LiveVideo({
  room,
  token,
  url,
  fit = "cover",
  muted = true,
  className,
  style,
  placeholder,
  onStatus,
}: LiveVideoProps) {
  const liveVideo = useStrutLiveVideo();
  const rawId = useId();
  const id = `lv_${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const boxRef = useRef<HTMLDivElement>(null);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  const [status, setStatus] = useState<LiveVideoStatus>({
    id,
    state: liveVideo.available() ? "connecting" : "idle",
    hasVideo: false,
  });

  useEffect(() => {
    const el = boxRef.current;
    if (!el || !room || !token) return;
    if (!liveVideo.available()) {
      const next: LiveVideoStatus = { id, state: "idle", hasVideo: false, error: "host does not support live video" };
      setStatus(next);
      onStatusRef.current?.(next);
      return;
    }

    let disposed = false;
    let lastRect: LiveVideoRect | null = null;
    let raf = 0;

    const unsub = liveVideo.subscribe(id, (next) => {
      if (disposed) return;
      setStatus(next);
      onStatusRef.current?.(next);
    });

    const initial = measure(el);
    lastRect = initial;
    void liveVideo.mount({
      id,
      ...(url ? { url } : {}),
      room,
      token,
      rect: initial,
      fit,
      muted,
      visible: initial.width > 0 && initial.height > 0,
    });

    const syncRect = () => {
      if (disposed || !boxRef.current) return;
      const next = measure(boxRef.current);
      if (sameRect(lastRect, next)) return;
      lastRect = next;
      void liveVideo.updateRect(id, next, next.width > 0 && next.height > 0);
    };

    const scheduleSync = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        syncRect();
      });
    };

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
    ro?.observe(el);
    window.addEventListener("resize", scheduleSync, { passive: true });
    window.addEventListener("scroll", scheduleSync, { passive: true, capture: true });

    return () => {
      disposed = true;
      unsub();
      ro?.disconnect();
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("scroll", scheduleSync, true);
      void liveVideo.unmount(id);
    };
  }, [liveVideo, id, room, token, url, fit, muted]);

  return createElement(
    "div",
    {
      ref: boxRef,
      "data-live-video": id,
      "data-live-video-state": status.state,
      "data-live-video-active": status.hasVideo ? "true" : "false",
      className,
      style: {
        position: "relative",
        backgroundColor: "#0a0a0c",
        overflow: "hidden",
        ...style,
      },
    },
    !status.hasVideo
      ? placeholder ??
          createElement(
            "div",
            {
              style: {
                position: "absolute",
                inset: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "rgba(255,255,255,0.7)",
                fontSize: "13px",
                fontFamily: "system-ui, sans-serif",
              },
            },
            status.error
              ? `Video: ${status.error}`
              : status.state === "connecting" || status.state === "reconnecting"
                ? "Connecting to live video…"
                : "Waiting for video stream…",
          )
      : null,
  );
}
