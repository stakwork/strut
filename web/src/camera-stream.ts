// ── The host's camera stream, held across photos ───────────────────────────
//
// Each photo an app asks for opens strut's camera sheet
// (components/CameraSheet.tsx), and a book scanned one page at a time opens
// it once a page. Calling `getUserMedia` for each, and stopping the tracks as
// each closed, is what made the person grant the camera again and again:
// Safari (iOS and macOS) asks again once a page's capture has stopped, and a
// browser's one-time grant ("Allow this time") lasts only while the camera is
// in use. So the stream is HELD: a sheet that closes only disables its
// tracks (the camera's light goes off, no frame is read), the next sheet with
// the same constraints enables them again with no new request, and the
// tracks stop for good after `idleMs` with no sheet, when the page is hidden
// or left, or when another facing or size is asked for. Pure over its
// `getUserMedia` and timers: tested by ./camera-stream.test.ts.

/** What a held stream needs of a track. */
export type HeldTrack = { enabled: boolean; readonly readyState: string; stop(): void };
/** What a held stream needs of a stream. */
export type HeldStream = { getTracks(): HeldTrack[] };

/** One sheet's use of the stream: release it exactly once when the sheet closes. */
export type CameraHold<S> = { stream: Promise<S>; release(): void };

export type CameraHolder<S> = {
  /** The stream for `key` (the constraints it stands for): the held one when it is still live, else a new one. */
  hold(key: string, constraints: MediaStreamConstraints): CameraHold<S>;
  /** Stop the tracks now, unless a sheet holds them (`force`: even then). */
  stop(force?: boolean): void;
};

/** How long the camera stays held with no sheet open: long enough for the next page of a book. */
export const CAMERA_IDLE_MS = 2 * 60_000;

export function createCameraHolder<S extends HeldStream>(deps: {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<S>;
  idleMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}): CameraHolder<S> {
  const idleMs = deps.idleMs ?? CAMERA_IDLE_MS;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));

  let key: string | undefined;
  let stream: Promise<S> | undefined;
  let got: S | undefined;
  let timer: unknown;
  const holds = new Set<object>();

  const live = (s: S) => s.getTracks().some((t) => t.readyState === "live");
  const cancelTimer = () => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };
  const stopAll = () => {
    cancelTimer();
    got?.getTracks().forEach((t) => t.stop());
    key = stream = got = undefined;
  };
  // Enabled while a sheet holds it; with none, disabled and stopped after idleMs.
  const settle = () => {
    if (!got) return;
    const on = holds.size > 0;
    got.getTracks().forEach((t) => (t.enabled = on));
    cancelTimer();
    if (!on) timer = setTimer(stopAll, idleMs);
  };

  return {
    hold(want, constraints) {
      cancelTimer();
      if (key !== want || (got && !live(got))) {
        stopAll();
        key = want;
        const asked = deps.getUserMedia(constraints);
        stream = asked;
        asked.then(
          (s) => {
            if (stream !== asked) return s.getTracks().forEach((t) => t.stop());
            got = s;
            settle();
          },
          () => {
            if (stream === asked) key = stream = undefined;
          },
        );
      }
      const token = {};
      holds.add(token);
      const mine = stream!;
      return {
        stream: mine.then((s) => {
          if (got === s) settle();
          return s;
        }),
        release() {
          if (!holds.delete(token)) return;
          settle();
        },
      };
    },
    stop(force) {
      if (force) holds.clear();
      if (holds.size === 0) stopAll();
    },
  };
}

let shared: CameraHolder<MediaStream> | undefined;

/** This page's holder, over the browser's camera; stopped when the page is hidden or left. */
export function sharedCamera(): CameraHolder<MediaStream> | undefined {
  if (shared) return shared;
  const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  if (!media?.getUserMedia) return undefined;
  const holder = createCameraHolder({
    getUserMedia: (c) =>
      acquireCameraStream(c, {
        getUserMedia: (next) => media.getUserMedia(next),
        enumerateDevices: media.enumerateDevices ? () => media.enumerateDevices() : undefined,
      }),
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) holder.stop();
  });
  addEventListener("pagehide", () => holder.stop(true));
  return (shared = holder);
}
