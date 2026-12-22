// ── Rear camera lens selection & zoom normalization ────────────────────────
//
// Multi-lens phones (especially iPhones in Safari / WKWebView) can default to
// the 0.5x ultra-wide rear lens when asked for `facingMode: "environment"` —
// either by picking the discrete "Back Ultra Wide Camera" or by opening a
// virtual multi-lens device ("Back Triple Camera" / "Back Dual Wide Camera")
// at its widest zoom factor.
//
// Once the initial `getUserMedia` call grants camera permission, device labels
// become readable via `enumerateDevices()`. For rear-camera requests we:
// 1. Prefer a standard 1x main rear camera ("Back Camera", "Back Wide", Android
//    "camera2 0, facing back") over ultra-wide / 0.5x / telephoto / macro /
//    virtual multi-lens cameras, without ever switching needlessly on ties,
//    single-camera phones, front cameras, or desktop webcams.
// 2. Preserve all resolution and frame-rate constraints when switching by
//    exact `deviceId`, so preview-to-capture framing parity stays intact.
// 3. If the active rear lens is still zoomed out below 1x (e.g. a virtual
//    multi-camera with no discrete main lens), normalize zoom to 1x when the
//    track exposes a `zoom` capability.
//
// Pure over its `getUserMedia` / `enumerateDevices` deps: tested in
// ./camera-lens.test.ts.

export type CameraDeviceInfo = {
  readonly kind: string;
  readonly deviceId: string;
  readonly label: string;
};

export type CameraZoomRange = {
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
};

export type CameraTrackCapabilities = {
  readonly zoom?: CameraZoomRange;
};

export type CameraTrackSettings = {
  readonly deviceId?: string;
  readonly facingMode?: string;
  readonly zoom?: number;
};

export type CameraVideoTrack = {
  readonly label?: string;
  stop(): void;
  getSettings?(): CameraTrackSettings;
  getCapabilities?(): CameraTrackCapabilities;
  applyConstraints?(constraints: MediaTrackConstraints): Promise<void>;
};

export type CameraStreamLike = {
  getTracks(): { stop(): void }[];
  getVideoTracks?(): CameraVideoTrack[];
};

const FRONT_RE = /\b(front|user|selfie|facetime|truedepth)\b/i;
const REAR_RE = /\b(back|rear|environment)\b/i;
const DEPTH_RE = /\b(depth|lidar|tof|infrared|ir|monochrome|mono|desk\s*view)\b/i;
const MACRO_RE = /\bmacro\b/i;
const ULTRA_WIDE_RE = /\b((ultra|super)[\s-]*wide|0\.5x|0\.6x)\b/i;
const TELEPHOTO_RE = /\b(telephoto|tele|periscope|[2-9]x|\d{2}x)\b/i;
const VIRTUAL_ULTRA_WIDE_RE = /\b(triple|dual[\s-]*wide|quad)\b/i;
const VIRTUAL_DUAL_RE = /\bdual\b/i;
const ANDROID_PRIMARY_RE = /\bcamera2?\s*0\b/i;
const ANDROID_SECONDARY_RE = /\bcamera2?\s*[1-9]\d*\b/i;

/** True when `constraints` asks for the rear (`environment`) camera without pinning a specific `deviceId`. */
export function isEnvironmentRequest(constraints: MediaStreamConstraints): boolean {
  const video = constraints.video;
  if (!video || typeof video !== "object") return false;
  if (video.deviceId) return false;
  const fm = video.facingMode;
  if (fm === "environment") return true;
  if (Array.isArray(fm)) return fm.includes("environment");
  if (fm && typeof fm === "object") {
    return fm.ideal === "environment" || fm.exact === "environment";
  }
  return false;
}

/** True for iOS virtual multi-lens cameras that include an ultra-wide sensor (e.g. Triple / Dual Wide). */
export function isVirtualUltraWideCamera(label: string): boolean {
  return REAR_RE.test(label) && !FRONT_RE.test(label) && VIRTUAL_ULTRA_WIDE_RE.test(label);
}

/**
 * Priority score for a rear video input label when selecting the standard 1x
 * main rear camera. Higher is better; `null` means not a recognized rear lens
 * (front camera, desktop webcam, or unlabeled device).
 */
export function scoreRearCameraLabel(label: string): number | null {
  const trimmed = label.trim();
  if (!trimmed || FRONT_RE.test(trimmed) || !REAR_RE.test(trimmed)) return null;
  if (DEPTH_RE.test(trimmed)) return 10;
  if (MACRO_RE.test(trimmed)) return 20;
  if (ULTRA_WIDE_RE.test(trimmed)) return 30;
  if (TELEPHOTO_RE.test(trimmed)) return 40;
  if (VIRTUAL_ULTRA_WIDE_RE.test(trimmed)) return 60;
  if (VIRTUAL_DUAL_RE.test(trimmed)) return 70;
  if (ANDROID_PRIMARY_RE.test(trimmed)) return 100;
  if (ANDROID_SECONDARY_RE.test(trimmed)) return 80;
  return 100;
}

/**
 * Given the enumerated devices and the currently active rear track's identity,
 * return a strictly better 1x main rear camera device to switch to, or `null`
 * if the current stream should be kept as-is.
 */
