import type { CameraActionResult, CameraPhoto } from "@strut/kit/camera";

// ── Camera stream session ──────────────────────────────────────────────────
//
// Keeps a live MediaStream warm across consecutive `strut/camera/capture`
// calls (such as scanning book pages one after another) so the host only asks
// for camera permission once per session instead of tearing down and calling
// `getUserMedia()` on every shot.
//
// After a photo resolves, the stream stays alive for a short grace period
// (`CAMERA_GRACE_MS`). A follow-up capture with the same `facing` mode reuses
// the live stream without re-acquiring hardware or resetting autofocus. A
// different `facing` stops the old stream and acquires the new one. Cancel, an
// action tap, `visibilitychange` → hidden, expiry of the grace timer, or
// session disposal stops all tracks immediately.

export const CAMERA_GRACE_MS = 2000;

export type CameraFacing = "environment" | "user";

export interface CameraTrack {
  readonly readyState?: string;
  stop(): void;
}

export interface CameraStream {
  getTracks(): CameraTrack[];
}

export interface VisibilitySource {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface CameraSessionOptions<S extends CameraStream = MediaStream> {
  /** Acquires a camera stream; defaults to `navigator.mediaDevices.getUserMedia`. */
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<S>;
  /** Error message when camera access is unavailable. */
  noCameraMessage?: string;
  /** How long to keep the stream alive after a photo resolves, in ms. */
  graceMs?: number;
  /** Page visibility source; defaults to `document` when present, `null` to disable. */
  visibility?: VisibilitySource | null;
  /** Called whenever the session stops (cancel, action, grace timeout, hidden, dispose). */
  onClose?: () => void;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface CameraSession<S extends CameraStream = MediaStream> {
  /** The active stream if it matches `facing` and still has a live track. */
  liveStream(facing: CameraFacing): S | null;
  /** Cancels any pending grace-period shutdown. */
  cancelRelease(): void;
  /** Reuses a live stream for `facing`, or stops the old one and calls `getUserMedia`. */
  acquire(facing: CameraFacing, maxSide: number): Promise<S | null>;
  /** Handles a capture result: starts the grace timer for a photo, stops immediately otherwise. */
  finish(result: CameraPhoto | CameraActionResult | null): void;
  /** Stops all tracks immediately and clears any grace timer. */
  stop(): void;
  /** Stops all tracks and detaches listeners. */
  dispose(): void;
}

/**
 * What the viewfinder asks the camera for: no more than a shot can use. The
 * shot is drawn at most `maxSide` on its longest side, so a stream bigger than
 * that is decoded, composited and scaled for nothing — and on Android, where
 * the web view is far slower at it than iOS, it is what makes the live picture
 * stutter. Capped at 1920, the most a viewfinder needs; 30 fps likewise.
 */
export function streamSize(maxSide: number): { width: { ideal: number }; height: { ideal: number } } {
  const side = Math.max(640, Math.min(1920, Math.round(maxSide)));
  return { width: { ideal: side }, height: { ideal: side } };
}

/** True when a capture completed with a photo (as opposed to Cancel or an action tap). */
export function isPhotoResult(result: CameraPhoto | CameraActionResult | null): result is CameraPhoto {
  return result !== null && !("action" in result);
}

function isStreamLive(stream: CameraStream): boolean {
  const tracks = stream.getTracks();
  return tracks.length > 0 && tracks.some((t) => t.readyState !== "ended");
}

function stopTracks(stream: CameraStream): void {
  for (const t of stream.getTracks()) t.stop();
}

function defaultGetUserMedia(): ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | undefined {
  const devices = globalThis.navigator?.mediaDevices;
  return devices?.getUserMedia ? (constraints) => devices.getUserMedia(constraints) : undefined;
}

function defaultVisibility(): VisibilitySource | null {
  return typeof document !== "undefined" ? document : null;
}

export function createCameraSession<S extends CameraStream = MediaStream>(opts: CameraSessionOptions<S> = {}): CameraSession<S> {
  const graceMs = opts.graceMs ?? CAMERA_GRACE_MS;
  const noCameraMessage = opts.noCameraMessage ?? "Camera is not available";
  const schedule = opts.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelSchedule = opts.clearTimeout ?? ((id) => clearTimeout(id));
  const visibility = opts.visibility === undefined ? defaultVisibility() : opts.visibility;

  let stream: S | null = null;
  let activeFacing: CameraFacing | null = null;
  let pending: { facing: CameraFacing; gen: number; promise: Promise<S | null> } | null = null;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let gen = 0;
  let disposed = false;

  const cancelRelease = () => {
    if (releaseTimer !== undefined) {
      cancelSchedule(releaseTimer);
      releaseTimer = undefined;
    }
  };

  const stopInternal = (notify: boolean) => {
    cancelRelease();
    gen += 1;
    pending = null;
    if (stream) {
      const s = stream;
      stream = null;
      activeFacing = null;
      stopTracks(s);
    } else {
      activeFacing = null;
    }
    if (notify) opts.onClose?.();
  };

  const liveStream = (facing: CameraFacing): S | null => {
    if (!stream || activeFacing !== facing) return null;
    if (!isStreamLive(stream)) {
      stopTracks(stream);
      stream = null;
      activeFacing = null;
      return null;
    }
    return stream;
  };

  const acquire = (facing: CameraFacing, maxSide: number): Promise<S | null> => {
    cancelRelease();
    if (disposed) return Promise.resolve(null);
    const existing = liveStream(facing);
    if (existing) return Promise.resolve(existing);
    if (pending && pending.facing === facing) return pending.promise;

    // Switching facing or acquiring after a dead stream: tear down the old one
    // without closing the sheet.
    stopInternal(false);

    const getUserMedia = opts.getUserMedia ?? (defaultGetUserMedia() as ((c: MediaStreamConstraints) => Promise<S>) | undefined);
    if (!getUserMedia) return Promise.reject(new Error(noCameraMessage));

    const myGen = gen;
    const constraints: MediaStreamConstraints = {
      video: { facingMode: facing, ...streamSize(maxSide), frameRate: { ideal: 30, max: 30 } },
      audio: false,
    };
    const promise = getUserMedia(constraints).then(
      (s) => {
        if (pending?.gen === myGen) pending = null;
        if (disposed || gen !== myGen) {
          stopTracks(s);
          return null;
        }
        stream = s;
        activeFacing = facing;
        return s;
      },
      (err: unknown) => {
        if (pending?.gen === myGen) pending = null;
        throw err;
      },
    );
    pending = { facing, gen: myGen, promise };
    return promise;
  };

  const releaseLater = () => {
    cancelRelease();
    if (disposed || (!stream && !pending)) {
      stopInternal(true);
      return;
    }
    releaseTimer = schedule(() => {
      releaseTimer = undefined;
      stopInternal(true);
    }, graceMs);
  };

  const finish = (result: CameraPhoto | CameraActionResult | null) => {
    if (isPhotoResult(result)) releaseLater();
    else stopInternal(true);
  };

  const stop = () => stopInternal(true);

  const onVisibilityChange = () => {
    if (visibility?.visibilityState === "hidden") stopInternal(true);
  };
  visibility?.addEventListener("visibilitychange", onVisibilityChange);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    visibility?.removeEventListener("visibilitychange", onVisibilityChange);
    stopInternal(true);
  };

  return { liveStream, cancelRelease, acquire, finish, stop, dispose };
}
