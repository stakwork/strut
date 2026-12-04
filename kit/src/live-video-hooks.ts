/** `useLiveVideo` and `<LiveVideo />` (./live-video): a room's live video
 *  the HOST draws over a spot the page reserves — an app's frame can open no
 *  WebRTC of its own. */
import { createElement, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useStrutLiveVideo } from "./provider.js";
import type { LiveVideoFit, LiveVideoRect, LiveVideoStatus } from "./live-video/protocol.js";

export interface UseLiveVideo {
  /** The host draws live video for this page (its app declares `live-video`). */
  available: boolean;
}

export function useLiveVideo(): UseLiveVideo {
  return { available: useStrutLiveVideo().available() };
}

export interface LiveVideoProps {
  /** The room's server, `wss://…`, as the app's workflow handed it over with
   *  the token: under a host app.yaml declares in `csp.resourceDomains`. */
  url: string;
  /** A token for the room, minted by the app's workflow: subscribe-only and short-lived. */
  token: string;
  /** `cover` (the default) crops the video to fill the spot; `contain` shows it whole. */
  fit?: LiveVideoFit;
  className?: string;
  /** The spot's own style: give it a size (the video takes the spot's box). */
  style?: CSSProperties;
  /** Drawn in the spot while no video is (connecting, waiting for one, an error). */
  placeholder?: ReactNode;
  /** Each status the host reports: connecting, a video showing, its size, an error. */
  onStatus?: (status: LiveVideoStatus) => void;
}

const same = (a: LiveVideoRect | null, b: LiveVideoRect) =>
  !!a && Math.abs(a.left - b.left) < 0.5 && Math.abs(a.top - b.top) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;

function rectOf(el: Element): LiveVideoRect {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

/**
 * A spot the host fills with a room's live video. The page lays it out like
 * any box; the host joins the room and draws the video over the frame, lined
 * up with the box as it moves, resizes or scrolls. The video is the host's,
 * so draw nothing of the page's over the spot: it would be under the video.
 * Where the host draws none (`useLiveVideo().available` false) the spot
 * shows its placeholder. Video only: the room's audio is not played.
 */
export function LiveVideo({ url, token, fit = "cover", className, style, placeholder, onStatus }: LiveVideoProps) {
  const client = useStrutLiveVideo();
  const id = `lv${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const box = useRef<HTMLDivElement>(null);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const [status, setStatus] = useState<LiveVideoStatus | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el || !url || !token || !client.available()) return;
    let gone = false;
    const report = (s: LiveVideoStatus) => {
      if (gone) return;
      setStatus(s);
      onStatusRef.current?.(s);
    };
    const unwatch = client.watch(id, report);
    // Where the spot is, every frame: a sibling growing moves it without
    // resizing it, so neither a ResizeObserver nor a scroll event would say.
    let last = rectOf(el);
    const shown = (r: LiveVideoRect) => r.width > 0 && r.height > 0;
    let raf = 0;
    const follow = () => {
      raf = requestAnimationFrame(follow);
      const r = rectOf(el);
      if (same(last, r)) return;
      last = r;
      client.move(id, r, shown(r)).catch(() => {});
    };
    client
      .mount({ id, url, token, rect: last, fit, visible: shown(last) })
      .then(() => {
        if (!gone) raf = requestAnimationFrame(follow);
      })
      .catch((e: unknown) => report({ id, state: "error", hasVideo: false, error: e instanceof Error ? e.message : String(e) }));
    return () => {
      gone = true;
      cancelAnimationFrame(raf);
      unwatch();
      client.unmount(id).catch(() => {});
    };
  }, [client, id, url, token, fit]);

  return createElement(
    "div",
    {
      ref: box,
      className,
      "data-live-video": status?.state ?? "idle",
      style: { position: "relative", overflow: "hidden", ...style },
    },
    status?.hasVideo ? null : placeholder ?? null,
  );
}