export function pickPreferredRearCamera(
  devices: readonly CameraDeviceInfo[],
  current?: { deviceId?: string; label?: string },
): CameraDeviceInfo | null {
  const rear: { device: CameraDeviceInfo; score: number }[] = [];
  for (const d of devices) {
    if (d.kind !== "videoinput" || !d.deviceId) continue;
    const score = scoreRearCameraLabel(d.label);
    if (score !== null) rear.push({ device: d, score });
  }
  if (rear.length === 0) return null;

  let best = rear[0]!;
  for (let i = 1; i < rear.length; i++) {
    if (rear[i]!.score > best.score) best = rear[i]!;
  }

  const currentId = current?.deviceId || undefined;
  if (currentId && best.device.deviceId === currentId) return null;

  const matched = currentId ? devices.find((d) => d.kind === "videoinput" && d.deviceId === currentId) : undefined;
  const currentScore = scoreRearCameraLabel(matched?.label || current?.label || "");

  if (currentScore !== null) {
    return best.score > currentScore ? best.device : null;
  }

  // Current track had no recognizable rear label (e.g. hidden/blank label on the
  // initial track): only switch when multiple rear lenses exist and a clear 1x
  // main lens is available.
  if (rear.length > 1 && best.score >= 100) return best.device;
  return null;
}

/** Copy `constraints` with `facingMode` replaced by an exact `deviceId`, preserving size and frameRate. */
export function withDeviceId(constraints: MediaStreamConstraints, deviceId: string): MediaStreamConstraints {
  const video: MediaTrackConstraints =
    constraints.video && typeof constraints.video === "object" ? { ...constraints.video } : {};
  delete video.facingMode;
  return {
    ...constraints,
    video: { ...video, deviceId: { exact: deviceId } },
  };
}

/**
 * Compute the target `zoom` value needed to move a rear camera track from 0.5x
 * ultra-wide to the standard 1x wide lens, or `null` when no zoom change is needed.
 */
export function preferredRearZoom(
  label: string,
  capabilities?: CameraTrackCapabilities | null,
  settings?: CameraTrackSettings | null,
): number | null {
  const z = capabilities?.zoom;
  if (!z || typeof z.min !== "number" || typeof z.max !== "number") return null;
  if (!(z.max > z.min)) return null;
  const current = typeof settings?.zoom === "number" ? settings.zoom : undefined;

  // Browser exposes optical magnification directly (e.g. 0.5 = ultra-wide, 1.0 = 1x main).
  if (z.min < 1 && z.max >= 1) {
    if (current !== undefined && current >= 1) return null;
    return 1;
  }

  // iOS virtual multi-camera (Triple / Dual Wide) exposing raw AVFoundation
  // videoZoomFactor where 1.0 is the 0.5x ultra-wide sensor and 2.0 is the 1x wide lens.
  if (isVirtualUltraWideCamera(label) && z.min >= 1 && z.min <= 1.05 && z.max >= 2) {
    if (current !== undefined && current >= 2) return null;
    return 2;
  }

  return null;
}

/** Best-effort zoom normalization to 1x on a rear video track. Never throws. */
export async function normalizeRearZoom(track: CameraVideoTrack | undefined, fallbackLabel = ""): Promise<boolean> {
  if (!track?.applyConstraints) return false;
  let capabilities: CameraTrackCapabilities | undefined;
  let settings: CameraTrackSettings | undefined;
  try {
    capabilities = track.getCapabilities?.();
    settings = track.getSettings?.();
  } catch {
    return false;
  }
  const zoom = preferredRearZoom(track.label || fallbackLabel, capabilities, settings);
  if (zoom === null) return false;
  try {
    await track.applyConstraints({ advanced: [{ zoom } as MediaTrackConstraintSet] });
    return true;
  } catch {
    try {
      await track.applyConstraints({ zoom } as MediaTrackConstraints);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Acquire a camera stream, preferring the 1x main rear lens on multi-lens phones
 * when `constraints` requests `facingMode: "environment"`.
 */
export async function acquireCameraStream<S extends CameraStreamLike>(
  constraints: MediaStreamConstraints,
  deps: {
    getUserMedia: (constraints: MediaStreamConstraints) => Promise<S>;
    enumerateDevices?: () => Promise<readonly CameraDeviceInfo[]>;
  },
): Promise<S> {
  let stream = await deps.getUserMedia(constraints);
  if (!isEnvironmentRequest(constraints)) return stream;

  let activeLabel = "";
  const initialTrack = stream.getVideoTracks?.()[0];
  if (initialTrack) activeLabel = initialTrack.label ?? "";

  if (deps.enumerateDevices) {
    let devices: readonly CameraDeviceInfo[] = [];
    try {
      devices = await deps.enumerateDevices();
    } catch {
      devices = [];
    }
    const currentSettings = initialTrack?.getSettings?.();
    const preferred = pickPreferredRearCamera(devices, {
      deviceId: currentSettings?.deviceId,
      label: activeLabel,
    });
    if (preferred) {
      // Stop the initial stream before opening the preferred lens so single-session
      // mobile browsers (iOS Safari / WKWebView) do not fail with hardware contention.
      stream.getTracks().forEach((t) => t.stop());
      try {
        stream = await deps.getUserMedia(withDeviceId(constraints, preferred.deviceId));
        activeLabel = preferred.label;
      } catch {
        // Fall back to the original request if the preferred device rejects constraints.
        stream = await deps.getUserMedia(constraints);
        activeLabel = stream.getVideoTracks?.()[0]?.label ?? "";
      }
    } else if (currentSettings?.deviceId) {
      const matched = devices.find((d) => d.kind === "videoinput" && d.deviceId === currentSettings.deviceId);
      if (matched?.label) activeLabel = matched.label;
    }
  }

  const finalTrack = stream.getVideoTracks?.()[0];
  await normalizeRearZoom(finalTrack, activeLabel);
  return stream;
}
